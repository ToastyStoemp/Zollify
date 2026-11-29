import { maybeSdk } from '../runtime';
import { getSetting, setSetting } from './settings';

/**
 * The day's market rate for a currency pair, kept on this device.
 *
 * A sale never waits for a rate. At a convention the connection is often
 * stalled - connected, with nothing getting through - and a request then
 * hangs instead of failing. So the till only ever reads the rate it kept
 * (keptRate: this device's storage, no network), and asks for a newer one in
 * the background (refreshRate), where a slow answer costs nobody anything.
 */

export interface DayRate {
  /** 1 `from` = rate `to`. */
  rate: number;
  /** When it was fetched. */
  at: number;
}

/** How long a background refresh is waited for. The request may answer later; its rate is still kept then. */
export const REFRESH_TIMEOUT_MS = 10_000;
/** After a refresh that brought nothing newer, don't ask again for this long: a till without internet must not retry at every sale. */
export const RETRY_AFTER_MS = 60_000;

const pairOf = (from: string, to: string): string => `${from.trim().toUpperCase()}:${to.trim().toUpperCase()}`;
const settingKey = (pair: string): string => `fx.latest.${pair}`;
/**
 * Where the shell keeps its own copy (packages/platform/src/core/exchange-rate.ts).
 * Read once per pair as a starting point: a shell older than this file only
 * hands its copy out after trying the network, which is the wait to avoid.
 */
const shellKey = (pair: string): string => `zollify.fxlatest.${pair}`;

function asDayRate(value: unknown): DayRate | null {
  const v = value as { rate?: unknown; at?: unknown } | null | undefined;
  return v && typeof v.rate === 'number' && Number.isFinite(v.rate) && v.rate > 0 && typeof v.at === 'number' ? { rate: v.rate, at: v.at } : null;
}

function shellKeptRate(pair: string): DayRate | null {
  try {
    const raw = globalThis.localStorage?.getItem(shellKey(pair));
    return raw ? asDayRate(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

const newer = (a: DayRate | null, b: DayRate | null): DayRate | null => (!a ? b : !b ? a : b.at > a.at ? b : a);

/** The rate this device last saw for the pair, from its own storage. Never asks the network. */
export async function keptRate(from: string, to: string): Promise<DayRate | null> {
  const pair = pairOf(from, to);
  const own = asDayRate(await getSetting(settingKey(pair)).catch(() => null));
  return newer(own, shellKeptRate(pair));
}

async function keep(pair: string, rate: DayRate): Promise<void> {
  const kept = asDayRate(await getSetting(settingKey(pair)).catch(() => null));
  if (!kept || rate.at > kept.at) await setSetting(settingKey(pair), { rate: rate.rate, at: rate.at }).catch(() => undefined);
}

/** Told of every rate the network hands back - also one that arrives after refreshRate stopped waiting for it. */
type RateListener = (from: string, to: string, rate: DayRate) => void;
const listeners = new Set<RateListener>();
export function onDayRate(listener: RateListener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/**
 * After this long a request still out is given up on and a new one may go:
 * an older shell's lookup has no limit of its own and may never answer, and
 * the till must not stop refreshing for good because of it.
 */
export const GIVE_UP_REQUEST_MS = 120_000;

/** One request per pair at a time - a stalled one is not joined by a second until it is given up on. */
const asking = new Map<string, { request: Promise<DayRate | null>; since: number }>();
const lastAsked = new Map<string, number>();

/** The pair's request still out and not yet given up on, if any. */
function runningFor(pair: string): Promise<DayRate | null> | null {
  const running = asking.get(pair);
  return running && Date.now() - running.since < GIVE_UP_REQUEST_MS ? running.request : null;
}

/** Asks the shell for today's rate and keeps what comes back, however late. */
function ask(from: string, to: string, pair: string): Promise<DayRate | null> {
  const running = runningFor(pair);
  if (running) return running;
  // Optional chaining: a shell older than this module has no fx.
  const request = Promise.resolve()
    .then(() => maybeSdk()?.fx?.latest(from, to) ?? null)
    .then(asDayRate, () => null)
    .then(async (rate) => {
      if (rate) {
        for (const tell of listeners) tell(from, to, rate);
        await keep(pair, rate);
      }
      return rate;
    })
    .finally(() => {
      if (asking.get(pair)?.request === request) asking.delete(pair);
    });
  asking.set(pair, { request, since: Date.now() });
  return request;
}

/**
 * Today's rate from the network, for the background only: resolves with the
 * newest rate known once the shell answers or REFRESH_TIMEOUT_MS has passed,
 * whichever is first. `force` asks even when the last try was a moment ago
 * (the connection just came back).
 */
export async function refreshRate(from: string, to: string, opts: { force?: boolean } = {}): Promise<DayRate | null> {
  const pair = pairOf(from, to);
  const recently = Date.now() - (lastAsked.get(pair) ?? 0) < RETRY_AFTER_MS;
  if (recently && !opts.force && !runningFor(pair)) return keptRate(from, to);
  lastAsked.set(pair, Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), REFRESH_TIMEOUT_MS)));
  const fresh = await Promise.race([ask(from, to, pair), gaveUp]);
  clearTimeout(timer);
  return newer(fresh, await keptRate(from, to));
}

/** For tests: forget what is in flight and when the network was last asked. */
export function resetDayRates(): void {
  asking.clear();
  lastAsked.clear();
}
