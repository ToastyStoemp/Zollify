import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The Lock button belongs on screen only once a shared-till PIN lock is set up
 * on this device - with the lock off there is nothing to lock.
 */

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};

beforeEach(() => {
  vi.resetModules();
  store.clear();
});

describe('lock button visibility', () => {
  it('is hidden until a PIN lock is set up, and hidden again when it is turned off', async () => {
    const { canLockTill, saveTillSettings, tillSettings } = await import('../till-lock');
    expect(canLockTill()).toBe(false);
    saveTillSettings({ ...tillSettings.value, enabled: true });
    expect(canLockTill()).toBe(true);
    saveTillSettings({ ...tillSettings.value, enabled: false });
    expect(canLockTill()).toBe(false);
  });
});

/**
 * Unlocking on a stalled connection: the server gets a few seconds, then the
 * PIN check kept from an earlier online unlock decides - exactly as strict
 * as before. Locking does not wait for a sync that hangs either.
 */
describe('unlocking while the server does not answer', () => {
  const device = { userId: 'owner', accountId: 'acc', email: 'o@x', role: 'owner', accountName: 'Booth', profile: {} };
  let answer: () => Promise<unknown>;
  const never = (): Promise<unknown> => new Promise(() => undefined);

  async function loadStalled() {
    vi.doMock('../session', () => ({
      authFetch: () => never(),
      deviceFetch: () => answer(),
      dropPerson: () => undefined,
      getAccount: () => device,
      getDeviceAccount: () => device,
      onPersonSessionLost: () => undefined,
      personFrom: () => ({}),
      setActivePerson: () => undefined,
    }));
    vi.doMock('../core/sync', () => ({ syncNow: () => never() }));
    vi.doMock('../core/device', () => ({ deviceId: async () => 'dev-1' }));
    return import('../till-lock');
  }

  async function within(ms: number, work: Promise<unknown>): Promise<{ ms: number; error: unknown }> {
    const start = Date.now();
    let error: unknown = null;
    await work.catch((e: unknown) => (error = e));
    const took = Date.now() - start;
    expect(took).toBeLessThan(ms);
    return { ms: took, error };
  }

  it('falls back to the offline PIN check within the wait, and still refuses a wrong PIN', async () => {
    const lock = await loadStalled();
    lock.saveTillSettings({ ...lock.tillSettings.value, enabled: true });
    // Online once: the device keeps a PIN check.
    answer = async () => ({});
    await lock.unlockTill('owner', '2468');
    await new Promise((r) => setTimeout(r, 1500)); // the check is derived in the background (PBKDF2)

    answer = never;
    const ok = await within(lock.UNLOCK_SERVER_WAIT_MS + 1500, lock.unlockTill('owner', '2468'));
    expect(ok.error).toBeNull();
    const wrong = await within(lock.UNLOCK_SERVER_WAIT_MS + 1500, lock.unlockTill('owner', '1111'));
    expect(String(wrong.error)).toMatch(/Wrong PIN/);
  }, 20_000);

  it('does not unlock offline someone who never unlocked online here', async () => {
    const lock = await loadStalled();
    answer = never;
    const res = await within(lock.UNLOCK_SERVER_WAIT_MS + 1500, lock.unlockWithBadge('ZB-UNKNOWN-BADGE'));
    expect(String(res.error)).toMatch(/has to be used online once/);
  }, 20_000);

  it('locks without waiting for a sync that hangs', async () => {
    const lock = await loadStalled();
    lock.saveTillSettings({ ...lock.tillSettings.value, enabled: true });
    await within(lock.HANDOVER_SYNC_WAIT_MS + 1000, lock.lockTill());
    expect(lock.tillLocked.value).toBe(true);
  }, 20_000);
});
