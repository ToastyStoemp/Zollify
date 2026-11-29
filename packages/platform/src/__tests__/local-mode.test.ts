import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * "Use on this phone only": an account with no server. Nothing may leave the
 * device - every request fails before it is made - the outbox keeps its ops
 * as local ones that never wait and are pruned, and a server can never pass
 * one of its accounts off as a local one.
 */

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  key: (i: number) => [...store.keys()][i] ?? null,
  get length() {
    return store.size;
  },
};

/** Any attempt to reach the network fails the test that made it. */
const network = vi.fn((..._args: unknown[]) => {
  throw new Error('network used');
});

/** A fresh app start: new module state, same device storage. */
async function restart() {
  vi.resetModules();
  const session = await import('../session');
  const mode = await import('../local-mode');
  return { session, mode };
}

/** A device set up for a phone-only shop, then started again (setup always reloads). */
async function localShop() {
  (await restart()).session.startLocalAccount('Booth on a phone');
  const app = await restart();
  expect(app.session.resumeLocalAccount()).toBe(true);
  return app;
}

beforeEach(() => {
  store.clear();
  network.mockClear();
  vi.stubGlobal('fetch', network);
  vi.stubGlobal('WebSocket', network);
  vi.stubGlobal('XMLHttpRequest', network);
});
afterEach(() => vi.unstubAllGlobals());

describe('starting a phone-only shop', () => {
  it('creates one owner under a local id, and the app is in local mode from the next start', async () => {
    const first = await restart();
    expect(first.mode.isLocalMode()).toBe(false);
    const record = first.session.startLocalAccount('  Booth on a phone ');
    expect(record.snapshot).toMatchObject({ accountName: 'Booth on a phone', userId: 'local-owner', role: 'owner', lead: true, localOnly: true });
    expect(record.snapshot.accountId).toMatch(/^local-[0-9a-f-]{36}$/);

    const { session, mode } = await restart();
    expect(mode.isLocalMode()).toBe(true);
    expect(session.resumeLocalAccount()).toBe(true);
    expect(session.getAccount()).toMatchObject({ accountId: record.snapshot.accountId, role: 'owner', localOnly: true });
    // No token and nothing that expires: it is not a remembered server sign-in.
    expect(session.getAccessToken()).toBeNull();
    expect(session.resumeOffline()).toBe(false);
  });

  it('is not started over a signed-in server account', async () => {
    const { session } = await restart();
    session.applyLogin({ accessToken: 'x', user: { id: 'u1', accountId: 'a1', accountName: 'Shop', email: 'o@example.test', role: 'owner' } } as never);
    expect(() => session.startLocalAccount('Other')).toThrow(/Sign out first/);
    expect(store.has('zollify.local-account')).toBe(false);
  });

  it('is not local mode when the stored record is not a local one', async () => {
    store.set('zollify.local-account', JSON.stringify({ mode: 'local', createdAt: 1, snapshot: { accountId: 'a1', userId: 'u1', role: 'owner' } }));
    const { session, mode } = await restart();
    expect(mode.isLocalMode()).toBe(false);
    expect(session.resumeLocalAccount()).toBe(false);
  });
});

describe('requests on this phone only', () => {
  it('fail at once with a LocalModeError, before any network call', async () => {
    const { session, mode } = await localShop();
    for (const call of [
      () => session.authFetch('/modules/manifest'),
      () => session.deviceFetch('/auth/unlock/renew', { method: 'POST' }),
      () => session.authFetchAs('local-owner', '/sync/push'),
      () => session.authFetchAs(null, '/notifications'),
      () => session.authDownload('/account/export'),
      () => session.changePassword('a', 'b'),
      () => session.setSandbox(true),
    ]) {
      const err = await call().then(() => null, (e: unknown) => e);
      expect(mode.isLocalModeError(err)).toBe(true);
      expect((err as { status?: number }).status).toBe(0);
    }
    expect(await session.refreshAccessToken()).toBe(false);
    await session.signOut();
    expect(network).not.toHaveBeenCalled();
  });

  it('has no server address, even when one is stored from before', async () => {
    store.set('zollify.serverUrl', 'https://zollify.example.com');
    const { session } = await localShop();
    const native = await import('../native');
    expect(native.getServerUrl()).toBe('');
    expect(session.getApiBase()).toBe('');
  });

  it('a module asking its server through sdk.http fails the same way', async () => {
    const { session } = await localShop();
    const { createModuleHost } = await import('../sdk-host');
    const { PlatformEventBus } = await import('../events');
    const { ContributionRegistry } = await import('../contributions');
    const { createShellUi } = await import('../shell-ui');
    const host = createModuleHost('pos', { contributions: new ContributionRegistry(), events: new PlatformEventBus(), ui: createShellUi('pos') } as never);
    await expect(host.sdk.http.get('branding')).rejects.toMatchObject({ localMode: true });
    expect(session.getAccount()?.localOnly).toBe(true);
    expect(network).not.toHaveBeenCalled();
  });

  it('never looks up an exchange rate on the internet', async () => {
    await localShop();
    const fx = await import('../core/exchange-rate');
    expect(await fx.fetchExchangeRate('EUR', 'CHF')).toBeNull();
    expect(await fx.fetchLatestRate('EUR', 'CHF')).toBeNull();
    expect(network).not.toHaveBeenCalled();
  });
});

describe('the server and the local ids', () => {
  it('a server answering with a local account id is refused, and nothing of it is kept', async () => {
    const { session } = await restart();
    for (const user of [
      { id: 'u1', accountId: 'local-1234', accountName: 'X', email: 'x@example.test', role: 'owner' },
      { id: 'local-owner', accountId: 'a1', accountName: 'X', email: 'x@example.test', role: 'owner' },
    ]) {
      expect(() => session.applyLogin({ accessToken: 'x', user } as never)).toThrow(/local-/);
      expect(session.getAccount()).toBeNull();
      expect(session.getAccessToken()).toBeNull();
      expect(store.has('zollify.device-account')).toBe(false);
    }
  });

  it('a sign-in never turns a phone-only shop into a server account', async () => {
    const { session } = await localShop();
    expect(() => session.applyLogin({ accessToken: 'x', user: { id: 'u1', accountId: 'a1', accountName: 'X', email: 'x@example.test', role: 'owner' } } as never)).toThrow(/sync account/);
    expect(session.getAccount()?.accountId).toMatch(/^local-/);
  });
});

describe('the outbox on this phone only', () => {
  it('writes every op as local: never waiting, never pushed, and pruned after a week', async () => {
    const { session } = await localShop();
    const outbox = await import('../core/outbox');
    const { openCoreDb } = await import('../core/db');
    await outbox.queueOp({ type: 'product.upsert', payload: { id: 'p1', title: 'Print', updatedAt: 1 } });
    await outbox.queueOp({ type: 'product.upsert', payload: { id: 'p2', title: 'Card', updatedAt: 1 } });
    const db = openCoreDb(session.getAccount()!.accountId);
    expect((await db.ops.toArray()).map((o) => o.synced)).toEqual([2, 2]);
    expect(outbox.pendingCount.value).toBe(0);
    expect(await outbox.unsyncedOps()).toEqual([]);

    // A week on, the old ones go; a fresh one stays.
    await db.ops.toCollection().modify({ ts: Date.now() - 8 * 24 * 3600 * 1000 });
    await outbox.queueOp({ type: 'product.upsert', payload: { id: 'p3', title: 'Pin', updatedAt: 1 } });
    expect(await outbox.pruneSynced()).toBe(2);
    expect((await db.ops.toArray()).map((o) => (o.payload as { id: string }).id)).toEqual(['p3']);
    expect(network).not.toHaveBeenCalled();
  });

  it('syncing does nothing at all', async () => {
    await localShop();
    const sync = await import('../core/sync');
    expect(await sync.syncNow()).toMatchObject({ ok: false, pushed: 0, pulled: 0 });
    sync.startAutoSync();
    sync.stopAutoSync();
    expect(network).not.toHaveBeenCalled();
  });
});

describe('the business profile on this phone only', () => {
  it('is saved on the phone with the server rules, and is there at the next start', async () => {
    const { session } = await localShop();
    await session.updateProfile({ name: 'Renamed', defaultCurrency: 'eur', setupCompleted: true, links: { website: 'example.com' } });
    expect(session.getAccount()).toMatchObject({ accountName: 'Renamed', profile: { defaultCurrency: 'EUR' } });
    expect(session.getAccount()?.profile.setupCompletedAt).toBeGreaterThan(0);
    await expect(session.updateProfile({ defaultCurrency: 'euro' } as never)).rejects.toThrow(/not valid/);

    const again = await restart();
    again.session.resumeLocalAccount();
    expect(again.session.getAccount()).toMatchObject({ accountName: 'Renamed', profile: { defaultCurrency: 'EUR' } });
    expect(network).not.toHaveBeenCalled();
  });
});

describe('app updates on this phone only', () => {
  it('come from the public host, anonymously, or from nowhere when switched off', async () => {
    const { mode } = await localShop();
    const native = await import('../native');
    expect(mode.updateServer(native.getServerUrl)).toBe('https://zollify.app');
    mode.setLocalUpdateChecks(false);
    expect(mode.updateServer(native.getServerUrl)).toBe('');
  });

  it("are the device's own server's otherwise", async () => {
    store.set('zollify.serverUrl', 'https://zollify.example.com');
    const { mode } = await restart();
    const native = await import('../native');
    expect(mode.updateServer(native.getServerUrl)).toBe('https://zollify.example.com');
  });
});

describe('the database alias for a moved shop', () => {
  it('opens the local databases under the server id only when the alias points at a local id', async () => {
    store.set('zollify.db-alias.srv-1', 'local-abc');
    store.set('zollify.db-alias.srv-2', 'srv-3');
    await restart();
    const { coreDbName } = await import('../core/db');
    const { moduleDbName } = await import('../module-db');
    expect(coreDbName('srv-1')).toBe('zollify_local-abc_core');
    expect(moduleDbName('srv-1', 'pos')).toBe('zollify_local-abc_pos');
    expect(coreDbName('srv-2')).toBe('zollify_srv-2_core');
    expect(coreDbName('a1')).toBe('zollify_a1_core');
  });
});
