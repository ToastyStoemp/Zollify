import { createHash, randomBytes, randomUUID } from 'node:crypto';
import argon2 from 'argon2';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { endSessions } from './sessions';

/**
 * Passwords: the rules, the hash, and the one-time secrets that let someone
 * who forgot theirs set a new one.
 *
 * Two kinds of reset secret, one table, both stored as a SHA-256 hash (they
 * are random, so a fast hash is enough) and both single-use:
 * - `email`: 32 random bytes, sent as a link to the address on the login.
 * - `code`: issued by an owner or admin for a colleague and shown once, for
 *   servers without outgoing email. 26 characters without look-alikes (130
 *   bits), typed by hand, and only accepted together with the person's email.
 */

/** The password rule, as at registration (protocol.ts): at least 8 characters. The cap bounds what the hasher is fed. */
export const NewPassword = z.string().min(8, 'A password is at least 8 characters.').max(500);

/** argon2id with the library's defaults (64 MiB, 3 passes, 4 lanes) - the same call registration makes. */
export const hashPassword = (password: string): Promise<string> => argon2.hash(password, { type: argon2.argon2id });

export const EMAIL_RESET_TTL_MS = 45 * 60_000;
export const CODE_RESET_TTL_MS = 30 * 60_000;
/** Reset mails one address is sent per hour; more are dropped without saying so. */
export const RESETS_PER_ADDRESS_PER_HOUR = 3;

export type ResetKind = 'email' | 'code';

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 26;
/** Typed by hand: case, spaces and dashes are forgiven. */
export const normaliseResetCode = (raw: string): string => raw.toUpperCase().replace(/[^A-Z0-9]/g, '');

function newSecret(kind: ResetKind): string {
  if (kind === 'email') return randomBytes(32).toString('base64url');
  return [...randomBytes(CODE_LENGTH)].map((b) => CODE_ALPHABET[b % 32]).join('');
}

/** How a code is shown: in groups, easier to read out and type. */
export const groupCode = (code: string): string => code.match(/.{1,5}/g)?.join('-') ?? code;

export function recentResets(db: Database.Database, userId: string, kind: ResetKind, since: number): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM password_resets WHERE userId = ? AND kind = ? AND createdAt > ?').get(userId, kind, since) as { n: number }).n;
}

/** Issues a reset secret and returns it - the only time it exists in the clear. */
export function issueReset(db: Database.Database, userId: string, kind: ResetKind, now = Date.now()): { secret: string; expiresAt: number } {
  const secret = newSecret(kind);
  const expiresAt = now + (kind === 'email' ? EMAIL_RESET_TTL_MS : CODE_RESET_TTL_MS);
  db.transaction(() => {
    db.prepare('DELETE FROM password_resets WHERE expiresAt <= ?').run(now);
    // A new code replaces the last one; mails are counted instead (recentResets), so they stay.
    if (kind === 'code') db.prepare("DELETE FROM password_resets WHERE userId = ? AND kind = 'code'").run(userId);
    db.prepare('INSERT INTO password_resets (id, userId, tokenHash, kind, createdAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?)').run(randomUUID(), userId, sha256(secret), kind, now, expiresAt);
  })();
  return { secret, expiresAt };
}

/**
 * Spends a reset secret: the user it was for, or null when it is unknown,
 * expired or already used. The DELETE is the claim, so two requests racing
 * with one secret cannot both win.
 */
export function claimReset(db: Database.Database, secret: string, kind: ResetKind, now = Date.now()): string | null {
  const row = db
    .prepare('DELETE FROM password_resets WHERE tokenHash = ? AND kind = ? AND expiresAt > ? RETURNING userId')
    .get(sha256(kind === 'code' ? normaliseResetCode(secret) : secret), kind, now) as { userId: string } | undefined;
  return row?.userId ?? null;
}

/**
 * Sets a password nobody proved they knew the old one for: every session
 * ends, every other reset secret dies, and devices trusted to skip the 2FA
 * code are forgotten - so the next sign-in asks for the code where 2FA is on.
 * A reset never signs anyone in and never touches the 2FA secret.
 */
export function applyReset(db: Database.Database, userId: string, passwordHash: string, now = Date.now()): void {
  db.transaction(() => {
    db.prepare('UPDATE users SET passwordHash = ?, passwordChangedAt = ? WHERE id = ?').run(passwordHash, now, userId);
    db.prepare('DELETE FROM password_resets WHERE userId = ?').run(userId);
    db.prepare('DELETE FROM trusted_devices WHERE userId = ?').run(userId);
    endSessions(db, userId);
  })();
}
