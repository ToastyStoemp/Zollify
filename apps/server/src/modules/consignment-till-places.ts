import type Database from 'better-sqlite3';
import { seatsTaken, workshopPlaceOf, type Signup, type Transaction, type WireOp, type Workshop } from '@zollify/shared';
import type { ModuleServices } from '@zollify/server-core';
import { accountEmail, get } from './consignment-planner';

/**
 * Workshop places sold at the till, booked from the synced sale.
 *
 * A till at an event often has no connection, and a place sold there is
 * still sold: the customer paid. So the till does not book first. It mints
 * the booking's id, puts the place on the sale (the line's product id names
 * the workshop, its ref the booking - see workshopPlaceOf), and the server
 * books the place when that sale arrives. Online or offline, it is the same
 * path: the sale is the booking request.
 *
 * Each sale line books once, ever. consignment_till_places remembers every
 * line it booked, keyed by the sale and the line, so a sale pushed twice, a
 * replay, or a catch-up after a crash books nothing more - and a booking
 * erased since (by an admin, or the retention rule) is not brought back.
 *
 * A sale that finds the workshop full is booked all the same and flagged
 * overbooked; one for a workshop called off, flagged too. An admin is told
 * once per such line: the row is claimed (notifiedAt) before the notice goes.
 *
 * Booking happens as the sale is pushed (onOps), and again on every read of
 * the bookings and at start-up (catchUpTillPlaces) - onOps runs after the push
 * was answered and is not retried, so a failure there is caught up on the
 * next read rather than lost.
 *
 * The participant's name never travels in the sale (a sale is kept for years
 * and cannot be erased). The till sends it afterwards, for the booking only -
 * see the `/signups/details` route.
 */

export const TILL_PLACES_TABLE = 'consignment_till_places';

export function migrateTillPlaces(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS consignment_till_places (
      accountId  TEXT NOT NULL,
      saleId     TEXT NOT NULL,
      line       INTEGER NOT NULL,
      signupId   TEXT NOT NULL,
      workshopId TEXT NOT NULL,
      seats      INTEGER NOT NULL,
      -- null, or why an admin must look: 'overbooked', 'cancelled' (workshop called off), 'missing' (workshop deleted).
      problem    TEXT,
      notifiedAt INTEGER,
      createdAt  INTEGER NOT NULL,
      PRIMARY KEY (accountId, saleId, line),
      UNIQUE (accountId, signupId)
    );
  `);
}

/**
 * Why a line needs an admin: 'overbooked', 'cancelled' (workshop called off) - booked all the same;
 * 'missing' (workshop deleted), 'wrong-store' (the workshop is another store's) - not booked.
 * 'voided': the sale was voided before its place was booked - nothing booked, nobody told.
 */
export type PlaceProblem = 'overbooked' | 'cancelled' | 'missing' | 'wrong-store' | 'voided';

interface PlaceRow {
  saleId: string;
  line: number;
  signupId: string;
  workshopId: string;
  seats: number;
  problem: PlaceProblem | null;
}

const signupsOf = (db: Database.Database, accountId: string, workshopId: string): Signup[] =>
  (db.prepare('SELECT doc FROM consignment_signups WHERE accountId = ? AND workshopId = ?').all(accountId, workshopId) as { doc: string }[]).map((r) => JSON.parse(r.doc) as Signup);

const isTx = (p: unknown): p is Transaction => !!p && typeof p === 'object' && typeof (p as Transaction).id === 'string' && Array.isArray((p as Transaction).items);

/**
 * Books the places these sales sold, each line once. One transaction for all
 * of them, so two sales for the last seat are counted one after the other.
 * Returns how many lines were newly booked.
 */
export function bookTillPlaces(db: Database.Database, accountId: string, sales: Transaction[], now = Date.now()): number {
  const lines = sales.flatMap((tx) => tx.items.map((item, line) => ({ tx, item, line, place: workshopPlaceOf(item) })).filter((x) => x.place));
  if (!lines.length) return 0;
  const voided = voidedSales(db, accountId, [...new Set(lines.map((l) => l.tx.id))]);
  const claim = db.prepare(
    `INSERT OR IGNORE INTO consignment_till_places (accountId, saleId, line, signupId, workshopId, seats, problem, notifiedAt, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
  );
  const flag = db.prepare('UPDATE consignment_till_places SET problem = ? WHERE accountId = ? AND saleId = ? AND line = ?');
  const settle = db.prepare('UPDATE consignment_till_places SET problem = ?, notifiedAt = ? WHERE accountId = ? AND saleId = ? AND line = ?');
  const exists = db.prepare('SELECT 1 FROM consignment_signups WHERE accountId = ? AND id = ?');
  const insert = db.prepare('INSERT INTO consignment_signups (accountId, id, workshopId, doc, tokenHash, createdAt) VALUES (?, ?, ?, ?, NULL, ?)');
  return db.transaction(() => {
    let booked = 0;
    for (const { tx, item, line, place } of lines) {
      const { workshopId, signupId } = place!;
      const seats = Math.max(1, Math.floor(Number(item.qty) || 1));
      // The gate: a line already seen (this sale before, or this booking on another sale) books nothing.
      if (claim.run(accountId, tx.id, line, signupId, workshopId, seats, now).changes === 0) continue;
      if (exists.get(accountId, signupId)) continue;
      // Voided before its place was booked (in the same push, or before this pass): no place was sold.
      // The row stays, so a later pass books nothing either. A void after the booking leaves it booked, unpaid.
      if (voided.has(tx.id)) {
        settle.run('voided', now, accountId, tx.id, line);
        continue;
      }
      const w = get<Workshop>(db, accountId, 'workshops', workshopId);
      if (!w) {
        // Nothing to book it on: the sale stays as it is, and an admin sorts it out with the customer.
        flag.run('missing', accountId, tx.id, line);
        continue;
      }
      if (w.storeId && tx.eventId && w.storeId !== tx.eventId) {
        // Sold at another store's till: not booked on a guess - an admin sorts it out.
        flag.run('wrong-store', accountId, tx.id, line);
        continue;
      }
      const full = seatsTaken(signupsOf(db, accountId, workshopId)) + seats > w.capacity;
      const problem: PlaceProblem | null = w.cancelledAt ? 'cancelled' : full ? 'overbooked' : null;
      const at = typeof tx.timestamp === 'number' && tx.timestamp > 0 && tx.timestamp <= now ? tx.timestamp : now;
      const s: Signup = {
        id: signupId,
        workshopId,
        name: '',
        email: '',
        seats,
        note: '',
        status: 'booked',
        paid: false,
        source: 'till',
        createdAt: at,
        cancelledAt: null,
        ...(problem ? { overbooked: true } : {}),
      };
      insert.run(accountId, signupId, workshopId, JSON.stringify(s), at);
      if (problem) flag.run(problem, accountId, tx.id, line);
      booked++;
    }
    return booked;
  })();
}

/** Which of these sales are voided by now: a stored void op, or a sale stored as voided already. */
function voidedSales(db: Database.Database, accountId: string, saleIds: string[]): Set<string> {
  const out = new Set<string>();
  if (!saleIds.length) return out;
  const marks = saleIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT json_extract(payload, '$.id') AS id FROM ops WHERE accountId = ? AND type = 'tx.revert' AND json_extract(payload, '$.id') IN (${marks})
       UNION SELECT json_extract(payload, '$.id') FROM ops WHERE accountId = ? AND type = 'tx.create' AND json_extract(payload, '$.id') IN (${marks})
         AND (json_extract(payload, '$.revertedAt') IS NOT NULL OR json_extract(payload, '$.revertedBy') IS NOT NULL)`,
    )
    .all(accountId, ...saleIds, accountId, ...saleIds) as { id: string }[];
  for (const r of rows) out.add(r.id);
  return out;
}

/** Pushed sales that sold a place at the till, in the order they were stored. Only these few rows are read. */
function placeSales(db: Database.Database, accountId: string): Transaction[] {
  const rows = db
    .prepare(`SELECT payload FROM ops WHERE accountId = ? AND type = 'tx.create' AND payload LIKE '%"module:place:%' ORDER BY seq`)
    .all(accountId) as { payload: string }[];
  return rows.map((r) => JSON.parse(r.payload) as unknown).filter(isTx);
}

/** The sales the ledger has not seen yet, booked now; then whoever must be told is told. Never throws. */
export function catchUpTillPlaces(svc: Pick<ModuleServices, 'db'> & Partial<Pick<ModuleServices, 'notify' | 'mail'>>, accountId: string, now = Date.now()): number {
  try {
    const booked = bookTillPlaces(svc.db, accountId, placeSales(svc.db, accountId), now);
    if (svc.notify && svc.mail) void tellAdmins(svc as Pick<ModuleServices, 'db' | 'notify' | 'mail'>, accountId, now);
    return booked;
  } catch {
    return 0;
  }
}

/** As a till pushes: the sales in these ops. */
export function bookFromOps(svc: Pick<ModuleServices, 'db' | 'notify' | 'mail'>, accountId: string, ops: WireOp[], now = Date.now()): number {
  const sales = ops.filter((op) => op.type === 'tx.create').map((op) => op.payload).filter(isTx);
  if (!sales.some((tx) => tx.items.some((i) => workshopPlaceOf(i)))) return 0;
  const booked = bookTillPlaces(svc.db, accountId, sales, now);
  void tellAdmins(svc, accountId, now);
  return booked;
}

/** At start-up: every account with a place sold at the till, caught up - a crash between a push and its booking loses nothing. */
export function catchUpAllTillPlaces(svc: Pick<ModuleServices, 'db' | 'notify' | 'mail'>, isEnabled: (accountId: string) => boolean): number {
  const accounts = svc.db.prepare(`SELECT DISTINCT accountId FROM ops WHERE type = 'tx.create' AND payload LIKE '%"module:place:%'`).all() as { accountId: string }[];
  return accounts.filter((a) => isEnabled(a.accountId)).reduce((n, a) => n + catchUpTillPlaces(svc, a.accountId), 0);
}

const WHY: Record<PlaceProblem, (title: string) => string> = {
  overbooked: (t) => `${t} is overbooked`,
  cancelled: (t) => `A place was sold for ${t}, which was called off`,
  missing: () => 'A place was sold for a workshop that no longer exists',
  'wrong-store': (t) => `A place for ${t} was sold at another store's till`,
  voided: () => '',
};

/**
 * Tells the account's admins about places that need a look - once per sale
 * line: each row is claimed before anything is sent, so two catch-ups at once
 * never tell twice. In the bell (one per workshop while unread) and by email
 * to the owner, when the server sends email.
 */
export async function tellAdmins(svc: Pick<ModuleServices, 'db' | 'notify' | 'mail'>, accountId: string, now = Date.now()): Promise<number> {
  const { db } = svc;
  const claimed = db.transaction(() => {
    const rows = db
      .prepare('SELECT saleId, line, signupId, workshopId, seats, problem FROM consignment_till_places WHERE accountId = ? AND problem IS NOT NULL AND notifiedAt IS NULL')
      .all(accountId) as PlaceRow[];
    const mark = db.prepare('UPDATE consignment_till_places SET notifiedAt = ? WHERE accountId = ? AND saleId = ? AND line = ? AND notifiedAt IS NULL');
    return rows.filter((r) => mark.run(now, accountId, r.saleId, r.line).changes > 0);
  })();
  for (const r of claimed) {
    const w = get<Workshop>(db, accountId, 'workshops', r.workshopId);
    const title = w?.title ?? 'a workshop';
    const places = `${r.seats} place${r.seats === 1 ? '' : 's'}`;
    const booked = w ? seatsTaken(signupsOf(db, accountId, w.id)) : 0;
    const body =
      r.problem === 'overbooked'
        ? `${places} sold at the till without room for them: ${booked} booked for ${w!.capacity} seats on ${w!.date}. The customer has paid - make room, or refund the sale.`
        : r.problem === 'cancelled'
          ? `${places} sold at the till after it was called off. The customer has paid - refund the sale.`
          : r.problem === 'wrong-store'
            ? `${places} sold at a till of another store than the workshop's, so nothing was booked. The customer has paid - book them by hand, or refund the sale.`
            : `${places} sold at the till for a workshop that was deleted. The customer has paid - refund the sale.`;
    try {
      svc.notify(accountId, { kind: 'programme', level: 'urgent', title: WHY[r.problem!](title), body, link: '/m/consignment/events', minRole: 'admin', groupKey: `till-place:${r.workshopId}` });
      const to = accountEmail(db, accountId);
      if (to && svc.mail.enabled) await svc.mail.send({ to, accountId, subject: WHY[r.problem!](title), text: `${body}\n\nSee Stores → Featured artists & workshops.` });
    } catch {
      // Told in the bell, or not at all: the booking itself stands either way.
    }
  }
  return claimed.length;
}

/** Whether a booking came from a place sold at the till: its ledger row. */
export const tillPlaceOf = (db: Database.Database, accountId: string, signupId: string): { workshopId: string } | undefined =>
  db.prepare('SELECT workshopId FROM consignment_till_places WHERE accountId = ? AND signupId = ?').get(accountId, signupId) as { workshopId: string } | undefined;

/** The sales whose places the server has booked, so a till counts only its own not yet synced on top. */
export const bookedSaleIds = (db: Database.Database, accountId: string, workshopIds: string[]): string[] => {
  if (!workshopIds.length) return [];
  return (
    db.prepare(`SELECT DISTINCT saleId FROM consignment_till_places WHERE accountId = ? AND workshopId IN (${workshopIds.map(() => '?').join(',')})`).all(accountId, ...workshopIds) as {
      saleId: string;
    }[]
  ).map((r) => r.saleId);
};
