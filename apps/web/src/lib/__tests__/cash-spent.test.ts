import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CASH_SPENT_BUDGET_MS, cashOutItems, cashSpentFor, expectedInBox, expensesOf, isProvisional, loadCashSpent, type CashSpent } from '../cash-spent';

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

describe('cash paid out for an expense still waiting on this device', () => {
  const pretzels = { id: 'q1', eventId: 'ev', amount: 7.5, currency: 'EUR', createdBy: 'u2', vendor: 'Pretzels', category: 'food' };
  const float = 100;
  const cashTaken = 250;
  const expectedWith = (spent: CashSpent, local: Parameters<typeof cashOutItems>[1], seller = '') =>
    expectedInBox(float, cashTaken, cashSpentFor(cashOutItems(spent, local, 'ev'), seller, 'EUR').total);

  it('gives the same expected cash whether the expense waits on the phone or the server has it', () => {
    const waiting = expectedWith({ kind: 'live', expenses: [parking], at: 1000 }, [pretzels]);
    const sent = expectedWith({ kind: 'live', expenses: [parking, { ...pretzels }], at: 3000 }, []);
    expect(waiting).toBe(100 + 250 - 12 - 7.5);
    expect(sent).toBe(waiting);
    // Offline the whole time, never read from the server: what waits is still taken off.
    expect(expectedWith({ kind: 'unknown' }, [pretzels])).toBe(100 + 250 - 7.5);
    // The last figure read, plus what waits.
    expect(expectedWith({ kind: 'stale', expenses: [parking], at: 1000 }, [pretzels])).toBe(waiting);
  });

  it('counts an expense once while both lists name it, and through the moment it is sent', () => {
    const sentAt = 2000;
    const justSent = { ...pretzels, sentAt };
    // The server was asked before the send: its answer cannot hold it yet - the device's copy counts.
    expect(expectedWith({ kind: 'live', expenses: [parking], at: 1500 }, [justSent])).toBe(100 + 250 - 12 - 7.5);
    // Both name it: once.
    expect(expectedWith({ kind: 'live', expenses: [parking, pretzels], at: 2500 }, [justSent])).toBe(100 + 250 - 12 - 7.5);
    expect(expectedWith({ kind: 'stale', expenses: [parking, pretzels], at: 1500 }, [pretzels])).toBe(100 + 250 - 12 - 7.5);
    // Asked after the send and the server no longer has it (an admin deleted it there): the server wins.
    expect(expectedWith({ kind: 'live', expenses: [parking], at: 2500 }, [justSent])).toBe(100 + 250 - 12);
  });

  it('marks what waits, keeps to the event and the drawer, and never adds another currency', () => {
    const items = cashOutItems({ kind: 'live', expenses: [parking], at: 1 }, [pretzels, { ...pretzels, id: 'q2', eventId: 'other' }, { ...pretzels, id: 'q3', currency: 'CHF' }], 'ev');
    expect(items.map((e) => [e.id, e.waiting])).toEqual([['e1', false], ['q1', true], ['q3', true]]);
    expect(cashSpentFor(items, 'u2', 'EUR')).toMatchObject({ total: 7.5, otherCurrency: 1, waiting: 1 });
    expect(cashSpentFor(items, 'u1', 'EUR').total).toBe(12);
  });
});
