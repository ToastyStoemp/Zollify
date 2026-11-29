import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Transaction } from '@zollify/shared';

/**
 * A phone-only shop moving to a sync account, end to end against a real
 * server (server-core, in this process): the shop sells, the upload is cut
 * off half way, the app is killed and started again, the upload resumes
 * without sending anything twice, the counts agree, the move is committed
 * and the phone switches - and a second device signing in to the account
 * pulls exactly what the phone has. A name erased on the phone is in nothing
 * that was sent.
 */

const SERVER = 'https://zollify.test';

// This one test runs the real server (server-core) in this process, which needs Node; the platform's own types stay browser-only.
const nodeModule = (name: string): Promise<Record<string, (...a: never[]) => unknown>> => import(/* @vite-ignore */ name);
const env = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;
const PASSWORD = 'correct horse battery staple';
const ERASED = 'Anna Example';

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
// The Android app (refresh tokens in the body), without its plugins: secrets in localStorage, files "downloaded".
(globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true, isPluginAvailable: () => false, Plugins: {} };
(globalThis as { document?: unknown }).document = { createElement: () => ({ click: () => undefined }), visibilityState: 'visible' };

interface Gateway {
  inject(opts: { method: string; url: string; headers?: Record<string, string>; payload?: unknown }): Promise<{ statusCode: number; rawPayload: Uint8Array; headers: Record<string, unknown>; json(): unknown }>;
  close(): Promise<void>;
  zollify: { db: { prepare(sql: string): { all(...a: unknown[]): unknown[]; get(...a: unknown[]): unknown; run(...a: unknown[]): unknown } } };
}
let app: Gateway;
let dataDir = '';
let removeDir: (dir: string) => void = () => undefined;
/** Cuts the connection on the next chunk of the move. */
let dropNextChunk = false;
const chunksSent: string[][] = [];

async function serverFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (url.origin !== SERVER) throw new TypeError(`fetch to ${url.origin} - only the move's server may be reached`);
  if (url.pathname === '/api/sync/import' && init.method === 'POST') {
    if (dropNextChunk) {
      dropNextChunk = false;
      throw new TypeError('Failed to fetch');
    }
    chunksSent.push((JSON.parse(String(init.body)) as { ops: { opId: string }[] }).ops.map((o) => o.opId));
  }
  const headers = Object.fromEntries(new Headers(init.headers).entries());
  const res = await app.inject({ method: init.method ?? 'GET', url: url.pathname + url.search, headers, ...(init.body ? { payload: String(init.body) } : {}) });
  return new Response(res.statusCode === 204 ? null : new Uint8Array(res.rawPayload), { status: res.statusCode, headers: { 'content-type': String(res.headers['content-type'] ?? '') } });
}

async function restart() {
  vi.resetModules();
  const session = await import('../session');
  session.configureApiBase(`${SERVER}/api`);
  return {
    session,
    mode: await import('../local-mode'),
    db: await import('../core/db'),
    move: await import('../move'),
  };
}

const ev = { id: 'e-fair', name: 'Summer fair', venue: {}, currency: 'CHF', status: 'active', updatedAt: 10 };
let n = 0;
function sale(total: number, title = 'Fox print'): Transaction {
  n++;
  return {
    id: `t-${String(n).padStart(4, '0')}`,
    eventId: ev.id,
    deviceId: 'phone',
    timestamp: 1_700_000_000_000 + n * 1000,
    method: 'cash',
    payments: [{ kind: 'cash', amount: total }],
    items: [{ pid: 'p1', vid: null, title, qty: 1, unitPrice: total, lineTotal: total }],
    discounts: [],
    total,
    currency: 'CHF',
    soldBy: { userId: 'local-owner', email: '' },
  } as unknown as Transaction;
}

let localAccountId = '';
let phoneSales = 0;

beforeAll(async () => {
  const [fs, os, path] = await Promise.all([nodeModule('node:fs'), nodeModule('node:os'), nodeModule('node:path')]);
  const join = path.join as (...p: string[]) => string;
  dataDir = (fs.mkdtempSync as (p: string) => string)(join((os.tmpdir as () => string)(), 'zollify-move-'));
  removeDir = (dir) => (fs.rmSync as (p: string, o: object) => void)(dir, { recursive: true, force: true });
  env.REGISTRATION_OPEN = '1';
  env.REQUIRE_CAPTCHA = '0';
  env.OWNER_EMAIL = 'server-owner@move.test';
  env.OWNER_PASSWORD = PASSWORD;
  const serverCore = '@zollify/server-core';
  const { buildGateway } = (await import(/* @vite-ignore */ serverCore)) as { buildGateway(o: object): Promise<Gateway & { ready(): Promise<void> }> };
  const gateway = await buildGateway({
    dataDir,
    moduleStoreDir: join(dataDir, 'modules'),
    jwtSecret: 'test-secret-value-long-enough-for-signing',
    serverModules: [],
    defaultModules: [],
    allowedOrigins: [],
    requireHttps: false,
    trustProxy: false,
    logLevel: 'silent',
  });
  await gateway.ready();
  app = gateway;
  vi.stubGlobal('fetch', serverFetch);

  // A phone-only shop with a product, an event, stock and 620 sales (two chunks): one taken back, one naming a customer.
  (await restart()).session.startLocalAccount('Fox prints');
  const phone = await restart();
  phone.session.resumeLocalAccount();
  localAccountId = phone.session.getAccount()!.accountId;
  const core = phone.db.openCoreDb(localAccountId);
  await core.products.bulkPut([
    { id: 'p1', title: 'Fox print', price: 20, forSale: true, updatedAt: 5 },
    { id: 'p2', title: 'Old card', price: 3, forSale: true, updatedAt: 6, deletedAt: 6 },
  ] as never);
  await core.events.put(ev as never);
  await core.eventStock.put({ eventId: ev.id, productId: 'p1', variantId: '', broughtQty: 40, updatedAt: 11 } as never);
  await core.inventory.put({ productId: 'p1', variantId: '', onHand: 60, updatedAt: 12 } as never);
  await core.settings.put({ key: 'storage.places', value: ['Box A'], updatedAt: 13 });
  const sales = Array.from({ length: 620 }, (_, i) => sale(i % 7 === 0 ? 12.5 : 20));
  sales[3] = { ...sales[3]!, items: [{ ...sales[3]!.items[0]!, title: `Workshop for ${ERASED}` }] };
  sales[5] = { ...sales[5]!, revertedAt: 1_700_000_900_000, revertedBy: 'local-op' };
  await core.transactions.bulkPut(sales);
  phoneSales = sales.length;
  const { eraseNameFromSales } = await import('../core/local-erasures');
  expect((await eraseNameFromSales(core, ERASED)).lines).toBe(1);
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await app.close();
  removeDir(dataDir);
  for (const k of ['REGISTRATION_OPEN', 'REQUIRE_CAPTCHA', 'OWNER_EMAIL', 'OWNER_PASSWORD']) delete env[k];
});

const serverOps = (accountId: string) =>
  app.zollify.db.prepare('SELECT opId, deviceId, type, payload FROM ops WHERE accountId = ? ORDER BY seq').all(accountId) as { opId: string; deviceId: string; type: string; payload: string }[];

describe('moving a phone-only shop to a sync account', () => {
  let serverAccountId = '';

  it('signs in on the side: the app stays a phone-only shop with no session', async () => {
    const phone = await restart();
    phone.session.resumeLocalAccount();
    const server = phone.move.moveServer('zollify.test');
    expect(server).toEqual({ url: SERVER, api: `${SERVER}/api` });
    // Plain http to an address on the internet is refused before anything is sent.
    expect(phone.move.moveServer('http://zollify.test')).toMatchObject({ error: expect.stringMatching(/encrypted/) });
    const answer = await phone.move.registerForMove(server as never, { email: 'fox@move.test', password: PASSWORD, accountName: 'Fox prints' }, () => '');
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    serverAccountId = answer.session.user.accountId;
    expect(phone.mode.isLocalMode()).toBe(true);
    expect(phone.session.getAccessToken()).toBeNull();
    expect(store.get('zollify.refreshToken')).toBeUndefined();
    expect(store.get('zollify.local.move.refresh')).toMatch(/^[0-9a-f]{64}$/);
    expect(await phone.move.chooseAccount(answer.session)).toEqual({ state: 'empty' });
    await phone.move.backupBeforeMove();
    expect(phone.move.readMoveState()).toMatchObject({ backup: { how: 'saved' }, importId: null });
  });

  it('is cut off half way, the app is killed, and the upload resumes with nothing sent twice', async () => {
    let phone = await restart();
    phone.session.resumeLocalAccount();
    const session = await phone.move.resumeMoveSession(phone.move.readMoveState()!);
    expect(session).not.toBeNull();
    // First chunk goes, the second is cut off.
    let calls = 0;
    const progress = vi.fn(() => {
      // Told once before the first chunk and once after it: then the connection drops.
      if (++calls === 3) dropNextChunk = true;
    });
    await expect(phone.move.uploadShop(session!, progress)).rejects.toThrow(/connection dropped/);
    const afterDrop = serverOps(serverAccountId).length;
    expect(afterDrop).toBeGreaterThan(0);
    expect(afterDrop).toBeLessThan(phoneSales);
    const core = phone.db.openCoreDb(localAccountId);
    const unsent = await core.importOps.where('sent').equals(0).count();
    expect(unsent).toBeGreaterThan(0);

    // A sale while the upload waits: selling goes on.
    await core.transactions.put(sale(99));

    // Killed and started again: the move comes back from what the phone kept.
    phone = await restart();
    phone.session.resumeLocalAccount();
    const again = await phone.move.resumeMoveSession(phone.move.readMoveState()!);
    const state = await phone.move.uploadShop(again!);
    expect(state.importId).toBeTruthy();
    expect(await phone.db.openCoreDb(localAccountId).importOps.where('sent').equals(0).count()).toBe(0);

    // Every op once; the upload resumed at the first chunk not sent.
    const ops = serverOps(serverAccountId);
    expect(new Set(ops.map((o) => o.opId)).size).toBe(ops.length);
    const sent = chunksSent.flat();
    expect(new Set(sent).size).toBe(sent.length);
    const sales = ops.filter((o) => o.type === 'tx.create');
    expect(sales).toHaveLength(phoneSales);
    expect(new Set(sales.map((o) => JSON.parse(o.payload).id)).size).toBe(phoneSales);
    expect(ops.every((o) => o.deviceId === ops[0]!.deviceId)).toBe(true);
  });

  it('sent nothing that names the customer erased on the phone, nor anything of its own bookkeeping', async () => {
    const everything = serverOps(serverAccountId).map((o) => o.payload).join('\n');
    expect(everything).not.toContain(ERASED);
    expect(everything).toContain('(name erased)');
    expect(everything).not.toContain('core.localErasures');
    expect(everything).not.toContain('core.deviceId');
    expect(everything).not.toContain('local-owner');
  });

  it('refuses to erase a name on the phone while the server holds a copy of the move', async () => {
    const phone = await restart();
    phone.session.resumeLocalAccount();
    const tools = await import('../local-tools');
    await expect(tools.eraseCustomerName('Fox')).rejects.toThrow(/move to a sync account is under way/);
  });

  it('stops when the server does not hold the same, and the phone stays a phone-only shop', async () => {
    // A sale on the server the phone never made.
    app.zollify.db.prepare("INSERT INTO ops (accountId, seq, opId, deviceId, ts, type, payload, receivedAt) VALUES (?, 100000, 'op-stray-sale-000001', 'x', 1, 'tx.create', ?, 1)").run(serverAccountId, JSON.stringify({ ...sale(1), id: 'stray' }));
    const phone = await restart();
    phone.session.resumeLocalAccount();
    const session = await phone.move.resumeMoveSession(phone.move.readMoveState()!);
    const err = await phone.move.finishMove(session!).then(() => null, (e: unknown) => e as { message: string; differences: string[] });
    expect(err?.message).toMatch(/does not hold the same as this phone/);
    expect(err?.differences).toContain(`sales: ${phoneSales + 1} on this phone, ${phoneSales + 2} on the server`);
    expect(store.has(`zollify.db-alias.${serverAccountId}`)).toBe(false);
    expect(phone.mode.isLocalMode()).toBe(true);
    expect(store.has('zollify.local-account')).toBe(true);
    app.zollify.db.prepare("DELETE FROM ops WHERE opId = 'op-stray-sale-000001'").run();
  });

  it('finishes: the sale made meanwhile goes up, the counts agree, and the phone switches', async () => {
    const phone = await restart();
    phone.session.resumeLocalAccount();
    const session = await phone.move.resumeMoveSession(phone.move.readMoveState()!);
    const steps: string[] = [];
    await phone.move.finishMove(session!, { onProgress: (p) => void (steps.includes(p.step) || steps.push(p.step)) });
    expect(steps).toEqual(['catch-up', 'verify', 'details', 'commit', 'switch']);
    expect(serverOps(serverAccountId).filter((o) => o.type === 'tx.create')).toHaveLength(phoneSales + 1);
    // The switch: the alias, no phone-only record, the session kept like any sign-in's.
    expect(store.get(`zollify.db-alias.${serverAccountId}`)).toBe(localAccountId);
    expect(store.has('zollify.local-account')).toBe(false);
    expect(store.get('zollify.serverUrl')).toBe(SERVER);
    expect(store.get('zollify.refreshToken')).toMatch(/^[0-9a-f]{64}$/);
    expect([...store.keys()].filter((k) => k.startsWith('zollify.local.'))).toEqual([]);
    const status = (await app.inject({ method: 'GET', url: '/api/sync/import/status', headers: { authorization: `Bearer ${(await session!.loginResult()).accessToken}` } })).json();
    expect(status).toEqual({ state: 'has-data' });
  });

  it('starts as the server account on the same data, and a second device pulls the same shop', async () => {
    const phone = await restart();
    expect(phone.mode.isLocalMode()).toBe(false);
    expect(await phone.session.refreshAccessToken()).toBe(true);
    const me = phone.session.getAccount()!;
    expect(me.accountId).toBe(serverAccountId);
    expect(phone.db.dbAccountId(serverAccountId)).toBe(localAccountId);
    const mine = await phone.db.openCoreDb(serverAccountId).transactions.toArray();
    expect(mine).toHaveLength(phoneSales + 1);
    // Every sale now names the server's owner, here as on the server.
    expect(mine.every((t) => t.soldBy?.userId === me.userId)).toBe(true);
    const sync = await import('../core/sync');
    expect((await sync.syncNow()).ok).toBe(true);

    // A tablet: another device, signed in to the same account.
    store.clear();
    const tablet = await restart();
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'x-zollify-client': 'native' }, payload: { email: 'fox@move.test', password: PASSWORD, deviceId: 'tablet-1' } });
    tablet.session.applyLogin(login.json() as never);
    expect(tablet.db.dbAccountId(serverAccountId)).toBe(serverAccountId);
    const tsync = await import('../core/sync');
    expect((await tsync.syncNow()).ok).toBe(true);
    const tcore = tablet.db.openCoreDb(serverAccountId);
    const theirs = await tcore.transactions.toArray();
    const byId = (list: Transaction[]) => Object.fromEntries(list.map((t) => [t.id, { total: t.total, reverted: !!t.revertedAt, seller: t.soldBy?.userId, titles: t.items.map((i) => i.title) }]));
    expect(byId(theirs)).toEqual(byId(mine));
    expect(JSON.stringify(theirs)).not.toContain(ERASED);
    const pcore = (await restart()).db.openCoreDb(localAccountId);
    expect((await tcore.products.toArray()).map((p) => [p.id, !!p.deletedAt]).sort()).toEqual((await pcore.products.toArray()).map((p) => [p.id, !!p.deletedAt]).sort());
    expect(await tcore.eventStock.toArray()).toEqual(await pcore.eventStock.toArray());
    expect(await tcore.inventory.toArray()).toEqual(await pcore.inventory.toArray());
    expect((await tcore.settings.get('storage.places'))?.value).toEqual(['Box A']);
  });
});
