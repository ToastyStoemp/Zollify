import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CASH_SPENT_BUDGET_MS, expensesOf, isProvisional, loadCashSpent, type CashSpent } from '../cash-spent';

/**
 * The cash-up on a stalled connection: never a silent 0 for the cash spent.
 * A figure read before comes back with its time and makes the expected
 * amount provisional; with none, the figure is "unknown", not zero.
 */

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};

const never = (): Promise<unknown> => new Promise(() => undefined);
const parking = { id: 'e1', amount: 12, currency: 'EUR', createdBy: 'u1', vendor: 'Parking', category: 'travel' };

beforeEach(() => {
  store.clear();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

async function timed(work: Promise<CashSpent>): Promise<{ ms: number; value: CashSpent }> {
  const start = Date.now();
  let value: CashSpent | null = null;
  void work.then((v) => (value = v));
  for (await vi.advanceTimersByTimeAsync(0); !value; ) await vi.advanceTimersByTimeAsync(50);
  return { ms: Date.now() - start, value };
}

describe('cash spent at the cash-up', () => {
  it('is "unknown" within the budget when the server never answers and nothing was read before - not 0', async () => {
    const { ms, value } = await timed(loadCashSpent(never, 'acc', 'ev'));
    expect(ms).toBeLessThanOrEqual(CASH_SPENT_BUDGET_MS + 50);
    expect(value).toEqual({ kind: 'unknown' });
    expect(isProvisional(value)).toBe(true);
  });

  it('falls back to the last figure read on this device, with its time, and marks it provisional', async () => {
    vi.setSystemTime(new Date('2026-11-28T14:02:00Z'));
    const live = await timed(loadCashSpent(async () => ({ expenses: [parking] }), 'acc', 'ev'));
    expect(live.value.kind).toBe('live');
    expect(isProvisional(live.value)).toBe(false);

    vi.setSystemTime(new Date('2026-11-28T18:30:00Z'));
    const { value } = await timed(loadCashSpent(never, 'acc', 'ev'));
    expect(value).toEqual({ kind: 'stale', expenses: [parking], at: Date.parse('2026-11-28T14:02:00Z') });
    expect(expensesOf(value)).toEqual([parking]);
    expect(isProvisional(value)).toBe(true);
  });

  it('keeps each event and account apart', async () => {
    await timed(loadCashSpent(async () => ({ expenses: [parking] }), 'acc', 'ev'));
    expect((await timed(loadCashSpent(never, 'acc', 'other'))).value).toEqual({ kind: 'unknown' });
    expect((await timed(loadCashSpent(never, 'acc2', 'ev'))).value).toEqual({ kind: 'unknown' });
  });

  it('takes nothing off, firmly, when the server says there is no ledger (tax module off)', async () => {
    const off = () => Promise.reject(Object.assign(new Error('not found'), { status: 404 }));
    const { value } = await timed(loadCashSpent(off, 'acc', 'ev'));
    expect(value).toEqual({ kind: 'off' });
    expect(isProvisional(value)).toBe(false);
  });
});
