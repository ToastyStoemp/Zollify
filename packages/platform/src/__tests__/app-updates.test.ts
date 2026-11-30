import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installCapacitor, installLocalStorage, storage, uninstallCapacitor } from './helpers/fake-device';

/**
 * App first, on a device: with an APK and a content bundle on offer only the
 * APK is downloaded; the bundle only when the APK cannot be had. The install
 * button lets a running sync finish and holds a queued bundle back, the
 * banner keeps away while a sale is in progress, and after an APK update no
 * older bundle comes back on top of it.
 */

installLocalStorage();
const SHA = 'a'.repeat(64);
const SERVER = 'https://zollify.example';

// The sync engine as far as the install button looks at it.
const sync = vi.hoisted(() => ({ state: null as unknown as { value: string }, pending: null as unknown as { value: number }, syncNow: vi.fn() }));
vi.mock('../core/sync', async () => {
  const { ref: vueRef } = await import('vue');
  sync.state = vueRef('idle');
  return { syncState: sync.state, syncNow: sync.syncNow };
});
vi.mock('../core/outbox', async () => {
  const { ref: vueRef } = await import('vue');
  sync.pending = vueRef(0);
  return { pendingCount: sync.pending };
});

interface Device {
  flavor?: string;
  versionCode?: number;
  versionName?: string;
  sdkInt?: number;
  apkFails?: number;
  queued?: { id: string; version: string } | null;
}

function device(d: Device = {}) {
  let failures = d.apkFails ?? 0;
  const state = { queued: d.queued ?? null };
  const Updater = {
    getCurrentVersion: vi.fn(async () => ({ versionCode: d.versionCode ?? 100, versionName: d.versionName ?? '6.0.3-aaaaaaa', flavor: d.flavor ?? 'full', sdkInt: d.sdkInt ?? 34 })),
    download: vi.fn(async () => {
      if (failures > 0) {
        failures--;
        throw new Error('Server returned HTTP 503');
      }
    }),
    install: vi.fn(async () => undefined),
    addListener: vi.fn(async () => undefined),
  };
  const CapacitorUpdater = {
    notifyAppReady: vi.fn(async () => ({})),
    current: vi.fn(async () => ({ bundle: { id: 'builtin', version: d.versionName ?? '6.0.3-aaaaaaa' }, native: true })),
    download: vi.fn(async (o: { version: string }) => ({ id: `b-${o.version}`, version: o.version })),
    next: vi.fn(async (o: { id: string }) => ((state.queued = o.id === 'builtin' ? null : { id: o.id, version: o.id.replace(/^b-/, '') }), state.queued)),
    getNextBundle: vi.fn(async () => state.queued),
    set: vi.fn(),
    list: vi.fn(async () => ({ bundles: [] })),
    reload: vi.fn(async () => undefined),
    setMultiDelay: vi.fn(async () => undefined),
  };
  installCapacitor({ Updater, CapacitorUpdater });
  return { Updater, CapacitorUpdater, state };
}

function server(opts: { apk?: string | null; webVersion?: string; content?: string | null; sha256?: boolean; minSdk?: number }) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.endsWith('/api/updates/latest')) {
        if (!opts.apk) return new Response('{}', { status: 404 });
        return new Response(JSON.stringify({ versionCode: 200, versionName: opts.apk, ...(opts.webVersion ? { webVersion: opts.webVersion } : {}), ...(opts.minSdk ? { minSdk: { full: opts.minSdk, compat: opts.minSdk } } : {}), sha256: opts.sha256 === false ? {} : { full: SHA, compat: SHA } }));
      }
      if (url.endsWith('/api/shell/latest')) {
        if (!opts.content) return new Response('{}', { status: 404 });
        return new Response(JSON.stringify({ version: opts.content, url: `/api/shell/${opts.content}/bundle.zip`, integrity: SHA, sizeBytes: 1 }));
      }
      return new Response('{}', { status: 404 });
    }),
  );
}

beforeEach(() => {
  storage.clear();
  storage.set('zollify.serverUrl', SERVER);
  uninstallCapacitor();
  vi.unstubAllGlobals();
  vi.resetModules();
  sync.syncNow.mockReset();
});

const load = async () => {
  const m = await import('../app-updates');
  const u = await import('../updates');
  return { ...m, updateDownload: u.updateDownload };
};

describe('app first', () => {
  it('both on offer, same build: downloads the APK only and offers the install', async () => {
    const dev = device();
    server({ apk: '6.1.0-bbbbbbb', webVersion: '6.1.0-bbbbbbb', content: '6.1.0-bbbbbbb' });
    const m = await load();
    const plan = await m.runUpdateCheck({ force: true, retryDelayMs: 0 });
    expect(plan).toMatchObject({ downloadApk: true, content: 'covered' });
    expect(dev.Updater.download).toHaveBeenCalledOnce();
    expect(dev.CapacitorUpdater.download).not.toHaveBeenCalled();
    expect(m.updateOffer.value).toEqual({ kind: 'install', version: '6.1.0-bbbbbbb' });
  });

  it('an older server without webVersion: the APK versionName stands for its content', async () => {
    const dev = device();
    server({ apk: '6.1.0-bbbbbbb', content: '6.1.0-bbbbbbb' });
    await (await load()).runUpdateCheck({ force: true, retryDelayMs: 0 });
    expect(dev.CapacitorUpdater.download).not.toHaveBeenCalled();
  });

  it('content newer than the APK carries: both are fetched', async () => {
    const dev = device();
    server({ apk: '6.1.0-bbbbbbb', webVersion: '6.1.0-bbbbbbb', content: '6.1.3-ccccccc' });
    const m = await load();
    await m.runUpdateCheck({ force: true, retryDelayMs: 0 });
    expect(dev.Updater.download).toHaveBeenCalledOnce();
    expect(dev.CapacitorUpdater.next).toHaveBeenCalledWith({ id: 'b-6.1.3-ccccccc' });
    expect(m.appUpdate.contentReady).toBe('6.1.3-ccccccc');
  });

  it('the APK download fails twice: the content update is fetched instead', async () => {
    const dev = device({ apkFails: 2 });
    server({ apk: '6.1.0-bbbbbbb', content: '6.1.0-bbbbbbb' });
    const m = await load();
    const plan = await m.runUpdateCheck({ force: true, retryDelayMs: 0 });
    expect(dev.Updater.download).toHaveBeenCalledTimes(2);
    expect(plan).toMatchObject({ downloadApk: false, content: 'queue' });
    expect(dev.CapacitorUpdater.next).toHaveBeenCalledWith({ id: 'b-6.1.0-bbbbbbb' });
    expect(m.updateOffer.value).toEqual({ kind: 'reload', version: '6.1.0-bbbbbbb' });
  });

  it('one failed APK download is tried again before giving up on it', async () => {
    const dev = device({ apkFails: 1 });
    server({ apk: '6.1.0-bbbbbbb', content: '6.1.0-bbbbbbb' });
    await (await load()).runUpdateCheck({ force: true, retryDelayMs: 0 });
    expect(dev.Updater.download).toHaveBeenCalledTimes(2);
    expect(dev.CapacitorUpdater.download).not.toHaveBeenCalled();
  });

  it('a server without a checksum (refused): content update instead, no APK download', async () => {
    const dev = device();
    server({ apk: '6.1.0-bbbbbbb', content: '6.1.0-bbbbbbb', sha256: false });
    await (await load()).runUpdateCheck({ force: true, retryDelayMs: 0 });
    expect(dev.Updater.download).not.toHaveBeenCalled();
    expect(dev.CapacitorUpdater.next).toHaveBeenCalledOnce();
  });

  it('an Android too old for the new APK: content update instead', async () => {
    const dev = device({ flavor: 'compat', sdkInt: 24 });
    server({ apk: '6.1.0-bbbbbbb', content: '6.1.0-bbbbbbb', minSdk: 26 });
    await (await load()).runUpdateCheck({ force: true, retryDelayMs: 0 });
    expect(dev.Updater.download).not.toHaveBeenCalled();
    expect(dev.CapacitorUpdater.next).toHaveBeenCalledOnce();
  });

  it('carbon: content updates only, as before', async () => {
    const dev = device({ flavor: 'carbon' });
    server({ apk: '6.1.0-bbbbbbb', content: '6.1.0-bbbbbbb' });
    const m = await load();
    await m.runUpdateCheck({ force: true, retryDelayMs: 0 });
    expect(dev.Updater.download).not.toHaveBeenCalled();
    expect(dev.CapacitorUpdater.next).toHaveBeenCalledOnce();
    expect(m.updateOffer.value?.kind).toBe('reload');
  });

  it('a bundle queued before the APK was found: the APK wins and "Reload now" is not offered for it', async () => {
    storage.set('zollify.shellQueued', '6.1.0-bbbbbbb');
    const dev = device({ queued: { id: 'b-6.1.0-bbbbbbb', version: '6.1.0-bbbbbbb' } });
    server({ apk: '6.1.0-bbbbbbb', content: '6.1.0-bbbbbbb' });
    const m = await load();
    const plan = await m.runUpdateCheck({ force: true, retryDelayMs: 0 });
    expect(plan?.queuedSuperseded).toBe(true);
    expect(dev.CapacitorUpdater.download).not.toHaveBeenCalled();
    expect(m.appUpdate.contentReady).toBe('');
    expect(m.updateOffer.value?.kind).toBe('install');
  });

  it('phone-only with updates switched off: nothing is asked', async () => {
    storage.delete('zollify.serverUrl');
    storage.set('zollify.local-account', JSON.stringify({ mode: 'local', createdAt: 1, snapshot: { accountId: 'local-x', accountName: 'Shop', userId: 'local-owner', email: '', role: 'owner', allowedEventIds: null, profile: {} } }));
    storage.set('zollify.local.updateCheck', 'off');
    device();
    server({ apk: '6.1.0-bbbbbbb', content: '6.1.0-bbbbbbb' });
    await (await load()).runUpdateCheck({ force: true, retryDelayMs: 0 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('phone-only with updates on: asks zollify.app, app first', async () => {
    storage.delete('zollify.serverUrl');
    storage.set('zollify.local-account', JSON.stringify({ mode: 'local', createdAt: 1, snapshot: { accountId: 'local-x', accountName: 'Shop', userId: 'local-owner', email: '', role: 'owner', allowedEventIds: null, profile: {} } }));
    const dev = device();
    server({ apk: '6.1.0-bbbbbbb', content: '6.1.0-bbbbbbb' });
    await (await load()).runUpdateCheck({ force: true, retryDelayMs: 0 });
    expect(vi.mocked(fetch).mock.calls.map((c) => String(c[0]))).toContain('https://zollify.app/api/updates/latest');
    expect(dev.Updater.download).toHaveBeenCalledWith({ url: 'https://zollify.app/api/updates/download/full', sha256: SHA });
    expect(dev.CapacitorUpdater.download).not.toHaveBeenCalled();
  });
});

describe('install', () => {
  it('lets a running sync finish, holds the queued bundle back, then opens the installer with the checksum', async () => {
    const dev = device({ queued: { id: 'b-6.0.9-ddddddd', version: '6.0.9-ddddddd' } });
    server({ apk: '6.1.0-bbbbbbb', content: '6.1.0-bbbbbbb' });
    const m = await load();
    await m.runUpdateCheck({ force: true, retryDelayMs: 0 });
    sync.state.value = 'syncing';
    sync.pending.value = 2;
    const order: string[] = [];
    sync.syncNow.mockImplementation(async () => {
      order.push('sync');
      sync.pending.value = 0;
      return { ok: true };
    });
    dev.CapacitorUpdater.setMultiDelay.mockImplementation(async () => void order.push('hold'));
    dev.Updater.install.mockImplementation(async () => void order.push('install'));
    await m.installAppUpdate({ syncWaitMs: 1000 });
    expect(order).toEqual(['sync', 'hold', 'install']);
    expect(dev.CapacitorUpdater.setMultiDelay).toHaveBeenCalledWith({ delayConditions: [{ kind: 'kill' }] });
    expect(dev.Updater.install).toHaveBeenCalledWith({ sha256: SHA });
    expect(m.appUpdate.installNote).toBe('');
  });

  it('a sync that cannot finish (offline, slow) does not hold the install up; the changes stay on the device', async () => {
    const dev = device();
    server({ apk: '6.1.0-bbbbbbb', content: null });
    const m = await load();
    await m.runUpdateCheck({ force: true, retryDelayMs: 0 });
    sync.pending.value = 3;
    sync.syncNow.mockImplementation(() => new Promise(() => {}));
    await m.installAppUpdate({ syncWaitMs: 10 });
    expect(dev.Updater.install).toHaveBeenCalledOnce();
    expect(m.appUpdate.installNote).toMatch(/3 changes not sent yet - kept on this device/);
  });
});

describe('the banner and the till', () => {
  it('is hidden while a cart is open, and back once it is empty', async () => {
    device();
    server({ apk: '6.1.0-bbbbbbb', content: null });
    const m = await load();
    const activity = await import('../auto-backup/activity');
    await m.runUpdateCheck({ force: true, retryDelayMs: 0 });
    m.refreshUpdateNotice();
    expect(m.updateBanner.value?.kind).toBe('install');
    activity.noteTillCart(2, false);
    m.refreshUpdateNotice();
    expect(m.updateBanner.value).toBeNull();
    activity.noteTillCart(0, false);
    m.refreshUpdateNotice();
    expect(m.updateBanner.value?.kind).toBe('install');
    activity.resetTillActivity();
  });

  it('"Later" puts it away until the next sale is over', async () => {
    device();
    server({ apk: '6.1.0-bbbbbbb', content: null });
    const m = await load();
    const activity = await import('../auto-backup/activity');
    await m.runUpdateCheck({ force: true, retryDelayMs: 0 });
    m.snoozeUpdateNotice();
    expect(m.updateBanner.value).toBeNull();
    expect(m.updateOffer.value?.kind).toBe('install'); // Home and Settings still say so
    activity.noteTillCart(1, false);
    m.refreshUpdateNotice();
    activity.noteTillCart(0, false);
    m.refreshUpdateNotice();
    expect(m.updateBanner.value?.kind).toBe('install');
    activity.resetTillActivity();
  });
});

describe('after an APK update', () => {
  it('forgets the old queue note and drops a queued bundle the new APK already carries', async () => {
    storage.set('zollify.appVersionCode', '100');
    storage.set('zollify.shellQueued', '6.0.9-ddddddd');
    const dev = device({ versionCode: 200, versionName: '6.1.0-bbbbbbb', queued: { id: 'b-6.0.9-ddddddd', version: '6.0.9-ddddddd' } });
    const m = await load();
    expect(await m.reconcileAfterAppUpdate()).toBe(true);
    expect(storage.get('zollify.shellQueued')).toBeUndefined();
    expect(dev.CapacitorUpdater.next).toHaveBeenCalledWith({ id: 'builtin' });
    expect(dev.state.queued).toBeNull();
    expect(storage.get('zollify.appVersionCode')).toBe('200');
  });

  it('keeps a queued bundle that is newer than the new APK', async () => {
    storage.set('zollify.appVersionCode', '100');
    const dev = device({ versionCode: 200, versionName: '6.1.0-bbbbbbb', queued: { id: 'b-6.1.5-eeeeeee', version: '6.1.5-eeeeeee' } });
    expect(await (await load()).reconcileAfterAppUpdate()).toBe(true);
    expect(dev.CapacitorUpdater.next).not.toHaveBeenCalled();
  });

  it('puts newer server content in place at once, without a second ask', async () => {
    storage.set('zollify.appVersionCode', '100');
    // The APK carries 6.1.1; the server has moved on to 6.3.2 since (APKs are only rebuilt for native changes).
    const dev = device({ versionCode: 200, versionName: '6.1.1-bbbbbbb' });
    server({ apk: '6.1.1-bbbbbbb', content: '6.3.2-ccccccc' });
    let version = '6.1.1-bbbbbbb';
    dev.CapacitorUpdater.current.mockImplementation(async () => ({ bundle: { id: 'x', version }, native: true }));
    dev.CapacitorUpdater.reload.mockImplementation(async () => {
      version = '6.3.2-ccccccc';
    });
    const m = await load();
    const started = Date.now();
    expect(await m.reconcileAfterAppUpdate()).toBe(true);
    await m.runUpdateCheck({ force: true, retryDelayMs: 0 });
    expect(m.updateOffer.value).toEqual({ kind: 'reload', version: '6.3.2-ccccccc' });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const done = m.finishAppUpdate(started);
    await vi.advanceTimersByTimeAsync(5000);
    vi.useRealTimers();
    expect(await done).toBe(true);
    expect(dev.CapacitorUpdater.reload).toHaveBeenCalledTimes(1);
  });

  it('leaves it to the banner when the till is busy or the start is long past', async () => {
    storage.set('zollify.appVersionCode', '100');
    const dev = device({ versionCode: 200, versionName: '6.1.1-bbbbbbb' });
    server({ apk: '6.1.1-bbbbbbb', content: '6.3.2-ccccccc' });
    const m = await load();
    const activity = await import('../auto-backup/activity');
    await m.reconcileAfterAppUpdate();
    await m.runUpdateCheck({ force: true, retryDelayMs: 0 });
    expect(m.updateOffer.value?.kind).toBe('reload');
    const started = Date.now();
    expect(await m.finishAppUpdate(started, () => started + m.FINISH_APP_UPDATE_WITHIN_MS + 1)).toBe(false);
    activity.noteTillCart(2, false);
    expect(activity.tillBusy()).toBe('cart');
    expect(await m.finishAppUpdate(started)).toBe(false);
    activity.resetTillActivity();
    expect(dev.CapacitorUpdater.reload).not.toHaveBeenCalled();
  });

  it('does nothing when the APK already carries the newest content', async () => {
    storage.set('zollify.appVersionCode', '100');
    const dev = device({ versionCode: 200, versionName: '6.3.2-ccccccc' });
    server({ apk: '6.3.2-ccccccc', content: '6.3.2-ccccccc' });
    const m = await load();
    const started = Date.now();
    await m.reconcileAfterAppUpdate();
    await m.runUpdateCheck({ force: true, retryDelayMs: 0 });
    expect(await m.finishAppUpdate(started)).toBe(false);
    expect(dev.CapacitorUpdater.reload).not.toHaveBeenCalled();
  });

  it('does nothing on an ordinary start', async () => {
    storage.set('zollify.appVersionCode', '100');
    storage.set('zollify.shellQueued', '6.0.9-ddddddd');
    device({ versionCode: 100 });
    expect(await (await load()).reconcileAfterAppUpdate()).toBe(false);
    expect(storage.get('zollify.shellQueued')).toBe('6.0.9-ddddddd');
  });
});
