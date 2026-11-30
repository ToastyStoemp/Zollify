import type Database from 'better-sqlite3';
import type { UserRole } from '@zollify/shared';
import type { JwtClaims } from './auth';

/**
 * Who may manage whom in an account: remove them, change their role, sign
 * them out, reset their password. One place, so every team route answers the
 * same way and the rules can be read (and tested) without reading the routes.
 *
 * Role `owner` is the SERVER OWNER: the person who runs this server, made at
 * first start (seedOwner, or the very first sign-up) and never handed out by
 * any route. It unlocks /api/admin/* across every account. A store's people
 * are admins and staff; the one who leads a store is its "lead admin".
 *
 * - Staff (members) manage nobody.
 * - An admin manages staff, not other admins and never the server owner.
 * - The account's principal manages everyone but a server owner above them.
 *   In the server owner's own account that is the server owner; every other
 *   store (they all signed up with an invite and have admins only) is led by
 *   its longest-standing admin - its lead admin - or nobody could ever remove
 *   an admin who left.
 * - Nobody manages themselves here: leaving, and one's own password and
 *   sessions, have their own routes that ask for the password.
 * - An account never loses its last principal-rank person (the last server
 *   owner, or the last admin where there is none).
 */

export interface TeamMember {
  id: string;
  accountId: string;
  email: string;
  role: UserRole;
}

export type Refusal = { code: number; error: string };

export function memberOf(db: Database.Database, accountId: string, userId: string): TeamMember | null {
  const row = db.prepare('SELECT id, accountId, email, role FROM users WHERE id = ? AND accountId = ?').get(userId, accountId) as TeamMember | undefined;
  return row ?? null;
}

const count = (db: Database.Database, accountId: string, role: UserRole): number =>
  (db.prepare('SELECT COUNT(*) AS n FROM users WHERE accountId = ? AND role = ?').get(accountId, role) as { n: number }).n;

/** The server owner, or - in a store without one - its longest-standing admin (the lead admin). */
export function isPrincipal(db: Database.Database, who: { id: string; accountId: string; role: UserRole }): boolean {
  if (who.role === 'owner') return true;
  if (who.role !== 'admin' || count(db, who.accountId, 'owner') > 0) return false;
  const first = db.prepare("SELECT id FROM users WHERE accountId = ? AND role = 'admin' ORDER BY createdAt, id LIMIT 1").get(who.accountId) as { id: string } | undefined;
  return first?.id === who.id;
}

/**
 * A person unlocked at a shared till is whoever walked up to it. TILL_DENIED
 * (auth.ts) already refuses these routes by their path; each route asks again
 * here, so the rule does not rest on a list of paths alone.
 */
export function tillRefusal(claims: JwtClaims): Refusal | null {
  return claims.till !== undefined ? { code: 403, error: 'Not from a shared till - sign in with your own account for this.' } : null;
}

/** Why the caller may not manage this person, or null when they may. */
export function manageRefusal(db: Database.Database, claims: JwtClaims, target: TeamMember): Refusal | null {
  const till = tillRefusal(claims);
  if (till) return till;
  if (claims.role === 'member') return { code: 403, error: 'Admins only' };
  if (target.id === claims.sub) return { code: 409, error: 'Not yourself here - use your own security settings.' };
  if (target.role === 'member') return null;
  const actor = { id: claims.sub, accountId: claims.accountId, role: claims.role };
  if (target.role === 'owner' && claims.role !== 'owner') return { code: 403, error: 'Only the server owner can manage the server owner.' };
  if (!isPrincipal(db, actor)) return { code: 403, error: "Only the store's lead admin can manage an admin." };
  return null;
}

/**
 * Why taking this person out of their rank (removing or demoting them) would
 * leave the account without anyone to run it, or null when someone remains.
 */
export function lastOfRankRefusal(db: Database.Database, target: TeamMember): Refusal | null {
  if (target.role === 'member') return null;
  if (target.role === 'owner') return count(db, target.accountId, 'owner') <= 1 ? { code: 409, error: 'The last server owner cannot be removed or demoted.' } : null;
  const leaders = count(db, target.accountId, 'owner') + count(db, target.accountId, 'admin');
  return leaders <= 1 ? { code: 409, error: 'The last admin cannot be removed or demoted.' } : null;
}

/**
 * Why the caller may not erase the whole store - wipe its data or delete the
 * account - or null when they may. Only its principal: the lead admin of a
 * store, or the server owner in their own account. Another admin runs the
 * store day to day but cannot end it. Never from a shared till.
 */
export function eraseRefusal(db: Database.Database, claims: JwtClaims): Refusal | null {
  const till = tillRefusal(claims);
  if (till) return till;
  if (isPrincipal(db, { id: claims.sub, accountId: claims.accountId, role: claims.role })) return null;
  return { code: 403, error: "Only the store's lead admin can erase or delete the store." };
}
