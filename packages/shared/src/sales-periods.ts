import type { SalesEvent, Transaction } from './types';
import { fmtPrice } from './money';

/**
 * Sales per catalogue item over three windows people ask about: the last
 * convention, this calendar year, and all time. Keyed like stock - "pid:vid",
 * with '' for a product without variants - so a view can add variants up into
 * a product, and products into a type.
 */

export type SalesPeriod = 'last' | 'year' | 'all';

export interface SalesTally {
  units: number;
  /** Takings per currency: a booth that sells in CHF and EUR has two figures, never one made-up sum. */
  revenue: Record<string, number>;
}

export interface PeriodSales {
  /** The convention "last" covers: the one with the most recent sale. Stores never count. Null when none sold anything. */
  lastEvent: Pick<SalesEvent, 'id' | 'name' | 'edition' | 'dateStart' | 'dateEnd'> | null;
  /** The calendar year "year" covers. */
  year: number;
  byKey: Record<SalesPeriod, Map<string, SalesTally>>;
}

export const emptyTally = (): SalesTally => ({ units: 0, revenue: {} });

export function addTally(into: SalesTally, from: SalesTally | undefined): SalesTally {
  if (!from) return into;
  into.units += from.units;
  for (const [cur, amount] of Object.entries(from.revenue)) into.revenue[cur] = (into.revenue[cur] ?? 0) + amount;
  return into;
}

/** The tally of several keys together - a product's variants, or a type's products. */
export function sumTallies(map: Map<string, SalesTally>, keys: Iterable<string>): SalesTally {
  const out = emptyTally();
  for (const k of keys) addTally(out, map.get(k));
  return out;
}

/** "CHF 120.00 + EUR 40.00", or '' when nothing was taken. */
export function fmtRevenue(t: SalesTally): string {
  return Object.entries(t.revenue)
    .filter(([, n]) => Math.abs(n) >= 0.005)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([cur, n]) => fmtPrice(n, cur))
    .join(' + ');
}

const salesKey = (pid: string, vid: string | null | undefined): string => `${pid}:${vid ?? ''}`;

/**
 * Works the three windows out from real sales. Reverted sales do not count.
 * A line is booked in the event's base currency when it was charged in a
 * converted local one, as the books and the prep planner read it.
 */
export function periodSales(transactions: Iterable<Transaction>, events: Iterable<Pick<SalesEvent, 'id' | 'name' | 'kind' | 'edition' | 'dateStart' | 'dateEnd'>>, now: Date | number = Date.now()): PeriodSales {
  const year = (typeof now === 'number' ? new Date(now) : now).getFullYear();
  const conventions = new Map([...events].filter((e) => e.kind !== 'store').map((e) => [e.id, e]));
  const live = [...transactions].filter((tx) => !tx.revertedAt && !tx.testRun);

  // The last convention is the one sold at most recently - it may still be on.
  let lastEventId: string | null = null;
  let lastAt = -Infinity;
  for (const tx of live) {
    if (conventions.has(tx.eventId) && tx.timestamp > lastAt) {
      lastAt = tx.timestamp;
      lastEventId = tx.eventId;
    }
  }

  const byKey: Record<SalesPeriod, Map<string, SalesTally>> = { last: new Map(), year: new Map(), all: new Map() };
  const add = (map: Map<string, SalesTally>, key: string, qty: number, cur: string, amount: number): void => {
    const t = map.get(key) ?? map.set(key, emptyTally()).get(key)!;
    t.units += qty;
    t.revenue[cur] = (t.revenue[cur] ?? 0) + amount;
  };
  for (const tx of live) {
    const inYear = new Date(tx.timestamp).getFullYear() === year;
    const inLast = tx.eventId === lastEventId;
    for (const item of tx.items) {
      const key = salesKey(item.pid, item.vid);
      const based = item.baseLineTotal != null && !!tx.baseCurrency;
      const cur = (based ? tx.baseCurrency! : tx.currency).toUpperCase();
      const amount = based ? item.baseLineTotal! : item.lineTotal;
      add(byKey.all, key, item.qty, cur, amount);
      if (inYear) add(byKey.year, key, item.qty, cur, amount);
      if (inLast) add(byKey.last, key, item.qty, cur, amount);
    }
  }
  const last = lastEventId ? conventions.get(lastEventId)! : null;
  return {
    lastEvent: last ? { id: last.id, name: last.name, edition: last.edition, dateStart: last.dateStart, dateEnd: last.dateEnd } : null,
    year,
    byKey,
  };
}
