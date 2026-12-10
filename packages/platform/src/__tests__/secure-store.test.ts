import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeSecureStore, installCapacitor, installLocalStorage, storage, uninstallCapacitor } from './helpers/fake-device';

/**
 * Secrets move from localStorage into the Keystore-backed SecureStore plugin
 * - and every way that can go wrong leaves the seller signed in, with the
 * secret where it was.
 */

installLocalStorage();

const TOKEN = 'zollify.refreshToken';
const GRANTS = 'zollify.till.grants.a1';
const OFFLINE = 'zollify.till.offline.a1';

/** A fresh app start: new module state, same device. */
async function start() {
  vi.resetModules();
  return import('../secure-store');
}

beforeEach(() => {
  storage.clear();
  uninstallCapacitor();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('without the plugin (web, or an APK from before 6.0)', () => {
  it('reads and writes localStorage exactly as before', async () => {
    storage.set(TOKEN, 'tok-1');
    installCapacitor({}); // the old APK: native, but no SecureStore
    const s = await start();
    expect(s.getSecret(TOKEN)).toBe('tok-1');
    await s.secretsReady();
    expect(s.secureStoreMode()).toBe('legacy');
    s.setSecret(TOKEN, 'tok-2');
    expect(storage.get(TOKEN)).toBe('tok-2');
    s.setSecret(TOKEN, null);
    expect(storage.has(TOKEN)).toBe(false);
  });

  it('is the same on the web', async () => {
    const s = await start();
    s.setSecret(GRANTS, '{"u2":"g"}');
    await s.secretsReady();
    expect(s.secureStoreMode()).toBe('legacy');
    expect(storage.get(GRANTS)).toBe('{"u2":"g"}');
  });
});

describe('the first start after the update', () => {
  it('moves every secret into the plugin, checks it, and only then deletes the old copy', async () => {
    storage.set(TOKEN, 'tok-1');
    storage.set(GRANTS, '{"u2":"g"}');
    storage.set(OFFLINE, '{"u2":{"salt":"s","hash":"h"}}');
    storage.set('zollify.serverUrl', 'https://zollify.example');
    const native = fakeSecureStore();
    installCapacitor({ SecureStore: native });
    const s = await start();
    await s.secretsReady();
    await s.flushSecrets();
    expect(s.secureStoreMode()).toBe('native');
    expect(native.data.get(TOKEN)).toBe('tok-1');
    expect(native.data.get(GRANTS)).toBe('{"u2":"g"}');
    expect(native.get).toHaveBeenCalledWith({ key: TOKEN });
    expect(storage.has(TOKEN)).toBe(false);
    expect(storage.has(GRANTS)).toBe(false);
    expect(storage.has(OFFLINE)).toBe(false);
    // Not a secret: left alone.
    expect(storage.get('zollify.serverUrl')).toBe('https://zollify.example');
    expect(s.getSecret(TOKEN)).toBe('tok-1');
  });

  it('keeps the localStorage copy when the read-back does not match', async () => {
    storage.set(TOKEN, 'tok-1');
    const native = fakeSecureStore();
    native.fail.readBack = 'garbled';
    installCapacitor({ SecureStore: native });
    const s = await start();
    await s.secretsReady();
    await s.flushSecrets();
    expect(storage.get(TOKEN)).toBe('tok-1');
    expect(s.getSecret(TOKEN)).toBe('tok-1');
  });

  it('keeps the localStorage copy when the plugin refuses the write', async () => {
    storage.set(GRANTS, '{"u2":"g"}');
    const native = fakeSecureStore();
    native.fail.set = new Error('KeyStoreException: something vendor-specific');
    installCapacitor({ SecureStore: native });
    const s = await start();
    await s.secretsReady();
    await s.flushSecrets();
    expect(storage.get(GRANTS)).toBe('{"u2":"g"}');
    expect(s.getSecret(GRANTS)).toBe('{"u2":"g"}');
    // And the next start, with a working Keystore, finishes the move.
    native.fail.set = undefined;
    const again = await start();
    await again.secretsReady();
    await again.flushSecrets();
    expect(native.data.get(GRANTS)).toBe('{"u2":"g"}');
    expect(storage.has(GRANTS)).toBe(false);
  });

  it('falls back to localStorage, signed in, when the plugin throws on open', async () => {
    storage.set(TOKEN, 'tok-1');
    const native = fakeSecureStore();
    native.fail.getAll = new Error('android.security.KeyStoreException');
    installCapacitor({ SecureStore: native });
    const s = await start();
    await s.secretsReady();
    expect(s.secureStoreMode()).toBe('legacy');
    expect(s.secureStoreDegraded()).toBe(true);
    expect(s.getSecret(TOKEN)).toBe('tok-1');
    s.setSecret(TOKEN, 'tok-2');
    expect(storage.get(TOKEN)).toBe('tok-2');
    expect(native.set).not.toHaveBeenCalled();
  });

  it('does not wait for a plugin that never answers', async () => {
    vi.useFakeTimers();
    storage.set(TOKEN, 'tok-1');
    const native = fakeSecureStore();
    native.fail.getAll = 'hang';
    installCapacitor({ SecureStore: native });
    const s = await start();
    const ready = s.secretsReady();
    await vi.advanceTimersByTimeAsync(s.OPEN_TIMEOUT_MS + 10);
    await ready;
    expect(s.secureStoreMode()).toBe('legacy');
    expect(s.getSecret(TOKEN)).toBe('tok-1');
  });
});

describe('after the move', () => {
  it('writes go to the plugin, and a refused write lands in localStorage instead of being lost', async () => {
    const native = fakeSecureStore({ [TOKEN]: 'tok-1' });
    installCapacitor({ SecureStore: native });
    const s = await start();
    await s.secretsReady();
    s.setSecret(TOKEN, 'tok-2');
    expect(s.getSecret(TOKEN)).toBe('tok-2');
    await s.flushSecrets();
    expect(native.data.get(TOKEN)).toBe('tok-2');
    expect(storage.has(TOKEN)).toBe(false);

    native.fail.set = new Error('disk full');
    s.setSecret(TOKEN, 'tok-3');
    await s.flushSecrets();
    expect(storage.get(TOKEN)).toBe('tok-3');
    // Next start: localStorage is newer and wins over the plugin's tok-2.
    native.fail.set = undefined;
    const again = await start();
    await again.secretsReady();
    expect(again.getSecret(TOKEN)).toBe('tok-3');
  });

  it('a value that no longer decrypts (key lost) reads as not stored - nothing else changes', async () => {
    const native = fakeSecureStore();
    native.unreadable = 2;
    installCapacitor({ SecureStore: native });
    const s = await start();
    await s.secretsReady();
    expect(s.secureStoreMode()).toBe('native');
    expect(s.getSecret(TOKEN)).toBeNull();
    expect(s.secureStoreDegraded()).toBe(false);
  });

  it('clearSecrets empties the plugin and every localStorage copy, and nothing else', async () => {
    storage.set('zollify.serverUrl', 'https://zollify.example');
    storage.set(OFFLINE, 'x');
    const native = fakeSecureStore({ [TOKEN]: 'tok', [GRANTS]: '{}' });
    installCapacitor({ SecureStore: native });
    const s = await start();
    await s.secretsReady();
    await s.clearSecrets();
    expect(native.data.size).toBe(0);
    expect(storage.has(OFFLINE)).toBe(false);
    expect(s.getSecret(TOKEN)).toBeNull();
    expect(storage.get('zollify.serverUrl')).toBe('https://zollify.example');
  });

  it('removes one account\'s secrets by prefix', async () => {
    const native = fakeSecureStore({ [GRANTS]: '{}', 'zollify.till.grants.a2': '{}', [TOKEN]: 't' });
    installCapacitor({ SecureStore: native });
    const s = await start();
    await s.secretsReady();
    s.removeSecretsWithPrefix(['zollify.till.grants.a1']);
    await s.flushSecrets();
    expect([...native.data.keys()].sort()).toEqual(['zollify.refreshToken', 'zollify.till.grants.a2']);
  });
});
