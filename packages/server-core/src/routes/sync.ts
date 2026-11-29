import { gzipSync } from 'node:zlib';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { PushRequestSchema, SERVER_ONLY_OP_TYPES, SYNC_PUSH_MAX_BYTES, isStaffOp, isTeamSetting, type PullResponse, type PushResponse, type ServerOp, type WireOp } from '@zollify/shared';
import { REDACT_OP_TYPE, appendIncomingRedaction, redactIncomingSale } from '../redaction';
import type { JwtClaims } from '../auth';
import { bumpMetric, touchDevice } from '../db';
import { parseDevice } from '../session-info';
import type { Rooms } from '../ws';
import { SYNC_WARN_AFTER, reasonOf, type ModuleProblems } from '../problems';

/** A change the server itself makes to an account's data, on a module's behalf. */
export interface ServerOpInput {
  type: WireOp['type'];
  payload: unknown;
}

/**
 * Appends ops to an account's log as if a device had pushed them, then rings
 * the account's devices so they pull. Used where the server acts for someone
 * else - an artist restocking their shelf in a store's account, say. Each op
 * gets a fresh id and the device id `server:<origin>`, so it is always clear
 * in the log what the server wrote.
 */
export function appendOps(db: Database.Database, rooms: Rooms, accountId: string, origin: string, ops: ServerOpInput[]): number {
  if (!ops.length) return 0;
  const deviceId = `server:${origin}`;
  const latest = db.transaction(() => {
    let seq = (db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM ops WHERE accountId = ?').get(accountId) as { m: number }).m;
    const insert = db.prepare('INSERT INTO ops (accountId, seq, opId, deviceId, ts, type, payload, receivedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (const op of ops) {
      seq++;
      insert.run(accountId, seq, `srv-${randomUUID()}`, deviceId, Date.now(), op.type, JSON.stringify(op.payload ?? null), Date.now());
    }
    return seq;
  })();
  rooms.nudge(accountId, latest);
  return ops.length;
}

/** What storing a batch of ops did. */
export interface StoredOps {
  accepted: number;
  /** Sales among the accepted ops, for the metrics. */
  txCount: number;
  /** Ops the server did not have yet, as they were stored (a redacted sale without the name). */
  fresh: WireOp[];
  /** Op ids `mayStore` turned away. */
  skipped: string[];
  latestSeq: number;
}

/**
 * The one way a device's ops go into an account's log: a sync push, and a
 * phone-only shop moving in (routes/sync-import.ts). Call it inside a
 * transaction. An op the log has already is passed over (its id is unique),
 * so a batch sent twice stores nothing the second time; a sale naming
 * someone erased since is stored without them.
 */
export function opStore(db: Database.Database): {
  store(accountId: string, ops: WireOp[], mayStore?: (op: WireOp) => boolean): StoredOps;
  latestSeq(accountId: string): number;
} {
  const insertOp = db.prepare(
    `INSERT OR IGNORE INTO ops (accountId, seq, opId, deviceId, ts, type, payload, receivedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const maxSeq = db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM ops WHERE accountId = ?');
  // Clearing test data: the test ops made up to then go from the log for good, as on every device.
  const dropTestOps = db.prepare(
    `DELETE FROM ops WHERE accountId = ? AND type IN ('tx.test.create', 'tx.test.revert', 'tx.test.end')
       AND COALESCE(json_extract(payload, '$.timestamp'), json_extract(payload, '$.revertedAt'), json_extract(payload, '$.at'), 0) <= ?`,
  );
  const latestSeq = (accountId: string): number => (maxSeq.get(accountId) as { m: number }).m;
  return {
    latestSeq,
    store(accountId, ops, mayStore) {
      let seq = latestSeq(accountId);
      let accepted = 0;
      let txCount = 0;
      const fresh: WireOp[] = [];
      const skipped: string[] = [];
      for (const op of ops) {
        if (mayStore && !mayStore(op)) {
          skipped.push(op.opId);
          continue;
        }
        // A sale naming someone erased since (the till was offline, or runs an older build) is stored without them.
        const incoming = redactIncomingSale(db, accountId, op.type, op.payload);
        const r = insertOp.run(accountId, seq + 1, op.opId, op.deviceId, op.ts, op.type, JSON.stringify(incoming.payload ?? null), Date.now());
        if (r.changes > 0) {
          seq++;
          accepted++;
          // Modules (webhooks, the bell) hear the sale as it was stored, not as it was sent.
          fresh.push(incoming.redact ? { ...op, payload: incoming.payload } : op);
          if (incoming.redact) {
            // The sending device still holds the name: this op makes it rewrite its own copy.
            appendIncomingRedaction(db, accountId, incoming.redact);
            seq++;
          }
          if (op.type === 'tx.create') txCount++;
          if (op.type === 'tx.test.clear') {
            const at = (op.payload as { at?: unknown } | null)?.at;
            if (typeof at === 'number') dropTestOps.run(accountId, at);
          }
        }
      }
      return { accepted, txCount, fresh, skipped, latestSeq: seq };
    },
  };
}

/** The plain answer a device gets while a phone-only shop is moving into its account. */
export const IMPORT_LOCK_MESSAGE =
  'This account is being filled from a phone that is moving its shop here. Changes from this device wait and are sent once the move is finished.';

/** True while a move into the account is under way (routes/sync-import.ts): every other device's push waits. */
export function importUnderWay(db: Database.Database, accountId: string): boolean {
  return !!db.prepare("SELECT 1 FROM sync_imports WHERE accountId = ? AND status = 'importing'").get(accountId);
}

export function registerSyncRoutes(
  app: FastifyInstance,
  db: Database.Database,
  rooms: Rooms,
  onOps: (accountId: string, ops: WireOp[]) => void = () => {},
  problems?: ModuleProblems,
): void {
  const log = opStore(db);

  // Per-user event restriction (server-enforced isolation for a "helper" member).
  const getAllowedEvents = db.prepare('SELECT allowedEventIds FROM users WHERE id = ?');
  const getEpoch = db.prepare('SELECT syncEpoch FROM accounts WHERE id = ?');
  const txEventOf = db.prepare(
    `SELECT json_extract(payload, '$.eventId') AS eid FROM ops
     WHERE accountId = ? AND type = 'tx.create' AND json_extract(payload, '$.id') = ? ORDER BY seq LIMIT 1`,
  );
  // Parse the JSON array of allowed event ids; null/empty ⇒ unrestricted (full access).
  function restrictionFor(userId: string): Set<string> | null {
    const raw = (getAllowedEvents.get(userId) as { allowedEventIds: string | null } | undefined)?.allowedEventIds;
    if (!raw) return null;
    try {
      const arr = JSON.parse(raw) as unknown;
      if (Array.isArray(arr) && arr.length) return new Set(arr.map(String));
    } catch { /* treat as unrestricted */ }
    return null;
  }
  // Catalog + account config that every seller needs regardless of event.
  const GLOBAL_TYPES = new Set(['product.upsert', 'product.delete', 'product.merge', 'discount.upsert', 'discount.delete', 'image.meta', 'setting.upsert']);
  const TEST_TYPES = new Set(['tx.test.create', 'tx.test.revert', 'tx.test.end', 'tx.test.clear']);
  const eventIdOf = (op: { type: string; payload: unknown }): string | undefined => {
    const p = op.payload as Record<string, unknown> | null;
    if (!p) return undefined;
    if (op.type === 'event.upsert') return p.id as string;
    return p.eventId as string | undefined; // event.close, tx.create, stock.set
  };
  // Which ops a restricted user is allowed to RECEIVE.
  function opReadable(accountId: string, allowed: Set<string>, op: { type: string; payload: unknown }): boolean {
    if (GLOBAL_TYPES.has(op.type)) return true;
    // Test mode is open to everyone on the account: none of it is real.
    if (TEST_TYPES.has(op.type)) return true;
    if (op.type === 'tx.revert') {
      const payload = op.payload as { txId?: string; id?: string } | null;
      const txId = payload?.txId ?? payload?.id;
      const row = txId ? (txEventOf.get(accountId, txId) as { eid?: string } | undefined) : undefined;
      return !!row?.eid && allowed.has(row.eid);
    }
    const eid = eventIdOf(op);
    return !!eid && allowed.has(eid);
  }
  // Which ops a restricted user is allowed to WRITE: only sales/stock for their
  // events and team settings (never catalog, discounts, other events, or
  // account settings).
  function opWritable(accountId: string, allowed: Set<string>, op: { type: string; payload: unknown }): boolean {
    if (isTeamSetting(op)) return true;
    // A helper may try the till out in test mode, but not wipe everyone's test data.
    if (TEST_TYPES.has(op.type)) return op.type !== 'tx.test.clear';
    if (op.type === 'tx.revert') {
      // Consult the canonical first sale, never a client-supplied duplicate.
      // Earlier accepted ops in this push are already in the transaction.
      const payload = op.payload as { txId?: string; id?: string } | null;
      const txId = payload?.txId ?? payload?.id;
      if (!txId) return false;
      const eid = (txEventOf.get(accountId, txId) as { eid?: string } | undefined)?.eid;
      return !!eid && allowed.has(eid);
    }
    if (op.type === 'tx.create' || op.type === 'stock.set') {
      const eid = eventIdOf(op);
      return !!eid && allowed.has(eid);
    }
    return false;
  }

  app.post('/api/sync/push', { preHandler: app.authenticate, bodyLimit: SYNC_PUSH_MAX_BYTES }, async (req, reply) => {
    const claims = req.user as JwtClaims;
    const parsed = PushRequestSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Invalid push' });
    const { deviceId, deviceName, flavor, ops: rawOps } = parsed.data;
    // A phone-only shop is moving into this account: nothing else goes in until it is done.
    // Refused (not dropped), so the outbox keeps the ops and sends them once the move is committed.
    if (importUnderWay(db, claims.accountId)) return reply.code(423).send({ error: IMPORT_LOCK_MESSAGE });

    // Restricted "helper" members may only write sales/stock for their events.
    // Disallowed ops are DROPPED (not stored), never rejected with 403 - a 403
    // would wedge the client's outbox into a permanent retry loop (offline).
    const allowed = restrictionFor(claims.sub);
    const staff = claims.role === 'member';
    // What a plain member - store staff - may change: sales, refunds, claims
    // and team settings (see TEAM_SETTING_PREFIX). The catalogue, prices,
    // discounts, events and other settings are the owner's and admins'. Their
    // screens already hide those; this is the guarantee.
    // A redaction is the server's to write (redaction.ts): from a device it is refused, whoever is signed in.
    const mayPush = (op: WireOp): boolean => !SERVER_ONLY_OP_TYPES.includes(op.type) && (!staff || isStaffOp(op));
    const refused: string[] = rawOps.filter((op) => !mayPush(op)).map((op) => op.opId);
    const ops = rawOps.filter(mayPush).map((op) => stampSeller(db, op, claims, staff, deviceId));

    let txCount = 0;
    /** Ops the server did not have yet: what onOps hears, so a retried push is never announced twice. */
    let fresh: WireOp[] = [];
    const result = db.transaction((): PushResponse => {
      const stored = log.store(claims.accountId, ops, allowed ? (op) => opWritable(claims.accountId, allowed, op) : undefined);
      refused.push(...stored.skipped);
      txCount = stored.txCount;
      fresh = stored.fresh;
      touchDevice(db, deviceId, claims.accountId, claims.sub, deviceName ?? null, flavor ?? null, Date.now(), parseDevice(req.headers['user-agent']));
      return { accepted: stored.accepted, duplicates: rawOps.length - stored.accepted - refused.length, latestSeq: stored.latestSeq, ...(refused.length ? { refused } : {}) };
    })();
    const accepted = result.accepted;

    if (refused.length) req.log.warn({ userId: claims.sub, dropped: refused.length }, 'dropped ops outside what this user may change');

    bumpMetric(db, claims.accountId, 'syncPushes');
    if (accepted > 0) {
      bumpMetric(db, claims.accountId, 'opsReceived', accepted);
      if (txCount > 0) bumpMetric(db, claims.accountId, 'txCount', txCount);
      rooms.nudge(claims.accountId, result.latestSeq, deviceId);
      // Modules follow the ops after the push has been answered: the ops are
      // already committed, and a slow module must not hold a till's sync.
      setImmediate(() => {
        try {
          onOps(claims.accountId, fresh);
          problems?.resolve(claims.accountId, 'sync', deviceId);
        } catch (err) {
          req.log.error({ err }, 'a module failed to handle pushed ops');
          // The ops are stored and the device is fine; what failed is a module reacting to them. A device whose pushes keep doing this is worth a look.
          problems?.report(claims.accountId, { kind: 'sync', key: deviceId, severity: 'warning', after: SYNC_WARN_AFTER, message: 'A device keeps syncing changes the server cannot fully process', detail: reasonOf(null, err) });
        }
      });
    }
    return result;
  });

  app.get('/api/sync/pull', { preHandler: app.authenticate }, async (req, reply) => {
    const claims = req.user as JwtClaims;
    const query = req.query as { since?: string; limit?: string; device?: string };
    const since = Number(query.since ?? 0);
    const requestedLimit = Number(query.limit ?? 500);
    if (!Number.isSafeInteger(since) || since < 0 || !Number.isSafeInteger(requestedLimit) || requestedLimit < 1) {
      return reply.code(400).send({ error: 'Invalid sync cursor or page size' });
    }
    const limit = Math.min(requestedLimit, 1000);
    // The caller's own ops: it made them and already has them. Sending them
    // back doubled the traffic of every sale (push it, then pull it again).
    const skipDevice = typeof query.device === 'string' && query.device ? query.device : null;

    const rows = (
      skipDevice
        ? db
            .prepare('SELECT seq, opId, deviceId, ts, type, payload FROM ops WHERE accountId = ? AND seq > ? AND deviceId != ? ORDER BY seq LIMIT ?')
            .all(claims.accountId, since, skipDevice, limit)
        : db
            .prepare('SELECT seq, opId, deviceId, ts, type, payload FROM ops WHERE accountId = ? AND seq > ? ORDER BY seq LIMIT ?')
            .all(claims.accountId, since, limit)
    ) as {
      seq: number;
      opId: string;
      deviceId: string;
      ts: number;
      type: string;
      payload: string;
    }[];

    let ops: ServerOp[] = rows.map((r) => ({
      serverSeq: r.seq,
      opId: r.opId,
      deviceId: r.deviceId,
      ts: r.ts,
      type: r.type as ServerOp['type'],
      payload: JSON.parse(r.payload),
    }));
    // Server-enforced isolation: a restricted user only receives the catalog +
    // their events' data. A page can filter down to nothing while readable ops
    // still lie further on, which is why the response says how far it looked.
    const allowed = restrictionFor(claims.sub);
    if (allowed) ops = ops.filter((op) => opReadable(claims.accountId, allowed, op));

    const latestSeq = log.latestSeq(claims.accountId);
    const epoch = (getEpoch.get(claims.accountId) as { syncEpoch?: number } | undefined)?.syncEpoch ?? 0;
    // A short page means the select ran off the end of the log; a full one
    // only vouches for the rows it read, whatever the filter left of them.
    const reachedTail = rows.length < limit;
    const scannedTo = reachedTail ? latestSeq : rows[rows.length - 1]!.seq;
    const response: PullResponse = { ops, latestSeq, epoch, scannedTo, ...(skipDevice && reachedTail ? { caughtUp: true } : {}) };
    return sendJson(req.headers['accept-encoding'], reply, response);
  });

  /**
   * Every redaction made for the account so far. A device applies them from
   * its pull like any op - but a build from before redactions skipped them and
   * moved its cursor on. Once updated it asks here, one time, and catches up.
   * A helper limited to some events gets only those events' redactions.
   */
  app.get('/api/sync/redactions', { preHandler: app.authenticate }, async (req, reply) => {
    const claims = req.user as JwtClaims;
    const allowed = restrictionFor(claims.sub);
    const ops = redactionOps(db, claims.accountId).filter((op) => !allowed || opReadable(claims.accountId, allowed, op));
    return sendJson(req.headers['accept-encoding'], reply, { ops });
  });
}

/** Every redaction of the account, oldest first, as the ops a pull would have carried. */
function redactionOps(db: Database.Database, accountId: string): ServerOp[] {
  const rows = db.prepare('SELECT seq, opId, deviceId, ts, payload FROM ops WHERE accountId = ? AND type = ? ORDER BY seq').all(accountId, REDACT_OP_TYPE) as {
    seq: number;
    opId: string;
    deviceId: string;
    ts: number;
    payload: string;
  }[];
  return rows.map((r) => ({ serverSeq: r.seq, opId: r.opId, deviceId: r.deviceId, ts: r.ts, type: REDACT_OP_TYPE, payload: JSON.parse(r.payload) }));
}

const emailOf = (db: Database.Database, userId: string): string | null =>
  (db.prepare('SELECT email FROM users WHERE id = ?').get(userId) as { email: string } | undefined)?.email ?? null;

/**
 * Who made a sale is the signed-in user who pushed it - never what the
 * device claimed. Staff are stamped always; an admin's own sales too, except
 * an import of old sales that already name someone.
 *
 * On a shared till the push can come from someone else than the seller (the
 * person who rang it up locked the till before it synced). A sale naming a
 * colleague who was added to this very device, with their password, keeps
 * that name.
 */
function stampSeller(db: Database.Database, op: WireOp, claims: JwtClaims, staff: boolean, deviceId: string): WireOp {
  if ((op.type !== 'tx.create' && op.type !== 'tx.test.create') || !op.payload || typeof op.payload !== 'object') return op;
  const payload = op.payload as { soldBy?: { userId?: string } };
  const named = payload.soldBy?.userId;
  // A sale recorded at a shared till, in the name of someone unlocked there: only believed
  // when the push really comes from that till - the device id in the body is the client's word.
  if (named && named !== claims.sub && pushedFromDevice(db, claims, deviceId) && boundToDevice(db, claims.accountId, deviceId, named)) {
    return { ...op, payload: { ...payload, soldBy: { userId: named, email: emailOf(db, named) } } };
  }
  if (!staff && named) return op;
  return { ...op, payload: { ...payload, soldBy: { userId: claims.sub, email: emailOf(db, claims.sub) } } };
}

/** The pusher is signed in on this device: a till token for it, or a live session that signed in there. */
function pushedFromDevice(db: Database.Database, claims: JwtClaims, deviceId: string): boolean {
  if (claims.till !== undefined) return claims.till === deviceId;
  return !!db.prepare('SELECT 1 FROM refresh_tokens WHERE userId = ? AND deviceId = ? AND expiresAt > ?').get(claims.sub, deviceId, Date.now());
}

function boundToDevice(db: Database.Database, accountId: string, deviceId: string, userId: string): boolean {
  return !!db.prepare('SELECT 1 FROM device_users WHERE accountId = ? AND deviceId = ? AND userId = ?').get(accountId, deviceId, userId);
}

/**
 * Gzipped when the client takes it and it is worth it. Op payloads are
 * repetitive JSON and shrink several times over - the difference between a
 * first sync on venue Wi-Fi taking seconds or minutes.
 */
function sendJson(acceptEncoding: string | string[] | undefined, reply: FastifyReply, body: unknown) {
  const json = JSON.stringify(body);
  const accepts = String(acceptEncoding ?? '').split(',').some((e) => e.trim().split(';')[0] === 'gzip');
  if (!accepts || json.length < 1024) return reply.type('application/json; charset=utf-8').send(json);
  return reply
    .header('content-encoding', 'gzip')
    .header('vary', 'accept-encoding')
    .type('application/json; charset=utf-8')
    .send(gzipSync(json));
}
