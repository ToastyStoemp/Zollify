import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import {
  ImportChunkSchema,
  ImportStartSchema,
  SERVER_ONLY_OP_TYPES,
  SYNC_PUSH_MAX_BYTES,
  figureDifferences,
  importFigures,
  type ImportChunkResponse,
  type ImportCommitResponse,
  type ImportFigures,
  type ImportStatus,
  type ImportVerifyResponse,
  type UserRole,
  type WireOp,
} from '@zollify/shared';
import type { JwtClaims } from '../auth';
import { audit } from '../audit-log';
import { bumpMetric } from '../db';
import { reduceEvents, reduceProducts, reduceStock, reduceTransactions, type ReducibleOp } from '../reduce';
import { isPrincipal, tillRefusal } from '../team-rules';
import type { Rooms } from '../ws';
import { opStore } from './sync';

/**
 * A phone-only shop moving into a sync account (the app's "Move to a sync
 * account"; the shared half is @zollify/shared sync-import.ts).
 *
 * Only into an account that holds nothing yet but settings, and only by its
 * owner or lead admin. The move takes a lock (one `sync_imports` row in
 * 'importing' per account): until it is committed every other device's push
 * into the account is refused with a plain message (routes/sync.ts), so
 * nothing can mix with the shop on its way in.
 *
 * The phone sends its data as ordinary ops, in chunks, through the very path
 * a sync push takes (opStore): op ids are unique, so a chunk sent twice - a
 * dropped connection, the app killed and started again - stores nothing the
 * second time, and a sale naming someone erased is stored without them. What
 * a push also does and this does not: modules, webhooks and the bell hear
 * nothing. These are old sales, not new ones.
 *
 * Before the phone switches over it compares counts and totals (verify); the
 * commit checks them once more and lifts the lock. An unfinished move can be
 * resumed from the same phone, or abandoned: that takes out what it brought
 * and leaves the account empty again.
 *
 * Nothing about the shop's data is logged: the log lines carry counts only.
 */

interface ImportRow {
  id: string;
  accountId: string;
  userId: string | null;
  deviceId: string;
  status: 'importing' | 'committed';
  opsReceived: number;
  chunks: number;
}

/** Plain words for the person on the phone. */
export const IMPORT_MESSAGES = {
  hasData: 'This account already has products, events or sales. A shop can only move into a new, empty account - create one, or sign in to an empty one.',
  otherPhone: 'Another phone is already moving its shop into this account. Finish or cancel the move there first.',
  notPrincipal: "Only the account's owner - or, in an account without one, its lead admin - can move a shop into it. Sign in as them.",
  notFound: 'This move is not on the server any more. Start it again.',
  done: 'This move is already finished.',
  mismatch: 'The server does not hold the same as this phone yet.',
} as const;

/** Op types that count as data: anything but a setting. A fresh account may already hold settings. */
const hasData = (db: Database.Database, accountId: string): boolean =>
  !!db.prepare("SELECT 1 FROM ops WHERE accountId = ? AND type != 'setting.upsert' LIMIT 1").get(accountId);

/** The types verify rebuilds from. */
const FIGURE_TYPES = ['product.upsert', 'product.delete', 'event.upsert', 'event.close', 'stock.set', 'tx.create', 'tx.revert'];

/** The account's figures as its op log has them now, rebuilt the way every read of the server does (reduce.ts). */
export function accountFigures(db: Database.Database, accountId: string): ImportFigures {
  const rows = db
    .prepare(`SELECT opId, type, payload FROM ops WHERE accountId = ? AND type IN (${FIGURE_TYPES.map(() => '?').join(', ')}) ORDER BY seq`)
    .all(accountId, ...FIGURE_TYPES) as { opId: string; type: string; payload: string }[];
  const ops: ReducibleOp[] = rows.map((r) => ({ opId: r.opId, type: r.type, payload: JSON.parse(r.payload) as unknown }));
  return importFigures({ products: reduceProducts(ops), events: reduceEvents(ops), stock: reduceStock(ops), transactions: reduceTransactions(ops) });
}

export function registerImportRoutes(app: FastifyInstance, db: Database.Database, rooms: Rooms): void {
  const log = opStore(db);
  const userRow = db.prepare('SELECT id, accountId, role, email FROM users WHERE id = ?');
  const importOf = db.prepare('SELECT * FROM sync_imports WHERE id = ? AND accountId = ?');
  const openImport = db.prepare("SELECT * FROM sync_imports WHERE accountId = ? AND status = 'importing'");
  const accountUser = db.prepare('SELECT email FROM users WHERE id = ? AND accountId = ?');

  /** The owner or lead admin, signed in with their own account (not at a shared till) - or the answer that refuses them. */
  function principal(req: FastifyRequest, reply: FastifyReply): { claims: JwtClaims; email: string } | null {
    const claims = req.user as JwtClaims;
    const till = tillRefusal(claims);
    if (till) {
      void reply.code(till.code).send({ error: till.error });
      return null;
    }
    const user = userRow.get(claims.sub) as { id: string; accountId: string; role: UserRole; email: string } | undefined;
    if (!user || user.accountId !== claims.accountId || !isPrincipal(db, user)) {
      void reply.code(403).send({ error: IMPORT_MESSAGES.notPrincipal });
      return null;
    }
    return { claims, email: user.email };
  }

  /** The caller's unfinished move with this id, or the answer that says why there is none. */
  function liveImport(reply: FastifyReply, accountId: string, id: string): ImportRow | null {
    const row = importOf.get(id, accountId) as ImportRow | undefined;
    if (!row) {
      void reply.code(404).send({ error: IMPORT_MESSAGES.notFound });
      return null;
    }
    if (row.status !== 'importing') {
      void reply.code(409).send({ error: IMPORT_MESSAGES.done });
      return null;
    }
    return row;
  }

  /**
   * A sale from the phone names its one local person (`local-owner`), or - from
   * a backup restored there - someone of another account. Either way it is
   * the importing owner's here; a sale already naming someone of this account keeps them.
   */
  function sellerFor(op: WireOp, claims: JwtClaims, email: string): WireOp {
    if ((op.type !== 'tx.create' && op.type !== 'tx.test.create') || !op.payload || typeof op.payload !== 'object') return op;
    const payload = op.payload as { soldBy?: { userId?: unknown } };
    const named = typeof payload.soldBy?.userId === 'string' ? payload.soldBy.userId : null;
    const known = named ? (accountUser.get(named, claims.accountId) as { email: string } | undefined) : undefined;
    if (named && known) return { ...op, payload: { ...payload, soldBy: { userId: named, email: known.email } } };
    return { ...op, payload: { ...payload, soldBy: { userId: claims.sub, email } } };
  }

  app.get('/api/sync/import/status', { preHandler: app.authenticate }, async (req, reply) => {
    const who = principal(req, reply);
    if (!who) return reply;
    const open = openImport.get(who.claims.accountId) as ImportRow | undefined;
    const status: ImportStatus = open
      ? { state: 'importing', importId: open.id, deviceId: open.deviceId, opsReceived: open.opsReceived }
      : hasData(db, who.claims.accountId)
        ? { state: 'has-data' }
        : { state: 'empty' };
    return status;
  });

  app.post('/api/sync/import/start', { preHandler: app.authenticate }, async (req, reply) => {
    const who = principal(req, reply);
    if (!who) return reply;
    const parsed = ImportStartSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid request' });
    const { accountId } = who.claims;
    const now = Date.now();
    const outcome = db.transaction((): { row: ImportRow; resumed: boolean } | { refusal: string } => {
      const open = openImport.get(accountId) as ImportRow | undefined;
      if (open) return open.deviceId === parsed.data.deviceId ? { row: open, resumed: true } : { refusal: IMPORT_MESSAGES.otherPhone };
      if (hasData(db, accountId)) return { refusal: IMPORT_MESSAGES.hasData };
      const row: ImportRow = { id: randomUUID(), accountId, userId: who.claims.sub, deviceId: parsed.data.deviceId, status: 'importing', opsReceived: 0, chunks: 0 };
      db.prepare(
        "INSERT INTO sync_imports (id, accountId, userId, deviceId, status, opsReceived, chunks, startedAt, updatedAt) VALUES (?, ?, ?, ?, 'importing', 0, 0, ?, ?)",
      ).run(row.id, accountId, row.userId, row.deviceId, now, now);
      return { row, resumed: false };
    })();
    if ('refusal' in outcome) return reply.code(409).send({ error: outcome.refusal });
    if (!outcome.resumed) audit(db, req, 'data.import_started', { target: outcome.row.id });
    return { importId: outcome.row.id, opsReceived: outcome.row.opsReceived, resumed: outcome.resumed };
  });

  app.post('/api/sync/import', { preHandler: app.authenticate, bodyLimit: SYNC_PUSH_MAX_BYTES }, async (req, reply) => {
    const who = principal(req, reply);
    if (!who) return reply;
    const parsed = ImportChunkSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid chunk' });
    const { importId, deviceId, ops: rawOps } = parsed.data;
    const row = liveImport(reply, who.claims.accountId, importId);
    if (!row) return reply;
    if (row.deviceId !== deviceId) return reply.code(409).send({ error: IMPORT_MESSAGES.otherPhone });

    // A redaction is the server's to write, from a move as from a push.
    const refused = rawOps.filter((op) => SERVER_ONLY_OP_TYPES.includes(op.type)).map((op) => op.opId);
    // Every op is the moving phone's: its device id, so that phone never pulls its own data back after the switch.
    const ops = rawOps.filter((op) => !SERVER_ONLY_OP_TYPES.includes(op.type)).map((op) => sellerFor({ ...op, deviceId: row.deviceId }, who.claims, who.email));

    const result = db.transaction((): ImportChunkResponse => {
      const stored = log.store(who.claims.accountId, ops);
      db.prepare('UPDATE sync_imports SET opsReceived = opsReceived + ?, chunks = chunks + 1, updatedAt = ? WHERE id = ?').run(stored.accepted, Date.now(), row.id);
      return {
        accepted: stored.accepted,
        duplicates: rawOps.length - stored.accepted - refused.length,
        opsReceived: row.opsReceived + stored.accepted,
        ...(refused.length ? { refused } : {}),
      };
    })();
    // No onOps, no nudge: these are old sales, and nobody else is in the account yet. Counts only in the log.
    if (result.accepted) bumpMetric(db, who.claims.accountId, 'opsReceived', result.accepted);
    req.log.info({ accepted: result.accepted, duplicates: result.duplicates, refused: refused.length }, 'move chunk stored');
    return result;
  });

  app.get('/api/sync/import/:id/verify', { preHandler: app.authenticate }, async (req, reply) => {
    const who = principal(req, reply);
    if (!who) return reply;
    const row = importOf.get((req.params as { id: string }).id, who.claims.accountId) as ImportRow | undefined;
    if (!row) return reply.code(404).send({ error: IMPORT_MESSAGES.notFound });
    const answer: ImportVerifyResponse = { figures: accountFigures(db, who.claims.accountId) };
    return answer;
  });

  app.post('/api/sync/import/:id/commit', { preHandler: app.authenticate }, async (req, reply) => {
    const who = principal(req, reply);
    if (!who) return reply;
    const row = liveImport(reply, who.claims.accountId, (req.params as { id: string }).id);
    if (!row) return reply;
    // The phone says what it holds; the lock only lifts when the server holds the same.
    const phone = (req.body as { figures?: ImportFigures } | null)?.figures;
    if (!phone || typeof phone !== 'object' || typeof phone.totals !== 'object') return reply.code(400).send({ error: 'The phone’s counts are missing.' });
    const differences = figureDifferences(phone, accountFigures(db, who.claims.accountId));
    if (differences.length) return reply.code(409).send({ error: IMPORT_MESSAGES.mismatch, differences });
    db.prepare("UPDATE sync_imports SET status = 'committed', committedAt = ?, updatedAt = ? WHERE id = ?").run(Date.now(), Date.now(), row.id);
    audit(db, req, 'data.imported', { target: row.id, detail: `${row.opsReceived} changes` });
    const latestSeq = log.latestSeq(who.claims.accountId);
    const epoch = (db.prepare('SELECT syncEpoch FROM accounts WHERE id = ?').get(who.claims.accountId) as { syncEpoch?: number } | undefined)?.syncEpoch ?? 0;
    // The account is open again: devices already signed in pull what moved in.
    rooms.nudge(who.claims.accountId, latestSeq, row.deviceId);
    req.log.info({ ops: row.opsReceived }, 'move committed');
    const answer: ImportCommitResponse = { committed: true, epoch, latestSeq };
    return answer;
  });

  /**
   * Gives up an unfinished move: what it brought goes from the log (only the
   * moving phone's ops - nothing else could get in while it was locked) and
   * the lock with it, so the account is empty and open again. The phone keeps
   * everything; it never stopped being the shop's copy.
   */
  app.delete('/api/sync/import/:id', { preHandler: app.authenticate }, async (req, reply) => {
    const who = principal(req, reply);
    if (!who) return reply;
    const row = liveImport(reply, who.claims.accountId, (req.params as { id: string }).id);
    if (!row) return reply;
    const { accountId } = who.claims;
    const removed = db.transaction((): number => {
      // A sale stored without an erased name came with a redaction op of the server's: it goes with the sale.
      const sales = db.prepare("SELECT json_extract(payload, '$.id') AS id FROM ops WHERE accountId = ? AND deviceId = ? AND type IN ('tx.create', 'tx.test.create')").all(accountId, row.deviceId) as { id: string }[];
      const dropRedaction = db.prepare("DELETE FROM ops WHERE accountId = ? AND type = 'tx.redact' AND json_extract(payload, '$.id') = ?");
      const dropRecord = db.prepare('DELETE FROM redaction_sales WHERE accountId = ? AND txId = ?');
      let n = 0;
      for (const { id } of sales) {
        n += dropRedaction.run(accountId, id).changes;
        dropRecord.run(accountId, id);
      }
      n += db.prepare('DELETE FROM ops WHERE accountId = ? AND deviceId = ?').run(accountId, row.deviceId).changes;
      db.prepare('DELETE FROM sync_imports WHERE id = ?').run(row.id);
      return n;
    })();
    audit(db, req, 'data.import_abandoned', { target: row.id, detail: `${removed} changes taken out` });
    return { abandoned: true, removed };
  });
}
