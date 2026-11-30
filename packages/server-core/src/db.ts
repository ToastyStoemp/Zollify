import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { REDACTION_MIGRATION } from './redaction';

/**
 * SQLite via better-sqlite3 - synchronous, transactional, zero infra.
 * All data lives under DATA_DIR (a Docker volume in production):
 *   DATA_DIR/zollify.db       the database
 *   DATA_DIR/images/<acct>/   full-size product images
 *   DATA_DIR/event-files/<acct>/   files attached to events
 *   DATA_DIR/logs/<logId>.log      diagnostic logs devices uploaded
 * What becomes of each when an account is deleted: account-data.ts and account-files.ts.
 */

const MIGRATIONS: string[] = [
  // v1 - initial schema
  `
  CREATE TABLE accounts (
    id        TEXT PRIMARY KEY,
    name      TEXT NOT NULL,
    createdAt INTEGER NOT NULL
  );
  CREATE TABLE users (
    id           TEXT PRIMARY KEY,
    accountId    TEXT NOT NULL REFERENCES accounts(id),
    email        TEXT NOT NULL UNIQUE,
    passwordHash TEXT NOT NULL,
    role         TEXT NOT NULL CHECK (role IN ('owner','admin','member')),
    createdAt    INTEGER NOT NULL,
    lastLoginAt  INTEGER
  );
  CREATE TABLE devices (
    id         TEXT PRIMARY KEY,
    accountId  TEXT NOT NULL REFERENCES accounts(id),
    userId     TEXT NOT NULL REFERENCES users(id),
    name       TEXT,
    lastSeenAt INTEGER NOT NULL,
    createdAt  INTEGER NOT NULL
  );
  CREATE TABLE refresh_tokens (
    id        TEXT PRIMARY KEY,
    userId    TEXT NOT NULL REFERENCES users(id),
    tokenHash TEXT NOT NULL UNIQUE,
    expiresAt INTEGER NOT NULL,
    createdAt INTEGER NOT NULL
  );
  CREATE TABLE invites (
    code      TEXT PRIMARY KEY,
    accountId TEXT REFERENCES accounts(id),  -- NULL = invite creates a brand-new account
    role      TEXT NOT NULL DEFAULT 'member',
    createdBy TEXT NOT NULL REFERENCES users(id),
    createdAt INTEGER NOT NULL,
    expiresAt INTEGER NOT NULL,
    usedBy    TEXT REFERENCES users(id)
  );
  CREATE TABLE ops (
    accountId  TEXT NOT NULL REFERENCES accounts(id),
    seq        INTEGER NOT NULL,
    opId       TEXT NOT NULL UNIQUE,
    deviceId   TEXT NOT NULL,
    ts         INTEGER NOT NULL,
    type       TEXT NOT NULL,
    payload    TEXT NOT NULL,
    receivedAt INTEGER NOT NULL,
    PRIMARY KEY (accountId, seq)
  );
  CREATE TABLE images (
    id        TEXT NOT NULL,
    accountId TEXT NOT NULL REFERENCES accounts(id),
    mime      TEXT NOT NULL,
    size      INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL,
    PRIMARY KEY (id, accountId)
  );
  CREATE TABLE metrics (
    accountId   TEXT NOT NULL REFERENCES accounts(id),
    day         TEXT NOT NULL,
    logins      INTEGER NOT NULL DEFAULT 0,
    syncPushes  INTEGER NOT NULL DEFAULT 0,
    opsReceived INTEGER NOT NULL DEFAULT 0,
    txCount     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (accountId, day)
  );
  `,
  // v2 - client-uploaded diagnostic logs (see routes/logs.ts)
  `
  CREATE TABLE logs (
    id         TEXT PRIMARY KEY,
    accountId  TEXT NOT NULL REFERENCES accounts(id),
    deviceId   TEXT NOT NULL,
    deviceName TEXT,
    flavor     TEXT,
    appVersion TEXT,
    reason     TEXT,
    size       INTEGER NOT NULL,
    createdAt  INTEGER NOT NULL
  );
  `,
  // v3 - track each device's app flavor, so e.g. a register can list the
  // account's Carbon terminals for the remote-payment-trigger picker.
  `ALTER TABLE devices ADD COLUMN flavor TEXT;`,
  // v4 - scoped, revocable API tokens for machine access (e.g. the ZollTax
  // accounting bridge) - read-only, so no account password lives in a config.
  `
  CREATE TABLE api_tokens (
    id         TEXT PRIMARY KEY,
    accountId  TEXT NOT NULL REFERENCES accounts(id),
    name       TEXT,
    tokenHash  TEXT NOT NULL UNIQUE,
    scopes     TEXT NOT NULL DEFAULT 'data:read',
    createdBy  TEXT REFERENCES users(id),
    createdAt  INTEGER NOT NULL,
    lastUsedAt INTEGER,
    revokedAt  INTEGER
  );
  CREATE INDEX idx_api_tokens_account ON api_tokens(accountId);
  `,
  // v5 - 2FA (TOTP + recovery codes), richer session metadata on refresh tokens
  // (a refresh token IS a login session → device/IP/geo for the admin overview),
  // and trusted devices so a 2FA'd device can skip the code on later logins.
  `
  ALTER TABLE users ADD COLUMN totpSecret TEXT;                    -- encrypted at rest
  ALTER TABLE users ADD COLUMN totpEnabled INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN recoveryCodes TEXT;                 -- JSON array of sha256 hashes
  ALTER TABLE refresh_tokens ADD COLUMN deviceId TEXT;
  ALTER TABLE refresh_tokens ADD COLUMN deviceName TEXT;
  ALTER TABLE refresh_tokens ADD COLUMN flavor TEXT;
  ALTER TABLE refresh_tokens ADD COLUMN ip TEXT;
  ALTER TABLE refresh_tokens ADD COLUMN device TEXT;
  ALTER TABLE refresh_tokens ADD COLUMN geo TEXT;
  ALTER TABLE refresh_tokens ADD COLUMN lastUsedAt INTEGER;
  CREATE TABLE trusted_devices (
    id        TEXT PRIMARY KEY,
    userId    TEXT NOT NULL REFERENCES users(id),
    deviceId  TEXT NOT NULL,
    tokenHash TEXT NOT NULL UNIQUE,
    expiresAt INTEGER NOT NULL,
    createdAt INTEGER NOT NULL
  );
  CREATE INDEX idx_trusted_user ON trusted_devices(userId, deviceId);
  `,
  // v6 - per-user event restriction. A JSON array of event ids: when set, a member
  // ("helper") only syncs and may only write data for those events, and the catalog
  // is read-only to them (except stock for their events). NULL = full access.
  `
  ALTER TABLE users ADD COLUMN allowedEventIds TEXT;
  ALTER TABLE invites ADD COLUMN allowedEventIds TEXT;
  `,
  // v7 - account log epoch. Bumped by an in-place op-log rewrite (e.g. baking
  // product merges into stored tx payloads); the pull API returns it so clients
  // detect the rewrite and re-pull from scratch. See scripts/rewrite-merges.mjs.
  `ALTER TABLE accounts ADD COLUMN syncEpoch INTEGER NOT NULL DEFAULT 0;`,
  // v8 - account profile (JSON AccountProfile): artist details and whether
  // first-run setup has been completed. Server-side so every device agrees.
  `ALTER TABLE accounts ADD COLUMN profile TEXT;`,
  // v9 - refresh tokens are rotated (soft-deleted with rotatedAt set) instead
  // of hard-deleted, for a short reuse grace window - see routes/auth.ts's
  // refresh handler. Android can kill and restart the WebView process mid-
  // request; a straggler request from the just-killed process would otherwise
  // present an already-rotated token and get rejected outright, logging the
  // device out for no reason a user could see or predict.
  `ALTER TABLE refresh_tokens ADD COLUMN rotatedAt INTEGER;`,
  // v10 - sign in by QR: a signed-out device shows a rotating code, a
  // signed-in device approves it. See device-link.ts.
  `
  CREATE TABLE device_links (
    id            TEXT PRIMARY KEY,
    pollHash      TEXT NOT NULL UNIQUE,
    codeHash      TEXT UNIQUE,
    prevCodeHash  TEXT UNIQUE,
    codeIssuedAt  INTEGER NOT NULL,
    status        TEXT NOT NULL CHECK (status IN ('pending','approved','denied','consumed')),
    userId        TEXT REFERENCES users(id) ON DELETE CASCADE,
    deviceId      TEXT,
    deviceName    TEXT,
    flavor        TEXT,
    ip            TEXT,
    device        TEXT,
    geo           TEXT,
    createdAt     INTEGER NOT NULL,
    expiresAt     INTEGER NOT NULL
  );
  CREATE INDEX idx_device_links_expires ON device_links(expiresAt);
  `,
  // v11 - in-app notifications: a short note for an account, raised by the
  // server (e.g. a store scheduling an artist's setup). See notifications.ts.
  `
  CREATE TABLE notifications (
    id        TEXT PRIMARY KEY,
    accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    moduleId  TEXT,
    minRole   TEXT NOT NULL DEFAULT 'member' CHECK (minRole IN ('owner','admin','member')),
    title     TEXT NOT NULL,
    body      TEXT NOT NULL DEFAULT '',
    link      TEXT,
    createdAt INTEGER NOT NULL,
    readAt    INTEGER
  );
  CREATE INDEX idx_notifications_account ON notifications(accountId, createdAt);
  `,
  // v12 - shared tills: a personal PIN per user, and the people added to a
  // device who unlock it with their PIN. See device-users.ts.
  `
  ALTER TABLE users ADD COLUMN pinHash TEXT;
  CREATE TABLE device_users (
    accountId     TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    deviceId      TEXT NOT NULL,
    userId        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    grantHash     TEXT NOT NULL,
    failures      INTEGER NOT NULL DEFAULT 0,
    lockedUntil   INTEGER NOT NULL DEFAULT 0,
    unlockedUntil INTEGER NOT NULL DEFAULT 0,
    lastUnlockAt  INTEGER,
    createdAt     INTEGER NOT NULL,
    PRIMARY KEY (deviceId, userId)
  );
  CREATE INDEX idx_device_users_account ON device_users(accountId);
  `,
  // v13 - staff badges: a barcode per user that unlocks a shared till they
  // were added to. Looked up by hash; kept encrypted so it can be reprinted.
  `
  ALTER TABLE users ADD COLUMN badgeHash TEXT;
  ALTER TABLE users ADD COLUMN badgeBox TEXT;
  ALTER TABLE users ADD COLUMN badgeIssuedAt INTEGER;
  CREATE UNIQUE INDEX idx_users_badge ON users(badgeHash) WHERE badgeHash IS NOT NULL;
  `,
  // v14 - files attached to events (tickets, plans). Bytes live on disk under
  // DATA_DIR/event-files/<acct>/<id>; this table is the index and the quota.
  `
  CREATE TABLE event_files (
    id        TEXT NOT NULL,
    accountId TEXT NOT NULL REFERENCES accounts(id),
    eventId   TEXT NOT NULL,
    name      TEXT NOT NULL,
    mime      TEXT NOT NULL,
    size      INTEGER NOT NULL,
    createdAt INTEGER NOT NULL,
    PRIMARY KEY (id, accountId)
  );
  CREATE INDEX idx_event_files_event ON event_files(accountId, eventId);
  `,
  // v15 - notification levels (a setup to answer outranks an item shared),
  // and a group key so a burst of the same news is one note, not twenty.
  `
  ALTER TABLE notifications ADD COLUMN level TEXT NOT NULL DEFAULT 'normal';
  ALTER TABLE notifications ADD COLUMN groupKey TEXT;
  `,
  // v16 - the op log is read by type ("every event.upsert for this account")
  // and by payload id ("the tx with this id"); until now both scanned the
  // whole account's log. The expression index must be spelled exactly like
  // the queries (json_extract(payload, '$.id')) for SQLite to use it.
  `
  CREATE INDEX idx_ops_account_type ON ops(accountId, type, seq);
  CREATE INDEX idx_ops_payload_id ON ops(accountId, type, json_extract(payload, '$.id'));
  `,
  // v17 - devices get a description parsed from the user agent ("Zollify app
  // on Android (SM-A536B)") so a list of unnamed ones can be told apart, and
  // a removed device's not-yet-expired access tokens are refused: a token
  // issued before the device's revokedAt is dead, one from a later sign-in
  // is fine, so the row can stay.
  `
  ALTER TABLE devices ADD COLUMN device TEXT;
  CREATE TABLE device_revocations (
    accountId TEXT NOT NULL REFERENCES accounts(id),
    deviceId  TEXT NOT NULL,
    revokedAt INTEGER NOT NULL,
    PRIMARY KEY (accountId, deviceId)
  );
  `,
  // v18 - sign in with Google: the Google account id on a user, and the
  // waiting sign-ins (the app polls them, as it does device_links) - see
  // google-auth.ts.
  `
  ALTER TABLE users ADD COLUMN googleSub TEXT;
  CREATE UNIQUE INDEX idx_users_google ON users(googleSub);
  CREATE TABLE google_links (
    id         TEXT PRIMARY KEY,
    pollHash   TEXT NOT NULL UNIQUE,
    stateHash  TEXT NOT NULL UNIQUE,
    status     TEXT NOT NULL CHECK (status IN ('pending','verified','failed','consumed')),
    googleSub  TEXT,
    email      TEXT,
    failure    TEXT,
    deviceId   TEXT,
    deviceName TEXT,
    flavor     TEXT,
    ip         TEXT,
    device     TEXT,
    geo        TEXT,
    createdAt  INTEGER NOT NULL,
    expiresAt  INTEGER NOT NULL
  );
  CREATE INDEX idx_google_links_expires ON google_links(expiresAt);
  `,
  // v19 - feedback from the app: bug reports and ideas (see routes/feedback.ts)
  `
  CREATE TABLE feedback (
    id         TEXT PRIMARY KEY,
    accountId  TEXT NOT NULL REFERENCES accounts(id),
    userId     TEXT NOT NULL,
    kind       TEXT NOT NULL CHECK (kind IN ('bug','idea')),
    message    TEXT NOT NULL,
    page       TEXT,
    appVersion TEXT,
    createdAt  INTEGER NOT NULL
  );
  CREATE INDEX idx_feedback_created ON feedback(createdAt);
  `,
  // v20 - server settings the owner sets from Settings → Server admin instead
  // of the .env file; values encrypted (see server-settings.ts)
  `
  CREATE TABLE server_settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updatedAt  INTEGER NOT NULL
  );
  `,
  // v21 - notifications carry their category, a device says which categories
  // it wants on its own screen (and in which time zone its day ends), and the
  // reminders raised for those (yesterday's sales, a month closing) remember
  // the last day they went out, so each goes once.
  `
  ALTER TABLE notifications ADD COLUMN kind TEXT;
  ALTER TABLE devices ADD COLUMN notifyKinds TEXT;
  ALTER TABLE devices ADD COLUMN timeZone TEXT;
  CREATE TABLE reminders (
    accountId TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    key       TEXT NOT NULL,
    lastDay   TEXT NOT NULL,
    PRIMARY KEY (accountId, key)
  );
  `,
  // v22 - the Android app's push token (Firebase Cloud Messaging), so notes reach it while
  // Android keeps it frozen in the background (see push.ts)
  `
  ALTER TABLE devices ADD COLUMN pushToken TEXT;
  `,
  // v23 - files an erasure still has to remove from disk: queued inside the
  // transaction that erases the rows, removed once it has committed, so a crash
  // in between is finished at the next start (see account-files.ts).
  `
  CREATE TABLE file_removals (
    path     TEXT PRIMARY KEY,
    queuedAt INTEGER NOT NULL
  );
  `,
  // v24 - every complete export of an account's data: who made it and when, and a
  // fingerprint of the bookkeeping records it held. Deleting an account or wiping
  // its data checks this instead of believing the client (see account-retention.ts).
  // completedAt stays NULL until the whole zip went out.
  `
  CREATE TABLE account_exports (
    id             TEXT PRIMARY KEY,
    accountId      TEXT NOT NULL REFERENCES accounts(id),
    userId         TEXT NOT NULL,
    createdAt      INTEGER NOT NULL,
    completedAt    INTEGER,
    manifestSha256 TEXT,
    summary        TEXT,
    books          TEXT
  );
  CREATE INDEX idx_account_exports ON account_exports(accountId, completedAt);
  `,
  // v25 - signing out everywhere and password resets. A user's session epoch
  // is carried by every token; moving it on ends the tokens already out
  // (sessions.ts). password_resets holds the one-time secrets of "forgot
  // password", hashed, single-use and minutes-lived (password-reset.ts).
  `
  ALTER TABLE users ADD COLUMN sessionEpoch INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN passwordChangedAt INTEGER;
  CREATE TABLE password_resets (
    id        TEXT PRIMARY KEY,
    userId    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    tokenHash TEXT NOT NULL UNIQUE,
    kind      TEXT NOT NULL CHECK (kind IN ('email','code')),
    createdAt INTEGER NOT NULL,
    expiresAt INTEGER NOT NULL
  );
  CREATE INDEX idx_password_resets_user ON password_resets(userId, kind, createdAt);
  `,
  // v26 - the audit trail: who did what to whom (audit-log.ts). Append-only:
  // the trigger refuses any UPDATE; rows go only by retention or with the account.
  `
  CREATE TABLE audit_log (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    accountId TEXT NOT NULL,
    actorId   TEXT,
    action    TEXT NOT NULL,
    target    TEXT,
    detail    TEXT,
    at        INTEGER NOT NULL,
    ip        TEXT,
    device    TEXT
  );
  CREATE INDEX idx_audit_log_account ON audit_log(accountId, id);
  CREATE INDEX idx_audit_log_at ON audit_log(at);
  CREATE TRIGGER audit_log_append_only BEFORE UPDATE ON audit_log
  BEGIN
    SELECT RAISE(ABORT, 'audit_log is append-only');
  END;
  `,
  // v27 - signing in another device needs a clear yes. A waiting Google sign-in
  // is tied to the browser that goes to Google (browserHash, a cookie) and,
  // when that browser is not the device being signed in, to the confirmation
  // it shows (confirmHash). A QR approval is tied to the lookup that showed
  // which device is asking (confirmHash). See google-auth.ts, device-link.ts.
  `
  ALTER TABLE google_links ADD COLUMN browserHash TEXT;
  ALTER TABLE google_links ADD COLUMN confirmHash TEXT;
  ALTER TABLE device_links ADD COLUMN confirmHash TEXT;
  `,
  // v28 - erased customers taken out of recorded sales: which records, and which sales
  // were rewritten for them (see redaction.ts). Never the text that was taken out.
  REDACTION_MIGRATION,
  // v29 - the refresh tokens of a removed device are remembered (by hash), so
  // that device's next refresh hears "removed" rather than a plain "invalid":
  // a removed device wipes its credentials and data, one whose session just
  // ran out keeps them. Swept once past the longest refresh-token lifetime.
  `
  CREATE TABLE revoked_refresh_tokens (
    tokenHash TEXT PRIMARY KEY,
    accountId TEXT NOT NULL,
    revokedAt INTEGER NOT NULL
  );
  `,
  // v30 - a phone-only shop moving into an empty account (routes/sync-import.ts):
  // one move at a time per account, which locks it against other devices'
  // pushes until it is committed. Progress only - the data itself goes into ops.
  `
  CREATE TABLE sync_imports (
    id          TEXT PRIMARY KEY,
    accountId   TEXT NOT NULL REFERENCES accounts(id),
    userId      TEXT,
    deviceId    TEXT NOT NULL,
    status      TEXT NOT NULL CHECK (status IN ('committed','importing')), -- a finished move first: what a made-up row (account-audit.ts) takes, never a lock
    opsReceived INTEGER NOT NULL DEFAULT 0,
    chunks      INTEGER NOT NULL DEFAULT 0,
    startedAt   INTEGER NOT NULL,
    updatedAt   INTEGER NOT NULL,
    committedAt INTEGER
  );
  CREATE UNIQUE INDEX idx_sync_imports_one ON sync_imports(accountId) WHERE status = 'importing';
  `,
];

export function openDb(dataDir: string): Database.Database {
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(dataDir, 'images'), { recursive: true });
  mkdirSync(join(dataDir, 'logs'), { recursive: true });
  mkdirSync(join(dataDir, 'event-files'), { recursive: true });
  const db = new Database(join(dataDir, 'zollify.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  // Deleted rows are overwritten at once instead of lingering in the file's free pages (and in copies
  // of it) until it is next compacted: an erased customer or account is gone from the file too.
  db.pragma('secure_delete = ON');

  const applied = db.pragma('user_version', { simple: true }) as number;
  for (let v = applied; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
  return db;
}

const METRIC_FIELDS = ['logins', 'syncPushes', 'opsReceived', 'txCount'] as const;
export type MetricField = (typeof METRIC_FIELDS)[number];

export function bumpMetric(db: Database.Database, accountId: string, field: MetricField, delta = 1): void {
  if (!METRIC_FIELDS.includes(field)) return;
  const day = new Date().toISOString().slice(0, 10);
  db.prepare(
    `INSERT INTO metrics (accountId, day, ${field}) VALUES (?, ?, ?)
     ON CONFLICT (accountId, day) DO UPDATE SET ${field} = ${field} + excluded.${field}`,
  ).run(accountId, day, delta);
}

/**
 * Upsert device presence - called both from a sync push (routes/sync.ts) and
 * a fresh WS connection (ws.ts), since a device that mostly just listens
 * (e.g. a Carbon sitting in customer-display mode) may rarely push its own
 * ops otherwise, leaving its lastSeenAt stale for the device picker.
 */
export function touchDevice(
  db: Database.Database,
  id: string,
  accountId: string,
  userId: string,
  name: string | null,
  flavor: string | null,
  now: number,
  device: string | null = null,
): void {
  db.prepare(
    `INSERT INTO devices (id, accountId, userId, name, flavor, device, lastSeenAt, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       lastSeenAt = excluded.lastSeenAt,
       userId = excluded.userId,
       name = COALESCE(excluded.name, name),
       flavor = COALESCE(excluded.flavor, flavor),
       device = COALESCE(excluded.device, device)
     WHERE devices.accountId = excluded.accountId`,
  ).run(id, accountId, userId, name, flavor, device, now, now);
}
