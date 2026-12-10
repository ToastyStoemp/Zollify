import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The app lock of a shop on this phone only: the PIN is kept only as a
 * salted hash in the secure store, wrong PINs slow the next try down - also
 * across a restart - and nothing is ever erased for them.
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

async function restart() {
  vi.resetModules();
  const lock = await import('../app-lock');
  const state = await import('../app-lock-state');
  const platform = await import('@zollify/platform');
  return { lock, state, platform };
}

beforeEach(() => store.clear());

describe('the app lock PIN', () => {
  it('refuses PINs anyone would try first', async () => {
    const { lock } = await restart();
    expect(lock.pinProblem('12')).toMatch(/4 to 12 digits/);
    expect(lock.pinProblem('12ab')).toMatch(/digits/);
    expect(lock.pinProblem('1111')).toMatch(/same digit/);
    expect(lock.pinProblem('1234')).toMatch(/run/);
    expect(lock.pinProblem('9876')).toMatch(/run/);
    expect(lock.pinProblem('2580')).toBeNull();
  });

  it('is kept only as a salted hash, in the secure store', async () => {
    const { lock } = await restart();
    await lock.setPin('2580');
    expect(JSON.stringify([...store.entries()])).not.toContain('2580');
    const kept = JSON.parse(store.get('zollify.local.lock')!) as { salt: string; hash: string };
    expect(kept.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(kept.hash).toMatch(/^[0-9a-f]{64}$/);
    // The secure store treats it as a secret (Keystore-encrypted in the app).
    const secure = await import('@zollify/platform');
    expect(secure.getSecret('zollify.local.lock')).toBe(store.get('zollify.local.lock'));
    expect(await lock.checkPin('2580')).toEqual({ ok: true });
  });

  it('makes each try wait longer from the third wrong PIN, across a restart, and forgets the count once right', async () => {
    let app = await restart();
    await app.lock.setPin('2580');
    const t = 1_000_000;
    expect(await app.lock.checkPin('0000', t)).toEqual({ ok: false, misses: 1, waitMs: 0 });
    expect(await app.lock.checkPin('0001', t)).toEqual({ ok: false, misses: 2, waitMs: 0 });
    expect(await app.lock.checkPin('0002', t)).toEqual({ ok: false, misses: 3, waitMs: 30_000 });
    // Even the right PIN waits its turn.
    expect(await app.lock.checkPin('2580', t + 1000)).toMatchObject({ ok: false, waitMs: 29_000 });

    app = await restart();
    expect(await app.lock.pinWait(t + 10_000)).toBe(20_000);
    expect(await app.lock.checkPin('0003', t + 31_000)).toEqual({ ok: false, misses: 4, waitMs: 60_000 });
    expect(app.lock.waitAfter(20)).toBe(15 * 60_000);
    expect(await app.lock.checkPin('2580', t + 100_000)).toEqual({ ok: true });
    expect(await app.lock.checkPin('0000', t + 100_001)).toEqual({ ok: false, misses: 1, waitMs: 0 });
  });
});

describe('starting locked', () => {
  it('a phone-only shop with the lock on starts locked, before the lock code has loaded', async () => {
    // The Android app, where a phone-only shop runs, without its plugins: a fresh one each time it is read.
    Object.defineProperty(globalThis, 'Capacitor', { configurable: true, get: () => ({ isNativePlatform: () => true, isPluginAvailable: () => false, Plugins: {} }), set: () => undefined });
    try {
      let app = await restart();
      app.platform.startLocalAccount('Shop');
      await app.lock.enableAppLock('pin', '2580');
      app = await restart();
      expect(app.state.appLock.settings).toMatchObject({ enabled: true, method: 'pin' });
      expect(app.state.appLock.locked).toBe(true);
      app.lock.unlockApp();
      expect(app.state.appLock.locked).toBe(false);
      app.lock.lockApp();
      expect(app.state.appLock.locked).toBe(true);
    } finally {
      delete (globalThis as { Capacitor?: unknown }).Capacitor;
    }
  });

  it('turning it off forgets the PIN check', async () => {
    const { lock, state } = await restart();
    await lock.enableAppLock('pin', '2580');
    lock.disableAppLock();
    expect(store.has('zollify.local.lock')).toBe(false);
    expect(state.appLock.settings.enabled).toBe(false);
  });

  it('the screen lock cannot be chosen where there is none', async () => {
    const { lock } = await restart();
    expect(await lock.systemLockAvailable()).toBe(false);
    await expect(lock.enableAppLock('system')).rejects.toThrow(/no screen lock/);
  });
});

describe('a forgotten PIN', () => {
  const withScreenLock = (available: boolean, passes: boolean) => {
    const authenticate = vi.fn(async () => ({ ok: passes }));
    (globalThis as { Capacitor?: unknown }).Capacitor = {
      isNativePlatform: () => true,
      isPluginAvailable: (n: string) => n === 'DeviceLock',
      Plugins: { DeviceLock: { isAvailable: async () => ({ available }), authenticate } },
    };
    return authenticate;
  };
  const noShell = () => delete (globalThis as { Capacitor?: unknown }).Capacitor;

  it('is replaced after the phone’s own screen lock was passed, and the wrong-PIN wait starts again', async () => {
    const { lock } = await restart();
    await lock.setPin('2580');
    for (const wrong of ['0000', '0001', '0002']) await lock.checkPin(wrong);
    expect(await lock.pinWait()).toBeGreaterThan(0);
    const asked = withScreenLock(true, true);
    try {
      expect(await lock.resetPinWithSystemLock()).toBe(true);
      expect(asked).toHaveBeenCalledOnce();
      await lock.setPin('4826');
      expect(await lock.pinWait()).toBe(0);
      expect(await lock.checkPin('2580')).toMatchObject({ ok: false });
      expect(await lock.checkPin('4826')).toEqual({ ok: true });
    } finally {
      noShell();
    }
  });

  it('stays as it was when the screen lock is not passed, or the phone has none', async () => {
    const { lock } = await restart();
    await lock.setPin('2580');
    withScreenLock(true, false);
    try {
      expect(await lock.resetPinWithSystemLock()).toBe(false);
      const asked = withScreenLock(false, true);
      expect(await lock.resetPinWithSystemLock()).toBe(false);
      expect(asked).not.toHaveBeenCalled();
    } finally {
      noShell();
    }
    expect(await lock.resetPinWithSystemLock()).toBe(false); // a browser: nothing to ask
    expect(await lock.checkPin('2580')).toEqual({ ok: true });
  });
});
