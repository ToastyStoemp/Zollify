import { z } from 'zod';
import { OpSchema } from './protocol';
import type { EventStock, Product, SalesEvent, Transaction } from './types';

/**
 * Moving a phone-only shop into a sync account (the app's "Move to a sync
 * account", server-core routes/sync-import.ts).
 *
 * The phone uploads its data as ordinary ops into an account that is still
 * empty, in chunks, while the account is locked against every other device.
 * Before the phone switches over, both sides count what they hold the same
 * way - importFigures() below, here so neither can drift from the other - and
 * the move goes on only when the counts agree.
 */

/** Largest chunk, in ops - the same as a sync push. */
export const IMPORT_CHUNK_MAX_OPS = 500;

/**
 * What the account holds. `empty`: nothing but settings, a move may start.
 * `importing`: a move is under way (one per account), resumable by the phone
 * that started it. `has-data`: refused, a move only goes into an empty account.
 */
export type ImportStatus =
  | { state: 'empty' }
  | { state: 'importing'; importId: string; deviceId: string; opsReceived: number }
  | { state: 'has-data' };

export const ImportStartSchema = z.object({
  /** The phone's device id: only it may add to this move. */
  deviceId: z.string().min(1).max(100),
  deviceName: z.string().max(100).optional(),
});

export const ImportChunkSchema = z.object({
  importId: z.string().min(1).max(100),
  deviceId: z.string().min(1).max(100),
  ops: z.array(OpSchema).max(IMPORT_CHUNK_MAX_OPS),
});
export type ImportChunk = z.infer<typeof ImportChunkSchema>;

export interface ImportChunkResponse {
  accepted: number;
  duplicates: number;
  /** Op ids not stored: an op type only the server writes. */
  refused?: string[];
  /** Everything this move has stored so far. */
  opsReceived: number;
}

/**
 * The counts and totals a move is checked by. The same function runs on the
 * server (over the account's op log, rebuilt) and on the phone (over the data
 * it uploaded), so a sale lost or doubled on the way shows as a difference.
 */
export interface ImportFigures {
  /** Every product row, deleted ones too (they travel as tombstones). */
  products: number;
  /** Events, the test event left out (reduceEvents leaves it out too). */
  events: number;
  /** Per-event stock claims that are set (a cleared claim is not one). */
  stock: number;
  /** Real sales, test sales left out. */
  sales: number;
  /** Of those, how many were taken back. */
  reverted: number;
  /** Sum of `total` per `eventId|currency`, sales taken back left out. Minor units, as stored. */
  totals: Record<string, number>;
}

export interface ImportVerifyResponse {
  figures: ImportFigures;
}

export interface ImportCommitResponse {
  committed: true;
  /** The account's log epoch, for the phone's sync cursor. */
  epoch: number;
  latestSeq: number;
}

export function importFigures(data: { products: Product[]; events: SalesEvent[]; stock: EventStock[]; transactions: Transaction[] }): ImportFigures {
  const totals: Record<string, number> = {};
  let sales = 0;
  let reverted = 0;
  for (const tx of data.transactions) {
    if (tx.testRun) continue;
    sales++;
    if (tx.revertedBy || tx.revertedAt) {
      reverted++;
      continue;
    }
    const key = `${tx.eventId}|${tx.currency}`;
    totals[key] = (totals[key] ?? 0) + (Number(tx.total) || 0);
  }
  // Rounded to whole minor units: a float sum must not differ by its last bit between the two sides.
  for (const key of Object.keys(totals)) totals[key] = Math.round(totals[key]! * 100) / 100;
  return {
    products: data.products.length,
    events: data.events.filter((e) => !e.test).length,
    stock: data.stock.filter((s) => s.broughtQty >= 0).length,
    sales,
    reverted,
    totals,
  };
}

/** Where two sets of figures differ, in plain words; empty when they agree. */
export function figureDifferences(phone: ImportFigures, server: ImportFigures): string[] {
  const out: string[] = [];
  const names: [keyof Omit<ImportFigures, 'totals'>, string][] = [
    ['products', 'products'],
    ['events', 'events'],
    ['stock', 'stock rows'],
    ['sales', 'sales'],
    ['reverted', 'sales taken back'],
  ];
  for (const [key, label] of names) {
    if (phone[key] !== server[key]) out.push(`${label}: ${phone[key]} on this phone, ${server[key]} on the server`);
  }
  for (const key of new Set([...Object.keys(phone.totals), ...Object.keys(server.totals)])) {
    const a = phone.totals[key] ?? 0;
    const b = server.totals[key] ?? 0;
    if (Math.abs(a - b) > 0.005) out.push(`takings for one event (${key.split('|')[1]}): ${a} on this phone, ${b} on the server`);
  }
  return out;
}
