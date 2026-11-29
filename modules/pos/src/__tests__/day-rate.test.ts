import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Sdk } from '@zollify/sdk';
import { setSdk } from '../runtime';
import { REFRESH_TIMEOUT_MS, RETRY_AFTER_MS, keptRate, onDayRate, refreshRate, resetDayRates } from '../lib/day-rate';
import { cardFx, cardRateMissing, cardRateSource, cardSettlement, cart, loadCardFx, marketFx, noCardRateText, CARD_IN_BASE_KEY } from '../cart';

/**
 * The day's exchange rate, kept on the device. The till reads the kept rate
 * and never the network; a refresh runs in the background, gives up by
 * itself, is never doubled up, and its answer counts however late it comes.
 */

const store: Record<string, unknown> = {};
const local = new Map<string, string>();
let answer: ((rate: { rate: number; at: number } | null) => void) | null = null;
let asked = 0;
const fake = {
  config: { get: async (key: string) => store[key], set: async (key: string, value: unknown) => void (store[key] = value) },
  // The shell's lookup: answers when the test says so - until then, a stalled connection.
  fx: {
    latest: () => {
      asked++;
      return new Promise((resolve) => (answer = resolve));
    },
  },
} as unknown as Sdk;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', { getItem: (k: string) => local.get(k) ?? null, setItem: (k: string, v: string) => void local.set(k, v) });
  for (const key of Object.keys(store)) delete store[key];
  local.clear();
  answer = null;
  asked = 0;
  resetDayRates();
  setSdk(fake);
  Object.assign(cart, { eventId: 'gbg', baseCurrency: 'EUR', currency: 'SEK', exchangeRate: 11.5 });
  Object.assign(cardFx, { enabled: false, rate: null, at: 0 });
  Object.assign(marketFx, { rate: null, at: 0, pair: '' });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the kept rate', () => {
  it('is read from the device without asking the network', async () => {
    store['fx.latest.EUR:SEK'] = { rate: 11.13, at: 1000 };
    expect(await keptRate('EUR', 'SEK')).toEqual({ rate: 11.13, at: 1000 });
    expect(asked).toBe(0);
  });

  it('starts from the copy an older shell kept, when this module has none yet', async () => {
    local.set('zollify.fxlatest.EUR:SEK', JSON.stringify({ rate: 11.2, at: 500 }));
    expect(await keptRate('EUR', 'SEK')).toEqual({ rate: 11.2, at: 500 });
  });

  it('is the newer of the two copies', async () => {
    store['fx.latest.EUR:SEK'] = { rate: 11.13, at: 1000 };
    local.set('zollify.fxlatest.EUR:SEK', JSON.stringify({ rate: 11.2, at: 2000 }));
    expect((await keptRate('EUR', 'SEK'))!.rate).toBe(11.2);
  });

  it('is nothing when the device never had one, or what it has is damaged', async () => {
    expect(await keptRate('EUR', 'SEK')).toBeNull();
    store['fx.latest.EUR:SEK'] = { rate: 'eleven', at: 1 };
    local.set('zollify.fxlatest.EUR:SEK', '{not json');
    expect(await keptRate('EUR', 'SEK')).toBeNull();
  });
});

describe('a refresh in the background', () => {
  it('gives up after its limit and hands back the kept rate', async () => {
    store['fx.latest.EUR:SEK'] = { rate: 11.13, at: 1000 };
    let got: unknown = 'still waiting';
    void refreshRate('EUR', 'SEK').then((r) => (got = r));
    await vi.advanceTimersByTimeAsync(REFRESH_TIMEOUT_MS - 1);
    expect(got).toBe('still waiting');
    await vi.advanceTimersByTimeAsync(1);
    expect(got).toEqual({ rate: 11.13, at: 1000 });
  });

  it('is not joined by a second request while the first is still out', async () => {
    void refreshRate('EUR', 'SEK');
    await vi.advanceTimersByTimeAsync(REFRESH_TIMEOUT_MS + RETRY_AFTER_MS + 1);
    void refreshRate('EUR', 'SEK');
    void refreshRate('EUR', 'SEK', { force: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toBe(1);
  });

  it('does not ask again within a minute of a try, unless forced', async () => {
    void refreshRate('EUR', 'SEK');
    await vi.advanceTimersByTimeAsync(0);
    answer!(null);
    await vi.advanceTimersByTimeAsync(0);
    await refreshRate('EUR', 'SEK');
    expect(asked).toBe(1);
    void refreshRate('EUR', 'SEK', { force: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toBe(2);
  });

  it('keeps an answer that arrives after everyone stopped waiting, and tells the till', async () => {
    const heard: number[] = [];
    const off = onDayRate((_from, _to, r) => heard.push(r.rate));
    void refreshRate('EUR', 'SEK');
    await vi.advanceTimersByTimeAsync(REFRESH_TIMEOUT_MS * 3);
    answer!({ rate: 11.4, at: 9000 });
    await vi.advanceTimersByTimeAsync(0);
    off();
    expect(heard).toEqual([11.4]);
    expect(store['fx.latest.EUR:SEK']).toEqual({ rate: 11.4, at: 9000 });
  });
});

describe('opening the till on a stalled connection', () => {
  it('has the kept rate at once and charges cards at it, with the refresh still unanswered', async () => {
    store[CARD_IN_BASE_KEY] = true;
    // Kept an hour ago: recent enough to charge at (CARD_RATE_MAX_AGE_MS).
    const at = Date.now() - 3_600_000;
    store['fx.latest.EUR:SEK'] = { rate: 11.13, at };
    await loadCardFx();
    expect(cardFx).toMatchObject({ enabled: true, rate: 11.13, at });
    // What the card is charged, and which rate from when - for the books.
    expect(cardSettlement(115)).toEqual({ amount: 10.33, currency: 'EUR', rate: 11.13, rateAt: at });
    expect(asked).toBe(1);
  });

  it('takes the fresh rate when it does arrive, for the card and for the books', async () => {
    store[CARD_IN_BASE_KEY] = true;
    store['fx.latest.EUR:SEK'] = { rate: 11.13, at: 1000 };
    await loadCardFx();
    await vi.advanceTimersByTimeAsync(REFRESH_TIMEOUT_MS * 2);
    answer!({ rate: 11.4, at: 9000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(cardFx.rate).toBe(11.4);
    expect(marketFx).toMatchObject({ rate: 11.4, at: 9000, pair: 'EUR:SEK' });
  });

  it('drops an answer for the pair the till has left meanwhile', async () => {
    await loadCardFx();
    Object.assign(cart, { currency: 'NOK', exchangeRate: 11.7 });
    Object.assign(cardFx, { rate: null, at: 0 });
    answer!({ rate: 11.4, at: 9000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(cardFx.rate).toBeNull();
  });
});

describe('a kept rate that is too old for a card', () => {
  const DAY = 86_400_000;
  const keptAgo = (ms: number): void => {
    Object.assign(cardFx, { enabled: true, rate: 11.5, at: Date.now() - ms });
  };

  it('is used up to seven days old', () => {
    keptAgo(7 * DAY - 60_000);
    expect(cardSettlement(115)).toMatchObject({ amount: 10, currency: 'EUR', rate: 11.5 });
    expect(cardRateSource()).toBe('market');
    expect(cardRateMissing.value).toBe(false);
  });

  it('is not used past seven days: the card is charged in the event currency, as with no rate', () => {
    keptAgo(7 * DAY + 60_000);
    expect(cardSettlement(115)).toBeNull();
    expect(cardRateSource()).toBe('none');
    expect(cardRateMissing.value).toBe(true);
    expect(noCardRateText()).toMatch(/too old to use - the card is charged in SEK, the price as shown/);
  });

  it('says plainly when there was never a rate', () => {
    Object.assign(cardFx, { enabled: true, rate: null, at: 0 });
    expect(noCardRateText()).toMatch(/^No EUR\/SEK rate on this device yet/);
  });
});
