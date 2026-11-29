import { randomBytes, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  COMMISSION_PUBLIC_PATH,
  COMMISSION_REDACTED_LABEL,
  COMMISSION_REF_KIND,
  commissionLineKey,
  COMMISSION_STATUS_LABEL,
  COMMISSION_TOKEN_RE,
  CommissionCreateSchema,
  CommissionInputSchema,
  CommissionSettingsSchema,
  CommissionUpdateSchema,
  CustomerInputSchema,
  closedAtOf,
  commissionTotals,
  decideErase,
  displayName,
  eraseCommission,
  findDuplicates,
  groupForMigration,
  isClosedStatus,
  phoneDigits,
  totalOwed,
  owedByCurrency,
  type Commission,
  type CommissionPayment,
  type CommissionHelperAccess,
  type CommissionSettings,
  type CommissionTotals,
  type BriefPicture,
  type PublicCommission,
  type Transaction,
} from '@zollify/shared';
import { erased, isEnabled, redactSaleLines, reduceTransactions, runLinkCleanup, type LinkCleanup, type ModuleContext, type PublicModuleContext, type RedactionTarget, type ServerModule, withoutCredentials, withUser, type RequestIdentity, audit } from '@zollify/server-core';
import { renderCommission, renderNotFound } from './commissions-page';
import { CUSTOMER_SIDE_ACCOUNT_TABLES, CUSTOMER_SIDE_SERVER_TABLES, eraseCustomerFiles, migrateCustomerSide, picturesOf, pushCount, pushUpdate, registerCustomerSide, registerOwnerSide, testSubject, type CommissionDeps } from './commissions-customer';

/**
 * Commissions - the server half.
 *
 * A commission is custom work for a customer, tracked from request to pickup.
 * Records and the customer's contact details live in this module's own tables,
 * on the server only: they are personal data, so they are never put into the
 * synced op-log that every till carries.
 *
 * The details are kept once per customer, and commissions point at the
 * customer by id. They are kept only while needed: from the moment every
 * commission of a customer is collected or cancelled, a sweep erases them after
 * the retention period the admin set (see `sweepCustomers`). Erasing deletes
 * the customer and clears the free text on their commissions, and keeps what
 * the books need (title, price, dates, status; what was paid comes from sales).
 *
 * What was paid is never stored. The till rings a deposit or balance as an
 * ordinary sale line whose `ref` names the commission, and the paid-so-far is
 * summed from those sale lines every time it is needed - like stock, so
 * reverting the sale puts the balance back with no compensating write.
 *
 * The customer's page lives at `/p/commissions/<token>`. The token is the only
 * thing it knows; the page is built by `publicView`, the one place that picks
 * what may leave - never a spread of the record.
 */

const MODULE_ID = 'commissions';
const MAX_UPDATES = 200;
/** Public timeline length. */
const PUBLIC_UPDATES = 30;

/** How often the sweep looks for customers whose details are due for erasure. */
const SWEEP_MS = 3 * 3600_000;
const MAX_CUSTOMER_LIST = 200;
const SEARCH_LIMIT = 8;

const newToken = (): string => randomBytes(24).toString('base64url');

export function migrate(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS commissions (
      accountId TEXT NOT NULL,
      id        TEXT NOT NULL,
      doc       TEXT NOT NULL,
      token     TEXT NOT NULL UNIQUE,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL,
      PRIMARY KEY (accountId, id)
    );
    CREATE INDEX IF NOT EXISTS idx_commissions_account ON commissions(accountId, updatedAt);
    CREATE TABLE IF NOT EXISTS commissions_settings (
      accountId TEXT PRIMARY KEY,
      doc       TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS commission_customers (
      accountId   TEXT NOT NULL,
      id          TEXT NOT NULL,
      name        TEXT NOT NULL,
      email       TEXT NOT NULL,
      phone       TEXT NOT NULL,
      phoneDigits TEXT NOT NULL,
      -- Nothing is erased before this; set when a customer was made from older commissions.
      keepFrom    INTEGER NOT NULL DEFAULT 0,
      createdAt   INTEGER NOT NULL,
      updatedAt   INTEGER NOT NULL,
      PRIMARY KEY (accountId, id)
    );
  `);
  migrateCustomers(db);
  migrateCustomerSide(db);
}

/**
 * The tracking pages of the commissions a sale's lines pay for, for the
 * customer's online receipt. Read from the commission itself each time: a
 * sale never holds the page's token (it could not be taken back out), and an
 * erased customer's commission points nowhere.
 */
export function commissionFollowLinks(db: Database.Database, accountId: string, items: Pick<Transaction['items'][number], 'ref'>[]): { label: string; path: string }[] {
  const ids = [...new Set(items.flatMap((i) => (i?.ref?.moduleId === MODULE_ID && i.ref.kind === COMMISSION_REF_KIND ? [i.ref.id] : [])))];
  return ids.flatMap((id) => {
    const row = rowOf(db, accountId, id);
    if (!row?.token || parse(row).customerErasedAt) return [];
    return [{ label: 'Follow your commission', path: `${COMMISSION_PUBLIC_PATH}${row.token}` }];
  });
}

// ── Storage ─────────────────────────────────────────────────────────────────

interface Row {
  doc: string;
  token: string;
}

const parse = (r: Row): Commission => JSON.parse(r.doc) as Commission;

function rowOf(db: Database.Database, accountId: string, id: string): Row | undefined {
  return db.prepare('SELECT doc, token FROM commissions WHERE accountId = ? AND id = ?').get(accountId, id) as Row | undefined;
}

function save(db: Database.Database, accountId: string, c: Commission, token?: string): void {
  db.prepare(
    `INSERT INTO commissions (accountId, id, doc, token, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(accountId, id) DO UPDATE SET doc = excluded.doc, updatedAt = excluded.updatedAt`,
  ).run(accountId, c.id, JSON.stringify(c), token ?? '', c.createdAt, c.updatedAt);
}

function readSettings(db: Database.Database, accountId: string): CommissionSettings {
  const row = db.prepare('SELECT doc FROM commissions_settings WHERE accountId = ?').get(accountId) as { doc: string } | undefined;
  const parsed = CommissionSettingsSchema.safeParse(row ? JSON.parse(row.doc) : {});
  return parsed.success ? parsed.data : CommissionSettingsSchema.parse({});
}

const accountName = (db: Database.Database, accountId: string): string =>
  (db.prepare('SELECT name FROM accounts WHERE id = ?').get(accountId) as { name: string } | undefined)?.name ?? '';

const accountEmail = (db: Database.Database, accountId: string): string | null =>
  (
    db
      .prepare("SELECT email FROM users WHERE accountId = ? AND role IN ('owner','admin') ORDER BY role = 'owner' DESC, createdAt LIMIT 1")
      .get(accountId) as { email: string } | undefined
  )?.email ?? null;

/** The origin people reach this server at, for links in emails and the QR code. */
function originOf(req: FastifyRequest): string {
  // PUBLIC_ORIGIN when set; otherwise what Fastify derives, which honours forwarded headers
  // only from a trusted proxy - a raw X-Forwarded-Host would let anyone point the links elsewhere.
  if (process.env.PUBLIC_ORIGIN) return process.env.PUBLIC_ORIGIN.replace(/\/+$/, '');
  return `${req.protocol}://${req.host}`;
}

// ── Customers ───────────────────────────────────────────────────────────────

interface CustomerRow {
  id: string;
  name: string;
  email: string;
  phone: string;
  keepFrom: number;
  createdAt: number;
  updatedAt: number;
}

interface Contact {
  name: string;
  email: string;
  phone: string;
}

type LegacyCommission = Commission & { customerName?: string; email?: string; phone?: string };

const CUSTOMER_COLS = 'id, name, email, phone, keepFrom, createdAt, updatedAt';

const customersOf = (db: Database.Database, accountId: string): CustomerRow[] =>
  db.prepare(`SELECT ${CUSTOMER_COLS} FROM commission_customers WHERE accountId = ? ORDER BY name COLLATE NOCASE, createdAt`).all(accountId) as CustomerRow[];

const customerRow = (db: Database.Database, accountId: string, id: string): CustomerRow | undefined =>
  db.prepare(`SELECT ${CUSTOMER_COLS} FROM commission_customers WHERE accountId = ? AND id = ?`).get(accountId, id) as CustomerRow | undefined;

function insertCustomer(db: Database.Database, accountId: string, c: CustomerRow): void {
  db.prepare(
    'INSERT INTO commission_customers (accountId, id, name, email, phone, phoneDigits, keepFrom, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(accountId, c.id, c.name, c.email, c.phone, phoneDigits(c.phone), c.keepFrom, c.createdAt, c.updatedAt);
}

/** Name, email and phone only: what a picker or a duplicate offer may show. */
const contactOf = (r: CustomerRow) => ({ id: r.id, name: r.name, email: r.email, phone: r.phone });

const escapeLike = (s: string): string => s.replace(/[\\%_]/g, (m) => `\\${m}`);

/** Customers of this account whose name, email or phone contains the text; the account id is always in the query. */
function searchCustomers(db: Database.Database, accountId: string, q: string, limit: number): CustomerRow[] {
  const text = q.trim().toLowerCase();
  if (!text) return customersOf(db, accountId).slice(0, limit);
  const like = `%${escapeLike(text)}%`;
  const digits = phoneDigits(text);
  const digitsLike = digits.length >= 3 ? `%${digits}%` : null;
  return db
    .prepare(
      `SELECT ${CUSTOMER_COLS} FROM commission_customers
       WHERE accountId = @accountId AND (lower(name) LIKE @like ESCAPE '\\' OR email LIKE @like ESCAPE '\\' OR (@digits IS NOT NULL AND phoneDigits LIKE @digits))
       ORDER BY name COLLATE NOCASE, createdAt LIMIT @limit`,
    )
    .all({ accountId, like, digits: digitsLike, limit }) as CustomerRow[];
}

/** Who a commission is for. A commission that predates customer records still carries its own details. */
function contactFor(c: Commission, customers: ReadonlyMap<string, Contact>): Contact | null {
  if (c.customerId) return customers.get(c.customerId) ?? null;
  const legacy = c as LegacyCommission;
  return legacy.customerName ? { name: legacy.customerName, email: legacy.email ?? '', phone: legacy.phone ?? '' } : null;
}

const customerMap = (db: Database.Database, accountId: string): Map<string, Contact> => new Map(customersOf(db, accountId).map((r) => [r.id, r]));

function commissionsOf(db: Database.Database, accountId: string): { c: Commission; token: string }[] {
  return (db.prepare('SELECT doc, token FROM commissions WHERE accountId = ? ORDER BY updatedAt DESC').all(accountId) as Row[]).map((r) => ({ c: parse(r), token: r.token }));
}

/**
 * One-off move of commissions that carry their own customer details onto
 * customer records: same email (any case), else same phone digits, else one
 * customer each. Each customer starts its retention clock at `now`, so
 * deploying erases nothing. Idempotent: a commission with a `customerId` (even
 * null) is skipped, so a second run finds nothing to do. Returns how many
 * customers it made.
 */
export function migrateCustomers(db: Database.Database, now = Date.now()): number {
  const rows = db.prepare('SELECT accountId, doc FROM commissions').all() as { accountId: string; doc: string }[];
  const byAccount = new Map<string, LegacyCommission[]>();
  for (const r of rows) {
    const c = JSON.parse(r.doc) as LegacyCommission;
    if (c.customerId !== undefined) continue;
    byAccount.set(r.accountId, [...(byAccount.get(r.accountId) ?? []), c]);
  }
  let made = 0;
  db.transaction(() => {
    for (const [accountId, list] of byAccount) {
      const byId = new Map(list.map((c) => [c.id, c]));
      for (const ids of groupForMigration(list.map((c) => ({ id: c.id, email: c.email ?? '', phone: c.phone ?? '' })))) {
        const group = ids.map((id) => byId.get(id)!).sort((a, b) => b.updatedAt - a.updatedAt);
        const customerId = randomUUID();
        // The newest commission's spelling of the name wins; an email or phone is taken from the first that has one.
        insertCustomer(db, accountId, {
          id: customerId,
          name: group[0]!.customerName || 'Customer',
          email: group.find((c) => c.email)?.email ?? '',
          phone: group.find((c) => c.phone)?.phone ?? '',
          keepFrom: now,
          createdAt: Math.min(...group.map((c) => c.createdAt)),
          updatedAt: now,
        });
        made++;
        for (const c of group) {
          const { customerName: _name, email: _email, phone: _phone, ...rest } = c;
          save(db, accountId, { ...rest, customerId, customerErasedAt: null });
        }
      }
    }
  })();
  return made;
}

/**
 * The one-off clean-up of tracking links in sales already recorded.
 *
 * Tills used to put a commission's tracking page on its payment line, and
 * that page's address is the token that opens it. Sales made since refer to
 * the commission by id; this takes the link off the older ones, for every
 * account, customer erased or not. Only the link: the line's label is left
 * as it was written. A label is the kind of payment and the commission's
 * title, which the shop typed and the commission itself still shows - it is
 * not the secret, and where it happens to name the customer it goes when the
 * customer is erased (eraseCustomer), which knows the name to look for. This
 * job knows no names and does not guess.
 */
export const TRACKING_LINK_CLEANUP: LinkCleanup = {
  name: 'commission-tracking-links-v1',
  moduleId: MODULE_ID,
  kind: COMMISSION_REF_KIND,
  pidPrefix: `module:${commissionLineKey('')}`,
  what: 'commission tracking link',
};

/** How commissionLineName starts: a payment line already written without a link or a name is left as it is. */
const PAYMENT_NEUTRAL_PREFIX = 'Commission ';

/**
 * The payment lines of a commission on past sales, for the redaction: found
 * by the line's ref, or by its product id on sales older than refs. Their
 * link - the tracking page's token - always goes; the label too when it is in
 * the old form or holds the customer's name.
 */
function paymentLinesOf(commissionId: string, personal: string[]): RedactionTarget {
  return { moduleId: MODULE_ID, kind: COMMISSION_REF_KIND, refId: commissionId, pid: `module:${commissionLineKey(commissionId)}`, label: COMMISSION_REDACTED_LABEL, keepPrefix: PAYMENT_NEUTRAL_PREFIX, personal };
}

/**
 * Erases a customer and clears the personal free text on every commission of
 * theirs - and, in the same transaction, takes the tracking link (and any
 * name) off the sale lines that paid for them; the sales themselves stay as
 * the books need them (server-core redaction.ts). Returns the commissions
 * touched. `by` is the admin who asked; null when the retention rule did.
 */
function eraseCustomer(db: Database.Database, accountId: string, customerId: string, now: number, by: string | null = null): number {
  let touched = 0;
  db.transaction(() => {
    const customer = customerRow(db, accountId, customerId);
    const personal = customer ? [customer.name, customer.email] : [];
    const theirs = commissionsOf(db, accountId).filter(({ c }) => c.customerId === customerId);
    redactSaleLines(db, { accountId, what: 'commission customer', by, targets: theirs.map(({ c }) => paymentLinesOf(c.id, personal)) }, now);
    for (const { c } of theirs) {
      save(db, accountId, eraseCommission(c, now));
      eraseCustomerFiles(db, accountId, c.id);
      touched++;
    }
    db.prepare('DELETE FROM commission_customers WHERE accountId = ? AND id = ?').run(accountId, customerId);
  })();
  return touched;
}

/** What the retention rule says about each customer of the account right now. */
function erasureStates(db: Database.Database, accountId: string, now: number, retentionDays: number) {
  const byCustomer = new Map<string, Commission[]>();
  for (const { c } of commissionsOf(db, accountId)) if (c.customerId) byCustomer.set(c.customerId, [...(byCustomer.get(c.customerId) ?? []), c]);
  return customersOf(db, accountId).map((customer) => {
    const commissions = byCustomer.get(customer.id) ?? [];
    const decision = decideErase({
      commissions: commissions.map((c) => ({ status: c.status, closedAt: closedAtOf(c) })),
      createdAt: customer.createdAt,
      keepFrom: customer.keepFrom,
      now,
      retentionDays,
    });
    return { customer, commissions, decision };
  });
}

/**
 * Erases every customer whose commissions are all closed and whose retention
 * has run out. Only for accounts with the module switched on: a switched-off
 * module is left alone, and picks up where it was when it is switched on
 * again. Idempotent - an erased customer is gone, so a second run finds
 * nothing. Returns how many customers were erased.
 */
export function sweepCustomers(db: Database.Database, now = Date.now()): number {
  const accounts = db.prepare('SELECT DISTINCT accountId FROM commission_customers').all() as { accountId: string }[];
  let erased = 0;
  for (const { accountId } of accounts) {
    if (!isEnabled(db, accountId, MODULE_ID)) continue;
    const days = readSettings(db, accountId).keepCustomerDays;
    for (const s of erasureStates(db, accountId, now, days)) {
      if (!s.decision.erase) continue;
      eraseCustomer(db, accountId, s.customer.id, now);
      erased++;
    }
  }
  return erased;
}

/** Customers whose every commission was made in test mode. */
function testOnlyCustomers(db: Database.Database, accountId: string): Set<string> {
  const real = new Set<string>();
  const test = new Set<string>();
  for (const { c } of commissionsOf(db, accountId)) if (c.customerId) (c.test ? test : real).add(c.customerId);
  return new Set([...test].filter((id) => !real.has(id)));
}

/**
 * Erases the commissions made in test mode, their pictures and briefs, and
 * the customers made with them - unless a real commission is theirs too.
 * Returns how many commissions went.
 */
export function clearTestCommissions(db: Database.Database, accountId: string): number {
  const all = commissionsOf(db, accountId);
  const tests = all.filter((r) => r.c.test);
  if (!tests.length) return 0;
  const realCustomers = new Set(all.filter((r) => !r.c.test).map((r) => r.c.customerId));
  db.transaction(() => {
    for (const { c } of tests) {
      db.prepare('DELETE FROM commissions WHERE accountId = ? AND id = ?').run(accountId, c.id);
      eraseCustomerFiles(db, accountId, c.id);
      if (c.testCustomer && c.customerId && !realCustomers.has(c.customerId)) {
        db.prepare('DELETE FROM commission_customers WHERE accountId = ? AND id = ?').run(accountId, c.customerId);
      }
    }
  })();
  return tests.length;
}

// ── What was paid, from the till's own records ──────────────────────────────

/** A sale line's amount in the commission's currency (the book currency when the till converted). */
function lineAmount(tx: Transaction, lineTotal: number, baseLineTotal: number | undefined, currency: string): number {
  if (tx.currency !== currency && tx.baseCurrency === currency && typeof baseLineTotal === 'number') return baseLineTotal;
  return lineTotal;
}

/**
 * Payments per commission: every sale line that refers to it, in a sale that
 * was not reverted. Derived on each call, so a refund at the till gives the
 * balance back and an offline sale counts the moment it syncs.
 */
export function paymentsByCommission(
  db: Database.Database,
  accountId: string,
  commissionOf: (id: string) => Pick<Commission, 'currency' | 'test'> | undefined,
): Map<string, CommissionPayment[]> {
  const out = new Map<string, CommissionPayment[]>();
  // A real commission is paid by real sales, a test one (test mode) by test sales only:
  // a deposit tried out in test mode never pays for a real piece, and the other way round.
  for (const [create, revert, test] of [['tx.create', 'tx.revert', false], ['tx.test.create', 'tx.test.revert', true]] as const) {
    // Only the sales that mention this module are parsed; the revert ops are few and tiny.
    const creates = db
      .prepare('SELECT opId, type, payload FROM ops WHERE accountId = ? AND type = ? AND payload LIKE ? ORDER BY seq')
      .all(accountId, create, `%${MODULE_ID}%`) as { opId: string; type: string; payload: string }[];
    if (!creates.length) continue;
    const reverts = db.prepare('SELECT opId, type, payload FROM ops WHERE accountId = ? AND type = ? ORDER BY seq').all(accountId, revert) as {
      opId: string;
      type: string;
      payload: string;
    }[];
    const txs = reduceTransactions([
      ...creates.map((o) => ({ opId: o.opId, type: 'tx.create', payload: JSON.parse(o.payload) })),
      ...reverts.map((o) => ({ opId: o.opId, type: 'tx.revert', payload: JSON.parse(o.payload) })),
    ]);
    collectPayments(txs, commissionOf, test, out);
  }
  return out;
}

function collectPayments(
  txs: Transaction[],
  commissionOf: (id: string) => Pick<Commission, 'currency' | 'test'> | undefined,
  test: boolean,
  out: Map<string, CommissionPayment[]>,
): void {
  for (const tx of txs) {
    if (tx.revertedAt || tx.revertedBy) continue;
    for (const item of tx.items) {
      const ref = item.ref;
      if (!ref || ref.moduleId !== MODULE_ID || ref.kind !== COMMISSION_REF_KIND) continue;
      const c = commissionOf(ref.id);
      if (!c || !!c.test !== test) continue;
      const currency = c.currency;
      const amount = lineAmount(tx, item.lineTotal, item.baseLineTotal, currency);
      const list = out.get(ref.id) ?? [];
      list.push({ saleId: tx.id, at: tx.timestamp, amount, label: item.title });
      out.set(ref.id, list);
    }
  }
}

function totalsFor(db: Database.Database, accountId: string, all: Commission[]): Map<string, CommissionTotals> {
  const byId = new Map(all.map((c) => [c.id, c]));
  const payments = paymentsByCommission(db, accountId, (id) => byId.get(id));
  return new Map(all.map((c) => [c.id, commissionTotals(c.price, (payments.get(c.id) ?? []).sort((a, b) => a.at - b.at))]));
}

// ── Views ───────────────────────────────────────────────────────────────────

/** The owner's and staff's view: the record with the customer's details joined in, never stored on it. */
function ownerView(req: FastifyRequest, c: Commission, token: string, totals: CommissionTotals, contact: Contact | null, db: Database.Database, accountId: string) {
  const { customerName: _name, email: _email, phone: _phone, ...record } = c as LegacyCommission;
  return {
    ...record,
    brief: c.brief ?? null,
    customerName: displayName(contact),
    email: contact?.email ?? '',
    phone: contact?.phone ?? '',
    ...totals,
    token,
    publicPath: `${COMMISSION_PUBLIC_PATH}${token}`,
    publicUrl: `${originOf(req)}${COMMISSION_PUBLIC_PATH}${token}`,
    // The customer's reference pictures (the bytes are fetched one by one) and the devices that get notifications.
    pictures: picturesOf(db, accountId, c.id),
    pushDevices: pushCount(db, accountId, c.id),
  };
}

/**
 * A commission as a helper closed out of commissions sees it: enough to take
 * a payment at the till - what it is, its price, what is paid, its link for
 * the receipt - and nothing about the customer or what was said with them.
 */
function tillOnly<T extends ReturnType<typeof ownerView>>(view: T): T {
  return { ...view, customerName: '', email: '', phone: '', description: '', brief: null, notes: '', updates: [], pictures: [], pushDevices: 0 };
}

/** The single place that decides what the customer's page may know. */
export function publicView(c: Commission, totals: CommissionTotals, settings: CommissionSettings, shop: string, pictures: BriefPicture[] = [], hasEmail = false, mailEnabled = false): PublicCommission {
  const pickup = { name: settings.pickupName, address: settings.pickupAddress, note: settings.pickupNote };
  return {
    ...(c.test ? { test: true } : {}),
    shop: settings.shopName || shop,
    title: c.title,
    status: c.status,
    statusLabel: COMMISSION_STATUS_LABEL[c.status],
    dueDate: isClosedStatus(c.status) ? '' : c.dueDate,
    timeZone: settings.timeZone,
    currency: c.currency,
    price: c.price,
    paid: totals.paid,
    balance: totals.balance,
    updates: [...c.updates]
      .sort((a, b) => b.at - a.at)
      .slice(0, PUBLIC_UPDATES)
      .map((u) => ({ at: u.at, status: u.status, statusLabel: COMMISSION_STATUS_LABEL[u.status], changed: u.changed, message: u.message })),
    pickup: pickup.name || pickup.address || pickup.note ? pickup : null,
    brief: c.brief ? { text: c.brief.text, budget: c.brief.budget, wantedBy: c.brief.wantedBy } : null,
    pictures,
    // An erased commission has nobody to hear from.
    canAddBrief: !isClosedStatus(c.status) && !!c.customerId,
    hasEmail,
    mailEnabled,
    push: true,
  };
}

// ── Email ───────────────────────────────────────────────────────────────────

async function tellCustomer(
  ctx: Pick<ModuleContext, 'mail' | 'db'>,
  accountId: string,
  c: Commission,
  customer: Contact | null,
  link: string,
  update?: { message: string; changed: boolean },
): Promise<boolean> {
  // Only while the customer exists and left an address: after erasure there is nobody to write to.
  if (!customer?.email || !ctx.mail.enabled) return false;
  const shop = readSettings(ctx.db, accountId).shopName || accountName(ctx.db, accountId) || 'The shop';
  const lines = update
    ? [
        `Hi ${customer.name},`,
        '',
        update.changed ? `Your commission "${c.title}" is now: ${COMMISSION_STATUS_LABEL[c.status]}.` : `An update on your commission "${c.title}".`,
        ...(update.message ? ['', update.message] : []),
      ]
    : [`Hi ${customer.name},`, '', `You can follow your commission "${c.title}" here, any time:`];
  const text = [...lines, '', `Track it here: ${link}`, '', `- ${shop}`].join('\n');
  const replyTo = accountEmail(ctx.db, accountId) ?? undefined;
  return ctx.mail.send({
    to: customer.email,
    accountId,
    subject: testSubject(c, update ? `${c.title}: ${COMMISSION_STATUS_LABEL[c.status]}` : `Follow your commission: ${c.title}`),
    text,
    ...(replyTo ? { replyTo } : {}),
  });
}

// ── Routes ──────────────────────────────────────────────────────────────────

const IdParam = z.string().min(1).max(80);

/** What the customer side (requests, brief, pictures, push) borrows from here. */
const deps: CommissionDeps = {
  rowOf,
  byToken: (db, token) => {
    const row = db.prepare('SELECT accountId, doc FROM commissions WHERE token = ?').get(token) as { accountId: string; doc: string } | undefined;
    return row ? { accountId: row.accountId, c: JSON.parse(row.doc) as Commission } : null;
  },
  save,
  readSettings,
  shopName: accountName,
  replyTo: accountEmail,
  customers: (db, accountId) => customersOf(db, accountId).map(contactOf),
  insertCustomer,
  customerOf: (db, accountId, id) => {
    const r = customerRow(db, accountId, id);
    return r ? contactOf(r) : undefined;
  },
  setCustomerEmail: (db, accountId, id, email) => {
    db.prepare('UPDATE commission_customers SET email = ?, updatedAt = ? WHERE accountId = ? AND id = ?').run(email, Date.now(), accountId, id);
  },
  newToken,
  originOf,
};

export const commissionsServerModule: ServerModule = {
  id: MODULE_ID,
  // Staff create and update commissions and take payments at the till.
  // Settings, link replacement and erasure are admin-only below.
  minRole: 'member',
  migrate,
  accountData: [
    erased('commissions', 'Commissions: the brief, price, status and the customer it is for', 'customers', withoutCredentials('token')),
    withUser(erased('commission_customers', 'Returning commission customers: name, email, phone', 'customers', 'rows'), { retain: { reason: "The email here is a customer's, not a login's: a customer record is not staff access and follows the customer retention rules", period: 'as the customer retention setting says' } }, 'email = @email'),
    erased('commissions_settings', 'How the booth takes commissions', 'merchant', 'rows'),
    ...CUSTOMER_SIDE_ACCOUNT_TABLES,
  ],
  serverTables: CUSTOMER_SIDE_SERVER_TABLES,
  // Test data cleared (test mode): the test commissions go with the test sales.
  onOps: (svc, accountId, ops) => {
    if (ops.some((o) => o.type === 'tx.test.clear')) clearTestCommissions(svc.db, accountId);
  },

  routes: (ctx: ModuleContext) => async (app) => {
    const { db } = ctx;
    registerOwnerSide(app, ctx, deps);
    const bad = (message: string) => ({ error: 'invalid_request', message });
    const adminOnly = (role: string) => role === 'member';
    const forbidden = { error: 'forbidden', message: 'Only an admin can do that.' };

    // A helper tied to events is at one booth for a weekend, not the shop's staff. What they
    // see of commissions is the admins' call (settings `helperAccess`): nothing, the customer's
    // name to hand the work to the right person (the default), or name, email and phone on the
    // commissions they open, for a helper asked to reach out. Never the customer book itself:
    // no list, no search, no record, no picking from it - whatever the setting.
    const isHelper = (who: RequestIdentity): boolean => who.allowedEventIds !== null;
    const notForHelpers = { error: 'forbidden', message: 'The customer book is not available to helpers tied to an event.' };
    const closedToHelpers = { error: 'helpers_closed', message: 'Commissions are not open to helpers at this store - an admin decides this in the commission settings.' };
    /** What this caller sees of commissions: everything for staff and admins, else what the admins set for helpers. */
    const accessOf = (who: RequestIdentity): CommissionHelperAccess | 'all' => (isHelper(who) ? readSettings(db, who.accountId).helperAccess : 'all');
    const contactSeenBy = <T extends Contact>(who: RequestIdentity, contact: T | null): T | null => (contact && accessOf(who) === 'name' ? { ...contact, email: '', phone: '' } : contact);

    // A helper the admins closed commissions to is refused everything here but the settings,
    // which say why (and hold no customer), and the list the till's commission sheet reads -
    // a payment is still taken at the booth, without anything about who it is for
    // (tillOnly below). One hook, so a route added later cannot forget it.
    app.addHook('preHandler', async (req, reply) => {
      if (req.method === 'GET' && req.routeOptions.url?.endsWith('/settings')) return undefined;
      if (req.method === 'GET' && req.routeOptions.url?.endsWith('/commissions')) return undefined;
      if (accessOf(ctx.identity(req)) === 'none') return reply.code(403).send(closedToHelpers);
      return undefined;
    });

    const contactOfCommission = (accountId: string, c: Commission): Contact | null => {
      const row = c.customerId ? customerRow(db, accountId, c.customerId) : undefined;
      return contactFor(c, row ? new Map([[row.id, row]]) : new Map());
    };

    /** One commission as the owner's screens get it, with its customer looked up. */
    const viewOf = (req: FastifyRequest, accountId: string, c: Commission, token: string) => {
      return ownerView(req, c, token, totalsFor(db, accountId, [c]).get(c.id)!, contactSeenBy(ctx.identity(req), contactOfCommission(accountId, c)), db, accountId);
    };

    // The server also sweeps at startup and every few hours; see `sweepCustomers`.
    const sweep = () => {
      try {
        sweepCustomers(db);
      } catch {
        /* the next run tries again */
      }
    };
    app.addHook('onReady', async () => sweep());
    const timer = setInterval(sweep, SWEEP_MS);
    timer.unref();
    // In steps, in the background: a large log must not hold the server's start. Carries on after a restart.
    let closing = false;
    // A failure must be seen: the job stops where it failed and tries again at the next start, and a
    // step that fails every time would otherwise leave links in place with nobody the wiser.
    const cleanupFailed = (err: unknown): void => app.log.error({ err }, 'Commission tracking-link clean-up stopped; it carries on at the next start');
    app.addHook('onReady', async () => void runLinkCleanup(db, TRACKING_LINK_CLEANUP, { stop: () => closing }).catch(cleanupFailed));
    app.addHook('onClose', async () => {
      closing = true;
      clearInterval(timer);
    });

    app.get<{ Querystring: { test?: string } }>('/commissions', async (req) => {
      const who = ctx.identity(req);
      // A device in test mode sees the test commissions, any other the real ones.
      const test = req.query.test === '1';
      const rows = commissionsOf(db, who.accountId).filter((r) => !!r.c.test === test);
      const totals = totalsFor(db, who.accountId, rows.map((r) => r.c));
      const customers = customerMap(db, who.accountId);
      const view = (r: (typeof rows)[number]) => ownerView(req, r.c, r.token, totals.get(r.c.id)!, contactSeenBy(who, contactFor(r.c, customers)), db, who.accountId);
      return {
        commissions: rows.map((r) => (accessOf(who) === 'none' ? tillOnly(view(r)) : view(r))),
        settings: readSettings(db, who.accountId),
        emailEnabled: ctx.mail.enabled,
      };
    });

    app.get<{ Params: { id: string } }>('/commissions/:id', async (req, reply) => {
      const who = ctx.identity(req);
      const row = rowOf(db, who.accountId, req.params.id);
      if (!row) return reply.code(404).send({ error: 'not_found' });
      return viewOf(req, who.accountId, parse(row), row.token);
    });

    app.post('/commissions', async (req, reply) => {
      const who = ctx.identity(req);
      const body = CommissionCreateSchema.safeParse(req.body);
      if (!body.success) return reply.code(400).send(bad(body.error.issues[0]?.message ?? 'That commission is not valid.'));
      const { customerId, customer: typedIn, forceNewCustomer, test, ...input } = body.data;
      const now = Date.now();
      // An existing customer, or a new one typed in the same form. A new one that looks like
      // someone we already have is offered back first; nothing is merged without the seller's say.
      // Picking from the customer book is not for helpers: they type the customer in.
      if (customerId && isHelper(who)) return reply.code(403).send(notForHelpers);
      let customer = customerId ? customerRow(db, who.accountId, customerId) : undefined;
      if (customerId && !customer) return reply.code(400).send(bad('That customer no longer exists.'));
      if (!customer && typedIn) {
        const matches = findDuplicates(typedIn, customersOf(db, who.accountId));
        if (matches.length && !forceNewCustomer) {
          // A helper is told there is a match, not who: the offer would otherwise answer "whose number is this?".
          return reply.code(409).send({ error: 'customer_exists', message: 'A customer with this email or phone number already exists.', matches: isHelper(who) ? [] : matches.map(contactOf) });
        }
        customer = { id: randomUUID(), ...typedIn, keepFrom: 0, createdAt: now, updatedAt: now };
      }
      const newCustomer = !customerId;
      const c: Commission = {
        ...input,
        ...(test ? { test: true, ...(newCustomer ? { testCustomer: true } : {}) } : {}),
        customerId: customer!.id,
        customerErasedAt: null,
        id: randomUUID(),
        status: 'requested',
        updates: [{ id: randomUUID(), at: now, status: 'requested', changed: true, message: '' }],
        createdAt: now,
        updatedAt: now,
        createdBy: who.userId,
      };
      const token = newToken();
      db.transaction(() => {
        if (!customerRow(db, who.accountId, customer!.id)) insertCustomer(db, who.accountId, customer!);
        save(db, who.accountId, c, token);
      })();
      return reply.code(201).send(ownerView(req, c, token, commissionTotals(c.price, []), contactSeenBy(who, customer!), db, who.accountId));
    });

    app.put<{ Params: { id: string } }>('/commissions/:id', async (req, reply) => {
      const who = ctx.identity(req);
      const body = CommissionInputSchema.safeParse(req.body);
      if (!body.success) return reply.code(400).send(bad(body.error.issues[0]?.message ?? 'That commission is not valid.'));
      const row = rowOf(db, who.accountId, req.params.id);
      if (!row) return reply.code(404).send({ error: 'not_found' });
      const next: Commission = { ...parse(row), ...body.data, updatedAt: Date.now() };
      save(db, who.accountId, next);
      return viewOf(req, who.accountId, next, row.token);
    });

    /** Moves it to a new step and/or posts a message the customer sees. */
    app.post<{ Params: { id: string } }>('/commissions/:id/updates', async (req, reply) => {
      const who = ctx.identity(req);
      const body = CommissionUpdateSchema.safeParse(req.body);
      if (!body.success) return reply.code(400).send(bad(body.error.issues[0]?.message ?? 'That update is not valid.'));
      const row = rowOf(db, who.accountId, req.params.id);
      if (!row) return reply.code(404).send({ error: 'not_found' });
      const c = parse(row);
      const changed = !!body.data.status && body.data.status !== c.status;
      if (changed && isClosedStatus(c.status)) return reply.code(409).send(bad(`This commission is ${COMMISSION_STATUS_LABEL[c.status].toLowerCase()} and cannot move on.`));
      if (!changed && !body.data.message) return reply.code(400).send(bad('Pick a new status or write a message.'));
      const status = changed ? body.data.status! : c.status;
      const now = Date.now();
      const next: Commission = {
        ...c,
        status,
        updates: [...c.updates, { id: randomUUID(), at: now, status, changed, message: body.data.message }].slice(-MAX_UPDATES),
        updatedAt: now,
      };
      save(db, who.accountId, next);
      const link = `${originOf(req)}${COMMISSION_PUBLIC_PATH}${row.token}`;
      const emailed = body.data.email ? await tellCustomer(ctx, who.accountId, next, contactOfCommission(who.accountId, next), link, { message: body.data.message, changed }) : false;
      // Devices the customer asked to be notified on hear about every step and message; never holds up the answer.
      void pushUpdate(ctx, who.accountId, next, link, readSettings(db, who.accountId).shopName || accountName(db, who.accountId), body.data.message).catch(() => {});
      return { commission: viewOf(req, who.accountId, next, row.token), emailed };
    });

    /** Sends the tracking link to the customer's address. */
    app.post<{ Params: { id: string } }>('/commissions/:id/email-link', { config: { rateLimit: { max: 20, timeWindow: '10 minutes' } } }, async (req, reply) => {
      const who = ctx.identity(req);
      const row = rowOf(db, who.accountId, req.params.id);
      if (!row) return reply.code(404).send({ error: 'not_found' });
      const c = parse(row);
      const customer = contactOfCommission(who.accountId, c);
      if (!customer?.email) return reply.code(400).send(bad('This commission has no email address.'));
      if (!ctx.mail.enabled) return reply.code(409).send(bad('This server cannot send email.'));
      const emailed = await tellCustomer(ctx, who.accountId, c, customer, `${originOf(req)}${COMMISSION_PUBLIC_PATH}${row.token}`);
      return { emailed };
    });

    /** A new link; the old one stops working. */
    app.post<{ Params: { id: string } }>('/commissions/:id/link', async (req, reply) => {
      const who = ctx.identity(req);
      if (adminOnly(who.role)) return reply.code(403).send(forbidden);
      const row = rowOf(db, who.accountId, req.params.id);
      if (!row) return reply.code(404).send({ error: 'not_found' });
      const token = newToken();
      db.prepare('UPDATE commissions SET token = ? WHERE accountId = ? AND id = ?').run(token, who.accountId, req.params.id);
      return viewOf(req, who.accountId, parse(row), token);
    });

    /** Erases a commission and with it the customer's details. Sales already rung up stay in the books. */
    app.delete<{ Params: { id: string } }>('/commissions/:id', async (req, reply) => {
      const who = ctx.identity(req);
      if (adminOnly(who.role)) return reply.code(403).send(forbidden);
      const id = IdParam.parse(req.params.id);
      const res = db.prepare('DELETE FROM commissions WHERE accountId = ? AND id = ?').run(who.accountId, id);
      if (res.changes) eraseCustomerFiles(db, who.accountId, id);
      return res.changes ? { ok: true } : reply.code(404).send({ error: 'not_found' });
    });

    // ── Customers ───────────────────────────────────────────────────────────
    // Every query below is scoped by the caller's account id, and a customer is
    // only ever read, changed or erased through it.

    type State = ReturnType<typeof erasureStates>[number];
    const summaryOf = (s: State, totals: Map<string, CommissionTotals>) => ({
      ...contactOf(s.customer),
      createdAt: s.customer.createdAt,
      commissionCount: s.commissions.length,
      openCount: s.commissions.filter((c) => !isClosedStatus(c.status)).length,
      owed: totalOwed(s.commissions.map((c) => ({ status: c.status, balance: totals.get(c.id)!.balance }))),
      owedBy: owedByCurrency(s.commissions.map((c) => ({ status: c.status, balance: totals.get(c.id)!.balance, currency: c.currency }))),
      /** When the details will be erased; null while a commission is still open. */
      erasesAt: s.decision.dueAt,
    });

    /** Search as you type, for picking a customer on a new commission. Name, email or phone. */
    app.get<{ Querystring: { q?: string; test?: string } }>('/customers/search', { config: { rateLimit: { max: 90, timeWindow: '1 minute' } } }, async (req, reply) => {
      const who = ctx.identity(req);
      if (isHelper(who)) return reply.code(403).send(notForHelpers);
      const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 80) : '';
      if (q.trim().length < 2) return { customers: [] };
      // Someone only made in test mode is only offered in test mode.
      const hidden = req.query.test === '1' ? new Set<string>() : testOnlyCustomers(db, who.accountId);
      return { customers: searchCustomers(db, who.accountId, q, SEARCH_LIMIT + hidden.size).filter((r) => !hidden.has(r.id)).slice(0, SEARCH_LIMIT).map(contactOf) };
    });

    app.get<{ Querystring: { q?: string; test?: string } }>('/customers', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
      const who = ctx.identity(req);
      if (isHelper(who)) return reply.code(403).send(notForHelpers);
      const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 80) : '';
      const days = readSettings(db, who.accountId).keepCustomerDays;
      const wanted = new Set(searchCustomers(db, who.accountId, q, MAX_CUSTOMER_LIST).map((r) => r.id));
      // Someone only made in test mode is listed only in test mode.
      const testOnly = (s: { commissions: Commission[] }) => s.commissions.length > 0 && s.commissions.every((c) => c.test);
      const states = erasureStates(db, who.accountId, Date.now(), days).filter((s) => wanted.has(s.customer.id) && (req.query.test === '1' || !testOnly(s)));
      const totals = totalsFor(db, who.accountId, states.flatMap((s) => s.commissions));
      return { customers: states.map((s) => summaryOf(s, totals)), keepCustomerDays: days };
    });

    app.get<{ Params: { id: string } }>('/customers/:id', async (req, reply) => {
      const who = ctx.identity(req);
      if (isHelper(who)) return reply.code(403).send(notForHelpers);
      const days = readSettings(db, who.accountId).keepCustomerDays;
      const state = erasureStates(db, who.accountId, Date.now(), days).find((s) => s.customer.id === req.params.id);
      if (!state) return reply.code(404).send({ error: 'not_found' });
      const totals = totalsFor(db, who.accountId, state.commissions);
      const tokens = new Map(commissionsOf(db, who.accountId).map((r) => [r.c.id, r.token]));
      const contact = contactOf(state.customer);
      return {
        customer: summaryOf(state, totals),
        commissions: state.commissions.map((c) => ownerView(req, c, tokens.get(c.id) ?? '', totals.get(c.id)!, contact, db, who.accountId)),
        keepCustomerDays: days,
      };
    });

    /** Corrects a customer's details. Staff may: a typo in a phone number is everyday work. */
    app.put<{ Params: { id: string } }>('/customers/:id', async (req, reply) => {
      const who = ctx.identity(req);
      if (isHelper(who)) return reply.code(403).send(notForHelpers);
      const body = CustomerInputSchema.safeParse(req.body);
      if (!body.success) return reply.code(400).send(bad(body.error.issues[0]?.message ?? 'That customer is not valid.'));
      const res = db
        .prepare('UPDATE commission_customers SET name = ?, email = ?, phone = ?, phoneDigits = ?, updatedAt = ? WHERE accountId = ? AND id = ?')
        .run(body.data.name, body.data.email, body.data.phone, phoneDigits(body.data.phone), Date.now(), who.accountId, req.params.id);
      if (!res.changes) return reply.code(404).send({ error: 'not_found' });
      return contactOf(customerRow(db, who.accountId, req.params.id)!);
    });

    /** Every customer with nothing open, now, without waiting for the retention period. Admin only. */
    app.post('/customers/erase-closed', async (req, reply) => {
      const who = ctx.identity(req);
      if (adminOnly(who.role)) return reply.code(403).send(forbidden);
      const now = Date.now();
      let erased = 0;
      for (const s of erasureStates(db, who.accountId, now, readSettings(db, who.accountId).keepCustomerDays)) {
        if (s.decision.needed) continue;
        eraseCustomer(db, who.accountId, s.customer.id, now, who.userId);
        erased++;
      }
      if (erased) audit(db, req, 'commission.customer_erased', { detail: `${erased} closed customers` });
      return { erased };
    });

    /** Erases one customer now. Refused while they have a commission that is not collected or cancelled. Admin only. */
    app.post<{ Params: { id: string } }>('/customers/:id/erase', async (req, reply) => {
      const who = ctx.identity(req);
      if (adminOnly(who.role)) return reply.code(403).send(forbidden);
      const days = readSettings(db, who.accountId).keepCustomerDays;
      const state = erasureStates(db, who.accountId, Date.now(), days).find((s) => s.customer.id === req.params.id);
      if (!state) return reply.code(404).send({ error: 'not_found' });
      if (state.decision.needed) return reply.code(409).send(bad('This customer still has an open commission. Collect or cancel it first.'));
      const commissions = eraseCustomer(db, who.accountId, state.customer.id, Date.now(), who.userId);
      audit(db, req, 'commission.customer_erased', { target: state.customer.id });
      return { ok: true, commissions };
    });

    app.get('/settings', async (req) => readSettings(db, ctx.identity(req).accountId));

    app.put('/settings', async (req, reply) => {
      const who = ctx.identity(req);
      if (adminOnly(who.role)) return reply.code(403).send(forbidden);
      const body = CommissionSettingsSchema.safeParse(req.body);
      if (!body.success) return reply.code(400).send(bad(body.error.issues[0]?.message ?? 'Those settings are not valid.'));
      const before = readSettings(db, who.accountId).helperAccess;
      db.prepare('INSERT INTO commissions_settings (accountId, doc) VALUES (?, ?) ON CONFLICT(accountId) DO UPDATE SET doc = excluded.doc').run(who.accountId, JSON.stringify(body.data));
      // Who may see customers' contact details is access, so it goes on the audit trail.
      if (before !== body.data.helperAccess) audit(db, req, 'commission.helper_access_changed', { detail: `${before} -> ${body.data.helperAccess}` });
      return body.data;
    });
  },

  /** The customer's tracking page: `/p/commissions/<token>`. */
  publicRoutes: (ctx: PublicModuleContext) => async (app) => {
    const { db } = ctx;
    registerCustomerSide(app, ctx, deps);

    // A personal page: never cached, never indexed, and it does not leak its own address.
    app.addHook('onSend', async (_req, reply) => {
      reply.header('cache-control', 'no-store');
      reply.header('referrer-policy', 'no-referrer');
      reply.header('x-robots-tag', 'noindex, nofollow, noarchive');
    });

    app.get<{ Params: { token: string } }>('/:token', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
      const missing = () => reply.code(404).type('text/html; charset=utf-8').send(renderNotFound());
      if (!COMMISSION_TOKEN_RE.test(req.params.token)) return missing();
      const row = db.prepare('SELECT accountId, doc FROM commissions WHERE token = ?').get(req.params.token) as { accountId: string; doc: string } | undefined;
      if (!row || !ctx.isEnabled(row.accountId)) return missing();
      const c = JSON.parse(row.doc) as Commission;
      const totals = totalsFor(db, row.accountId, [c]).get(c.id)!;
      const hasEmail = !!(c.customerId && customerRow(db, row.accountId, c.customerId)?.email);
      const page = renderCommission(publicView(c, totals, readSettings(db, row.accountId), accountName(db, row.accountId), picturesOf(db, row.accountId, c.id), hasEmail, ctx.mail.enabled), req.params.token);
      return reply.type('text/html; charset=utf-8').send(page);
    });
  },
};
