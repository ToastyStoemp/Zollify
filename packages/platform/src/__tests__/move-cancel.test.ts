import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Transaction } from '@zollify/shared';

/**
 * Cancelling a move to a sync account always clears the server, against a
 * real server (server-core, in this process). Online, the server gives back
 * what it got at once and erasing a name is open again. Offline, the phone
 * writes down that a clean-up is owed, keeps trying - at start, when the
 * connection comes back, on a back-off timer - with the cancelled move's
 * kept sign-in, and erasing a name waits until the server has confirmed.
 */

const SERVER = 'https://zollify.test';
const nodeModule = (name: string): Promise<Record<string, (...a: never[]) => unknown>> => import(/* @vite-ignore */ name);
const env = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;
const PASSWORD = 'correct horse battery staple';
const CUSTOMER = 'Bea Example';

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
// The Android app without its plugins: secrets in localStorage, files "downloaded".
(globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true, isPluginAvailable: () => false, Plugins: {} };
(globalThis as { document?: unknown }).document = { createElement: () => ({ click: () => undefined }), visibilityState: 'visible' };
// Where the connection coming back is heard.
const win = new EventTarget();
(globalThis as { window?: unknown }).window = win;

interface Gateway {
  inject(opts: { method: string; url: string; headers?: Record<string, string>; payload?: unknown }): Promise<{ statusCode: number; rawPayload: Uint8Array; headers: Record<string, unknown>; json(): unknown }>;
  close(): Promise<void>;
  zollify: { db: { prepare(sql: string): { all(...a: unknown[]): unknown[]; get(...a: unknown[]): unknown; run(...a: unknown[]): unknown } } };
}
let app: Gateway;
let dataDir = '';
let removeDir: (dir: string) => void = () => undefined;
/** No connection: every request fails as a phone with no network does. */
let offline = false;
const deletes: string[] = [];

async function serverFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.origin !== SERVER) throw new TypeError(`fetch to ${url.origin} - only the move's server may be reached`);
  if (offline) throw new TypeError('Failed to fetch');
  if (init.method === 'DELETE') deletes.push(url.pathname);
  const headers = Object.fromEntries(new Headers(init.headers).entries());
  const res = await app.inject({ method: init.method ?? 'GET', url: url.pathname + url.search, headers, ...(init.body ? { payload: String(init.body) } : {}) });
  return new Response(res.statusCode === 204 ? null : new Uint8Array(res.rawPayload), { status: res.statusCode, headers: { 'content-type': String(res.headers['content-type'] ?? '') } });
}

async function restart() {
  vi.resetModules();
  const session = await import('../session');
  session.configureApiBase(`${SERVER}/api`);
  const phone = { session, move: await import('../move'), tools: await import('../local-tools') };
  phone.session.resumeLocalAccount();
  return phone;
}
type Phone = Awaited<ReturnType<typeof restart>>;

let n = 0;
function sale(title: string): Transaction {
  n++;
  return {
    id: `t-${String(n).padStart(4, '0')}`,
    eventId: 'e-fair',
    deviceId: 'phone',
    timestamp: 1_700_000_000_000 + n * 1000,
    method: 'cash',
    payments: [{ kind: 'cash', amount: 20 }],
    items: [{ pid: 'p1', vid: null, title, qty: 1, unitPrice: 20, lineTotal: 20 }],
    discounts: [],
    total: 20,
    currency: 'CHF',
    soldBy: { userId: 'local-owner', email: '' },
  } as unknown as Transaction;
}

let serverAccountId = '';
const serverOps = () => (app.zollify.db.prepare('SELECT opId FROM ops WHERE accountId = ?').all(serverAccountId) as unknown[]).length;
const serverImports = () => (app.zollify.db.prepare('SELECT id FROM sync_imports WHERE accountId = ?').all(serverAccountId) as unknown[]).length;

/** Signs in to the account (created the first time), makes the backup and sends the shop. */
async function startMove(phone: Phone, register: boolean) {
  const server = phone.move.moveServer('zollify.test') as { url: string; api: string };
  const answer = register
    ? await phone.move.registerForMove(server, { email: 'bea@move.test', password: PASSWORD, accountName: 'Bea prints' }, () => '')
    : await phone.move.signInForMove(server, { email: 'bea@move.test', password: PASSWORD, deviceId: 'ignored' });
  if (!answer.ok) throw new Error(answer.error);
  serverAccountId = answer.session.user.accountId;
  expect(await phone.move.chooseAccount(answer.session)).toEqual({ state: 'empty' });
  await phone.move.backupBeforeMove();
  await phone.move.uploadShop(answer.session);
  expect(serverOps()).toBeGreaterThan(0);
  expect(serverImports()).toBe(1);
  return answer.session;
}

beforeAll(async () => {
  const [fs, os, path] = await Promise.all([nodeModule('node:fs'), nodeModule('node:os'), nodeModule('node:path')]);
  const join = path.join as (...p: string[]) => string;
  dataDir = (fs.mkdtempSync as (p: string) => string)(join((os.tmpdir as () => string)(), 'zollify-move-cancel-'));
  removeDir = (dir) => (fs.rmSync as (p: string, o: object) => void)(dir, { recursive: true, force: true });
  env.REGISTRATION_OPEN = '1';
  env.REQUIRE_CAPTCHA = '0';
  env.OWNER_EMAIL = 'server-owner@move.test';
  env.OWNER_PASSWORD = PASSWORD;
  const serverCore = '@zollify/server-core';
  const { buildGateway } = (await import(/* @vite-ignore */ serverCore)) as { buildGateway(o: object): Promise<Gateway & { ready(): Promise<void> }> };
  const gateway = await buildGateway({ dataDir, moduleStoreDir: join(dataDir, 'modules'), jwtSecret: 'test-secret-value-long-enough-for-signing', serverModules: [], defaultModules: [], allowedOrigins: [], requireHttps: false, trustProxy: false, logLevel: 'silent' });
  await gateway.ready();
  app = gateway;
  vi.stubGlobal('fetch', serverFetch);

  // A phone-only shop with a few sales, one naming a customer.
  vi.resetModules();
  (await import('../session')).startLocalAccount('Bea prints');
  const phone = await restart();
  const core = (await import('../core/db')).openCoreDb(phone.session.getAccount()!.accountId);
  await core.events.put({ id: 'e-fair', name: 'Fair', venue: {}, currency: 'CHF', status: 'active', updatedAt: 1 } as never);
  await core.transactions.bulkPut([sale('Fox print'), sale(`Commission for ${CUSTOMER}`), sale('Fox print')]);
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
  removeDir(dataDir);
  for (const k of ['REGISTRATION_OPEN', 'REQUIRE_CAPTCHA', 'OWNER_EMAIL', 'OWNER_PASSWORD']) delete env[k];
  delete (globalThis as { window?: unknown }).window;
});

describe('cancelling a move to a sync account', () => {
  it('online: the server gives back what it got, the account is empty again, and erasing a name is open', async () => {
    const phone = await restart();
    const session = await startMove(phone, true);
    await expect(phone.tools.eraseCustomerName(CUSTOMER)).rejects.toThrow(/move to a sync account is under way/);

    expect(await phone.move.cancelMove(session)).toBe('cleared');
    expect(serverOps()).toBe(0);
    expect(serverImports()).toBe(0);
    expect(phone.move.readMoveState()).toBeNull();
    expect(phone.move.readCleanup()).toBeNull();
    expect([...store.keys()].filter((k) => k.startsWith('zollify.local.move'))).toEqual([]);
    expect((await phone.tools.eraseCustomerName(CUSTOMER)).lines).toBe(1);
  });

  it('offline: the clean-up is owed, erasing a name waits, and the phone tries again at start, on its timer and when the connection is back', async () => {
    let phone = await restart();
    await (await import('../core/db')).openCoreDb(phone.session.getAccount()!.accountId).transactions.put(sale(`Workshop for ${CUSTOMER}`));
    const session = await startMove(phone, false);
    offline = true;
    const before = Date.now();
    expect(await phone.move.cancelMove(session)).toBe('owed');
    // The move is forgotten; what is owed is written down, with the sign-in kept under its own key.
    expect(phone.move.readMoveState()).toBeNull();
    const owed = phone.move.readCleanup()!;
    expect(owed).toMatchObject({ heldCopy: true, attempts: 1, problem: null, server: { url: SERVER } });
    expect(owed.nextAt).toBeGreaterThanOrEqual(before + 30_000);
    expect(store.get('zollify.local.move.cleanup.refresh')).toMatch(/^[0-9a-f]{64}$/);
    expect(store.has('zollify.local.move.refresh')).toBe(false);
    expect(serverOps()).toBeGreaterThan(0);
    // Erasing a name waits; so does erasing the phone, and a new move.
    await expect(phone.tools.eraseCustomerName(CUSTOMER)).rejects.toThrow(/not yet confirmed/);
    await expect(phone.tools.wipeLocalAccount()).rejects.toThrow(/still holds a copy/);

    // Killed and started again, still offline: the try at start misses, and the next waits longer.
    phone = await restart();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      store.set('zollify.local.move.cleanup', JSON.stringify({ ...phone.move.readCleanup()!, nextAt: Date.now() }));
      phone.move.keepCleaningUp();
      await vi.advanceTimersByTimeAsync(10);
      await vi.waitFor(() => expect(phone.move.readCleanup()?.attempts).toBe(2));
      const second = phone.move.readCleanup()!;
      expect(second.nextAt - second.lastTriedAt!).toBe(phone.move.cleanupBackoff(2));
      expect(phone.move.cleanupBackoff(2)).toBe(60_000);
      expect(phone.move.cleanupBackoff(30)).toBe(60 * 60_000);
      // Its timer: a minute on, still offline, a third miss.
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(phone.move.readCleanup()?.attempts).toBe(3));
      await expect(phone.tools.eraseCustomerName(CUSTOMER)).rejects.toThrow(/not yet confirmed/);
    } finally {
      vi.useRealTimers();
    }

    // The connection comes back: tried at once, and the server confirms.
    offline = false;
    deletes.length = 0;
    win.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(phone.move.readCleanup()).toBeNull());
    // (The app before the restart still listens here too: its second DELETE finds nothing, which is done as well.)
    expect(deletes.length).toBeGreaterThan(0);
    expect(serverOps()).toBe(0);
    expect(serverImports()).toBe(0);
    expect(store.has('zollify.local.move.cleanup.refresh')).toBe(false);
    expect((await phone.tools.eraseCustomerName(CUSTOMER)).lines).toBe(1);
  });

  it('a kept sign-in that ran out stops the tries until the password is typed again', async () => {
    let phone = await restart();
    const session = await startMove(phone, false);
    offline = true;
    expect(await phone.move.cancelMove(session)).toBe('owed');
    offline = false;
    // The server forgot the sign-in meanwhile (signed out everywhere, say).
    app.zollify.db.prepare('DELETE FROM refresh_tokens').run();
    phone = await restart();
    expect(await phone.move.tryCleanup()).toBe('signin');
    expect(phone.move.readCleanup()).toMatchObject({ problem: 'signin' });
    await expect(phone.tools.eraseCustomerName('Fox')).rejects.toThrow(/not yet confirmed/);
    expect(await phone.move.cleanupWithPassword({ password: PASSWORD })).toBe('cleared');
    expect(serverOps()).toBe(0);
    expect(phone.move.readCleanup()).toBeNull();
  });

  it('given up after the warning: the phone stops trying, erasing a name is open, and the copy stays locked on that server', async () => {
    let phone = await restart();
    const session = await startMove(phone, false);
    offline = true;
    expect(await phone.move.cancelMove(session)).toBe('owed');
    phone = await restart();
    await phone.move.abandonCleanup();
    expect(phone.move.readCleanup()).toBeNull();
    expect([...store.keys()].filter((k) => k.startsWith('zollify.local.move'))).toEqual([]);
    expect((await phone.tools.eraseCustomerName('Fox')).lines).toBeGreaterThan(0);
    offline = false;
    expect(serverImports()).toBe(1);
    expect(serverOps()).toBeGreaterThan(0);
  });
});
