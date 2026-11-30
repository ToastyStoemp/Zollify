import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Sdk } from '@zollify/sdk';
import { BOOKING_BUDGET_MS, NO_CONNECTION_SCAN, SCAN_BUDGET_MS, SERVER_BACKOFF_MS, SHEET_BUDGET_MS, askAtTill, isNoAnswer, resetTillServer, scanLabel, serverIsBack } from '../till-server';
import { clearSdk, setSdk } from '../runtime';

/**
 * A store's till on a connection that never answers: an artist's label
 * scanned, the Workshop and Rent sheets, a walk-in booking - each answers
 * within its budget, the ones after the first do not wait at all, and the
 * server is asked again once a sync went through.
 */

type Answer = (path: string) => Promise<unknown>;
const stalled: Answer = () => new Promise(() => undefined);

function fakeSdk(answer: { now: Answer }) {
  const asked: string[] = [];
  const ask = (path: string) => (asked.push(path), answer.now(path));
  setSdk({ http: { post: ask, get: ask }, ui: { toast: () => undefined } } as unknown as Sdk);
  return { asked };
}

async function timed<T>(work: Promise<T>): Promise<{ ms: number; value: T | undefined; error: unknown }> {
  const start = Date.now();
  let done = false;
  let value: T | undefined;
  let error: unknown;
  void work.then(
    (v) => ((done = true), (value = v)),
    (e) => ((done = true), (error = e)),
  );
  for (await vi.advanceTimersByTimeAsync(0); !done; ) await vi.advanceTimersByTimeAsync(25);
  return { ms: Date.now() - start, value, error };
}

beforeEach(() => {
  vi.useFakeTimers();
  resetTillServer();
});
afterEach(() => {
  clearSdk();
  vi.useRealTimers();
});

describe('an artist label scanned while the server does not answer', () => {
  it('gives the till back within the budget, saying why rather than "no such product"', async () => {
    fakeSdk({ now: stalled });
    const { ms, value } = await timed(scanLabel('ART-123'));
    expect(ms).toBeLessThanOrEqual(SCAN_BUDGET_MS + 25);
    expect(value).toEqual({ handled: true, message: NO_CONNECTION_SCAN });
  });

  it('does not make the next scans wait, and asks again after the back-off or a sync', async () => {
    const net = { now: stalled };
    const { asked } = fakeSdk(net);
    await timed(scanLabel('ART-1'));
    const next = await timed(scanLabel('ART-2'));
    expect(next.ms).toBe(0);
    expect(asked).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(SERVER_BACKOFF_MS);
    await timed(scanLabel('ART-3'));
    expect(asked).toHaveLength(2);

    net.now = async () => ({ productId: 'p1', variantId: null, consignorName: 'Mia', autoShared: false, priced: true });
    serverIsBack();
    const back = await timed(scanLabel('ART-4'));
    expect(back.value).toEqual({ productId: 'p1', variantId: null, message: "Added Mia's item" });
  });

  it('leaves a loyalty card to the loyalty module without asking the server', async () => {
    const { asked } = fakeSdk({ now: stalled });
    const { ms, value } = await timed(scanLabel('LY-0123456789ABCDEF'));
    expect(ms).toBe(0);
    expect(value).toBeNull();
    expect(asked).toHaveLength(0);
  });

  it('still says "not an artist\'s item" when the server answers 404', async () => {
    fakeSdk({ now: () => Promise.reject(Object.assign(new Error('not found'), { status: 404 })) });
    expect((await timed(scanLabel('NOPE'))).value).toBeNull();
    // A refusal is an answer: the server is there, the next scan asks it.
    const { asked } = fakeSdk({ now: stalled });
    await timed(scanLabel('NEXT'));
    expect(asked).toHaveLength(1);
  });
});

describe('the Workshop and Rent sheets, and a walk-in booking', () => {
  it('answer within their budgets with "no answer", and late answers are dropped', async () => {
    fakeSdk({ now: stalled });
    const sheet = await timed(askAtTill(SHEET_BUDGET_MS, () => stalled('till/workshops')));
    expect(sheet.ms).toBeLessThanOrEqual(SHEET_BUDGET_MS + 25);
    expect(isNoAnswer(sheet.error)).toBe(true);

    resetTillServer();
    let late = false;
    const booking = await timed(askAtTill(BOOKING_BUDGET_MS, () => new Promise((r) => setTimeout(() => ((late = true), r('booked')), BOOKING_BUDGET_MS + 1000))));
    expect(booking.ms).toBeLessThanOrEqual(BOOKING_BUDGET_MS + 25);
    expect(isNoAnswer(booking.error)).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(late).toBe(true);
    expect(booking.value).toBeUndefined();
  });
});
