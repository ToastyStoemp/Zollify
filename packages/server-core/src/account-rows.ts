import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { tableExists, whereOf, type AccountTable } from './account-data';

/**
 * Reading every row an account has in a declared table without stopping the
 * server, and telling whether its bookkeeping records changed.
 *
 * better-sqlite3 is synchronous and a connection with an open cursor refuses
 * every other statement, so a table is never walked with one long cursor:
 * it is read a page at a time by rowid, and other requests get the event loop
 * between pages. (Every table here is an ordinary rowid table.)
 */

export type Row = Record<string, unknown>;

const pause = (): Promise<void> => new Promise((done) => setImmediate(done));

function hasBlobColumn(db: Database.Database, table: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { type: string }[]).some((c) => c.type.toUpperCase().includes('BLOB'));
}

/** A page is rows held in memory at once: few where a row carries a file, many where it is a line of text. */
const pageSizeFor = (db: Database.Database, table: string): number => (hasBlobColumn(db, table) ? 4 : 500);

export interface RowFilter {
  /** An extra SQL condition on top of the account's own. */
  and?: string;
}

/**
 * Calls `onRow` for each of the account's rows in the table, in rowid order.
 * Each row also says, as `__record`, whether it is a bookkeeping record
 * (always 1 for a table that holds nothing else, 0 for one that is not marked).
 */
export async function eachAccountRow(db: Database.Database, t: AccountTable, accountId: string, filter: RowFilter, onRow: (row: Row) => void | Promise<void>): Promise<void> {
  if (!tableExists(db, t.table)) return;
  const record = t.books ? (t.books.only ?? '1') : '0';
  const page = db.prepare(
    `SELECT rowid AS __rowid, (${record}) AS __record, * FROM ${t.table}
     WHERE (${whereOf(t)}) AND (${filter.and ?? '1'}) AND rowid > @after ORDER BY rowid LIMIT ${pageSizeFor(db, t.table)}`,
  );
  let after = -Number.MAX_SAFE_INTEGER;
  for (;;) {
    const rows = page.all({ accountId, after }) as Row[];
    if (!rows.length) return;
    for (const row of rows) await onRow(row);
    after = rows[rows.length - 1]!.__rowid as number;
    await pause();
  }
}

/** A row without the helper columns `eachAccountRow` adds. */
export function columnsOnly(row: Row): Row {
  const { __rowid: _rowid, __record: _record, ...columns } = row;
  return columns;
}

const sha256 = (data: string | Uint8Array): Buffer => createHash('sha256').update(data).digest();

/** One row as a fixed-length digest of every column, files included by their own hash. */
function rowDigest(row: Row): Buffer {
  const columns = columnsOnly(row);
  const stable = Object.keys(columns)
    .sort()
    .map((name) => [name, Buffer.isBuffer(columns[name]) ? `blob:${sha256(columns[name] as Buffer).toString('hex')}` : columns[name]]);
  return sha256(JSON.stringify(stable));
}

/**
 * What a set of records looked like: how many, and a digest of their content
 * that does not depend on their order. Two fingerprints are equal exactly
 * when no record was added, removed or changed in between.
 */
export interface Fingerprint {
  rows: number;
  digest: string;
}

/** Builds a fingerprint a row at a time. Rows are unique (each has its key), so XOR never cancels two of them out. */
export class FingerprintBuilder {
  private rows = 0;
  private readonly sum = Buffer.alloc(32);

  add(row: Row): void {
    const digest = rowDigest(row);
    for (let i = 0; i < 32; i++) this.sum[i]! ^= digest[i]!;
    this.rows += 1;
  }

  result(): Fingerprint {
    return { rows: this.rows, digest: this.sum.toString('hex') };
  }
}

/** The fingerprint of the bookkeeping records an account has in one table, as they are right now. */
export async function fingerprintOf(db: Database.Database, t: AccountTable, accountId: string): Promise<Fingerprint> {
  const builder = new FingerprintBuilder();
  await eachAccountRow(db, t, accountId, { and: t.books?.only }, (row) => builder.add(row));
  return builder.result();
}
