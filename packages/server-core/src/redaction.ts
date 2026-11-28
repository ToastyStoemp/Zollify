import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { TxRedactPayload } from '@zollify/shared';

/**
 * Taking an erased person out of the sales already recorded.
 *
 * A sale is a bookkeeping record: it is kept for years, and nothing about its
 * money may change - not an amount, a quantity, a rate, a timestamp, its
 * receipt number or its place in the log. But a line added by a module could
 * carry who it was for (a loyalty member's name, a workshop participant's) or
 * a link that is the customer's secret, and that is not needed to keep the
 * books. When the module erases the person, this rewrites only that: the
 * line's label, and the line's link. Everything else in the stored payload is
 * left as it was written.
 *
 * It is exact, never a text search: a line is the person's when its `ref`
 * names the module's record, or - on sales older than refs - when its product
 * id is the cart key the module gave that record. What is rewritten is on
 * record in `redactions` (who asked, when, which sales; never the text taken
 * out), and each sale touched gets a `tx.redact` op so every device rewrites
 * its own copy the same way.
 */

/** The op that tells devices to rewrite the labels of a sale they hold. */
export const REDACT_OP_TYPE = 'tx.redact';
/** The device id the server signs its redaction ops with. */
const REDACTION_DEVICE = 'server:redaction';
const SALE_TYPES = ['tx.create', 'tx.test.create'];

/** One module record whose sale lines are to be neutral from now on. */
export interface RedactionTarget {
  moduleId: string;
  /** `ref.kind` of the lines. */
  kind: string;
  /** `ref.id` of the lines: the erased record's id. */
  refId: string;
  /** The line's product id on sales made before lines had a ref (`module:` plus the cart key), when the key names the record. */
  pid?: string;
  /** What a line reads once redacted. */
  label: string;
  /**
   * A label starting like this was written neutral in the first place and is
   * kept as it is; '' means every label is replaced. Stored with the
   * redaction, so a sale that syncs later is judged by the same rule.
   */
  keepPrefix: string;
  /**
   * The person's own strings (their name), known only now, at the erase: a
   * label holding one is replaced whatever it starts with. Never stored.
   */
  personal?: string[];
}

export interface RedactionInput {
  accountId: string;
  /** What was erased, for the record: 'loyalty member', 'workshop booking'. Not who. */
  what: string;
  /** The user who asked, or null when a retention rule did. */
  by: string | null;
  targets: RedactionTarget[];
}

export interface RedactionResult {
  /** Sales whose stored payload was rewritten by this call. */
  sales: string[];
  /** Lines rewritten. */
  lines: number;
}

/** What a device needs to rewrite its own copy of one sale; `eventId` lets a helper limited to some events get only theirs. */
export type RedactOpPayload = TxRedactPayload;

interface SaleItem {
  pid?: unknown;
  title?: unknown;
  link?: unknown;
  ref?: { moduleId?: unknown; kind?: unknown; id?: unknown } | null;
}
interface SalePayload {
  id?: unknown;
  eventId?: unknown;
  items?: unknown;
}

/** The rule kept with a redaction: enough to treat a late sale alike, and nothing about the person. */
interface StoredTarget {
  id: string;
  moduleId: string;
  kind: string;
  refId: string;
  pid: string | null;
  label: string;
  keepPrefix: string;
}

export const REDACTION_MIGRATION = `
  CREATE TABLE redactions (
    id         TEXT PRIMARY KEY,
    accountId  TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    moduleId   TEXT NOT NULL,
    kind       TEXT NOT NULL,
    refId      TEXT NOT NULL,
    pid        TEXT,
    label      TEXT NOT NULL,
    keepPrefix TEXT NOT NULL DEFAULT '',
    what       TEXT NOT NULL,
    byUserId   TEXT,
    createdAt  INTEGER NOT NULL,
    UNIQUE (accountId, moduleId, kind, refId)
  );
  CREATE TABLE redaction_sales (
    redactionId TEXT NOT NULL REFERENCES redactions(id) ON DELETE CASCADE,
    accountId   TEXT NOT NULL,
    txId        TEXT NOT NULL,
    lines       INTEGER NOT NULL,
    at          INTEGER NOT NULL,
    PRIMARY KEY (redactionId, txId)
  );
  CREATE INDEX idx_redaction_sales_account ON redaction_sales(accountId, txId);
`;

const isTheirs = (item: SaleItem, t: Pick<StoredTarget, 'moduleId' | 'kind' | 'refId' | 'pid'>): boolean =>
  (item.ref?.moduleId === t.moduleId && item.ref.kind === t.kind && item.ref.id === t.refId) || (!item.ref && !!t.pid && item.pid === t.pid);

/** A label the module wrote neutral in the first place: its prefix, none of the old "what · who" form, and none of the person's strings. */
function isNeutral(title: string, keepPrefix: string, personal: string[] = []): boolean {
  if (!keepPrefix || !title.startsWith(keepPrefix) || title.includes(' · ')) return false;
  return !personal.some((p) => p.trim().length > 1 && title.toLowerCase().includes(p.trim().toLowerCase()));
}

/**
 * The sale with the target's lines made neutral, and which lines changed.
 * Only `title` is replaced and `link` removed, on those lines only; the rest
 * of the payload is the very object that was parsed, so it serialises as it
 * was stored.
 */
function redactPayload(payload: SalePayload, targets: (StoredTarget & { personal?: string[] })[]): { lines: { index: number; title: string; was: string }[] } {
  const changed: { index: number; title: string; was: string }[] = [];
  if (!Array.isArray(payload.items)) return { lines: changed };
  (payload.items as SaleItem[]).forEach((item, index) => {
    if (!item || typeof item !== 'object') return;
    const target = targets.find((t) => isTheirs(item, t));
    if (!target) return;
    const was = typeof item.title === 'string' ? item.title : '';
    const title = isNeutral(was, target.keepPrefix, target.personal) ? was : target.label;
    if (title === was && item.link === undefined) return;
    item.title = title;
    delete item.link;
    changed.push({ index, title, was });
  });
  return { lines: changed };
}

/** The rule for a target, made once: asking again for the same record finds the first. */
function rememberTarget(db: Database.Database, input: RedactionInput, t: RedactionTarget, now: number): StoredTarget {
  db.prepare(
    `INSERT OR IGNORE INTO redactions (id, accountId, moduleId, kind, refId, pid, label, keepPrefix, what, byUserId, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(randomUUID(), input.accountId, t.moduleId, t.kind, t.refId, t.pid ?? null, t.label, t.keepPrefix, input.what, input.by, now);
  return db
    .prepare('SELECT id, moduleId, kind, refId, pid, label, keepPrefix FROM redactions WHERE accountId = ? AND moduleId = ? AND kind = ? AND refId = ?')
    .get(input.accountId, t.moduleId, t.kind, t.refId) as StoredTarget;
}

function appendRedactOp(db: Database.Database, accountId: string, payload: RedactOpPayload): void {
  const seq = (db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM ops WHERE accountId = ?').get(accountId) as { m: number }).m + 1;
  db.prepare('INSERT INTO ops (accountId, seq, opId, deviceId, ts, type, payload, receivedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    accountId, seq, `srv-${randomUUID()}`, REDACTION_DEVICE, payload.at, REDACT_OP_TYPE, JSON.stringify(payload), payload.at,
  );
}

/** Bell notes of a sale quote its lines ("1 × <label> - EUR 0.00"): the same label is taken out there. */
function scrubSaleNotes(db: Database.Database, accountId: string, was: string, title: string): void {
  if (!was || was === title) return;
  db.prepare("UPDATE notifications SET body = replace(body, ?, ?) WHERE accountId = ? AND instr(body, ?) > 0").run(`× ${was} - `, `× ${title} - `, accountId, `× ${was} - `);
}

function recordSale(db: Database.Database, accountId: string, redactionId: string, txId: string, lines: number, now: number): void {
  db.prepare(
    `INSERT INTO redaction_sales (redactionId, accountId, txId, lines, at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (redactionId, txId) DO UPDATE SET lines = lines + excluded.lines, at = excluded.at`,
  ).run(redactionId, accountId, txId, lines, now);
}

/**
 * Makes the sale lines of these records neutral, in every sale of the account
 * the server holds, and remembers the records so a sale that syncs later is
 * treated alike. One transaction: call it inside the module's own erase and
 * both happen or neither. Running it again changes nothing.
 */
export function redactSaleLines(db: Database.Database, input: RedactionInput, now = Date.now()): RedactionResult {
  if (!input.targets.length) return { sales: [], lines: 0 };
  return db.transaction((): RedactionResult => {
    const targets = input.targets.map((t) => ({ ...rememberTarget(db, input, t, now), personal: t.personal }));
    const result: RedactionResult = { sales: [], lines: 0 };
    // Narrowed in SQL by the ids appearing at all; which line is whose is decided on the parsed payload.
    const anyId = targets.map(() => 'instr(payload, ?) > 0').join(' OR ');
    const rows = db
      .prepare(`SELECT seq, payload FROM ops WHERE accountId = ? AND type IN (${SALE_TYPES.map(() => '?').join(',')}) AND (${anyId}) ORDER BY seq`)
      .all(input.accountId, ...SALE_TYPES, ...targets.map((t) => t.refId)) as { seq: number; payload: string }[];
    const rewrite = db.prepare('UPDATE ops SET payload = ? WHERE accountId = ? AND seq = ?');
    for (const row of rows) {
      const payload = JSON.parse(row.payload) as SalePayload;
      const { lines } = redactPayload(payload, targets);
      if (!lines.length || typeof payload.id !== 'string') continue;
      rewrite.run(JSON.stringify(payload), input.accountId, row.seq);
      for (const l of lines) scrubSaleNotes(db, input.accountId, l.was, l.title);
      const redactionId = targets.find((t) => isTheirs((payload.items as SaleItem[])[lines[0]!.index]!, t))!.id;
      recordSale(db, input.accountId, redactionId, payload.id, lines.length, now);
      appendRedactOp(db, input.accountId, {
        id: payload.id,
        ...(typeof payload.eventId === 'string' ? { eventId: payload.eventId } : {}),
        redactionId,
        at: now,
        lines: lines.map(({ index, title }) => ({ index, title })),
      });
      result.sales.push(payload.id);
      result.lines += lines.length;
    }
    return result;
  })();
}

/**
 * A sale arriving from a device, checked against what was already erased: a
 * till that was offline when the person was erased - or runs an older build
 * that still writes names - must not bring them back. Returns the payload to
 * store, and the op that makes the sending device fix its own copy; both
 * null-ish when the sale names nobody erased, which is nearly always.
 */
export function redactIncomingSale(db: Database.Database, accountId: string, type: string, payload: unknown, now = Date.now()): { payload: unknown; redact: RedactOpPayload | null } {
  if (!SALE_TYPES.includes(type) || !payload || typeof payload !== 'object' || !Array.isArray((payload as SalePayload).items)) return { payload, redact: null };
  const sale = payload as SalePayload;
  const refIds = [...new Set((sale.items as SaleItem[]).flatMap((i) => (typeof i?.ref?.id === 'string' ? [i.ref.id] : [])))];
  if (!refIds.length || typeof sale.id !== 'string') return { payload, redact: null };
  const targets = db
    .prepare(`SELECT id, moduleId, kind, refId, pid, label, keepPrefix FROM redactions WHERE accountId = ? AND refId IN (${refIds.map(() => '?').join(',')})`)
    .all(accountId, ...refIds) as StoredTarget[];
  if (!targets.length) return { payload, redact: null };
  const copy = JSON.parse(JSON.stringify(sale)) as SalePayload;
  const { lines } = redactPayload(copy, targets);
  if (!lines.length) return { payload, redact: null };
  const redactionId = targets.find((t) => isTheirs((copy.items as SaleItem[])[lines[0]!.index]!, t))!.id;
  return {
    payload: copy,
    redact: { id: sale.id, ...(typeof sale.eventId === 'string' ? { eventId: sale.eventId } : {}), redactionId, at: now, lines: lines.map(({ index, title }) => ({ index, title })) },
  };
}

/** Puts a sale redacted on arrival on record and writes its op; inside the push's transaction, once the sale itself was stored. */
export function appendIncomingRedaction(db: Database.Database, accountId: string, redact: RedactOpPayload): void {
  recordSale(db, accountId, redact.redactionId, redact.id, redact.lines.length, redact.at);
  appendRedactOp(db, accountId, redact);
}

/** What was redacted for an account, newest first: for the owner's record. Never the text that was taken out. */
export function redactionLog(db: Database.Database, accountId: string): { id: string; what: string; by: string | null; at: number; sales: string[] }[] {
  const rows = db.prepare('SELECT id, what, byUserId, createdAt FROM redactions WHERE accountId = ? ORDER BY createdAt DESC').all(accountId) as { id: string; what: string; byUserId: string | null; createdAt: number }[];
  const salesOf = db.prepare('SELECT txId FROM redaction_sales WHERE redactionId = ? ORDER BY txId');
  return rows.map((r) => ({ id: r.id, what: r.what, by: r.byUserId, at: r.createdAt, sales: (salesOf.all(r.id) as { txId: string }[]).map((s) => s.txId) }));
}
