import type Database from 'better-sqlite3';

/**
 * Ending sessions: "sign out everywhere".
 *
 * A session is a refresh token; deleting it stops the device from getting new
 * access tokens. That alone leaves the access token it already holds working
 * for up to 15 minutes, and a shared till unlocked as the person for the rest
 * of the shift. So each user also carries a session epoch: every token says
 * which epoch it was issued in (`se`), checkClaims refuses any other, and
 * ending sessions moves the epoch on. A device whose refresh token was kept
 * gets a 401, refreshes, and carries on with a token of the new epoch.
 */

export function sessionEpoch(db: Database.Database, userId: string): number {
  return (db.prepare('SELECT sessionEpoch FROM users WHERE id = ?').get(userId) as { sessionEpoch: number } | undefined)?.sessionEpoch ?? 0;
}

/**
 * Ends the access a person already holds without touching their refresh
 * tokens: every access token out, and their unlock on every shared till.
 * A device that still has its refresh token carries on after one refresh.
 */
export function endAccessTokens(db: Database.Database, userId: string): void {
  db.prepare('UPDATE users SET sessionEpoch = sessionEpoch + 1 WHERE id = ?').run(userId);
  db.prepare('UPDATE device_users SET unlockedUntil = 0 WHERE userId = ?').run(userId);
}

/**
 * Ends every session of one person: their refresh tokens (except one to
 * keep, for "everywhere else"), every access token already out, and their
 * unlock on every shared till - the till asks for their PIN again, and gets
 * a token of the new epoch. Returns how many sessions ended.
 */
export function endSessions(db: Database.Database, userId: string, keepRefreshTokenId: string | null = null): number {
  return db.transaction((): number => {
    const ended = db.prepare('DELETE FROM refresh_tokens WHERE userId = ? AND id IS NOT ?').run(userId, keepRefreshTokenId).changes;
    endAccessTokens(db, userId);
    return ended;
  })();
}

/** Ends every session of everyone in the account: all of them sign in again, and every shared till locks. */
export function endAccountSessions(db: Database.Database, accountId: string): number {
  return db.transaction((): number => {
    const ended = db.prepare('DELETE FROM refresh_tokens WHERE userId IN (SELECT id FROM users WHERE accountId = ?)').run(accountId).changes;
    db.prepare('UPDATE users SET sessionEpoch = sessionEpoch + 1 WHERE accountId = ?').run(accountId);
    db.prepare('UPDATE device_users SET unlockedUntil = 0 WHERE accountId = ?').run(accountId);
    return ended;
  })();
}
