import type Database from 'better-sqlite3';
import type { FastifyRequest } from 'fastify';
import type { JwtClaims } from './auth';
import { parseDevice } from './session-info';

/**
 * The audit trail: who did what to whom in an account, for the things that
 * decide who can get in and what leaves - sign-ins, people removed, roles,
 * passwords, sessions, invites, API tokens, 2FA, devices, exports, erasures.
 *
 * Small on purpose. A row is an account, an actor (a user id, or nobody), an
 * action from the fixed list below, a target id, a time, and where it came
 * from as a truncated IP and a "Chrome on Android" style summary. Never a
 * password, token, code or request body. `detail` is a few words the code
 * wrote itself (a role, "2fa"), with one exception: the email of a person who
 * was removed, since their users row - the only other place it was - is gone
 * and "who was removed" is the point of the entry.
 *
 * Append-only: rows are inserted here, never updated (a trigger refuses it),
 * and deleted only by the retention job, or with the account.
 */

export const AUDIT_ACTIONS = [
  'signin.ok',
  'signin.failed',
  'user.removed',
  'user.role_changed',
  'password.changed',
  'password.reset_requested',
  'password.reset_code_issued',
  'password.reset_done',
  'sessions.revoked',
  'invite.created',
  'invite.used',
  'token.created',
  'token.revoked',
  '2fa.enabled',
  '2fa.disabled',
  'device.removed',
  'data.exported',
  'account.wipe',
  'account.delete',
  'commission.customer_erased',
  'commission.helper_access_changed',
  'loyalty.member_erased',
  'data.import_started',
  'data.imported',
  'data.import_abandoned',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/** How long an entry is kept. Long enough to look back over a season of events and the year-end, not for ever. */
export const AUDIT_RETENTION_MS = 18 * 30 * 24 * 3600_000;
const PRUNE_EVERY_MS = 24 * 3600_000;

export interface AuditEntry {
  /** Defaults to the caller's account; given for requests without a session (a sign-in, a reset). */
  accountId?: string;
  /** Defaults to the caller; null for nobody known. */
  actorId?: string | null;
  /** The user, device, token or record the action was done to. */
  target?: string | null;
  /** A few words written by the code - never anything a client sent. */
  detail?: string;
}

/** The network part only: enough to tell "the shop" from "somewhere else", not a household. */
export function summariseIp(ip: string | undefined | null): string | null {
  if (!ip) return null;
  const v4 = /^(?:::ffff:)?(\d+)\.(\d+)\.(\d+)\.\d+$/.exec(ip);
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}.0/24`;
  if (ip.includes(':')) return `${ip.split(':').slice(0, 3).join(':')}::/48`;
  return null;
}

/**
 * Writes one entry. Never throws and never fails the request it describes:
 * an audit line that cannot be written must not undo a removal or a sign-in.
 */
export function audit(db: Database.Database, req: FastifyRequest | null, action: AuditAction, entry: AuditEntry = {}): void {
  try {
    const claims = req?.user as JwtClaims | undefined;
    const accountId = entry.accountId ?? claims?.accountId;
    if (!accountId) return;
    const actorId = entry.actorId !== undefined ? entry.actorId : (claims?.sub ?? null);
    db.prepare('INSERT INTO audit_log (accountId, actorId, action, target, detail, at, ip, device) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      accountId,
      actorId,
      action,
      entry.target ?? null,
      entry.detail ? entry.detail.slice(0, 200) : null,
      Date.now(),
      summariseIp(req?.ip),
      req ? parseDevice(String(req.headers['user-agent'] ?? '')).slice(0, 80) : null,
    );
  } catch {
    /* the action itself stands */
  }
}

export interface AuditRow {
  id: number;
  at: number;
  action: AuditAction;
  actorId: string | null;
  /** The actor's email while they are still a user of the account. */
  actorEmail: string | null;
  target: string | null;
  /** The target's email, when the target is a user who still exists. */
  targetEmail: string | null;
  detail: string | null;
  ip: string | null;
  device: string | null;
}

/** One page of an account's log, newest first; `before` is the id of the last row of the page before. */
export function listAudit(db: Database.Database, accountId: string, opts: { before?: number; limit: number }): AuditRow[] {
  return db
    .prepare(
      `SELECT a.id, a.at, a.action, a.actorId, actor.email AS actorEmail, a.target, target.email AS targetEmail, a.detail, a.ip, a.device
       FROM audit_log a
       LEFT JOIN users actor ON actor.id = a.actorId AND actor.accountId = a.accountId
       LEFT JOIN users target ON target.id = a.target AND target.accountId = a.accountId
       WHERE a.accountId = ? AND a.id < ? ORDER BY a.id DESC LIMIT ?`,
    )
    .all(accountId, opts.before ?? Number.MAX_SAFE_INTEGER, opts.limit) as AuditRow[];
}

export function pruneAudit(db: Database.Database, now = Date.now()): number {
  return db.prepare('DELETE FROM audit_log WHERE at < ?').run(now - AUDIT_RETENTION_MS).changes;
}

/** Prunes at start and once a day, the way Problems runs its housekeeping. Returns how to stop it. */
export function startAuditRetention(db: Database.Database, log: (err: unknown) => void = () => {}): () => void {
  const run = () => {
    try {
      pruneAudit(db);
    } catch (err) {
      log(err);
    }
  };
  run();
  const timer = setInterval(run, PRUNE_EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}
