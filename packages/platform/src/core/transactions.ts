import { computed, reactive, ref } from 'vue';
import type { SaleEvent } from '@zollify/sdk';
import { isReceiptLineLink, type PaymentLeg, type Transaction, type TxItem } from '@zollify/shared';
import { openCoreDb, type CoreDb } from './db';
import { getAccount } from '../session';
import { transactWithOutbox } from './outbox';
import { toPlain } from './plain';
import { deviceId } from './device';
import { getProduct } from './catalog';
import { isTestEvent } from './sales-events';
import { TEST_CLEARED_AT_KEY, loadAccountTestState, testState } from './test-state';

/**
 * Recorded sales.
 *
 * Core persists these rather than POS, because a sale is account data that
 * outlives any module: Tax reads it, History shows it, a backup must contain
 * it, and it has to survive POS being switched off. POS announces a sale; core
 * is what remembers it.
 */

const transactions = reactive(new Map<string, Transaction>());
const loaded = ref(false);

function requireAccountId(): string {
  const account = getAccount();
  if (!account) throw new Error('Transactions were used while signed out.');
  return account.accountId;
}

/**
 * Loads every sale. Totals over "all events" must see the whole history; a
 * cap of the most recent rows silently under-reported years of takings.
 * A few thousand small records is well within what a phone holds.
 */
export async function loadTransactions(): Promise<void> {
  const db = openCoreDb(requireAccountId());
  const rows = await db.transactions.orderBy('timestamp').reverse().toArray();
  await loadAccountTestState(db);
  transactions.clear();
  for (const row of rows) transactions.set(row.id, row);
  loaded.value = true;
}

export const transactionsLoaded = computed(() => loaded.value);

/**
 * The real sales, most recent first. Test sales (see test-mode.ts) are left
 * out here, so takings, reports, exports, stock planning and every module
 * that reads sales never see one; the few places that show them ask for
 * `testTransactions`.
 */
export const recentTransactions = computed(() =>
  [...transactions.values()].filter((t) => !t.testRun).sort((a, b) => b.timestamp - a.timestamp),
);

/** Test sales, most recent first - shown under the test event only. */
export const testTransactions = computed(() =>
  [...transactions.values()].filter((t) => !!t.testRun).sort((a, b) => b.timestamp - a.timestamp),
);

/**
 * What stock is worked out from: the real sales, plus the test sales of a run
 * still going. Ending a run (turning test mode off) takes its sales back out,
 * so whatever they sold is on hand again without a write.
 */
export const stockTransactions = computed(() =>
  [...transactions.values()].filter((t) => !t.testRun || !testState.endedRuns.has(t.testRun)),
);

/** An event's sales: the test sales for the test event, the real ones for any other. */
export function transactionsOfEvent(eventId: string): Transaction[] {
  return (isTestEvent(eventId) ? testTransactions.value : recentTransactions.value).filter((t) => t.eventId === eventId);
}

export function getTransaction(id: string): Transaction | undefined {
  return transactions.get(id);
}

/** Money handled in integer minor units, then converted once - see cart totals. */
function toMinor(value: number): number {
  return Math.round(value * 100);
}

/** The till's snapshot, minus a per-line discount list that doesn't pair with the items. */
function asChargedFor(snap: NonNullable<SaleEvent['asCharged']>, itemCount: number): NonNullable<Transaction['asCharged']> {
  const { lineDiscounts, ...rest } = snap;
  return lineDiscounts && lineDiscounts.length === itemCount ? { ...rest, lineDiscounts } : rest;
}

/**
 * Turns the SDK's cross-module `sale` announcement into a stored Transaction.
 *
 * The SDK event is deliberately a smaller shape than `Transaction` - it is the
 * contract other modules consume, and widening it would make every subscriber
 * depend on storage details. The mapping lives here instead.
 *
 * `consignorOf` names the consignment artist an item belongs to right now; it
 * is copied onto the line so the sale stays theirs whatever happens to the
 * product later.
 */
export function saleToTransaction(
  sale: SaleEvent,
  device: string,
  consignorOf: (productId: string) => string | undefined = () => undefined,
): Transaction {
  const items: TxItem[] = sale.lines.map((line) => ({
    ...withConsignor(line.consignorId ?? consignorOf(line.productId)),
    ...(typeof line.commissionPct === 'number' ? { commissionPct: line.commissionPct } : {}),
    ...(line.ref ? { ref: { moduleId: line.ref.moduleId, kind: line.ref.kind, id: line.ref.id } } : {}),
    ...(isReceiptLineLink(line.link) ? { link: { label: line.link.label, path: line.link.path } } : {}),
    pid: line.productId,
    vid: line.variantId ?? null,
    title: line.name,
    qty: line.qty,
    unitPrice: line.unitPrice,
    // Trust the emitter's figure: it already reflects discounts spread across
    // the basket. Recomputing here is what made receipts disagree with their
    // own total.
    lineTotal: line.lineTotal ?? (toMinor(line.unitPrice) * line.qty) / 100,
  }));

  // A split sale carries its own legs; anything else is one leg for the
  // whole amount. A custom method (TWINT, PayPal…) is card-like money: not in
  // the cash box. A sale given away took no money at all, so it has no legs.
  const method = sale.payment.method ?? (sale.payment.provider === 'manual' ? 'cash' : 'card');
  const legs: PaymentLeg[] = method === 'free'
    ? []
    : sale.payment.legs?.length
    ? sale.payment.legs.map((l) => ({ kind: l.kind, amount: l.amount, provider: l.provider, ...(l.settled ? { settled: l.settled } : {}), ...rateSourceOf(l.kind === 'card' ? (l.rateSource ?? sale.payment.rateSource) : undefined) }))
    : [
        {
          kind: method === 'cash' ? 'cash' : 'card',
          amount: sale.total,
          provider: sale.payment.provider,
          txRef: sale.payment.txRef,
          cardBrand: sale.payment.cardBrand,
          ...(sale.payment.settled ? { settled: sale.payment.settled } : {}),
          ...rateSourceOf(method === 'cash' ? undefined : sale.payment.rateSource),
        },
      ];

  return {
    id: sale.saleId,
    // A sale made with no active event still has to be recorded; filing it
    // under '' keeps it visible in History rather than dropping it.
    eventId: sale.eventId ?? '',
    deviceId: device,
    timestamp: sale.at,
    method,
    payments: legs,
    items,
    discounts: [],
    total: sale.total,
    // ISO codes are upper case; an event whose currency was once typed as
    // "Eur" split every per-currency total in two ("EUR" and "Eur").
    currency: sale.currency.toUpperCase(),
    ...(sale.receiptToken ? { receiptToken: sale.receiptToken } : {}),
    ...(sale.asCharged && sale.asCharged.listTotals.length === items.length ? { asCharged: asChargedFor(sale.asCharged, items.length) } : {}),
    ...(sale.tax && sale.tax.rates.length === items.length ? { tax: sale.tax } : {}),
    // Only set when the sale was converted; an unconverted sale leaves these
    // absent rather than duplicating its own currency into them.
    ...(sale.baseCurrency && sale.baseCurrency.toUpperCase() !== sale.currency.toUpperCase()
      ? {
          baseCurrency: sale.baseCurrency.toUpperCase(),
          baseTotal: sale.baseTotal,
          exchangeRate: sale.exchangeRate,
          ...(sale.marketRate && sale.marketRate.rate > 0 ? { marketRate: { rate: sale.marketRate.rate, at: sale.marketRate.at } } : {}),
        }
      : {}),
  };
}

/** Only the two known values are kept: the field says which rate a card was charged at, nothing else. */
const rateSourceOf = (source: unknown): Pick<PaymentLeg, 'rateSource'> => (source === 'market' || source === 'none' ? { rateSource: source } : {});

const withConsignor = (consignorId: string | undefined): Pick<TxItem, 'consignorId'> => (consignorId ? { consignorId } : {});

const RECEIPT_SEQ_KEY = 'core.receiptSeq';
/** Test sales count in a series of their own, so the real numbers stay gap-free. */
const TEST_RECEIPT_SEQ_KEY = 'core.testReceiptSeq';

/** The series a till numbers its receipts in: the end of its device id, readable on paper. */
export const receiptSeries = (device: string): string => device.replace(/-/g, '').slice(-6).toUpperCase();

/**
 * The next receipt number on this till, taken inside the write that records
 * the sale so no number is used twice or skipped. One series per till keeps
 * numbering gap-free offline; a device never shares its counter, so the
 * counter is a local setting, not a synced one.
 */
async function nextReceiptNumber(db: CoreDb, device: string, test = false): Promise<string> {
  const key = test ? TEST_RECEIPT_SEQ_KEY : RECEIPT_SEQ_KEY;
  const row = await db.settings.get(key);
  const n = (typeof row?.value === 'number' ? row.value : 0) + 1;
  await db.settings.put({ key, value: n });
  return `${test ? 'TEST-' : ''}${receiptSeries(device)}-${String(n).padStart(4, '0')}`;
}

export async function recordSale(sale: SaleEvent): Promise<Transaction> {
  const db = openCoreDb(requireAccountId());
  const who = getAccount();
  const device = await deviceId();
  // A sale into the test event is a test sale, whoever rang it up: logged,
  // shown under that event, never counted as takings.
  const testRun = isTestEvent(sale.eventId) ? (testState.run ?? 'outside-test-mode') : undefined;
  const base = toPlain({
    ...saleToTransaction(sale, device, (id) => getProduct(id)?.consignorId),
    // The server stamps this too, from the signed-in user; this copy is so the till that made the sale knows without a round trip.
    ...(who ? { soldBy: { userId: who.userId, email: who.email } } : {}),
    ...(testRun ? { testRun } : {}),
  });

  // The sale and its op in one write: a sale that is stored but never queued would never sync.
  const tx = await transactWithOutbox(db, [db.settings, db.transactions], async (enqueue) => {
    const numbered: Transaction = { ...base, receiptNumber: await nextReceiptNumber(db, device, !!testRun) };
    await db.transactions.put(numbered);
    await enqueue({ type: testRun ? 'tx.test.create' : 'tx.create', payload: numbered });
    return numbered;
  });
  transactions.set(tx.id, tx);
  return tx;
}

/**
 * Reverts a sale.
 *
 * The original row is kept and marked, never deleted: a till's history is a
 * financial record, and a refund that erased the sale would leave the books
 * unexplainable.
 */
export async function revertTransaction(id: string): Promise<void> {
  const db = openCoreDb(requireAccountId());
  // Read, mark and queue in one write: a refund stored here but never queued would stay on this till only.
  const reverted = await transactWithOutbox(db, [db.transactions], async (enqueue) => {
    const existing = await db.transactions.get(id);
    if (!existing) throw new Error('No such transaction.');
    if (existing.revertedAt) return null;

    const revertedAt = Date.now();
    const marked: Transaction = toPlain({ ...existing, revertedAt, revertedBy: crypto.randomUUID() });
    await db.transactions.put(marked);
    await enqueue({ type: existing.testRun ? 'tx.test.revert' : 'tx.revert', payload: { id, revertedAt, revertedBy: marked.revertedBy } });
    return marked;
  });
  if (reverted) transactions.set(id, reverted);
}

/**
 * Brings historical sales in from a backup, each queued as its own `tx.create`
 * so the other devices receive them too. Rows already known here are left
 * alone: the op is insert-if-absent everywhere, so re-running an import cannot
 * double-count. Returns how many were new.
 */
export async function importTransactions(rows: Transaction[]): Promise<number> {
  const db = openCoreDb(requireAccountId());
  let added = 0;
  for (const row of rows) {
    const tx = toPlain(row);
    const isNew = await transactWithOutbox(db, [db.transactions], async (enqueue) => {
      if (await db.transactions.get(tx.id)) return false;
      await db.transactions.put(tx);
      await enqueue({ type: tx.testRun ? 'tx.test.create' : 'tx.create', payload: tx });
      return true;
    });
    if (!isNew) continue;
    transactions.set(tx.id, tx);
    added++;
  }
  return added;
}

/** Replaces rows wholesale - used by sync pulls and restore. */
export async function replaceTransactions(rows: Transaction[]): Promise<void> {
  const db = openCoreDb(requireAccountId());
  await db.transactions.bulkPut(rows.map(toPlain));
  for (const row of rows) transactions.set(row.id, row);
}

export interface SalesTotals {
  currency: string;
  sales: number;
  gross: number;
  reverted: number;
}

/**
 * Totals for an event, or for everything when no event is given.
 *
 * Reverted sales are counted separately rather than subtracted silently - at
 * cash-up you need to see both what was taken and what was handed back.
 */
export function totalsFor(eventId?: string | null): SalesTotals[] {
  const byCurrency = new Map<string, SalesTotals>();

  for (const tx of transactions.values()) {
    if (eventId !== undefined && eventId !== null && tx.eventId !== eventId) continue;
    // Test sales only ever add up under the test event itself.
    if (tx.testRun && !eventId) continue;

    const entry = byCurrency.get(tx.currency) ?? {
      currency: tx.currency,
      sales: 0,
      gross: 0,
      reverted: 0,
    };
    if (tx.revertedAt) {
      entry.reverted += tx.total;
    } else {
      entry.sales += 1;
      entry.gross += tx.total;
    }
    byCurrency.set(tx.currency, entry);
  }

  return [...byCurrency.values()].sort((a, b) => a.currency.localeCompare(b.currency));
}

/**
 * Drops every test sale from this device - what `tx.test.clear` does when it
 * arrives, and what the device that cleared does at once.
 */
export async function forgetTestTransactions(clearedAt: number): Promise<void> {
  const db = openCoreDb(requireAccountId());
  await db.transaction('rw', db.transactions, db.settings, async () => {
    await removeTestRows(db, clearedAt);
  });
  for (const [id, tx] of transactions) if (tx.testRun && tx.timestamp <= clearedAt) transactions.delete(id);
  testState.clearedAt = Math.max(testState.clearedAt, clearedAt);
}

/** The write behind clearing, inside a caller's Dexie transaction (sync applies it with the rest of a pull). */
export async function removeTestRows(db: CoreDb, clearedAt: number): Promise<void> {
  const ids = (await db.transactions.toArray()).filter((t) => t.testRun && t.timestamp <= clearedAt).map((t) => t.id);
  if (ids.length) await db.transactions.bulkDelete(ids);
  const row = await db.settings.get(TEST_CLEARED_AT_KEY);
  if (!(typeof row?.value === 'number' && row.value >= clearedAt)) await db.settings.put({ key: TEST_CLEARED_AT_KEY, value: clearedAt });
}

export function resetTransactionCache(): void {
  transactions.clear();
  loaded.value = false;
}
