// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableJavaScriptFileLoading":true,"disableJavaScriptEvaluation":false,"disableCSSFileLoading":true,"disableIframePageLoading":true,"handleDisabledFileLoadingAsSuccess":true}}
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * A shop on this phone only makes no network call at all - none - apart
 * from the anonymous update check, which needs the app's Updater plugin.
 *
 * Every way out of the page is stubbed to throw and to be written down:
 * fetch, XMLHttpRequest, WebSocket, EventSource and sendBeacon. Then the
 * whole app is walked: it starts, the till sells, the day is cashed up, and
 * every screen (the core ones and every phone-only module's) is opened.
 * Not one attempt may be recorded. `blob:` and `data:` addresses are not
 * the network (a photo read back from the device), so they are let through.
 */

const attempts: string[] = [];
const refuse = (what: string) =>
  function (this: unknown, ...args: unknown[]) {
    const target = String((args[0] as { url?: string } | undefined)?.url ?? args[0] ?? '');
    if (what === 'fetch' && /^(blob|data):/.test(target)) return realFetch(args[0] as string);
    attempts.push(`${what} ${target}`);
    throw new Error(`network used on this phone only: ${what} ${target}`);
  };
const realFetch = globalThis.fetch.bind(globalThis);

function blockTheNetwork(): void {
  vi.stubGlobal('fetch', refuse('fetch'));
  vi.stubGlobal('XMLHttpRequest', refuse('XMLHttpRequest'));
  vi.stubGlobal('WebSocket', refuse('WebSocket'));
  vi.stubGlobal('EventSource', refuse('EventSource'));
  Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: refuse('sendBeacon') });
}

const flush = async (ms = 30): Promise<void> => {
  for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, ms));
};

let app: { unmount(): void } | null = null;
const errors: unknown[] = [];

beforeAll(async () => {
  // The Android app, where a phone-only shop runs, without its native plugins. A fresh one each
  // time it is read, so what @capacitor/core (loaded with a module) writes into it does not stay.
  Object.defineProperty(globalThis, 'Capacitor', {
    configurable: true,
    get: () => ({ isNativePlatform: () => true, isPluginAvailable: () => false, Plugins: {} }),
    set: () => undefined,
  });
  blockTheNetwork();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args));
  // The shop as setup leaves it: created, the app lock and backups answered, every phone-only module on.
  const platform = await import('@zollify/platform');
  platform.startLocalAccount('Phone Shop');
  const id = JSON.parse(localStorage.getItem('zollify.local-account')!).snapshot.accountId as string;
  const gating = await import('../lib/local-gating');
  gating.setLocalEnabledModules(id, gating.LOCAL_MODULES);
  // Then the restart setup always ends with.
  vi.resetModules();
}, 60_000);

afterAll(() => {
  app?.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a shop on this phone only, with the network blocked', () => {
  it('starts, sells, cashes up and opens every screen without one network call', async () => {
    const platform = await import('@zollify/platform');
    const { createApp } = await import('vue');
    const { router } = await import('../router');
    const boot = await import('../boot');
    const { default: App } = await import('../App.vue');

    expect(platform.isLocalMode()).toBe(true);
    // The trap works: a call that does reach for the network is caught and written down.
    expect(() => fetch('https://example.com/')).toThrow(/network used/);
    expect(() => new WebSocket('wss://example.com/')).toThrow(/network used/);
    expect(attempts).toHaveLength(2);
    attempts.length = 0;
    boot.connectRouter(router);
    boot.followTillPerson(router);
    await boot.bootApp(router);
    const el = document.createElement('div');
    document.body.appendChild(el);
    const vueApp = createApp(App).use(router);
    vueApp.config.errorHandler = (err) => void errors.push(err);
    vueApp.mount(el);
    app = vueApp;
    await flush();

    const account = platform.getAccount()!;
    expect(account.accountId).toMatch(/^local-/);
    // Every phone-only module came up, from the app itself.
    const gating = await import('../lib/local-gating');
    for (const id of gating.LOCAL_MODULES) expect(boot.loader.isLoaded(id), id).toBe(true);

    // First-run setup, on the phone.
    await router.push('/welcome');
    await flush();
    await platform.updateProfile({ setupCompleted: true, defaultCurrency: 'EUR', sells: { events: true, stores: false } });

    // An event and a product, and a cash sale at the till.
    const eventId = crypto.randomUUID();
    await platform.upsertSalesEvent({ id: eventId, name: 'Market', currency: 'EUR', status: 'active', updatedAt: Date.now(), venue: { country: 'DE' } });
    await platform.setActiveEvent(eventId);
    boot.events.emit('sale', {
      saleId: crypto.randomUUID(),
      eventId,
      at: Date.now(),
      currency: 'EUR',
      total: 12,
      lines: [{ productId: 'p1', sku: null, name: 'Print', qty: 1, unitPrice: 12, lineTotal: 12 }],
      payment: { provider: 'manual', approved: true, method: 'cash' },
    } as never);
    await flush(60);
    const { openCoreDb } = platform;
    const db = openCoreDb(account.accountId);
    expect(await db.transactions.count()).toBe(1);
    // Its op is written - and is a local one, waiting for nobody.
    expect((await db.ops.toArray()).every((op) => op.synced === 2)).toBe(true);
    expect(platform.pendingCount.value).toBe(0);

    // Every screen there is: core ones, module ones, and the ones that need a server (which say so).
    const visited: string[] = [];
    for (const r of router.getRoutes()) {
      if (r.path.includes('pathMatch')) continue;
      const path = r.path.replace(/:eventId/g, eventId).replace(/:([A-Za-z]+)\??/g, 'x');
      await router.push(path).catch(() => undefined);
      await flush();
      visited.push(`${path} -> ${router.currentRoute.value.fullPath}`);
    }
    // Every Settings panel, opened one by one.
    for (const panel of ['core.profile', 'core.vat', 'core.data', 'core.phone', 'core.team', 'core.webhooks', 'core.problems', 'core.modules', 'core.admin', 'core.device', 'core.sync-account', 'core.move', 'pos.payments', 'pos.receipts', 'customs-ch.declarant', 'customs-de.declarant', 'customs-fr.declarant']) {
      await router.push({ name: 'settings', query: { panel } }).catch(() => undefined);
      await flush();
      visited.push(`settings ${panel}`);
    }
    // The cash-up of the day.
    await router.push('/cashup');
    await flush(60);
    expect(document.body.textContent).toContain('Cash');
    // The server-only screens say why, instead of failing.
    await router.push('/link');
    await flush();
    expect(router.currentRoute.value.query.panel).toBe('core.sync-account');
    expect(document.body.textContent).toMatch(/needs a sync account/i);
    // The update checks, with no Updater plugin in this app, ask nobody.
    expect(await platform.checkForUpdate()).toBeNull();
    expect(await platform.checkShellUpdate()).toBeNull();

    expect(visited.length).toBeGreaterThan(25);
    expect(attempts, `network attempts:\n${attempts.join('\n')}`).toEqual([]);
  }, 120_000);
});

describe('the phone-only modules', () => {
  it('have no server routes and never ask a server', () => {
    const root = resolve(__dirname, '../../../..');
    const serverModules = readdirSync(join(root, 'apps/server/src/modules')).map((f) => f.replace(/\.ts$/, ''));
    const LOCAL = ['label-printer', 'customs-hub', 'customs-ch', 'customs-de', 'customs-fr', 'costs', 'convention-checklist', 'multi-storage', 'print-stories', 'sme-scheme'];
    for (const id of LOCAL) {
      expect(serverModules.some((s) => s === id || s.startsWith(`${id}-`)), `${id} has server routes`).toBe(false);
      const files: string[] = [];
      const walk = (dir: string): void => {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          if (e.name === '__tests__') continue;
          if (e.isDirectory()) walk(join(dir, e.name));
          else if (/\.(ts|vue)$/.test(e.name)) files.push(join(dir, e.name));
        }
      };
      walk(join(root, 'modules', id, 'src'));
      for (const f of files) expect(readFileSync(f, 'utf8'), `${f} asks its server`).not.toMatch(/\.http\.(get|post|put|delete)\b|sdk\(\)\.http\b/);
    }
  });
});
