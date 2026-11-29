import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSecureStore, installCapacitor, installLocalStorage, storage, uninstallCapacitor } from './helpers/fake-device';

/**
 * An account leaving the device: credentials always go, the data goes once
 * nothing waits to be sent - and unsynced sales are never deleted, not by a
 * button and not by the server removing the device.
 */

installLocalStorage();

const user = { id: 'u1', accountId: 'a1', accountName: 'Booth', email: 'owner@example.test', role: 'owner', allowedEventIds: null, profile: undefined };
const login = { accessToken: 'not-a-jwt', refreshToken: 'refresh-0000000000', user } as never;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

async function fresh() {
  vi.resetModules();
  const session = await import('../session');
  session.configureApiBase('https://zollify.example/api');
  const wipe = await import('../device-wipe');
  const db = await import('../core/db');
  const secure = await import('../secure-store');
  return { session, wipe, db, secure };
}

async function deleteAllDbs(): Promise<void> {
  for (const name of await Dexie.getDatabaseNames()) await Dexie.delete(name);
}

/** A signed-in till with a catalogue, a module database, till grants and (optionally) unsynced sales. */
async function signedInTill(unsynced: number) {
  const env = await fresh();
  await env.secure.secretsReady();
  env.session.applyLogin(login);
  const core = env.db.openCoreDb('a1');
  await core.products.put({ id: 'p1', title: 'Print', updatedAt: 1 } as never);
  await core.ops.add({ opId: 'synced-op', deviceId: 'd', ts: 1, type: 'sale', payload: {}, synced: 1 } as never);
  for (let i = 0; i < unsynced; i++) await core.ops.add({ opId: `op-${i}`, deviceId: 'd', ts: 2, type: 'sale', payload: { total: 10 }, synced: 0 } as never);
  const mod = new Dexie('zollify_a1_loyalty');
  mod.version(1).stores({ members: 'id' });
  await mod.table('members').put({ id: 'm1', email: 'customer@example.test' });
  mod.close();
  // Another account on the same device must not be touched.
  const other = env.db.openCoreDb('a2');
  await other.products.put({ id: 'q1', title: 'Other', updatedAt: 1 } as never);
  env.secure.setSecret('zollify.till.grants.a1', '{"u2":"grant"}');
  env.secure.setSecret('zollify.till.offline.a1', '{"u2":{"salt":"s","hash":"h"}}');
  env.secure.setSecret('zollify.till.grants.a2', '{"u9":"grant"}');
  storage.set('zollify.manifest.a1', '{"modules":[]}');
  storage.set('zollify.till.settings.a1', '{"enabled":true}');
  storage.set('zollify.deviceTrust', 'trust');
  storage.set('zollify.serverUrl', 'https://zollify.example');
  await env.secure.flushSecrets();
  return env;
}

beforeEach(async () => {
  storage.clear();
  uninstallCapacitor();
  vi.unstubAllGlobals();
  await deleteAllDbs();
});

describe('explicit sign-out', () => {
  it('with everything synced: removes the account\'s databases, keys and secrets, and nothing of the other account', async () => {
    const native = fakeSecureStore();
    installCapacitor({ SecureStore: native });
    const { wipe, secure } = await signedInTill(0);
    expect(await wipe.wipeAccountFromDevice('a1', 'Booth')).toEqual({ wiped: true });
    const names = await Dexie.getDatabaseNames();
    expect(names.filter((n) => n.startsWith('zollify_a1_'))).toEqual([]);
    expect(names).toContain('zollify_a2_core');
    expect(storage.has('zollify.manifest.a1')).toBe(false);
    expect(storage.has('zollify.till.settings.a1')).toBe(false);
    expect(storage.has('zollify.deviceTrust')).toBe(false);
    expect(secure.getSecret('zollify.till.grants.a1')).toBeNull();
    expect(secure.getSecret('zollify.refreshToken')).toBeNull();
    expect(native.data.get('zollify.till.grants.a2')).toBe('{"u9":"grant"}');
    expect(storage.get('zollify.serverUrl')).toBe('https://zollify.example');
  });

  it('with unsynced sales: keeps every database, drops the credentials, and remembers how many wait', async () => {
    const { wipe, secure, db } = await signedInTill(3);
    expect(await wipe.wipeAccountFromDevice('a1', 'Booth')).toEqual({ wiped: false, kept: 3 });
    expect(await db.openCoreDb('a1').ops.where('synced').equals(0).count()).toBe(3);
    expect((await Dexie.getDatabaseNames())).toContain('zollify_a1_loyalty');
    expect(secure.getSecret('zollify.till.grants.a1')).toBeNull();
    expect(secure.getSecret('zollify.refreshToken')).toBeNull();
    expect(wipe.keptUnsynced()).toMatchObject([{ accountId: 'a1', count: 3 }]);
    expect(wipe.keptMessage(wipe.keptUnsynced()[0]!)).toContain('3 changes');
  });

  it('the last account to leave takes the shared caches and every secret with it', async () => {
    const native = fakeSecureStore();
    const clearShared = vi.fn(async () => undefined);
    installCapacitor({ SecureStore: native, FileShare: { clearShared } });
    const { wipe, db } = await signedInTill(0);
    await (await import('../module-cache')).putCached({ moduleId: 'pos', version: '1', code: 'x', integrity: await (await import('../module-cache')).sha256Hex('x') });
    db.closeCoreDb('a2');
    await Dexie.delete('zollify_a2_core');
    await wipe.wipeAccountFromDevice('a1');
    expect(await Dexie.getDatabaseNames()).toEqual([]);
    expect(native.data.size).toBe(0);
    expect(clearShared).toHaveBeenCalled();
  });

  it('asks to sync first when changes wait, and says plainly what signing out removes when none do', async () => {
    const { wipe } = await fresh();
    const waiting = wipe.signOutQuestion(2, true);
    expect(waiting.cancel).toBe('Sync first');
    expect(waiting.message).toContain('you are offline');
    expect(waiting.message).toContain('Nothing is deleted');
    expect(wipe.signOutQuestion(0, false).message).toContain("removes this account's data from this device");
  });
});

describe('the server removing the device', () => {
  it('with nothing unsynced: credentials and data go, then the app reloads to sign-in', async () => {
    const { session, wipe } = await signedInTill(0);
    const reload = vi.fn();
    wipe.installDeviceWipe({ reload });
    vi.stubGlobal('fetch', vi.fn(async () => json(401, { error: 'This device was removed from the account - sign in again.' })));
    await expect(session.authFetch('/catalog')).rejects.toMatchObject({ status: 401 });
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());
    expect(session.getDeviceAccount()).toBeNull();
    expect((await Dexie.getDatabaseNames()).filter((n) => n.startsWith('zollify_a1_'))).toEqual([]);
  });

  it('with unsynced sales: credentials go at once, the sales stay, and signing in again finds them', async () => {
    const { session, wipe, secure } = await signedInTill(2);
    const reload = vi.fn();
    wipe.installDeviceWipe({ reload });
    vi.stubGlobal('fetch', vi.fn(async () => json(401, { error: 'Invalid refresh token', removed: 'device' })));
    expect(await session.refreshAccessToken()).toBe(false);
    await vi.waitFor(() => expect(reload).toHaveBeenCalled());
    expect(secure.getSecret('zollify.till.grants.a1')).toBeNull();
    expect(secure.getSecret('zollify.refreshToken')).toBeNull();
    expect(session.resumeOffline()).toBe(false); // locked behind sign-in
    expect(wipe.keptUnsynced()[0]).toMatchObject({ accountId: 'a1', count: 2 });

    // A new authorised sign-in to the same account: the same database, the same outbox.
    session.applyLogin(login);
    const { openCoreDb } = await import('../core/db');
    expect(await openCoreDb('a1').ops.where('synced').equals(0).count()).toBe(2);
    expect(wipe.keptUnsynced()).toEqual([]);
  });

  it('a session that merely ran out keeps both the data and the till grants', async () => {
    const { session, wipe, secure } = await signedInTill(0);
    const reload = vi.fn();
    wipe.installDeviceWipe({ reload });
    vi.stubGlobal('fetch', vi.fn(async () => json(401, { error: 'Invalid refresh token' })));
    expect(await session.refreshAccessToken()).toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    expect(reload).not.toHaveBeenCalled();
    expect(await Dexie.getDatabaseNames()).toContain('zollify_a1_core');
    expect(secure.getSecret('zollify.till.grants.a1')).toBe('{"u2":"grant"}');
  });

  it('a quick expense waiting in a module outbox keeps the data, locked, like an unsent sale', async () => {
    const { wipe } = await signedInTill(0);
    const tax = new Dexie('zollify_a1_tax');
    tax.version(2).stores({ work: 'key', outbox: 'id, createdAt' });
    await tax.table('outbox').put({ id: 'quick-1', createdAt: 1, createdBy: 'u1', body: { amount: 7.5 }, receipt: { name: 'r.pdf', bytes: new Uint8Array([37, 80, 68, 70]) } });
    tax.close();
    expect(await wipe.unsyncedCount('a1')).toBe(1);
    expect(await wipe.wipeAccountFromDevice('a1', 'Booth')).toEqual({ wiped: false, kept: 1 });
    expect(await Dexie.getDatabaseNames()).toContain('zollify_a1_tax');
  });

  it('once the quick expenses are sent, signing out clears the queue with the rest - receipts and the cash-up copy too', async () => {
    const { wipe } = await signedInTill(0);
    const tax = new Dexie('zollify_a1_tax');
    tax.version(2).stores({ work: 'key', outbox: 'id, createdAt' });
    await tax.table('outbox').put({ id: 'quick-1', createdAt: 1, createdBy: 'u1', body: { amount: 7.5 }, receipt: null });
    // Sent: the queue empties itself; the cash-up's copy keeps the sent one for a while.
    await tax.table('outbox').delete('quick-1');
    tax.close();
    storage.set('zollify.cashup.waiting.a1', '[{"id":"quick-1","eventId":"ev","amount":7.5,"currency":"EUR","createdBy":"u1","vendor":"","category":"food","sentAt":1}]');
    expect(await wipe.unsyncedCount('a1')).toBe(0);
    expect(await wipe.wipeAccountFromDevice('a1', 'Booth')).toEqual({ wiped: true });
    expect((await Dexie.getDatabaseNames()).filter((n) => n.startsWith('zollify_a1_'))).toEqual([]);
    expect(storage.has('zollify.cashup.waiting.a1')).toBe(false);
  });

  it('cannot count the outbox: treated as unsynced, nothing deleted', async () => {
    const { wipe } = await signedInTill(0);
    const moduleDb = await import('../module-db');
    vi.spyOn(moduleDb, 'listZollifyDbs').mockRejectedValueOnce(new Error('IndexedDB is broken'));
    expect(await wipe.unsyncedCount('a1')).toBeNull();
  });
});

describe('a shared till', () => {
  it('taking one colleague off the device drops their grant only - the device and its data stay', async () => {
    const { session } = await signedInTill(1);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (String(url).includes('/device-users?') ? json(200, { people: [] }) : json(200, { hasPin: false }))));
    const { removeTillPerson } = await import('../till-lock');
    const secure = await import('../secure-store');
    await removeTillPerson('u2');
    expect(JSON.parse(secure.getSecret('zollify.till.grants.a1') ?? '{}')).toEqual({});
    expect(session.getDeviceAccount()?.accountId).toBe('a1');
    expect(await Dexie.getDatabaseNames()).toContain('zollify_a1_core');
    expect(await Dexie.getDatabaseNames()).toContain('zollify_a1_loyalty');
  });
});
