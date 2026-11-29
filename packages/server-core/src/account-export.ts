import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import { CSV_BOM, SALES_DETAIL_HEADER, SALES_HEADER, SALE_LINES_HEADER, csvRow, saleCells, saleDetailCells, saleLineCells, type SalesEvent } from '@zollify/shared';
import { isExported, redactedOf, tableExists, type AccountData, type AccountTable, type FileColumn } from './account-data';
import { exportFileName, insideDataDir, safePathPart, type AccountFiles } from './account-files';
import { FingerprintBuilder, columnsOnly, eachAccountRow, type Fingerprint, type Row } from './account-rows';
import { reduceDiscounts, reduceEvents, reduceMerges, reduceProducts, reduceStock, reduceTransactions, type ReducibleOp } from './reduce';
import { ZipStream } from './zip-stream';

/**
 * Everything the server holds for an account, as one zip the merchant keeps.
 *
 * The merchant is the controller of their sales records and has to keep the
 * books for years after the service ends; Zollify, as processor, has to hand
 * the data back before it erases it (GDPR Art. 28(3)(g)). This is that
 * hand-over. It is written from the same declarations deletion runs from
 * (account-data.ts), so a table cannot be erased by one and forgotten by the
 * other: whatever is declared is exported, unless its declaration says, in
 * writing, why not. Credentials are never exported.
 *
 * In the zip:
 *   README.txt      what this is, for someone who opens it in ten years
 *   manifest.json   every file with its size, row count and SHA-256
 *   data/           one file per table, one JSON object per line
 *   data/state/     the synced log replayed: products, events, sales as they stand
 *   books/          CSV sheets an accountant opens without Zollify
 *   files/          documents: invoice files, e-invoice XML, event files
 *
 * It is streamed: tables are read a page at a time and files a chunk at a
 * time. The one thing held in memory is the replayed log (the sales as they
 * stand), which the same reducers build for every other reader.
 */

export const EXPORT_SCHEMA_VERSION = 1;

export interface ExportRequest {
  db: Database.Database;
  dataDir: string;
  data: AccountData;
  files: AccountFiles[];
  accountId: string;
  appVersion: string;
  now?: Date;
}

/** The fingerprint of each bookkeeping table as it was exported - what the retention guard compares with later. */
export type BooksFingerprints = Record<string, Fingerprint>;

export interface ExportSummary {
  manifestSha256: string;
  files: number;
  bytes: number;
  /** Rows exported per table. */
  rows: Record<string, number>;
  books: BooksFingerprints;
}

/** What became of a module's export view: written, nothing to write, or its content could not be read. */
interface ViewResult {
  table: string;
  view: string;
  holds: string;
  file: string | null;
  status: 'written' | 'nothing saved' | 'could not be read';
}

interface FileRef {
  file: string;
  bytes: number;
  sha256: string;
}

interface TableResult {
  table: string;
  holds: string;
  personal: string;
  file: string;
  rows: number;
  redacted: string[];
  onlyRows?: string;
  books: boolean;
}

/** What one export is in the middle of: the zip, the paths taken, and what the manifest will say. */
interface Run {
  req: ExportRequest;
  zip: ZipStream;
  taken: Set<string>;
  tables: TableResult[];
  views: ViewResult[];
  rowsIn: Record<string, number>;
  books: BooksFingerprints;
}

const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
const sha256Hex = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** A path nothing else in this zip has: a second "invoice.pdf" becomes "invoice-2.pdf". */
function freePath(run: Run, wanted: string): string {
  const dot = wanted.lastIndexOf('.');
  const [stem, extension] = dot > wanted.lastIndexOf('/') ? [wanted.slice(0, dot), wanted.slice(dot)] : [wanted, ''];
  let path = wanted;
  for (let n = 2; run.taken.has(path.toLowerCase()); n++) path = `${stem}-${n}${extension}`;
  run.taken.add(path.toLowerCase());
  return path;
}

// ── Rows ────────────────────────────────────────────────────────────────────

/** A text column that holds a JSON document is exported as that document, so a reader needs one parser, not two. */
function parsedIfJson(value: unknown): unknown {
  if (typeof value !== 'string' || !/^\s*[[{]/.test(value)) return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/** Takes out what the declaration keeps back: whole columns, and `column.key` inside a JSON document. */
function redact(row: Row, redacted: string[]): Row {
  const out: Row = { ...row };
  for (const entry of redacted) {
    const [column, key] = entry.split('.') as [string, string | undefined];
    if (!key) delete out[column];
    else if (out[column] && typeof out[column] === 'object') {
      const { [key]: _secret, ...rest } = out[column] as Row;
      out[column] = rest;
    }
  }
  return out;
}

const namedFile = (t: AccountTable, column: string): FileColumn | undefined => t.files?.find((f) => f.column === column);

/** Whether a column's value leaves the row and becomes a file: any bytes, and text a declaration names. */
const isDocument = (t: AccountTable, column: string, value: unknown): value is Buffer | string =>
  Buffer.isBuffer(value) || (typeof value === 'string' && !!namedFile(t, column));

/** Writes one column's document under `files/<table>/` and returns what the row says in its place. */
async function writeDocument(run: Run, t: AccountTable, column: string, row: Row, value: Buffer | string): Promise<FileRef> {
  const name = namedFile(t, column)?.name(row) ?? exportFileName(`${String(row.__rowid)}-${column}`, '', '');
  const entry = await run.zip.add(freePath(run, `files/${t.table}/${safePathPart(name)}`), value);
  return { file: entry.path, bytes: entry.bytes, sha256: entry.sha256 };
}

/** One row as it goes into the export: documents moved out to files, JSON parsed, credentials removed. */
async function exportedRow(run: Run, t: AccountTable, raw: Row): Promise<{ row: Row; files: Record<string, string> }> {
  const redacted = redactedOf(t);
  const row: Row = {};
  const files: Record<string, string> = {};
  for (const [column, value] of Object.entries(columnsOnly(raw))) {
    if (redacted.includes(column)) continue;
    if (isDocument(t, column, value)) {
      const ref = await writeDocument(run, t, column, raw, value);
      row[column] = ref;
      files[column] = ref.file;
    } else row[column] = parsedIfJson(value);
  }
  return { row: redact(row, redacted), files };
}

/** A sheet under `books/`: UTF-8 with the mark Excel needs, one header row. */
async function writeSheet(run: Run, file: string, header: string[], rows: string[]): Promise<void> {
  const path = freePath(run, `books/${file}`);
  await run.zip.add(path, `${CSV_BOM}${[csvRow(header), ...rows].join('\n')}\n`);
  run.rowsIn[path] = rows.length;
}

/**
 * Whether a table's lines must wait in memory until its rows are read: a zip
 * has one entry open at a time, and a row with documents writes those first.
 * Such tables hold records with attachments, not logs, so their lines are few.
 */
const writesDocuments = (db: Database.Database, t: AccountTable): boolean =>
  !!t.files?.length || (db.prepare(`PRAGMA table_info(${t.table})`).all() as { type: string }[]).some((c) => c.type.toUpperCase().includes('BLOB'));

/** Exports one table: its rows, its documents, its sheet, and the fingerprint of its bookkeeping records. */
async function exportTable(run: Run, t: AccountTable): Promise<void> {
  const { db, accountId } = run.req;
  const path = `data/${t.table}.ndjson`;
  const held: string[] | null = writesDocuments(db, t) ? [] : null;
  const entry = held ? null : run.zip.entry(path);
  const fingerprint = t.books ? new FingerprintBuilder() : null;
  const sheet: string[] = [];
  let rows = 0;

  await eachAccountRow(db, t, accountId, { and: t.exportWhere?.sql }, async (raw) => {
    if (raw.__record) fingerprint?.add(raw);
    const { row, files } = await exportedRow(run, t, raw);
    const cells = raw.__record ? t.books?.csv?.row(row, files) : null;
    if (cells) sheet.push(csvRow(cells));
    if (held) held.push(line(row));
    else await entry!.write(line(row));
    rows += 1;
  });

  if (held) await run.zip.add(path, held.join(''));
  else await entry!.end();
  run.rowsIn[path] = rows;
  if (t.books?.csv) await writeSheet(run, t.books.csv.file, t.books.csv.header, sheet);
  if (fingerprint) run.books[t.table] = fingerprint.result();
  run.tables.push({ table: t.table, holds: t.holds, personal: t.personal, file: path, rows, redacted: redactedOf(t), ...(t.exportWhere ? { onlyRows: t.exportWhere.reason } : {}), books: !!t.books });
}

/**
 * Writes a module's view of a table as `data/<as>.json`. A view that throws
 * is noted and passed over: settings that cannot be read are no reason to
 * keep the books from their owner.
 */
async function exportView(run: Run, t: AccountTable): Promise<void> {
  const view = t.exportView!;
  const result = (file: string | null, status: ViewResult['status']): void => void run.views.push({ table: t.table, view: view.as, holds: view.holds, file, status });
  let content: unknown;
  try {
    content = view.read(run.req.db, run.req.accountId);
  } catch {
    return result(null, 'could not be read');
  }
  if (content === null || content === undefined) return result(null, 'nothing saved');
  const entry = await run.zip.add(freePath(run, `data/${view.as}.json`), `${JSON.stringify(content, null, 1)}\n`);
  result(entry.path, 'written');
}

// ── The synced log, replayed ────────────────────────────────────────────────

/** The account's ops of some types, oldest first, read a page at a time. */
async function loadOps(run: Run, types: string[]): Promise<ReducibleOp[]> {
  const ops = run.req.data.tables.find((t) => t.table === 'ops')!;
  const out: ReducibleOp[] = [];
  const wanted = `type IN (${types.map((t) => `'${t}'`).join(', ')})`;
  const seqOf = new Map<ReducibleOp, number>();
  await eachAccountRow(run.req.db, ops, run.req.accountId, { and: wanted }, (row) => {
    const op = { type: row.type as string, opId: row.opId as string, payload: JSON.parse(row.payload as string) as unknown };
    seqOf.set(op, row.seq as number);
    out.push(op);
  });
  // The reducers replay in seq order, whatever order the rows were stored in.
  return out.sort((a, b) => seqOf.get(a)! - seqOf.get(b)!);
}

/** Writes a list a few hundred lines at a time, so a long one never becomes one long pause. */
async function writeLines(run: Run, path: string, count: number, lineAt: (i: number) => string): Promise<void> {
  const entry = run.zip.entry(path);
  for (let from = 0; from < count; from += 500) {
    let chunk = '';
    for (let i = from; i < Math.min(count, from + 500); i++) chunk += lineAt(i);
    await entry.write(chunk);
  }
  await entry.end();
}

async function writeState(run: Run, name: string, items: unknown[]): Promise<void> {
  const path = freePath(run, `data/state/${name}.ndjson`);
  await writeLines(run, path, items.length, (i) => line(items[i]));
  run.rowsIn[path] = items.length;
}

/** The sales as they stand, as data and as the two sheets an accountant reads - from the one reducer every reader uses. */
async function exportSales(run: Run, events: SalesEvent[]): Promise<void> {
  const ops = await loadOps(run, ['tx.create', 'tx.revert', 'product.merge']);
  const sales = reduceTransactions(ops, reduceMerges(ops)).sort((a, b) => a.timestamp - b.timestamp);
  const eventOf = new Map(events.map((e) => [e.id, e]));
  await writeState(run, 'sales', sales);

  const salesPath = freePath(run, 'books/sales.csv');
  await writeLines(run, salesPath, sales.length + 1, (i) => {
    if (i === 0) return `${CSV_BOM}${csvRow([...SALES_HEADER, ...SALES_DETAIL_HEADER])}\n`;
    const t = sales[i - 1]!;
    return `${csvRow([...saleCells(t, eventOf.get(t.eventId)), ...saleDetailCells(t)])}\n`;
  });
  run.rowsIn[salesPath] = sales.length;

  const linesPath = freePath(run, 'books/sale-lines.csv');
  let lines = 0;
  await writeLines(run, linesPath, sales.length + 1, (i) => {
    if (i === 0) return `${CSV_BOM}${csvRow(SALE_LINES_HEADER)}\n`;
    const rows = saleLineCells(sales[i - 1]!);
    lines += rows.length;
    return rows.map((r) => `${csvRow(r)}\n`).join('');
  });
  run.rowsIn[linesPath] = lines;
}

/** Replays the log into what it means today. Each kind is loaded, written and dropped before the next. */
async function exportState(run: Run): Promise<void> {
  const events = reduceEvents(await loadOps(run, ['event.upsert', 'event.close']));
  await writeState(run, 'events', events);
  await writeState(run, 'products', reduceProducts(await loadOps(run, ['product.upsert', 'product.delete'])));
  await writeState(run, 'discounts', reduceDiscounts(await loadOps(run, ['discount.upsert', 'discount.delete'])));
  await writeState(run, 'stock', reduceStock(await loadOps(run, ['stock.set'])));
  await exportSales(run, events);
}

// ── Files on disk ───────────────────────────────────────────────────────────

/** Every file at or under a path of the data directory, relative to it. */
function filesUnder(dataDir: string, relative: string): string[] {
  const target = insideDataDir(dataDir, relative);
  if (!target || !existsSync(target)) return [];
  if (!statSync(target).isDirectory()) return [relative];
  return readdirSync(target).sort().flatMap((name) => filesUnder(dataDir, `${relative}/${name}`));
}

async function exportDiskFile(run: Run, place: AccountFiles, file: string): Promise<void> {
  const { db, dataDir, accountId } = run.req;
  const name = place.nameInExport?.(db, accountId, file) ?? file;
  const entry = run.zip.entry(freePath(run, `files/${name}`));
  for await (const chunk of createReadStream(join(dataDir, file))) await entry.write(chunk as Buffer);
  await entry.end();
}

async function exportDiskFiles(run: Run): Promise<void> {
  const { db, dataDir, accountId } = run.req;
  for (const place of run.req.files) {
    if (place.export !== 'files') continue;
    for (const path of place.paths(db, accountId)) {
      for (const file of filesUnder(dataDir, path)) await exportDiskFile(run, place, file);
    }
  }
}

// ── README and manifest ─────────────────────────────────────────────────────

const omittedTables = (data: AccountData): { table: string; holds: string; reason: string }[] =>
  data.tables.flatMap((t) => (typeof t.export === 'object' && 'omit' in t.export ? [{ table: t.table, holds: t.holds, reason: t.export.omit }] : []));

function readme(req: ExportRequest, accountName: string, at: Date): string {
  const books = req.data.tables.filter((t) => t.books);
  const views = req.data.tables.flatMap((t) => (t.exportView ? [`  data/${`${t.exportView.as}.json`.padEnd(30)} ${t.exportView.holds}`] : []));
  const sheets = books.flatMap((t) => (t.books!.csv ? [`  books/${t.books!.csv.file.padEnd(26)} ${t.holds}`] : []));
  return [
    'ZOLLIFY - COMPLETE ACCOUNT EXPORT',
    '',
    `Account:  ${accountName} (${req.accountId})`,
    `Made:     ${at.toISOString()} (UTC)`,
    `Version:  Zollify ${req.appVersion}, export format ${EXPORT_SCHEMA_VERSION}`,
    '',
    'WHAT THIS IS',
    'Everything the Zollify server held for this account when the export was made: the sales, the',
    'invoices issued, the expenses with their receipts, and every other record. It is yours. You are',
    'the one who has to keep the books of your business for as long as the law of your country says',
    '(often 7 to 10 years) - also after you stop using Zollify. Keep this file for that long.',
    '',
    'KEEP IT SAFE',
    'It contains personal data: your staff, your customers, your business contacts, bank details of',
    'artists you sell for. Store it where only you and your accountant can reach it, and delete it',
    'when the period you have to keep it for is over.',
    '',
    'HOW IT IS ORGANISED',
    '  README.txt       this text',
    '  manifest.json    every file in here with its size, number of rows and SHA-256 checksum',
    '  books/           sheets for you and your accountant (CSV: opens in Excel, LibreOffice, Numbers)',
    '  files/           documents: invoices attached to expenses, e-invoices (XML), files of events',
    '  data/            every table, complete, one file each (for software; see below)',
    '  data/state/      products, events, discounts, stock and sales as they stood',
    '',
    'THE SHEETS IN books/',
    '  books/sales.csv                  One row per sale: receipt number, date and time, event, how it was paid',
    '                                   (each payment leg), currency, gross, VAT, net, exchange rate, status.',
    '                                   Status "reverted" is a sale taken back: it stays in so the receipt',
    '                                   numbers run without gaps - leave it out of totals.',
    '  books/sale-lines.csv             One row per item on those sales, with the VAT rate of the line.',
    ...sheets,
    'Dates are ISO (2026-03-01), times are UTC, amounts use a dot as the decimal mark and are in the',
    'currency named in the row. A column "... file" names the document in files/ that belongs to the row.',
    '',
    'THE BOOKKEEPING RECORDS IN THIS EXPORT',
    ...books.map((t) => `  data/${`${t.table}.ndjson`.padEnd(30)} ${t.books!.reason}`),
    '',
    'THE FILES IN data/',
    'One JSON object per line (NDJSON), one line per row, UTF-8. Timestamps are milliseconds since',
    '1970-01-01 UTC unless the field is a date. Where a row had a document, the field holds',
    '{"file": "files/...", "bytes": ..., "sha256": "..."} and the document is at that path.',
    'data/ops.ndjson is the complete log every device synced, in order; data/state/ is that log replayed.',
    '',
    ...(views.length ? ['SETTINGS IN READABLE FORM', 'Where the server keeps settings and keys in one encrypted record, the settings are written out', 'on their own, without any key (one JSON document each):', ...views, ''] : []),
    'WHAT IS NOT IN HERE, AND WHY',
    'Passwords, sign-in tokens, two-factor secrets and the keys of services you connected (card',
    'terminals, accounting, web shop) are never exported: they open accounts and are no part of your',
    'records. manifest.json lists every table left out and every field removed, with the reason.',
    'What other services hold (your payment provider, your accounting system) is not here either.',
    '',
    'CHECKING THE FILE',
    'manifest.json gives the SHA-256 of every file. If a checksum still matches, the file is as exported.',
    '',
  ].join('\n');
}

function manifest(run: Run, accountName: string, at: Date): string {
  const { req } = run;
  return JSON.stringify(
    {
      format: 'zollify-account-export',
      schemaVersion: EXPORT_SCHEMA_VERSION,
      generatedAt: at.toISOString(),
      appVersion: req.appVersion,
      account: { id: req.accountId, name: accountName },
      tables: run.tables,
      views: run.views,
      omitted: omittedTables(req.data),
      omittedFiles: req.files.flatMap((f) => (f.export === 'files' ? [] : [{ what: f.what, reason: f.export.omit }])),
      books: run.books,
      files: run.zip.entries.map((e) => ({ ...e, ...(e.path in run.rowsIn ? { rows: run.rowsIn[e.path] } : {}) })),
    },
    null,
    1,
  );
}

function accountNameOf(db: Database.Database, accountId: string): string {
  return (db.prepare('SELECT name FROM accounts WHERE id = ?').get(accountId) as { name: string } | undefined)?.name ?? '';
}

/**
 * Writes the account's export to `out` and ends it. Resolves once every byte
 * was handed to the stream; rejects, leaving the stream unfinished, when
 * anything fails or the reader goes away - a truncated zip does not open, so
 * a failed export cannot be mistaken for a complete one.
 */
export async function writeAccountExport(req: ExportRequest, out: Writable): Promise<ExportSummary> {
  const at = req.now ?? new Date();
  const run: Run = { req, zip: new ZipStream(out), taken: new Set(), tables: [], views: [], rowsIn: {}, books: {} };
  const accountName = accountNameOf(req.db, req.accountId);

  await run.zip.add(freePath(run, 'README.txt'), readme(req, accountName, at));
  for (const t of req.data.tables) {
    if (!tableExists(req.db, t.table)) continue;
    if (isExported(t)) await exportTable(run, t);
    if (t.exportView) await exportView(run, t);
  }
  await exportState(run);
  await exportDiskFiles(run);
  const manifestText = manifest(run, accountName, at);
  await run.zip.add('manifest.json', manifestText);
  await run.zip.end();

  return {
    manifestSha256: sha256Hex(manifestText),
    files: run.zip.entries.length,
    bytes: run.zip.entries.reduce((sum, e) => sum + e.bytes, 0),
    rows: Object.fromEntries(run.tables.map((t) => [t.table, t.rows])),
    books: run.books,
  };
}

/** `zollify-export-<account>-<date>.zip` */
export function exportFileNameFor(accountName: string, at: Date): string {
  return `zollify-export-${safePathPart(accountName).toLowerCase()}-${at.toISOString().slice(0, 10)}.zip`;
}
