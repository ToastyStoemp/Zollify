import type Database from 'better-sqlite3';
import { retentionCountries, retentionCutoff, retentionYears } from '@zollify/shared';
import { actionFor, tableExists, whereOf, type AccountData, type AccountTable, type ErasureMode } from './account-data';
import { fingerprintOf, type Fingerprint } from './account-rows';

/**
 * The guard in front of deleting an account and wiping its data.
 *
 * A merchant has to keep their bookkeeping records for years (shared
 * retention.ts says how many, per country). Erasing them here is their
 * decision to make - they are the controller - but not one to make by
 * accident. So an erasure that would take bookkeeping records still inside
 * that period goes ahead only when a complete export (account-export.ts) was
 * downloaded and nothing in those records changed since.
 *
 * Precisely:
 *  - "Bookkeeping records" are the rows of the tables declared with `books`
 *    (account-data.ts) that this erasure would erase. What a wipe retains
 *    (issued invoices) needs no export to survive it.
 *  - A record is inside the period when its date falls in a calendar year
 *    less than N years back, N being the longest period of the countries the
 *    account answers to. A record with no readable date counts as inside.
 *  - "Nothing changed since" is not judged by clocks: every export stores a
 *    fingerprint (count and content digest) of each bookkeeping table as it
 *    was written into the zip, and the export is current while each table's
 *    fingerprint is still the same. One more sale, one edited expense, one
 *    replaced invoice file - and the export no longer covers the books.
 *    (A schema change to such a table also changes its fingerprint: the
 *    merchant is then asked to export again, which errs on the safe side.)
 *
 * Nothing the client sends is trusted for any of this.
 */

export interface RecordCount {
  table: string;
  /** What the table holds, in the registry's words. */
  holds: string;
  rows: number;
}

export type RetentionReason =
  /** Nothing this erasure takes is a bookkeeping record inside the period. */
  | 'nothing-to-keep'
  /** A complete export holds every such record as it is now. */
  | 'exported'
  /** There are such records and no completed export. */
  | 'export-needed'
  /** There is an export, but the records changed after it. */
  | 'export-outdated';

export interface RetentionVerdict {
  allowed: boolean;
  reason: RetentionReason;
  /** The period applied, and the countries it was taken from (none: the default). */
  years: number;
  countries: string[];
  /** Bookkeeping records inside the period that the erasure would take, per table. */
  records: RecordCount[];
  /** When the newest completed export was made, if any. */
  lastExportAt: number | null;
  /** The tables whose records differ from that export. */
  changed: RecordCount[];
}

interface ExportRow {
  completedAt: number;
  books: string;
}

function profileOf(db: Database.Database, accountId: string): unknown {
  const row = db.prepare('SELECT profile FROM accounts WHERE id = ?').get(accountId) as { profile: string | null } | undefined;
  try {
    return JSON.parse(row?.profile ?? 'null') as unknown;
  } catch {
    return null;
  }
}

/** The bookkeeping tables this kind of erasure would erase. */
const booksErasedBy = (data: AccountData, mode: ErasureMode): AccountTable[] => data.tables.filter((t) => t.books && actionFor(t, mode) === 'erase');

/** How many of the account's records in one table are still inside the period. */
function recordsInPeriod(db: Database.Database, t: AccountTable, accountId: string, cutoff: number): number {
  if (!tableExists(db, t.table)) return 0;
  const at = `(${t.books!.recordedAt})`;
  const sql = `SELECT COUNT(*) AS n FROM ${t.table} WHERE (${whereOf(t)}) AND (${t.books!.only ?? '1'}) AND (${at} IS NULL OR ${at} >= @cutoff)`;
  return (db.prepare(sql).get({ accountId, cutoff }) as { n: number }).n;
}

const sameFingerprint = (a: Fingerprint | undefined, b: Fingerprint): boolean => !!a && a.rows === b.rows && a.digest === b.digest;

function latestExport(db: Database.Database, accountId: string): { at: number; books: Record<string, Fingerprint> } | null {
  const row = db.prepare('SELECT completedAt, books FROM account_exports WHERE accountId = ? AND completedAt IS NOT NULL ORDER BY completedAt DESC LIMIT 1').get(accountId) as ExportRow | undefined;
  if (!row) return null;
  try {
    return { at: row.completedAt, books: (JSON.parse(row.books) ?? {}) as Record<string, Fingerprint> };
  } catch {
    // An export whose fingerprints cannot be read covers nothing.
    return { at: row.completedAt, books: {} };
  }
}

/** The tables, of those given, whose records are no longer what the export holds. */
async function changedSince(db: Database.Database, tables: AccountTable[], accountId: string, exported: Record<string, Fingerprint>): Promise<RecordCount[]> {
  const changed: RecordCount[] = [];
  for (const t of tables) {
    const now = await fingerprintOf(db, t, accountId);
    if (!sameFingerprint(exported[t.table], now)) changed.push({ table: t.table, holds: t.holds, rows: now.rows });
  }
  return changed;
}

/** Whether the account's data may be erased this way right now, and if not, what stands in the way. */
export async function retentionVerdict(db: Database.Database, data: AccountData, accountId: string, mode: ErasureMode, now = new Date()): Promise<RetentionVerdict> {
  const countries = retentionCountries(profileOf(db, accountId) as Parameters<typeof retentionCountries>[0]);
  const years = retentionYears(countries);
  const tables = booksErasedBy(data, mode);
  const cutoff = retentionCutoff(years, now);
  const records = tables.map((t) => ({ table: t.table, holds: t.holds, rows: recordsInPeriod(db, t, accountId, cutoff) })).filter((r) => r.rows > 0);
  const base = { years, countries, records };
  if (!records.length) return { ...base, allowed: true, reason: 'nothing-to-keep', lastExportAt: null, changed: [] };

  const last = latestExport(db, accountId);
  if (!last) return { ...base, allowed: false, reason: 'export-needed', lastExportAt: null, changed: [] };
  const changed = await changedSince(db, tables, accountId, last.books);
  return { ...base, allowed: !changed.length, reason: changed.length ? 'export-outdated' : 'exported', lastExportAt: last.at, changed };
}

/**
 * What a refused erasure answers with (HTTP 409), or null when it may go
 * ahead: the reason as a word the app can act on, the same in plain words,
 * and the facts behind it.
 */
export async function retentionRefusal(db: Database.Database, data: AccountData, accountId: string, mode: ErasureMode): Promise<(RetentionVerdict & { error: 'retention'; message: string }) | null> {
  const verdict = await retentionVerdict(db, data, accountId, mode);
  return verdict.allowed ? null : { error: 'retention', message: retentionMessage(verdict), ...verdict };
}

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The verdict in plain words, for the person about to erase. */
export function retentionMessage(v: RetentionVerdict): string {
  const total = v.records.reduce((sum, r) => sum + r.rows, 0);
  const keep = `${plural(total, 'bookkeeping record')} here ${total === 1 ? 'is' : 'are'} still inside the ${v.years} years you have to keep ${total === 1 ? 'it' : 'them'}`;
  if (v.reason === 'export-needed') return `${keep}. Download everything for your records first.`;
  if (v.reason === 'export-outdated') return `${keep}, and some changed after your last download. Download everything again first.`;
  if (v.reason === 'exported') return `${keep}. Your last download holds all of them.`;
  return 'No bookkeeping records here are inside the period you have to keep them for.';
}
