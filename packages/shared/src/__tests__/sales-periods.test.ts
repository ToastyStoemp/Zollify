import { describe, expect, it } from 'vitest';
import type { Transaction, TxItem } from '../types';
import { fmtRevenue, periodSales, sumTallies } from '../sales-periods';

const item = (pid: string, vid: string | null, qty: number, lineTotal: number, extra: Partial<TxItem> = {}): TxItem => ({ pid, vid, title: pid, qty, unitPrice: lineTotal / qty, lineTotal, ...extra });
const tx = (id: string, eventId: string, at: string, items: TxItem[], extra: Partial<Transaction> = {}): Transaction =>
  ({ id, eventId, deviceId: 'd', timestamp: new Date(at).getTime(), method: 'cash', payments: [], items, discounts: [], total: items.reduce((s, i) => s + i.lineTotal, 0), currency: 'CHF', ...extra }) as Transaction;

const events = [
  { id: 'con25', name: 'Fantasy Basel', edition: '2025' },
  { id: 'con26', name: 'Comic Con', dateStart: '2026-10-01' },
  { id: 'store', name: 'Shop', kind: 'store' as const },
];
const now = new Date('2026-11-30T12:00:00');

describe('periodSales', () => {
  const txs = [
    tx('a', 'con25', '2025-05-01T10:00:00', [item('p', '', 2, 20)]),
    tx('b', 'con26', '2026-10-01T10:00:00', [item('p', '', 1, 10), item('q', 'v1', 3, 45)]),
    // A later store sale does not make the store the "last con".
    tx('c', 'store', '2026-11-20T10:00:00', [item('p', '', 5, 50)]),
    // Reverted and test sales never count.
    tx('d', 'con26', '2026-10-02T10:00:00', [item('p', '', 9, 90)], { revertedAt: 1 }),
    tx('e', 'con26', '2026-10-02T11:00:00', [item('p', '', 9, 90)], { testRun: 'r' }),
  ];
  const s = periodSales(txs, events, now);

  it('picks the convention sold at most recently, never a store', () => {
    expect(s.lastEvent?.id).toBe('con26');
    expect(s.year).toBe(2026);
  });

  it('tallies the last con, the year and all time', () => {
    expect(s.byKey.last.get('p:')?.units).toBe(1);
    expect(s.byKey.year.get('p:')?.units).toBe(6);
    expect(s.byKey.all.get('p:')?.units).toBe(8);
    expect(s.byKey.all.get('p:')?.revenue).toEqual({ CHF: 80 });
    expect(s.byKey.last.get('q:v1')).toEqual({ units: 3, revenue: { CHF: 45 } });
  });

  it('adds keys together, e.g. a type', () => {
    expect(sumTallies(s.byKey.year, ['p:', 'q:v1'])).toEqual({ units: 9, revenue: { CHF: 105 } });
  });

  it('books converted sales in the base currency and keeps currencies apart', () => {
    const mixed = periodSales(
      [
        tx('x', 'con26', '2026-10-01T10:00:00', [item('p', '', 1, 100, { baseLineTotal: 10 })], { currency: 'SEK', baseCurrency: 'CHF' }),
        tx('y', 'con25', '2025-05-01T10:00:00', [item('p', '', 1, 12)], { currency: 'eur' }),
      ],
      events,
      now,
    );
    expect(mixed.byKey.all.get('p:')?.revenue).toEqual({ CHF: 10, EUR: 12 });
    expect(fmtRevenue(mixed.byKey.all.get('p:')!)).toBe('CHF 10.00 + EUR 12.00');
  });

  it('lists the cons sold at, newest first, and can tally another one', () => {
    expect(s.conventions.map((e) => e.id)).toEqual(['con26', 'con25']);
    const picked = periodSales(txs, events, now, 'con25');
    expect(picked.lastEvent?.id).toBe('con25');
    expect(picked.byKey.last.get('p:')?.units).toBe(2);
    // A con with no sales cannot be picked; the latest one stands.
    expect(periodSales(txs, events, now, 'store').lastEvent?.id).toBe('con26');
  });

  it('keeps the title each item sold under', () => {
    expect(s.titles.get('q:v1')?.title).toBe('q');
  });

  it('books everything in one base currency, at each sale\'s day rate, split over its lines', () => {
    const sek = tx('x', 'con26', '2026-10-01T10:00:00', [item('p', '', 1, 30, { baseLineTotal: 3 }), item('q', 'v1', 1, 70, { baseLineTotal: 7 })], {
      currency: 'SEK',
      baseCurrency: 'CHF',
      baseTotal: 10,
      total: 100,
      marketRate: { rate: 12.5, at: 0 },
    });
    const eur = tx('y', 'con25', '2025-05-01T10:00:00', [item('p', '', 1, 20)], { currency: 'EUR' });
    const s2 = periodSales([sek, eur], events, now, null, { base: 'CHF', rateFor: (t) => (t.id === 'y' ? 0.95 : null) });
    // 100 SEK at the till's 12.5 = CHF 8, shared 30:70 by the lines; EUR 20 at the looked-up 0.95 = CHF 19.
    expect(s2.byKey.all.get('p:')?.revenue).toEqual({ CHF: 2.4 + 19 });
    expect(s2.byKey.all.get('q:v1')?.revenue.CHF).toBeCloseTo(5.6);
    expect(s2.unconverted).toBe(0);
    expect(fmtRevenue(s2.byKey.all.get('p:')!)).toBe('CHF 21.40');
  });

  it('counts the sales it had no rate for', () => {
    const eur = tx('y', 'con25', '2025-05-01T10:00:00', [item('p', '', 1, 20)], { currency: 'EUR' });
    expect(periodSales([eur], events, now, null, { base: 'CHF' }).unconverted).toBe(1);
  });

  it('has no last con when only a store sold', () => {
    expect(periodSales([tx('c', 'store', '2026-11-20T10:00:00', [item('p', '', 1, 10)])], events, now).lastEvent).toBeNull();
  });
});
