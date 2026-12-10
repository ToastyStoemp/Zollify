import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  ConsignorInputSchema,
  nextCommissionHistory,
  PayoutInputSchema,
  cardFeesOf,
  feesDue,
  consignmentLines,
  consignmentStatements,
  isStore,
  localDay,
  rentDue,
  rentPaidAtTill,
  type ArtistConsignment,
  type ConsignedItem,
  type ConsignmentPayout,
  type ConsignmentVenue,
  type Consignor,
  type ConsignorInput,
  type InventoryItem,
  type SalesEvent,
  type Transaction,
  type ArtistInvoice,
} from '@zollify/shared';
import { isEnabled, isSandbox, sameWorld, setEnabled, parseProfile, reduceEvents, reduceMerges, reduceProducts, reduceTransactions, erased, type AccountTable, type ModuleContext, type ServerModule, withoutCredentials, type BooksRecords, dayToMs } from '@zollify/server-core';
import { migratePlanner, plannerForArtist, registerPlanner, rentalsOf } from './consignment-planner';
import { migrateProgramme, programmeForArtist, registerProgramme, registerProgrammePublic } from './consignment-programme';
import { followArtistChanges, migrateSharing, registerSharing, syncShared } from './consignment-sharing';
import { booksForArtist, booksSettings, feesOf, migrateBooks, registerBooks } from './consignment-books';
import { migrateStock, registerStock, stockForArtist } from './consignment-stock';
import { announceConsignedSales, consignmentSummary, followStoreDiscounts, registerArtistDiscounts } from './consignment-discounts';
import { bookFromOps, migrateTillPlaces } from './consignment-till-places';

/**
 * Consignment - the server half.
 *
 * A store owner keeps a list of artists whose work they sell, each in one of
 * their stores or several. Products carry the artist's id and every sale line
 * snapshots it, so statements are replayed from the op-log like every other
 * read: nothing is pushed for a statement to be current.
 *
 * An artist can link their own Zollify account - the one they run their
 * convention booth from - by entering a code the owner hands them. Linked,
 * they see their items, sales and payouts at that owner's stores, and the
 * owner can import items from their catalogue instead of retyping them. The
 * link is the only path from one account's data to another's, and what
 * crosses it is picked field by field below - never a spread of a record.
 */

export const MODULE_ID = 'consignment';
/** The artist's half: "My stores". */
export const ARTIST_MODULE_ID = 'consignment-artist';
/** Which half a route file is registering for. */
export type Side = 'store' | 'artist';

/** All a staff account may call: the till's view of workshops, rent and artists' items. */
const TILL_ROUTES = new Set(['GET /till/workshops', 'GET /till/rent', 'POST /workshops/:id/signups', 'POST /signups/names', 'POST /signups/details', 'POST /scan']);
const LINK_TTL = 14 * 24 * 3600 * 1000;

function migrate(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS consignors (
      accountId       TEXT NOT NULL,
      id              TEXT NOT NULL,
      doc             TEXT NOT NULL,
      linkedAccountId TEXT,
      linkCodeHash    TEXT UNIQUE,
      linkExpiresAt   INTEGER,
      createdAt       INTEGER NOT NULL,
      updatedAt       INTEGER NOT NULL,
      PRIMARY KEY (accountId, id)
    );
    CREATE INDEX IF NOT EXISTS idx_consignors_linked ON consignors(linkedAccountId);
    CREATE TABLE IF NOT EXISTS consignment_payouts (
      accountId   TEXT NOT NULL,
      id          TEXT NOT NULL,
      consignorId TEXT NOT NULL,
      doc         TEXT NOT NULL,
      createdAt   INTEGER NOT NULL,
      PRIMARY KEY (accountId, id)
    );
    CREATE INDEX IF NOT EXISTS idx_consignment_payouts_consignor ON consignment_payouts(accountId, consignorId);
  `);
  // An invite doubles as a sign-up code: the core invite it created, and the
  // account it created, waiting for the artist's yes or no.
  const cols = new Set((db.prepare('PRAGMA table_info(consignors)').all() as { name: string }[]).map((c) => c.name));
  if (!cols.has('inviteCode')) db.exec('ALTER TABLE consignors ADD COLUMN inviteCode TEXT');
  if (!cols.has('offerAccountId')) db.exec('ALTER TABLE consignors ADD COLUMN offerAccountId TEXT');
}

// ── Data access ─────────────────────────────────────────────────────────────

export interface ConsignorRow {
  accountId: string;
  id: string;
  doc: string;
  linkedAccountId: string | null;
  linkCodeHash: string | null;
  linkExpiresAt: number | null;
  /** The sign-up invite (core `invites.code`) issued with the link code, while unused. */
  inviteCode: string | null;
  /** An account created from the invite, waiting to accept or decline. */
  offerAccountId: string | null;
  createdAt: number;
  updatedAt: number;
}

const docOf = (r: Record<string, unknown>): Record<string, unknown> => (r.doc && typeof r.doc === 'object' ? (r.doc as Record<string, unknown>) : {});

const PAYOUT_BOOKS: BooksRecords = {
  reason: 'Money paid out to artists: the other half of every invoice issued to them',
  recordedAt: `COALESCE(${dayToMs("json_extract(doc, '$.date')")}, createdAt)`,
  csv: {
    file: 'consignment-payouts.csv',
    header: ['Date', 'Artist id', 'Store id', 'Amount', 'Currency', 'Note', 'Payout id'],
    row: (r) => {
      const d = docOf(r);
      return [d.date, r.consignorId, d.storeId ?? '', d.amount, d.currency, d.note ?? '', r.id];
    },
  },
};

const INVOICE_BOOKS: BooksRecords = {
  reason: 'Invoices issued to artists, numbered without gaps',
  recordedAt: `COALESCE(${dayToMs("json_extract(doc, '$.date')")}, ${dayToMs("year || '-12-31'")})`,
  csv: {
    file: 'consignment-invoices.csv',
    header: ['Number', 'Date', 'Period from', 'Period to', 'Artist', 'Artist VAT number', 'Currency', 'Total', 'Lines', 'Artist id'],
    row: (r) => {
      const d = docOf(r) as Partial<ArtistInvoice>;
      const lines = (d.lines ?? []).map((l) => `${l.text}: ${l.amount}`).join(' | ');
      return [r.number, d.date ?? '', d.period?.from ?? r.periodFrom, d.period?.to ?? '', d.consignorName ?? '', d.consignorVatId ?? '', r.currency, d.total ?? '', lines, r.consignorId];
    },
  },
};

/** Every table the consignment modules keep per account (store side and artist side share them). */
const CONSIGNMENT_TABLES: AccountTable[] = [
  erased('consignors', 'The artists a store sells for: name, contact, VAT number, bank details, terms', 'artists (consignors)', withoutCredentials('linkCodeHash', 'inviteCode')),
  erased('consignment_payouts', 'Payouts made to artists', 'artists (consignors)', 'rows', { books: PAYOUT_BOOKS }),
  erased('consignment_planner', 'Shelf plan, workshops and setups per artist', 'artists (consignors)', 'rows'),
  erased('consignment_signups', 'People signed up for a workshop on the public page: name, email', 'customers (workshop visitors)', withoutCredentials('tokenHash')),
  // Which sale line booked which place at the till (consignment-till-places.ts): ids and counts, never who.
  // Erased with the booth's data; kept while it lasts so a replayed sale never books a place again, even one erased since.
  erased('consignment_till_places', 'Workshop places sold at the till: which sale line booked which place, how many, and whether the workshop was already full', 'none', 'rows'),
  erased('consignment_public', 'The token of the public workshop page', 'none', { omit: 'Only the token of a public page: a link that stops working with the account, not a record' }),
  erased('consignment_shares', "Which of an artist's products a store may sell", 'none', 'rows'),
  erased('consignment_pricing', 'Price agreements per artist', 'none', 'rows'),
  erased('consignment_shared_images', 'Which product images are shared with a store', 'none', 'rows'),
  erased('consignment_shipments', 'Stock an artist sent to a store', 'artists (consignors)', 'rows'),
  erased('consignment_stock_log', 'Stock movements per artist', 'none', 'rows'),
  erased('consignment_fees', 'Fees a store charged an artist', 'artists (consignors)', 'rows', { books: { reason: 'Fees charged to an artist: they are lines on the invoices issued', recordedAt: 'createdAt' } }),
  erased('consignment_settings', "The store's books settings: time zone, invoice prefix, accounts", 'merchant', 'rows'),
  erased('consignment_reports_sent', 'Which period reports were already emailed', 'none', 'rows'),
  {
    table: 'consignment_invoices',
    holds: 'Invoices issued to artists: numbered from a gap-free sequence per year and never rewritten',
    personal: 'artists (consignors): name, VAT number',
    // With the account gone nobody can read them: the store takes its invoices along (the account export) before it deletes.
    onDelete: 'erase',
    export: 'rows',
    books: INVOICE_BOOKS,
    // A wipe never removed these. Kept on purpose now: a store that goes on must not hand out an
    // invoice number twice, and an issued invoice is a bookkeeping record the backup does not carry.
    onWipe: {
      retain: {
        reason: 'Issued invoices are bookkeeping records and their numbers must stay unique and gap-free for a store that continues; the backup export does not include them',
        period: 'the bookkeeping retention period (10 years is the longest in the EU countries served), or until the account is deleted',
      },
    },
  },
];
/** Rent is charged by the store's calendar day (its books time zone). */
const today = (db: Database.Database, accountId: string): string => localDay(Date.now(), booksSettings(db, accountId).timeZone);
const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
/** No look-alike characters: the code is read off a screen or a message and typed. */
const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
/** Codes are typed by hand, so dashes, spaces and case are forgiven. */
const normaliseCode = (code: string): string => code.replace(/[^0-9a-z]/gi, '').toUpperCase();

export function accountName(db: Database.Database, accountId: string | null): string | null {
  if (!accountId) return null;
  const row = db.prepare('SELECT name FROM accounts WHERE id = ?').get(accountId) as { name: string } | undefined;
  return row?.name ?? null;
}

export function parseDoc(raw: string): ConsignorInput {
  const parsed = ConsignorInputSchema.safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : ConsignorInputSchema.parse({ name: 'Unnamed artist', commissionPct: 0 });
}

export function toConsignor(db: Database.Database, row: ConsignorRow): Consignor {
  const doc = parseDoc(row.doc);
  // An artist account that was deleted reads as unlinked rather than as a name-less link.
  const linkedAccountName = accountName(db, row.linkedAccountId);
  return {
    id: row.id,
    ...doc,
    linked: linkedAccountName !== null,
    linkedAccountName,
    linkPending: (!!row.linkCodeHash && (row.linkExpiresAt ?? 0) > Date.now()) || !!row.offerAccountId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function consignorRows(db: Database.Database, accountId: string): ConsignorRow[] {
  return db.prepare('SELECT * FROM consignors WHERE accountId = ? ORDER BY createdAt').all(accountId) as ConsignorRow[];
}

export function consignorRow(db: Database.Database, accountId: string, id: string): ConsignorRow | undefined {
  return db.prepare('SELECT * FROM consignors WHERE accountId = ? AND id = ?').get(accountId, id) as ConsignorRow | undefined;
}

export function payoutsFor(db: Database.Database, accountId: string, consignorId?: string): ConsignmentPayout[] {
  const rows = (
    consignorId
      ? db.prepare('SELECT id, doc, createdAt FROM consignment_payouts WHERE accountId = ? AND consignorId = ?').all(accountId, consignorId)
      : db.prepare('SELECT id, doc, createdAt FROM consignment_payouts WHERE accountId = ?').all(accountId)
  ) as { id: string; doc: string; createdAt: number }[];
  return rows
    .map((r) => ({ ...PayoutInputSchema.parse(JSON.parse(r.doc)), id: r.id, createdAt: r.createdAt }))
    .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt - a.createdAt);
}

/** One account's op-log, replayed into what a statement needs. */
export function replay(db: Database.Database, accountId: string) {
  const types = ['tx.create', 'tx.revert', 'product.merge', 'product.upsert', 'product.delete', 'event.upsert', 'event.close', 'inventory.set'];
  const ops = (
    db
      .prepare(`SELECT opId, type, payload FROM ops WHERE accountId = ? AND type IN (${types.map(() => '?').join(',')}) ORDER BY seq`)
      .all(accountId, ...types) as { opId: string; type: string; payload: string }[]
  ).map((o) => ({ opId: o.opId, type: o.type, payload: JSON.parse(o.payload) as unknown }));

  const inventory = new Map<string, InventoryItem>();
  for (const op of ops) {
    if (op.type !== 'inventory.set') continue;
    const row = op.payload as InventoryItem;
    const key = `${row.productId}:${row.variantId ?? ''}`;
    const existing = inventory.get(key);
    if (!existing || row.updatedAt >= existing.updatedAt) inventory.set(key, row);
  }
  return {
    events: reduceEvents(ops),
    products: reduceProducts(ops).filter((p) => !p.deletedAt),
    transactions: reduceTransactions(ops, reduceMerges(ops)) as Transaction[],
    inventory,
  };
}

/** The fields of a venue another account may see - its name and town, nothing about its till. */
function venueOf(event: SalesEvent | undefined, id: string): ConsignmentVenue {
  if (!event || event.deletedAt) return { id, name: id ? 'Removed event' : 'No event', kind: 'event' };
  return {
    id,
    name: event.name,
    kind: isStore(event) ? 'store' : 'event',
    ...(event.venue?.city ? { city: event.venue.city } : {}),
    ...(event.venue?.country ? { country: event.venue.country } : {}),
  };
}

// ── Test accounts ───────────────────────────────────────────────────────────

/** Why a link was refused: a test account (sandbox) only ever links with another. */
function crossWorld(db: Database.Database, accountId: string) {
  return isSandbox(db, accountId)
    ? { error: 'sandbox', message: 'This is a test account, and that store is a real one. A test account only links with other test accounts.' }
    : { error: 'sandbox', message: 'That store is a test account. A real account never links with a test account.' };
}

/** Makes an account a test account (see sandbox.ts in server-core). */
function markSandbox(db: Database.Database, accountId: string): void {
  const row = db.prepare('SELECT profile FROM accounts WHERE id = ?').get(accountId) as { profile: string | null } | undefined;
  db.prepare('UPDATE accounts SET profile = ? WHERE id = ?').run(JSON.stringify({ ...parseProfile(row?.profile), sandbox: true }), accountId);
}

// ── Request bodies ──────────────────────────────────────────────────────────

const IdParam = z.string().min(1).max(80);
const AcceptBody = z.object({ code: z.string().min(4).max(40) });

/** Brute-forcing link codes is what this blunts; nobody types more than a few a minute. */
const CODE_RATE_LIMIT = { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } };

export const consignmentServerModule: ServerModule = {
  id: MODULE_ID,
  // Staff load it for the till only - see TILL_ROUTES; everything else is admin.
  minRole: 'member',
  migrate: (db) => {
    migrate(db);
    migratePlanner(db);
    migrateProgramme(db);
    migrateTillPlaces(db);
    migrateSharing(db);
    migrateStock(db);
    migrateBooks(db);
  },
  accountData: CONSIGNMENT_TABLES,
  serverTables: [{ table: 'consignment_signup_retention', holds: 'When the retention rule for workshop bookings came into force on this server', reason: 'One date for the whole server; no account in it' }],
  onAccountDeleted: (db, accountId) => {
    // Stores that had this account as a linked (or invited) artist keep the consignor, unlinked.
    db.prepare('UPDATE consignors SET linkedAccountId = NULL WHERE linkedAccountId = ?').run(accountId);
    db.prepare('UPDATE consignors SET offerAccountId = NULL WHERE offerAccountId = ?').run(accountId);
  },

  /** Who consigns to whom, for the server owner: linked artists, and offers still waiting for a yes. */
  accountRelations: (db) => {
    const rows = db.prepare('SELECT accountId, linkedAccountId, offerAccountId, doc, createdAt FROM consignors WHERE linkedAccountId IS NOT NULL OR offerAccountId IS NOT NULL').all() as (ConsignorRow & { offerAccountId: string | null })[];
    return rows.map((r) => ({
      from: r.accountId,
      to: (r.linkedAccountId ?? r.offerAccountId)!,
      kind: r.linkedAccountId ? 'consignment' : 'consignment-offer',
      label: parseDoc(r.doc).name,
      since: r.createdAt,
    }));
  },

  /** An artist's devices changed products: stores sharing them follow. */
  onOps: (svc, accountId, ops) => {
    followArtistChanges(svc, accountId, ops);
    followStoreDiscounts(svc, accountId, ops);
    announceConsignedSales(svc, accountId, ops);
    // Places sold at the till are booked from the sale; a failure here is caught up on the next read.
    try {
      bookFromOps(svc, accountId, ops);
    } catch {
      // catchUpTillPlaces books it on the next read of the bookings, or at the next start.
    }
  },

  /** Daily and weekly webhook summaries: artists' work in a store, and an artist's sales in stores. */
  webhookReport: (svc, accountId, period) => consignmentSummary(svc, accountId, period),

  /** The store's public events-and-workshops page, and cancelling a place on it. */
  publicRoutes: (ctx) => async (app) => registerProgrammePublic(app, ctx),

  routes: (ctx: ModuleContext) => async (app) => {
    // Commissions, payouts and artists' details are not staff business. Staff
    // get exactly what the till needs: workshop places to charge, booking a
    // walk-in, and resolving a scanned artist's label.
    app.addHook('preHandler', async (req, reply) => {
      if (ctx.identity(req).role !== 'member') return undefined;
      const route = `${req.method} ${req.routeOptions.url?.replace(/^\/api\/m\/consignment/, '') ?? ''}`;
      if (TILL_ROUTES.has(route)) return undefined;
      return reply.code(403).send({ error: 'forbidden', message: 'Only owners and admins can do that.' });
    });
    registerPlanner(app, ctx, 'store');
    registerProgramme(app, ctx);
    registerSharing(app, ctx, 'store');
    registerStock(app, ctx, 'store');
    registerBooks(app, ctx, 'store');
    registerStoreSide(app, ctx);
  },
};

/**
 * My stores - the artist's half (module "consignment-artist"). Its own
 * module, so an artist's account carries none of the store owner's screens,
 * and every route here is scoped by the caller as the linked artist.
 */
export const consignmentArtistServerModule: ServerModule = {
  id: ARTIST_MODULE_ID,
  minRole: 'admin',
  /**
   * Artists linked before the split had their side inside "consignment":
   * switch "My stores" on for them once. An account that switched it off
   * since keeps it off - only accounts with no setting at all are touched.
   */
  migrate: (db) => {
    const linked = db.prepare('SELECT DISTINCT linkedAccountId AS id FROM consignors WHERE linkedAccountId IS NOT NULL').all() as { id: string }[];
    const known = db.prepare('SELECT 1 FROM account_modules WHERE accountId = ? AND moduleId = ?');
    for (const { id } of linked) if (!known.get(id, ARTIST_MODULE_ID)) setEnabled(db, id, ARTIST_MODULE_ID, true);
  },
  /**
   * Someone signed up with a store's artist invite: their new account gets
   * "My stores" switched on, and the invite waits there for a yes or no.
   */
  onAccountCreated: (svc, e) => {
    const { db } = svc;
    if (!e.inviteCode) return;
    const row = db.prepare('SELECT * FROM consignors WHERE inviteCode = ? AND linkExpiresAt > ?').get(e.inviteCode, Date.now()) as ConsignorRow | undefined;
    if (!row) return;
    db.prepare('UPDATE consignors SET offerAccountId = ?, linkCodeHash = NULL, linkExpiresAt = NULL, inviteCode = NULL WHERE accountId = ? AND id = ?').run(e.accountId, row.accountId, row.id);
    setEnabled(db, e.accountId, ARTIST_MODULE_ID, true);
    // Invited by a test store: the new account is a test account too, so the two can link.
    if (isSandbox(db, row.accountId)) markSandbox(db, e.accountId);
    svc.notify(e.accountId, {
      kind: 'sharing',
      level: 'urgent',
      title: `${accountName(db, row.accountId) ?? 'A store'} invites you to consign`,
      body: 'Accept or decline under Stores → My stores.',
      link: '/m/consignment-artist',
      minRole: 'admin',
    });
  },

  routes: (ctx: ModuleContext) => async (app) => {
    registerArtistSide(app, ctx);
    registerPlanner(app, ctx, 'artist');
    registerSharing(app, ctx, 'artist');
    registerStock(app, ctx, 'artist');
    registerBooks(app, ctx, 'artist');
    registerArtistDiscounts(app, ctx);
  },
};

function registerStoreSide(app: FastifyInstance, ctx: ModuleContext): void {
  const { db } = ctx;
  // ── The store owner's side ────────────────────────────────────────────

  app.get('/consignors', async (req) => {
    const who = ctx.identity(req);
    return { consignors: consignorRows(db, who.accountId).map((r) => toConsignor(db, r)) };
  });

  app.put<{ Params: { id: string } }>('/consignors/:id', async (req, reply) => {
    const who = ctx.identity(req);
    const id = IdParam.safeParse(req.params.id);
    const body = ConsignorInputSchema.safeParse(req.body);
    if (!id.success || !body.success) return reply.code(400).send({ error: 'invalid_request', message: 'That artist is not valid.' });
    const before = consignorRow(db, who.accountId, id.data);
    const prior = before ? parseDoc(before.doc) : null;
    const renamed = !!prior && prior.name !== body.data.name;
    const now = Date.now();
    // The history is the server's: what a client sends is ignored, and the old
    // rates are kept when they change, so past sales keep the rate they had.
    const doc = { ...body.data, commissionHistory: prior ? nextCommissionHistory(prior, body.data, now) : [] };
    db.prepare(
      `INSERT INTO consignors (accountId, id, doc, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(accountId, id) DO UPDATE SET doc = excluded.doc, updatedAt = excluded.updatedAt`,
    ).run(who.accountId, id.data, JSON.stringify(doc), now, now);
    const saved = consignorRow(db, who.accountId, id.data)!;
    // Shared items carry the artist's name; a rename follows them.
    if (renamed) syncShared(ctx, who.accountId, saved);
    return { consignor: toConsignor(db, saved) };
  });

  /**
   * Removing an artist who has sold or been paid would erase the trail a
   * payout is checked against, so that is refused - archive them instead.
   */
  app.delete<{ Params: { id: string } }>('/consignors/:id', async (req, reply) => {
    const who = ctx.identity(req);
    const row = consignorRow(db, who.accountId, req.params.id);
    if (!row) return reply.code(404).send({ error: 'not_found' });
    const { transactions } = replay(db, who.accountId);
    const sold = transactions.some((tx) => tx.items.some((i) => i.consignorId === row.id));
    if (sold || payoutsFor(db, who.accountId, row.id).length) {
      return reply.code(409).send({ error: 'has_history', message: 'This artist has sales or payouts on record - archive them instead.' });
    }
    if (row.inviteCode) db.prepare('DELETE FROM invites WHERE code = ? AND usedBy IS NULL').run(row.inviteCode);
    db.prepare('DELETE FROM consignors WHERE accountId = ? AND id = ?').run(who.accountId, row.id);
    return { ok: true };
  });

  /**
   * An invite for the artist: a code that creates their Zollify account if
   * they have none, or links the one they have. Asking again replaces it;
   * it works once.
   */
  app.post<{ Params: { id: string } }>('/consignors/:id/link-code', async (req, reply) => {
    const who = ctx.identity(req);
    const row = consignorRow(db, who.accountId, req.params.id);
    if (!row) return reply.code(404).send({ error: 'not_found' });
    // One code for both cases: someone new creates their Zollify account with
    // it (it is also a sign-up invite), someone with an account enters it
    // under My stores. Either way the artist accepts before anything is shared.
    const raw = [...randomBytes(16)].map((b) => INVITE_ALPHABET[b % 32]).join('');
    const expiresAt = Date.now() + LINK_TTL;
    db.transaction(() => {
      if (row.inviteCode) db.prepare('DELETE FROM invites WHERE code = ? AND usedBy IS NULL').run(row.inviteCode);
      db.prepare("INSERT INTO invites (code, accountId, role, createdBy, createdAt, expiresAt) VALUES (?, NULL, 'admin', ?, ?, ?)").run(raw, who.userId, Date.now(), expiresAt);
      db.prepare('UPDATE consignors SET linkCodeHash = ?, linkExpiresAt = ?, inviteCode = ?, offerAccountId = NULL WHERE accountId = ? AND id = ?').run(sha256(raw), expiresAt, raw, who.accountId, row.id);
    })();
    return { code: raw.match(/.{4}/g)!.join('-'), expiresAt };
  });

  app.delete<{ Params: { id: string } }>('/consignors/:id/link', async (req, reply) => {
    const who = ctx.identity(req);
    const info = db
      .prepare('UPDATE consignors SET linkedAccountId = NULL, linkCodeHash = NULL, linkExpiresAt = NULL WHERE accountId = ? AND id = ?')
      .run(who.accountId, req.params.id);
    if (!info.changes) return reply.code(404).send({ error: 'not_found' });
    return { ok: true };
  });

  /**
   * The linked artist's catalogue, to import from. Selling fields only:
   * the artist's costs and stock counts stay theirs.
   */
  app.get<{ Params: { id: string } }>('/consignors/:id/catalog', async (req, reply) => {
    const who = ctx.identity(req);
    const row = consignorRow(db, who.accountId, req.params.id);
    if (!row) return reply.code(404).send({ error: 'not_found' });
    if (!row.linkedAccountId || accountName(db, row.linkedAccountId) === null) {
      return reply.code(409).send({ error: 'not_linked', message: 'This artist has not linked their Zollify account yet.' });
    }
    const { products } = replay(db, row.linkedAccountId);
    return {
      products: products
        .filter((p) => p.forSale)
        .sort((a, b) => a.title.localeCompare(b.title))
        .map((p) => ({
          id: p.id,
          title: p.title,
          ...(p.sku ? { sku: p.sku } : {}),
          ...(p.type ? { type: p.type } : {}),
          price: p.price,
          ...(p.priceNote ? { priceNote: p.priceNote } : {}),
          ...(p.weightG != null ? { weightG: p.weightG } : {}),
          ...(p.material ? { material: p.material } : {}),
          ...(p.year != null ? { year: p.year } : {}),
          ...(p.originCountry ? { originCountry: p.originCountry } : {}),
          ...(p.tariffNo ? { tariffNo: p.tariffNo } : {}),
          ...(p.taxClass ? { taxClass: p.taxClass } : {}),
          variants: (p.variants ?? [])
            .filter((v) => !v.unlisted)
            .map((v) => ({
              id: v.id,
              name: v.name,
              ...(v.sku ? { sku: v.sku } : {}),
              ...(v.price != null ? { price: v.price } : {}),
              ...(v.weightG != null ? { weightG: v.weightG } : {}),
              ...(v.material ? { material: v.material } : {}),
            })),
        })),
    };
  });

  /** Every artist's sales, per store, against what they were paid. */
  app.get('/statement', async (req) => {
    const who = ctx.identity(req);
    const consignors = consignorRows(db, who.accountId).map((r) => toConsignor(db, r));
    const { events, transactions } = replay(db, who.accountId);
    const lines = consignmentLines(transactions, consignors, cardFeesOf(booksSettings(db, who.accountId)));
    const payouts = payoutsFor(db, who.accountId);
    const fees = feesOf(db, who.accountId);
    const byId = new Map(events.map((e) => [e.id, e]));
    const venueIds = new Set([...events.filter((e) => !e.deletedAt).map((e) => e.id), ...lines.map((l) => l.storeId)]);
    return {
      consignors,
      venues: [...venueIds].map((id) => venueOf(byId.get(id), id)),
      lines,
      payouts,
      fees,
      statements: consignmentStatements(lines, payouts, consignors.map((c) => c.id), rentDue(rentalsOf(db, who.accountId), today(db, who.accountId), rentPaidAtTill(transactions)), feesDue(fees)),
    };
  });

  app.post('/payouts', async (req, reply) => {
    const who = ctx.identity(req);
    const body = PayoutInputSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid_request', message: 'A payout needs an artist, an amount, a currency and a date.' });
    if (!consignorRow(db, who.accountId, body.data.consignorId)) return reply.code(404).send({ error: 'not_found', message: 'No such artist.' });
    const payout: ConsignmentPayout = { ...body.data, id: randomUUID(), createdAt: Date.now() };
    db.prepare('INSERT INTO consignment_payouts (accountId, id, consignorId, doc, createdAt) VALUES (?, ?, ?, ?, ?)').run(
      who.accountId,
      payout.id,
      payout.consignorId,
      JSON.stringify(body.data),
      payout.createdAt,
    );
    return reply.code(201).send({ payout });
  });

  app.delete<{ Params: { id: string } }>('/payouts/:id', async (req, reply) => {
    const who = ctx.identity(req);
    const info = db.prepare('DELETE FROM consignment_payouts WHERE accountId = ? AND id = ?').run(who.accountId, req.params.id);
    if (!info.changes) return reply.code(404).send({ error: 'not_found' });
    return { ok: true };
  });

}

function registerArtistSide(app: FastifyInstance, ctx: ModuleContext): void {
  const { db } = ctx;
  // The caller here is the artist's own account; every read is scoped by
  // `linkedAccountId = caller`, so an invite is the only way in.

  app.post('/links', CODE_RATE_LIMIT, async (req, reply) => {
    const who = ctx.identity(req);
    const body = AcceptBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'invalid_request', message: 'Enter the code the store gave you.' });
    const row = db
      .prepare('SELECT * FROM consignors WHERE linkCodeHash = ? AND linkExpiresAt > ?')
      .get(sha256(normaliseCode(body.data.code)), Date.now()) as ConsignorRow | undefined;
    if (!row) return reply.code(404).send({ error: 'invalid_code', message: 'That code is not valid or has expired - ask the store for a new one.' });
    if (row.accountId === who.accountId) {
      return reply.code(400).send({ error: 'own_store', message: 'That code is for one of your own stores - give it to the artist.' });
    }
    const other = db
      .prepare('SELECT id FROM consignors WHERE accountId = ? AND linkedAccountId = ? AND id != ?')
      .get(row.accountId, who.accountId, row.id);
    if (other) return reply.code(409).send({ error: 'already_linked', message: 'Your account is already linked to another artist at this store.' });
    if (!sameWorld(db, row.accountId, who.accountId)) return reply.code(409).send(crossWorld(db, who.accountId));
    db.transaction(() => {
      // Linked with the code: the same code can no longer create an account.
      if (row.inviteCode) db.prepare('DELETE FROM invites WHERE code = ? AND usedBy IS NULL').run(row.inviteCode);
      db.prepare('UPDATE consignors SET linkedAccountId = ?, linkCodeHash = NULL, linkExpiresAt = NULL, inviteCode = NULL, offerAccountId = NULL WHERE accountId = ? AND id = ?').run(
        who.accountId,
        row.accountId,
        row.id,
      );
    })();
    ctx.notify(row.accountId, { kind: 'sharing', level: 'normal', title: `${parseDoc(row.doc).name} linked their account`, body: 'They can now share items with you.', link: '/m/consignment', minRole: 'admin' });
    return { storeAccountName: accountName(db, row.accountId) ?? '', consignorName: parseDoc(row.doc).name };
  });

  /** Invites from stores waiting for this account's answer. */
  app.get('/links/offers', async (req) => {
    const who = ctx.identity(req);
    const rows = db.prepare('SELECT * FROM consignors WHERE offerAccountId = ? ORDER BY createdAt').all(who.accountId) as ConsignorRow[];
    return {
      offers: rows.flatMap((row) => {
        const storeAccountName = accountName(db, row.accountId);
        if (storeAccountName === null) return [];
        const doc = parseDoc(row.doc);
        return [{ storeAccountId: row.accountId, storeAccountName, consignorId: row.id, consignorName: doc.name, commissionPct: doc.commissionPct }];
      }),
    };
  });

  app.post<{ Params: { storeAccountId: string; consignorId: string } }>('/links/offers/:storeAccountId/:consignorId', CODE_RATE_LIMIT, async (req, reply) => {
    const who = ctx.identity(req);
    const accept = (req.body as { accept?: unknown } | undefined)?.accept === true;
    const row = consignorRow(db, req.params.storeAccountId, req.params.consignorId);
    if (!row || row.offerAccountId !== who.accountId) return reply.code(404).send({ error: 'not_found', message: 'That invite is no longer open.' });
    const name = parseDoc(row.doc).name;
    if (!accept) {
      db.prepare('UPDATE consignors SET offerAccountId = NULL WHERE accountId = ? AND id = ?').run(row.accountId, row.id);
      ctx.notify(row.accountId, { kind: 'sharing', level: 'normal', title: `${name} declined your invite`, body: 'Send a new invite if that was a mistake.', link: '/m/consignment', minRole: 'admin' });
      return { ok: true };
    }
    const other = db.prepare('SELECT id FROM consignors WHERE accountId = ? AND linkedAccountId = ? AND id != ?').get(row.accountId, who.accountId, row.id);
    if (other) return reply.code(409).send({ error: 'already_linked', message: 'Your account is already linked to another artist at this store.' });
    if (!sameWorld(db, row.accountId, who.accountId)) return reply.code(409).send(crossWorld(db, who.accountId));
    db.prepare('UPDATE consignors SET linkedAccountId = ?, offerAccountId = NULL WHERE accountId = ? AND id = ?').run(who.accountId, row.accountId, row.id);
    ctx.notify(row.accountId, { kind: 'sharing', level: 'normal', title: `${name} accepted your invite`, body: 'They can now share items with you.', link: '/m/consignment', minRole: 'admin' });
    return { storeAccountName: accountName(db, row.accountId) ?? '', consignorName: name };
  });

  app.get('/links', async (req) => {
    const who = ctx.identity(req);
    const rows = db.prepare('SELECT * FROM consignors WHERE linkedAccountId = ? ORDER BY createdAt').all(who.accountId) as ConsignorRow[];
    const out: ArtistConsignment[] = [];
    for (const row of rows) {
      const storeAccountName = accountName(db, row.accountId);
      if (storeAccountName === null) continue; // the store's account is gone
      const doc = parseDoc(row.doc);
      const profile = db.prepare('SELECT profile FROM accounts WHERE id = ?').get(row.accountId) as { profile: string | null };
      const base = {
        storeAccountId: row.accountId,
        storeAccountName,
        currency: parseProfile(profile.profile).defaultCurrency,
        consignorId: row.id,
        consignorName: doc.name,
        commissionPct: doc.commissionPct,
        storeCommission: doc.storeCommission,
      };
      // The owner switched consignment off: the link stays, the sharing stops.
      if (!isEnabled(db, row.accountId, MODULE_ID)) {
        out.push({ ...base, paused: true, venues: [], items: [], lines: [], payouts: [], rentals: [], setups: [], features: [], workshops: [], shipments: [], stockChanges: [], fees: [], statement: { consignorId: row.id, byStore: [], totals: [] } });
        continue;
      }
      const programme = programmeForArtist(db, row.accountId, row.id);
      const planner = plannerForArtist(db, row.accountId, row.id);
      // Every store the artist hears about must have a name on their side.
      const mentioned = [...programme.features.flatMap((f) => f.storeIds), ...programme.workshops.map((w) => w.storeId), ...planner.rentals.map((r) => r.storeId), ...planner.setups.map((s) => s.storeId)];
      out.push({ ...base, paused: false, ...artistView(db, row.accountId, { id: row.id, ...doc }, mentioned), ...planner, ...programme, ...stockForArtist(db, row.accountId, row.id), ...booksForArtist(db, row.accountId, row.id) });
    }
    return { links: out };
  });

  app.delete<{ Params: { storeAccountId: string; consignorId: string } }>('/links/:storeAccountId/:consignorId', async (req, reply) => {
    const who = ctx.identity(req);
    const info = db
      .prepare('UPDATE consignors SET linkedAccountId = NULL WHERE accountId = ? AND id = ? AND linkedAccountId = ?')
      .run(req.params.storeAccountId, req.params.consignorId, who.accountId);
    if (!info.changes) return reply.code(404).send({ error: 'not_found' });
    return { ok: true };
  });
}

/** What one store account shows the artist behind one of its consignors. */
function artistView(
  db: Database.Database,
  storeAccountId: string,
  consignor: Pick<Consignor, 'id' | 'commissionPct' | 'storeCommission' | 'storeIds'>,
  alsoVenues: string[] = [],
): Pick<ArtistConsignment, 'venues' | 'items' | 'lines' | 'payouts' | 'statement'> {
  const { events, products, transactions, inventory } = replay(db, storeAccountId);
  const lines = consignmentLines(transactions, [consignor], cardFeesOf(booksSettings(db, storeAccountId)));
  const payouts = payoutsFor(db, storeAccountId, consignor.id);
  const byId = new Map(events.map((e) => [e.id, e]));

  const assigned = consignor.storeIds.filter((id) => byId.get(id) && !byId.get(id)!.deletedAt);
  const venueIds = [...new Set([...assigned, ...lines.map((l) => l.storeId), ...alsoVenues.filter((id) => byId.has(id))])];

  const items: ConsignedItem[] = [];
  for (const p of products.filter((p) => p.consignorId === consignor.id)) {
    const rows = p.variants?.length
      ? p.variants.map((v) => ({ variantId: v.id, variantLabel: v.name, sku: v.sku ?? p.sku, price: v.price ?? p.price }))
      : [{ variantId: '', variantLabel: undefined, sku: p.sku, price: p.price }];
    for (const r of rows) {
      const own = lines.filter((l) => l.productId === p.id && (l.variantId ?? '') === r.variantId);
      const count = inventory.get(`${p.id}:${r.variantId}`);
      // Same rule as the till: a count already includes what sold before it.
      const soldSince = count ? own.filter((l) => l.at >= count.updatedAt).reduce((s, l) => s + l.qty, 0) : 0;
      items.push({
        productId: p.id,
        variantId: r.variantId,
        title: p.title,
        ...(r.variantLabel ? { variantLabel: r.variantLabel } : {}),
        ...(r.sku ? { sku: r.sku } : {}),
        price: r.price,
        ...(p.consignorProductId ? { sourceProductId: p.consignorProductId } : {}),
        onHand: count ? count.onHand : null,
        remaining: count ? Math.max(0, count.onHand - soldSince) : null,
        sold: own.reduce((s, l) => s + l.qty, 0),
      });
    }
  }

  return {
    venues: venueIds.map((id) => venueOf(byId.get(id), id)),
    items: items.sort((a, b) => a.title.localeCompare(b.title) || (a.variantLabel ?? '').localeCompare(b.variantLabel ?? '')),
    lines,
    payouts,
    statement: consignmentStatements(
      lines,
      payouts,
      [consignor.id],
      rentDue(rentalsOf(db, storeAccountId).filter((r) => r.consignorId === consignor.id), today(db, storeAccountId), rentPaidAtTill(transactions)),
      feesDue(feesOf(db, storeAccountId, consignor.id)),
    )[0]!,
  };
}
