import { computed, ref } from 'vue';
import { localIsoDay, needsRateLookup, periodSales, type Transaction } from '@zollify/shared';
import { currentAccount } from '../session';
import { fetchHistoricalRates } from './exchange-rate';
import { visibleEvents } from './sales-events';
import { recentTransactions } from './transactions';

/**
 * Sales per catalogue item - last convention, this year, all time - with
 * every amount in the account's base currency, the way History's base view
 * and the books count it: a sale at the market rate the till recorded with
 * it, else at the rate for its own date (looked up below), and only failing
 * both at its catalogue figure.
 */

/** The account's own currency: what Analytics and the product editor count takings in. */
export const salesBase = computed(() => (currentAccount.value?.profile.defaultCurrency ?? 'CHF').toUpperCase());

/** Looked-up day rates, `<date>:<charged currency>` → base units per charged unit. */
const dayRates = ref<Map<string, number>>(new Map());
/** The base those rates convert into; a changed account currency starts them afresh. */
let ratesBase = '';
const rateKey = (tx: Pick<Transaction, 'timestamp' | 'currency'>): string => `${localIsoDay(tx.timestamp)}:${tx.currency}`;
const rateFor = (tx: Transaction): number | undefined => (ratesBase === salesBase.value ? dayRates.value.get(rateKey(tx)) : undefined);

let asked = 0;
/**
 * Looks up the day rates the sales still need - only those that carry none of
 * their own and are in another currency. Past days are kept on the device, so
 * this costs a round trip only for days it has not seen. Offline it gives up
 * quietly; those sales count at their catalogue figure until it is back.
 */
export async function refreshSalesRates(): Promise<void> {
  const mine = ++asked;
  const base = salesBase.value;
  if (base !== ratesBase) {
    ratesBase = base;
    dayRates.value = new Map();
  }
  const byCurrency = new Map<string, Set<string>>();
  for (const tx of recentTransactions.value) {
    if (tx.revertedAt || !needsRateLookup(tx, base) || rateFor(tx)) continue;
    const dates = byCurrency.get(tx.currency) ?? new Set<string>();
    dates.add(localIsoDay(tx.timestamp));
    byCurrency.set(tx.currency, dates);
  }
  if (!byCurrency.size) return;
  const found = await Promise.all([...byCurrency].map(async ([cur, dates]) => [cur, await fetchHistoricalRates(cur, base, [...dates])] as const));
  // The latest ask wins, and a base changed meanwhile makes these rates the wrong ones.
  if (mine !== asked || base !== salesBase.value) return;
  const next = new Map(dayRates.value);
  for (const [cur, rates] of found) for (const [date, rate] of rates) next.set(`${date}:${cur}`, rate);
  dayRates.value = next;
}

/** The three windows, in base. `pickedEventId` swaps the convention "last" covers (Analytics' picker). */
export function salesInBase(pickedEventId: string | null = null) {
  return periodSales(recentTransactions.value, visibleEvents.value, Date.now(), pickedEventId, { base: salesBase.value, rateFor });
}

/** What each catalogue item sold - the product editor's table and the Products list's lifetime count. */
export const productSales = computed(() => salesInBase());
