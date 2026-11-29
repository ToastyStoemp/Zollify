import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Today's exchange rate on a stalled connection. In a convention hall the
 * phone is often connected with nothing getting through: a request then hangs
 * instead of failing. The lookup must give up on its own and hand back the
 * rate the device kept - before, its second try had no limit at all.
 */

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};

const user = { id: 'u1', accountId: 'a1', accountName: 'Booth', email: 'owner@example.test', role: 'owner', allowedEventIds: null, profile: undefined };
const KEPT_KEY = 'zollify.fxlatest.EUR:SEK';

/** A fetch that never answers, letting go only when told to - as a real one does on abort. */
const stalled = vi.fn(
  (_url: string, init?: RequestInit) =>
    new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))),
);
/** One that never answers and ignores the abort altogether. */
const deaf = vi.fn((_url: string, _init?: RequestInit) => new Promise<Response>(() => {}));

async function signedIn() {
  vi.resetModules();
  const s = await import('../session');
  // A token good for an hour, so no refresh comes first.
  const payload = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }));
  s.applyLogin({ accessToken: `x.${payload}.y`, user } as never);
  return import('../core/exchange-rate');
}

/** Resolves to how long `work` took on the fake clock, with what it answered. */
async function timed<T>(work: Promise<T>, limitMs: number): Promise<{ answer: T | 'still waiting'; ms: number }> {
  const started = Date.now();
  let answer: T | 'still waiting' = 'still waiting';
  let ms = limitMs;
  void work.then((a) => {
    answer = a;
    ms = Date.now() - started;
  });
  await vi.advanceTimersByTimeAsync(limitMs);
  return { answer, ms };
}

beforeEach(() => {
  store.clear();
  stalled.mockClear();
  deaf.mockClear();
  vi.useFakeTimers();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("today's rate on a stalled connection", () => {
  it.each([
    ['a request that lets go when cut off', stalled],
    ['a request that ignores being cut off', deaf],
  ])('answers with the kept rate within its limit - %s', async (_name, fetchImpl) => {
    const fx = await signedIn();
    store.set(KEPT_KEY, JSON.stringify({ rate: 11.13, at: 1_700_000_000_000 }));
    vi.stubGlobal('fetch', fetchImpl);
    const { answer, ms } = await timed(fx.fetchLatestRate('EUR', 'SEK'), 60_000);
    expect(answer).toEqual({ rate: 11.13, at: 1_700_000_000_000 });
    expect(ms).toBeLessThanOrEqual(fx.LATEST_RATE_TIMEOUT_MS);
  });

  it('answers with nothing, in time, when no rate was ever kept', async () => {
    const fx = await signedIn();
    vi.stubGlobal('fetch', stalled);
    const { answer, ms } = await timed(fx.fetchLatestRate('EUR', 'SEK'), 60_000);
    expect(answer).toBeNull();
    expect(ms).toBeLessThanOrEqual(fx.LATEST_RATE_TIMEOUT_MS);
  });

  it('the keyless lookup alone gives up too (it prefills an event\'s rate)', async () => {
    const fx = await signedIn();
    vi.stubGlobal('fetch', deaf);
    const { answer, ms } = await timed(fx.fetchExchangeRate('EUR', 'SEK'), 60_000);
    expect(answer).toBeNull();
    expect(ms).toBeLessThanOrEqual(fx.RATE_LOOKUP_TIMEOUT_MS);
  });

  it('still takes and keeps a rate when the network answers', async () => {
    const fx = await signedIn();
    const today = new Date().toISOString().slice(0, 10);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ rates: { [today]: 11.2 } }), { headers: { 'content-type': 'application/json' } })));
    const got = await fx.fetchLatestRate('EUR', 'SEK');
    expect(got?.rate).toBe(11.2);
    expect(JSON.parse(store.get(KEPT_KEY)!).rate).toBe(11.2);
  });
});
