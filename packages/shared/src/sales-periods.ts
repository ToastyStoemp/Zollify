import type { SalesEvent, Transaction } from './types';
import { fmtPrice } from './money';
import { baseValueOf, needsRateLookup } from './booked-base';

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
  /** Conventions with sales, most recently sold at first - what "last" can be switched to. */
  conventions: Pick<SalesEvent, 'id' | 'name' | 'edition' | 'dateStart' | 'dateEnd'>[];
  /** The title and variant each key last sold under - names a product removed from the catalogue since. */
  titles: Map<string, { title: string; variantLabel?: string }>;
  /** With `inBase`: sales in another currency that had no rate to convert at (offline, say), so they count at their catalogue figure. */
  unconverted: number;
}

/** Everything in one currency: each sale at its day's market rate, as History's base view and the books read it. */
export interface InBase {
  base: string;
  /** The rate looked up for this sale's date, 1 charged unit = rate base units - for sales that carry no rate of their own. */
  rateFor?: (tx: Transaction) => number | null | undefined;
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
export function periodSales(
  transactions: Iterable<Transaction>,
  events: Iterable<Pick<SalesEvent, 'id' | 'name' | 'kind' | 'edition' | 'dateStart' | 'dateEnd'>>,
  now: Date | number = Date.now(),
  /** A convention to tally under "last" instead of the most recent one. */
  pickedEventId?: string | null,
  /** Book every amount in one currency. Without it, takings stay per currency. */
  inBase?: InBase,
): PeriodSales {
  const year = (typeof now === 'number' ? new Date(now) : now).getFullYear();
  const conventions = new Map([...events].filter((e) => e.kind !== 'store').map((e) => [e.id, e]));
  const live = [...transactions].filter((tx) => !tx.revertedAt && !tx.testRun);

  // The last convention is the one sold at most recently - it may still be on.
  const latestSale = new Map<string, number>();
  for (const tx of live) if (conventions.has(tx.eventId) && tx.timestamp > (latestSale.get(tx.eventId) ?? -Infinity)) latestSale.set(tx.eventId, tx.timestamp);
  const soldAt = [...latestSale].sort((a, b) => b[1] - a[1]).map(([id]) => id);
  const lastEventId = pickedEventId && latestSale.has(pickedEventId) ? pickedEventId : (soldAt[0] ?? null);
  const titles = new Map<string, { title: string; variantLabel?: string }>();

  const byKey: Record<SalesPeriod, Map<string, SalesTally>> = { last: new Map(), year: new Map(), all: new Map() };
  const add = (map: Map<string, SalesTally>, key: string, qty: number, cur: string, amount: number): void => {
    const t = map.get(key) ?? map.set(key, emptyTally()).get(key)!;
    t.units += qty;
    t.revenue[cur] = (t.revenue[cur] ?? 0) + amount;
  };
  let unconverted = 0;
  const base = inBase?.base.toUpperCase();
  for (const tx of live) {
    const inYear = new Date(tx.timestamp).getFullYear() === year;
    const inLast = tx.eventId === lastEventId;
    // In base: the sale's total at its day's rate, shared out over its lines by
    // their (discounted) line totals, so the lines add up to exactly the sale.
    let saleInBase = 0;
    let weightSum = 0;
    if (base) {
      const rate = inBase!.rateFor?.(tx);
      saleInBase = baseValueOf(tx, base, rate);
      weightSum = tx.items.reduce((s, i) => s + (i.baseLineTotal ?? i.lineTotal), 0);
      const book = (tx.baseCurrency ?? tx.currency).toUpperCase();
      if (needsRateLookup(tx, base) && !(rate && rate > 0) && !(book === base && tx.baseTotal != null)) unconverted += 1;
    }
    for (const item of tx.items) {
      const key = salesKey(item.pid, item.vid);
      if (!titles.has(key)) titles.set(key, { title: item.title, variantLabel: item.variantLabel });
      const based = item.baseLineTotal != null && !!tx.baseCurrency;
      const cur = base ?? (based ? tx.baseCurrency! : tx.currency).toUpperCase();
      const amount = base
        ? weightSum
          ? (saleInBase * (item.baseLineTotal ?? item.lineTotal)) / weightSum
          : 0
        : based
          ? item.baseLineTotal!
          : item.lineTotal;
      add(byKey.all, key, item.qty, cur, amount);
      if (inYear) add(byKey.year, key, item.qty, cur, amount);
      if (inLast) add(byKey.last, key, item.qty, cur, amount);
    }
  }
  const brief = (id: string) => {
    const e = conventions.get(id)!;
    return { id: e.id, name: e.name, edition: e.edition, dateStart: e.dateStart, dateEnd: e.dateEnd };
  };
  return { lastEvent: lastEventId ? brief(lastEventId) : null, year, byKey, conventions: soldAt.map(brief), titles, unconverted };
}
