import { authFetch, withTimeout, type ServerRequest } from '../session';
import { isLocalMode } from '../local-mode';

/**
 * Free, keyless exchange-rate lookup - ported from ZollTool. Only ever
 * prefills a convention's rate; nothing applies it without the seller
 * seeing the number first.
 */
export async function fetchExchangeRate(base: string, target: string, signal?: AbortSignal): Promise<number | null> {
  const from = base.trim().toUpperCase();
  const to = target.trim().toUpperCase();
  if (!from || !to) return null;
  // On this phone only the app contacts nobody: the event's own rate, or the last one kept, is used.
  if (isLocalMode()) return null;
  try {
    // A stalled connection never fails by itself: without a limit this waited for as long as the browser let it.
    return await withTimeout(RATE_LOOKUP_TIMEOUT_MS, signal, async (limit) => {
      const res = await fetch(`https://open.er-api.com/v6/latest/${encodeURIComponent(from)}`, { signal: limit });
      if (!res.ok) return null;
      const data = (await res.json()) as { rates?: Record<string, unknown> };
      const rate = data.rates?.[to];
      return typeof rate === 'number' && Number.isFinite(rate) ? rate : null;
    });
  } catch {
    return null;
  }
}

/**
 * How long one rate lookup may take. A rate is only ever a convenience - the
 * till works from the last one it kept - so it gives up long before a person
 * would notice it was still trying.
 */
export const RATE_LOOKUP_TIMEOUT_MS = 4000;

/**
 * Real historical day rates - for converting what was actually collected in
 * a local currency back into the base currency for bookkeeping (History's
 * base-currency toggle), using the real market rate for the day a sale
 * happened - never an event's own `exchangeRate` (a pricing/rounding
 * convenience, e.g. a deliberate round-number 1:1, not a claim about the
 * real rate). Proxied through our own `/api/fx/rates` (server-core's
 * routes/fx.ts, backed by Frankfurter): Frankfurter sends no CORS headers,
 * so a page's own `fetch` to it is blocked by the browser outright.
 *
 * A settled historical date's rate never changes, so it's cached in
 * localStorage indefinitely once fetched - the same date range otherwise
 * re-fetches on every History page load, for numbers already known.
 */
const FX_CACHE_PREFIX = 'zollify.fxrate.';

function fxCacheKey(from: string, to: string, date: string): string {
  return `${FX_CACHE_PREFIX}${date}:${from}:${to}`;
}

function readFxCache(key: string): number | null {
  try {
    const raw = localStorage.getItem(key);
    return raw != null ? (JSON.parse(raw) as number) : null;
  } catch {
    return null;
  }
}

function writeFxCache(key: string, rate: number): void {
  try {
    localStorage.setItem(key, JSON.stringify(rate));
  } catch {
    /* private browsing, storage blocked, or full - just re-fetches next time */
  }
}

/**
 * Batches unique date lookups for one currency pair - e.g. every day a
 * History view's currently-visible transactions span. A date that fails or
 * has no rate is simply absent from the result map; callers should fall
 * back gracefully rather than treat that as an error. Dates already settled
 * in localStorage are served from there without a round trip; the rest go
 * in one request to `/api/fx/rates`; `request` can shorten how long that one
 * may take (History is content to wait, the till is not).
 */
export async function fetchHistoricalRates(base: string, target: string, dates: string[], request: ServerRequest = {}): Promise<Map<string, number>> {
  const from = base.trim().toUpperCase();
  const to = target.trim().toUpperCase();
  const result = new Map<string, number>();
  if (!from || !to) return result;

  const today = new Date().toISOString().slice(0, 10);
  const missing: string[] = [];
  for (const date of new Set(dates)) {
    if (from === to) {
      result.set(date, 1);
      continue;
    }
    const cached = date < today ? readFxCache(fxCacheKey(from, to, date)) : null;
    if (cached != null) result.set(date, cached);
    else missing.push(date);
  }
  if (!missing.length) return result;

  try {
    const query = new URLSearchParams({ from, to, dates: missing.join(',') });
    const body = (await authFetch(`/fx/rates?${query}`, request)) as { rates?: Record<string, unknown> };
    for (const [date, rate] of Object.entries(body.rates ?? {})) {
      if (typeof rate !== 'number' || !Number.isFinite(rate)) continue;
      result.set(date, rate);
      if (date < today) writeFxCache(fxCacheKey(from, to, date), rate);
    }
  } catch {
    /* offline or the server call failed - callers fall back gracefully */
  }
  return result;
}

/** Single-date convenience wrapper around {@link fetchHistoricalRates}. */
export async function fetchHistoricalRate(base: string, target: string, date: string): Promise<number | null> {
  const rates = await fetchHistoricalRates(base, target, [date]);
  return rates.get(date) ?? null;
}

/**
 * Today's market rate, for charging a card in another currency at the till
 * (POS's "charge cards in the base currency"). Tries our own `/api/fx/rates`
 * first, then the keyless lookup above. A booth is often offline, so the last
 * rate fetched is kept per pair and served when neither answers; `at` says how
 * old it is so the till can show it.
 *
 * Both tries are limited (see freshRate): on a stalled connection this answers
 * with the kept rate within LATEST_RATE_TIMEOUT_MS instead of hanging.
 */
// POS reads this key too (modules/pos/src/lib/day-rate.ts), to start from the rate an older shell kept.
const FX_LATEST_PREFIX = 'zollify.fxlatest.';
/** The longest fetchLatestRate waits on the network before it falls back to the kept rate. */
export const LATEST_RATE_TIMEOUT_MS = 2 * RATE_LOOKUP_TIMEOUT_MS;

type DatedRate = { rate: number; at: number };

/**
 * Today's rate from the network, or null. One limit covers everything each
 * try waits on - the token refresh a request may wait for first included.
 */
async function freshRate(from: string, to: string): Promise<number | null> {
  const today = new Date().toISOString().slice(0, 10);
  const ours = await withTimeout(RATE_LOOKUP_TIMEOUT_MS, null, async (signal) => (await fetchHistoricalRates(from, to, [today], { signal, timeoutMs: RATE_LOOKUP_TIMEOUT_MS })).get(today) ?? null).catch(() => null);
  return ours ?? (await fetchExchangeRate(from, to));
}

function readKeptRate(key: string): DatedRate | null {
  try {
    const raw = localStorage.getItem(key);
    const kept = raw ? (JSON.parse(raw) as { rate?: unknown; at?: unknown }) : null;
    if (kept && typeof kept.rate === 'number' && Number.isFinite(kept.rate) && typeof kept.at === 'number') return { rate: kept.rate, at: kept.at };
  } catch {
    /* storage blocked or the entry is damaged - as if nothing was kept */
  }
  return null;
}

function keepRate(key: string, rate: DatedRate): void {
  try {
    localStorage.setItem(key, JSON.stringify(rate));
  } catch {
    /* storage blocked - just no offline fallback */
  }
}

export async function fetchLatestRate(base: string, target: string): Promise<DatedRate | null> {
  const from = base.trim().toUpperCase();
  const to = target.trim().toUpperCase();
  if (!from || !to) return null;
  if (from === to) return { rate: 1, at: Date.now() };

  const key = `${FX_LATEST_PREFIX}${from}:${to}`;
  const rate = await freshRate(from, to);
  if (rate == null) return readKeptRate(key);
  const fresh = { rate, at: Date.now() };
  keepRate(key, fresh);
  return fresh;
}
