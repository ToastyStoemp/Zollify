import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Sdk } from '@zollify/sdk';
import { CARD_LOOKUP_BUDGET_MS, SERVER_BACKOFF_MS, readCard, resetCardReads, scanCard, serverIsBack } from '../card-read';
import { KNOWN_CARDS_KEY, clearKnownCards, forgetMember, type DeviceStore, type KnownCard } from '../lib/known-cards';
import { clearSdk, setSdk } from '../runtime';
import type { Lookup } from '../api';

/**
 * A card read at the till on a connection that never answers: the till gets
 * its answer within the budget, a second scan does not wait behind the first,
 * a late answer changes nothing, and the scans after the first do not wait at
 * all - until the connection is back.
 */

/** "At once": no waiting on the server - only the device's own storage and hashing. */
const AT_ONCE_MS = 50;
const ANA = 'LY-0123456789ABCDEF';
const BEN = 'LY-FEDCBA9876543210';
const lookupOf = (code: string, id: string, name: string): Lookup => ({
  member: { id, code, name, standing: { balance: 3, rewards: 0, toNext: 7 } as Lookup['member']['standing'] },
  settings: { programme: 'Stamp card', scheme: 'stamps', rewardCost: 10, reward: { kind: 'amount', amount: 5 } as Lookup['settings']['reward'], stampEvery: 0, pointsPerUnit: 1, minSpend: 0 },
  maySet: false,
});

type Answer = (path: string) => Promise<unknown>;
/** A network that never answers: the request hangs, as on a stalled connection. */
const stalled: Answer = () => new Promise(() => undefined);
const answering: Answer = async (path) => (path.includes(ANA) ? lookupOf(ANA, 'm-ana', 'Ana Peeters') : lookupOf(BEN, 'm-ben', 'Ben'));

function fakeSdk(answer: { now: Answer }) {
  const config = new Map<string, unknown>();
  const synced = new Map<string, unknown>();
  const lines: { name: string; person?: string; ref?: { id: string } }[] = [];
  const asked: string[] = [];
  const store: DeviceStore = {
    get: async <T>(key: string) => config.get(key) as T | undefined,
    set: async (key, value) => void config.set(key, value),
    remove: async (key) => void config.delete(key),
  };
  const sdk = {
    http: { get: (path: string) => (asked.push(path), answer.now(path)) },
    config: store,
    // What would sync to every device: nothing of a customer may land here.
    data: { settings: { get: (key: string) => synced.get(key), set: async (key: string, value: unknown) => void synced.set(key, value) } },
    till: { addLine: (line: { name: string; person?: string; ref?: { id: string } }) => (lines.push(line), true) },
  };
  setSdk(sdk as unknown as Sdk);
  return { config, synced, lines, asked, store };
}

/** Lets the device's own storage and hashing finish - promises only, no time passes. */
const settle = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);

/** How long `work` took to answer, on the fake clock - only waiting on a timer moves it. */
async function timed<T>(work: Promise<T>): Promise<{ ms: number; value: T }> {
  const start = Date.now();
  let done = false;
  const settled = work.then((value) => ((done = true), value));
  for (await settle(); !done; await settle()) {
    if (Date.now() - start > 60_000) throw new Error('still waiting after 60 s');
    await vi.advanceTimersByTimeAsync(50);
  }
  return { ms: Date.now() - start, value: await settled };
}

beforeEach(() => {
  vi.useFakeTimers();
  // WebCrypto hashes off-thread, in real time the fake clock knows nothing of: the same SHA-256, answered in place.
  vi.stubGlobal('crypto', { subtle: { digest: async (_alg: string, bytes: Uint8Array) => new Uint8Array(createHash('sha256').update(bytes).digest()).buffer } });
  resetCardReads();
});
afterEach(() => {
  clearSdk();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('a card scanned while the server does not answer', () => {
  it('gives the till back within the budget, with a line that says why', async () => {
    const { lines } = fakeSdk({ now: stalled });
    const { ms, value } = await timed(scanCard(ANA));
    expect(ms).toBeLessThanOrEqual(CARD_LOOKUP_BUDGET_MS + AT_ONCE_MS);
    expect(value).toEqual({ handled: true, message: expect.stringContaining('No connection') });
    expect(lines).toEqual([]);
  });

  it('does not make the scans after it wait: the next one answers at once', async () => {
    const { asked } = fakeSdk({ now: stalled });
    await timed(scanCard(ANA));
    const second = await timed(scanCard(BEN));
    expect(second.ms).toBeLessThanOrEqual(AT_ONCE_MS);
    expect(second.value?.message).toContain('No connection');
    // The server was asked once; the second scan did not even try.
    expect(asked).toHaveLength(1);
  });

  it('asks again by itself once the back-off has passed, and at once after a sync went through', async () => {
    const net = { now: stalled };
    const { asked, lines } = fakeSdk(net);
    await timed(scanCard(ANA));
    net.now = answering;
    await vi.advanceTimersByTimeAsync(SERVER_BACKOFF_MS + 1);
    expect((await timed(scanCard(ANA))).value?.message).toContain('Ana Peeters on this sale');
    expect(asked).toHaveLength(2);

    net.now = stalled;
    await timed(scanCard(BEN));
    net.now = answering;
    serverIsBack();
    expect((await timed(scanCard(BEN))).value?.message).toContain('Ben on this sale');
    expect(lines.map((l) => l.ref?.id)).toEqual(['m-ana', 'm-ben']);
  });

  it("lets a second scan through without waiting for the first, and ignores the first one's late answer", async () => {
    let release: (found: Lookup) => void = () => undefined;
    const net = { now: ((path) => (path.includes(ANA) ? new Promise((resolve) => (release = resolve as typeof release)) : answering(path))) as Answer };
    const { lines } = fakeSdk(net);
    const first = scanCard(ANA);
    await vi.advanceTimersByTimeAsync(300);
    const second = await timed(scanCard(BEN));
    expect(second.ms).toBeLessThanOrEqual(AT_ONCE_MS);
    expect(second.value?.message).toContain('Ben on this sale');
    // The first scan is told nothing, and its answer arriving late puts nobody on the sale.
    release(lookupOf(ANA, 'm-ana', 'Ana Peeters'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(await first).toBeNull();
    expect(lines.map((l) => l.ref?.id)).toEqual(['m-ben']);
  });

  it('ignores an answer that comes after the budget: nobody is put on a sale that has moved on', async () => {
    let release: (found: Lookup) => void = () => undefined;
    const { lines } = fakeSdk({ now: () => new Promise((resolve) => (release = resolve as typeof release)) });
    const { value } = await timed(scanCard(ANA));
    expect(value?.message).toContain('No connection');
    release(lookupOf(ANA, 'm-ana', 'Ana Peeters'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(lines).toEqual([]);
  });
});

describe('a card this till has read before', () => {
  it('still takes the sale with no connection - by member id, with the first name only', async () => {
    const net = { now: answering };
    const { lines } = fakeSdk(net);
    await timed(scanCard(ANA));
    net.now = stalled;
    const { ms, value } = await timed(scanCard(ANA));
    expect(ms).toBeLessThanOrEqual(CARD_LOOKUP_BUDGET_MS + AT_ONCE_MS);
    expect(value?.message).toContain('Ana on this sale - no connection');
    expect(value?.message).toContain('rewards need a connection');
    // The sale names the programme, never the member (line-people.ts); the cart shows the seller the first name.
    expect(lines[1]).toMatchObject({ name: 'Loyalty card - Loyalty card', person: 'Ana', unitPrice: 0, ref: { id: 'm-ana' } });
    expect(JSON.stringify({ ...lines[1], person: undefined })).not.toContain('Ana');
  });

  it('never offers the balance or a reward from the copy', async () => {
    const net = { now: answering };
    fakeSdk(net);
    await timed(readCard(ANA));
    net.now = stalled;
    const read = (await timed(readCard(ANA))).value;
    expect(read.kind).toBe('remembered');
    expect(JSON.stringify(read)).not.toMatch(/balance|rewards|standing/);
  });

  it('keeps the least it can, on this device only - nothing personal in synced settings', async () => {
    const { config, synced } = fakeSdk({ now: answering });
    await timed(scanCard(ANA));
    await settle();
    const kept = config.get(KNOWN_CARDS_KEY) as KnownCard[];
    expect(kept).toHaveLength(1);
    expect(Object.keys(kept[0]!).sort()).toEqual(['firstName', 'key', 'memberId', 'seenAt']);
    expect(kept[0]).toMatchObject({ memberId: 'm-ana', firstName: 'Ana' });
    // Not the card code, not the surname.
    expect(JSON.stringify([...config])).not.toMatch(/LY-|0123456789ABCDEF|Peeters/);
    expect(synced.size).toBe(0);
  });

  it('is forgotten when the member is erased, when the server refuses the card, and on sign-out', async () => {
    const net = { now: answering };
    const { config, store } = fakeSdk(net);
    await timed(scanCard(ANA));
    await settle();
    await forgetMember(store, 'm-ana');
    expect(config.has(KNOWN_CARDS_KEY)).toBe(false);

    await timed(scanCard(ANA));
    await settle();
    expect(config.has(KNOWN_CARDS_KEY)).toBe(true);
    net.now = async () => Promise.reject(Object.assign(new Error('No card with that code.'), { status: 404 }));
    expect((await timed(scanCard(ANA))).value?.message).toBe('No card with that code.');
    await settle();
    expect(config.has(KNOWN_CARDS_KEY)).toBe(false);

    net.now = answering;
    await timed(scanCard(BEN));
    await settle();
    expect(config.has(KNOWN_CARDS_KEY)).toBe(true);
    await clearKnownCards(store);
    expect(config.has(KNOWN_CARDS_KEY)).toBe(false);
  });
});
