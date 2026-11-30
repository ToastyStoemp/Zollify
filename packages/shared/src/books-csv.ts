import { csvCell } from './csv';
import type { SalesEvent, Transaction } from './types';
import { vatBreakdown } from './vat';

/**
 * Sales as an accountant reads them: one row per sale and one per sale line.
 *
 * Shared by the tax module's per-period books zip and the complete account
 * export, so the two never disagree about what a column means. Amounts are
 * as paid, in the sale's currency, with the VAT the till collected beside
 * them; dates are ISO and UTC, the decimal mark is a dot. A reverted sale
 * stays in with its status, so receipt numbers run without gaps.
 */

/** Excel reads a UTF-8 CSV as UTF-8 only when it starts with this mark. */
export const CSV_BOM = '﻿';

export const csvRow = (cells: unknown[]): string => cells.map(csvCell).join(',');

const utcDay = (ts: number): string => new Date(ts).toISOString().slice(0, 10);
const utcTime = (ts: number): string => new Date(ts).toISOString().slice(11, 19);
const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

export const saleStatus = (t: Pick<Transaction, 'revertedAt' | 'revertedBy'>): 'reverted' | 'sold' => (t.revertedAt || t.revertedBy ? 'reverted' : 'sold');
/** The number printed on the receipt; the end of the id on sales made before numbering. */
export const receiptOf = (t: Pick<Transaction, 'receiptNumber' | 'id'>): string => t.receiptNumber ?? t.id.slice(-6);

export const SALES_HEADER = ['Date', 'Time (UTC)', 'Receipt', 'Event', 'Country', 'Status', 'Payment', 'Currency', 'Gross', 'VAT', 'Net', 'Book currency', 'Book total', 'Sale id'];

/** One sale, in the order of SALES_HEADER. `event` is the event it was made at, when known. */
export function saleCells(t: Transaction, event: Pick<SalesEvent, 'name' | 'venue'> | undefined): unknown[] {
  const vat = round2(vatBreakdown(t).reduce((s, r) => s + r.vat, 0));
  return [
    utcDay(t.timestamp),
    utcTime(t.timestamp),
    receiptOf(t),
    event?.name || t.eventId,
    event?.venue?.country ?? '',
    saleStatus(t),
    t.method,
    t.currency,
    round2(t.total),
    vat,
    round2(t.total - vat),
    t.baseCurrency ?? t.currency,
    round2(t.baseTotal ?? t.total),
    t.id,
  ];
}

export const SALE_LINES_HEADER = ['Date', 'Receipt', 'Status', 'Item', 'Variant', 'Qty', 'Unit price', 'Line total', 'VAT %', 'Currency', 'Sale id'];

/** The lines of one sale, each in the order of SALE_LINES_HEADER. */
export function saleLineCells(t: Transaction): unknown[][] {
  const taxed = t.tax && !t.tax.exempt ? t.tax : null;
  return t.items.map((i, n) => [utcDay(t.timestamp), receiptOf(t), saleStatus(t), i.title, i.variantLabel ?? '', i.qty, round2(i.unitPrice), round2(i.lineTotal), taxed ? (taxed.rates[n] ?? '') : '', t.currency, t.id]);
}

/** What the complete export adds to a sale's row: how it was paid, leg by leg, the rate, and who and when. */
export const SALES_DETAIL_HEADER = ['Payment legs', 'Exchange rate', 'VAT country', 'VAT by rate', 'Reverted at (UTC)', 'Sold by', 'Device'];

const isoOrBlank = (ts: number | undefined): string => (ts ? new Date(ts).toISOString() : '');

export function saleDetailCells(t: Transaction): unknown[] {
  const legs = (t.payments ?? []).map((p) => `${p.kind}${p.provider ? `/${p.provider}` : ''} ${round2(p.amount)}`).join(' + ');
  const byRate = vatBreakdown(t).map((r) => `${r.rate}%: ${round2(r.vat)} on ${round2(r.net)}`).join(' | ');
  return [legs, t.exchangeRate ?? '', t.tax?.country ?? '', byRate, isoOrBlank(t.revertedAt), t.soldBy?.email ?? '', t.deviceId];
}
