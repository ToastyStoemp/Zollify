import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type Database from 'better-sqlite3';
import { removeUserRows, type AccountData } from '../account-data';
import type { JwtClaims } from '../auth';
import { lastOfRankRefusal, manageRefusal, memberOf, type TeamMember } from '../team-rules';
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
    return { ok: true };
  });
}
