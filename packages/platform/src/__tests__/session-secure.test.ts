import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSecureStore, installCapacitor, installLocalStorage, storage, uninstallCapacitor } from './helpers/fake-device';

/**
 * The Android session with its refresh token in the secure store: it still
 * starts unattended, a Keystore that misbehaves never signs the till out,
 * and a lost key means the sign-in screen - with every unsynced sale still
 * on the device, back in view once the same account signs in again.
 */

installLocalStorage();

const user = { id: 'u1', accountId: 'a1', accountName: 'Booth', email: 'owner@example.test', role: 'owner', allowedEventIds: null, profile: undefined };
const answer = (refreshToken: string) => ({ accessToken: 'not-a-jwt', refreshToken, user });

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** A fresh app start: new module state, same device. */
async function start() {
  vi.resetModules();
  const session = await import('../session');
  session.configureApiBase('https://zollify.example/api');
  return session;
}

beforeEach(() => {
  storage.clear();
  uninstallCapacitor();
  vi.unstubAllGlobals();
});

describe('refresh token in the secure store', () => {
  it('a signed-in device from before the update renews its session from the migrated token, and the rotated one is saved first', async () => {
    storage.set('zollify.refreshToken', 'old-token-0000000');
    const native = fakeSecureStore();
    installCapacitor({ SecureStore: native });
    const fetch = vi.fn(async () => json(200, answer('new-token-1111111')));
    vi.stubGlobal('fetch', fetch);
    const s = await start();
    expect(await s.refreshAccessToken()).toBe(true);
    // What was sent was the migrated token.
    expect(JSON.parse(String((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ refreshToken: 'old-token-0000000' });
    // By the time refresh reports success the rotated token is in the plugin, not in localStorage.
    expect(native.data.get('zollify.refreshToken')).toBe('new-token-1111111');
    expect(storage.has('zollify.refreshToken')).toBe(false);
  });

  it('a Keystore that fails at start keeps the device signed in on the old storage', async () => {
    storage.set('zollify.refreshToken', 'old-token-0000000');
    const native = fakeSecureStore();
    native.fail.getAll = new Error('KeyStoreException');
    installCapacitor({ SecureStore: native });
    vi.stubGlobal('fetch', vi.fn(async () => json(200, answer('new-token-1111111'))));
    const s = await start();
    expect(await s.refreshAccessToken()).toBe(true);
    expect(s.getAccount()?.accountId).toBe('a1');
    expect(storage.get('zollify.refreshToken')).toBe('new-token-1111111');
  });

  it('a degraded store with nothing in localStorage does not ask the server, so it is not signed out', async () => {
    const native = fakeSecureStore({ 'zollify.refreshToken': 'in-the-keystore-000' });
    native.fail.getAll = new Error('KeyStoreException');
    installCapacitor({ SecureStore: native });
    const fetch = vi.fn(async () => json(400, { error: 'Invalid request' }));
    vi.stubGlobal('fetch', fetch);
    const first = await start();
    first.applyLogin(answer('in-the-keystore-000') as never); // leaves the remembered sign-in
    storage.delete('zollify.refreshToken');
    const s = await start();
    expect(await s.refreshAccessToken()).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    // The remembered sign-in is still there: the till opens offline as before.
    expect(s.resumeOffline()).toBe(true);
  });

  it('a key that was lost means the sign-in screen, and signing in again reattaches the same outbox', async () => {
    const native = fakeSecureStore();
    installCapacitor({ SecureStore: native });
    let s = await start();
    await (await import('../secure-store')).secretsReady();
    s.applyLogin(answer('token-a-000000000') as never);
    const { openCoreDb } = await import('../core/db');
    await openCoreDb('a1').ops.add({ opId: 'op-1', deviceId: 'd', ts: 1, type: 'sale', payload: {}, synced: 0 } as never);

    // The Keystore key is gone: the ciphertext no longer decrypts.
    native.data.clear();
    native.unreadable = 1;
    vi.stubGlobal('fetch', vi.fn(async () => json(400, { error: 'Invalid request' })));
    s = await start();
    expect(await s.refreshAccessToken()).toBe(false);
    expect(s.getAccount()).toBeNull(); // refused: the sign-in screen

    vi.stubGlobal('fetch', vi.fn(async () => json(200, answer('token-b-000000000'))));
    s.applyLogin(answer('token-b-000000000') as never);
    const db = (await import('../core/db')).openCoreDb(s.getAccount()!.accountId);
    expect(await db.ops.where('synced').equals(0).count()).toBe(1);
  });
});

describe('an APK from before 6.0 running this web layer', () => {
  it('keeps the refresh token in localStorage and behaves exactly as before', async () => {
    installCapacitor({ FileShare: {}, Updater: {} });
    storage.set('zollify.refreshToken', 'old-token-0000000');
    const fetch = vi.fn(async () => json(200, answer('new-token-1111111')));
    vi.stubGlobal('fetch', fetch);
    const s = await start();
    expect(await s.refreshAccessToken()).toBe(true);
    expect(storage.get('zollify.refreshToken')).toBe('new-token-1111111');
  });
});

describe('the server ending the session', () => {
  it('a plain refusal is "refused"; the device-removal wording is "removed"', async () => {
    const s = await start();
    expect(s.isRemovalAnswer(401, { error: 'Invalid refresh token' })).toBe(false);
    expect(s.isRemovalAnswer(401, { error: 'This device was removed from the account - sign in again.' })).toBe(true);
    expect(s.isRemovalAnswer(401, { error: 'Invalid refresh token', removed: 'device' })).toBe(true);
    expect(s.isRemovalAnswer(500, { removed: 'device' })).toBe(false);
  });

  it('tells listeners which account ended and why, and forgets the dead token', async () => {
    installCapacitor({});
    storage.set('zollify.refreshToken', 'dead-token-000000');
    const s = await start();
    s.applyLogin(answer('dead-token-000000') as never);
    const ended = vi.fn();
    s.onSessionEnded(ended);
    vi.stubGlobal('fetch', vi.fn(async () => json(401, { error: 'Invalid refresh token', removed: 'device' })));
    expect(await s.refreshAccessToken()).toBe(false);
    expect(ended).toHaveBeenCalledWith('removed', 'a1');
    expect(storage.has('zollify.refreshToken')).toBe(false);
  });
});
