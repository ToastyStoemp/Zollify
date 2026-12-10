import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { removeUserRows, type AccountData } from '../account-data';
import type { JwtClaims } from '../auth';
import { audit } from '../audit-log';
import { groupCode, issueReset } from '../password-reset';
import { endAccountSessions, endSessions } from '../sessions';
import { lastOfRankRefusal, manageRefusal, memberOf, tillRefusal, type TeamMember } from '../team-rules';
import type { Rooms } from '../ws';

/**
 * Managing the people of an account: taking someone off it, and (below) their
 * role, sessions and password. Who may do what to whom is in team-rules.ts.
 *
 * Every route here needs the caller's own sign-in: a person unlocked at a
 * shared till is refused (TILL_DENIED in auth.ts covers /api/team).
 */

export interface TeamDeps {
  /** What the server keeps per user, so removing one runs from the declarations (account-data.ts). */
  accountData: AccountData;
  /** Live sockets: a removed person's connection is closed at once, not at its next message. */
  rooms: Rooms;
}

type Params = { Params: { id: string } };

function refuse(reply: FastifyReply, code: number, error: string): null {
  void reply.code(code).send({ error });
  return null;
}

export function registerTeamRoutes(app: FastifyInstance, db: Database.Database, deps: TeamDeps): void {
  const auth = { preHandler: app.authenticate };

  /** The person the route is about, once the caller is known to be allowed to manage them. Replies and returns null otherwise. */
  const managed = (req: FastifyRequest<Params>, reply: FastifyReply): TeamMember | null => {
    const claims = req.user as JwtClaims;
    // Staff learn nothing about who exists: refused before the lookup.
    if (claims.role === 'member') return refuse(reply, 403, 'Admins only');
    const target = memberOf(db, claims.accountId, req.params.id);
    if (!target) return refuse(reply, 404, 'User not found');
    const refusal = manageRefusal(db, claims, target);
    if (refusal) return refuse(reply, refusal.code, refusal.error);
    return target;
  };

  /**
   * Removes a person from the account. Their login and every way in that
   * hangs off it (sessions, till grants, PIN, badge, 2FA, Google link, the
   * invites and API tokens they made) end in one transaction; the sales they
   * rang up stay as written. checkClaims refuses their tokens from the next
   * request on, because the user no longer exists.
   */
  app.delete<Params>('/api/team/members/:id', auth, async (req, reply) => {
    const target = managed(req, reply);
    if (!target) return reply;
    const last = lastOfRankRefusal(db, target);
    if (last) return reply.code(last.code).send({ error: last.error });
    db.transaction(() => removeUserRows(db, deps.accountData.tables, { userId: target.id, email: target.email }))();
    deps.rooms.recheck(target.accountId);
    // Their users row is gone, so the entry carries the address: "who was removed" is what it is for.
    audit(db, req, 'user.removed', { target: target.id, detail: `${target.email} (${target.role})` });
    return { ok: true };
  });

  /**
   * Changes a person's role, and for staff which events they are tied to.
   * Nothing is cached in a token: checkClaims reads the role and the sync
   * routes read the restriction on every request, so both apply from the
   * person's next call, on every device, without signing in again.
   */
  app.put<Params>('/api/team/members/:id/role', auth, async (req, reply) => {
    const target = managed(req, reply);
    if (!target) return reply;
    const body = RoleBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Invalid request' });
    const { role } = body.data;
    if (role === 'member' && target.role !== 'member') {
      const last = lastOfRankRefusal(db, target);
      if (last) return reply.code(last.code).send({ error: last.error });
    }
    // Only staff can be tied to events; an admin sees everything.
    const events = role === 'member' ? (body.data.allowedEventIds ?? []) : [];
    const allowedEventIds = events.length ? [...new Set(events)] : null;
    db.prepare('UPDATE users SET role = ?, allowedEventIds = ? WHERE id = ?').run(role, allowedEventIds ? JSON.stringify(allowedEventIds) : null, target.id);
    audit(db, req, 'user.role_changed', { target: target.id, detail: `${target.role} -> ${role}, events: ${allowedEventIds ? allowedEventIds.length : 'all'}` });
    return { ok: true, role, allowedEventIds };
  });

  /**
   * A one-time code that lets a colleague who forgot their password set a new
   * one (routes/password.ts) - for servers that cannot send email. Shown
   * once, here; only its hash is kept. It signs nobody in and leaves their
   * 2FA on, so whoever issues it cannot use it to become them where 2FA is on.
   */
  app.post<Params>('/api/team/members/:id/reset-code', auth, async (req, reply) => {
    const target = managed(req, reply);
    if (!target) return reply;
    const { secret, expiresAt } = issueReset(db, target.id, 'code');
    audit(db, req, 'password.reset_code_issued', { target: target.id });
    return { code: groupCode(secret), expiresAt, email: target.email };
  });

  /**
   * Signs a colleague out everywhere: every device must sign in again, and a
   * shared till unlocked as them asks for their PIN. For a lost phone, or
   * a doubt about who has their password - it changes nothing else.
   */
  app.post<Params>('/api/team/members/:id/sign-out', auth, async (req, reply) => {
    const target = managed(req, reply);
    if (!target) return reply;
    const sessionsEnded = endSessions(db, target.id);
    deps.rooms.recheck(target.accountId);
    audit(db, req, 'sessions.revoked', { target: target.id, detail: 'signed out everywhere' });
    return { ok: true, sessionsEnded };
  });

  /**
   * Signs everyone in the account out, the caller included: all sign in
   * again and every shared till locks. Any admin may: it takes
   * nothing from anyone that their password does not give back.
   */
  app.post('/api/team/sign-out-all', auth, async (req, reply) => {
    const claims = req.user as JwtClaims;
    const till = tillRefusal(claims);
    if (till) return reply.code(till.code).send({ error: till.error });
    if (claims.role === 'member') return reply.code(403).send({ error: 'Admins only' });
    const sessionsEnded = endAccountSessions(db, claims.accountId);
    deps.rooms.recheck(claims.accountId);
    audit(db, req, 'sessions.revoked', { detail: 'whole account' });
    return { ok: true, sessionsEnded };
  });
}

/**
 * `owner` is not on offer: it is the server owner, who runs this server, made
 * at first start and never handed out - a store's lead admin is an admin.
 */
const RoleBody = z.object({
  role: z.enum(['admin', 'member']),
  allowedEventIds: z.array(z.string().min(1).max(100)).max(500).nullable().optional(),
});
