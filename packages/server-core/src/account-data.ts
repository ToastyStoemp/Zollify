import type Database from 'better-sqlite3';

/**
 * The one record of what the server keeps per account and what becomes of it
 * when the account is deleted, or its data wiped.
 *
 * Every table is declared here (core) or by the module that owns it, with an
 * action for each of the two: `erase`, or `retain` with a written reason and
 * period. Deletion and wipe both run from these declarations, and a test
 * compares them with the live schema - so a new table that is not declared
 * fails the build instead of quietly outliving its account, and nothing with a
 * reason to stay is removed by a list someone forgot to read.
 *
 * Why erase is the default: for a booth's sales data Zollify is the processor
 * and the merchant is the controller, who takes the records along (the backup
 * export) and keeps them for as long as their own bookkeeping law says. Once
 * the service ends, the processor's copy goes (GDPR Art. 28(3)(g)). `retain`
 * is for what Zollify itself, or the account that lives on, must keep.
 */

/** Kept on purpose: say why, and for how long. Both are required reading for a reviewer. */
export interface Retain {
  retain: { reason: string; period: string };
}

export type DataAction = 'erase' | Retain;

/** `delete`: the account ends. `wipe`: its booth data starts over, the account stays. */
export type ErasureMode = 'delete' | 'wipe';

/**
 * Whether a table's rows go into the account export (account-export.ts).
 * There is no default: every table says `rows`, or why it is left out, or
 * which columns are - so a new table forces the decision, and a credential
 * never leaves the server because nobody thought about it.
 *
 * A `redact` entry is a column, or `column.key` for one key of the JSON
 * document a column holds.
 */
export type ExportRule = 'rows' | { omit: string } | { redact: string[]; reason: string };

/**
 * What a module writes into the export in place of rows it cannot hand over
 * as they are: a table whose rows are one encrypted blob of settings and
 * keys says `omit`, and gives a view that reads the blob and returns only
 * what is safe. Written as `data/<as>.json`.
 *
 * A view must build its answer from an allow-list: whatever it does not name
 * stays on the server. A view that throws (a blob that no longer decrypts)
 * never fails the export - the manifest says it could not be read.
 */
export interface ExportView {
  /** File name without extension, like a table name. */
  as: string;
  /** What the file holds, for the README and the manifest. */
  holds: string;
  /** The account's content, or null when it has none. */
  read(db: Database.Database, accountId: string): unknown;
}

/** A column whose value is a document of its own (an invoice's bytes, an e-invoice's XML): written to the export as a file. */
export interface FileColumn {
  column: string;
  /** A file name for this row's document, extension included. The export keeps it unique. */
  name(row: Record<string, unknown>): string;
}

/** A sheet under `books/` in the export: one row per record, for someone who reads the books without Zollify. */
export interface BooksCsv {
  file: string;
  header: string[];
  /**
   * The cells for one exported row (JSON columns already parsed), or null to
   * leave it out. `files` maps a FileColumn's column to its path in the zip.
   */
  row(row: Record<string, unknown>, files: Record<string, string>): unknown[] | null;
}

/**
 * Marks a table as bookkeeping records: what the merchant has to keep for
 * years under their national law. The retention guard (account-retention.ts)
 * will not erase these without a current export, and the export's README
 * lists them.
 */
export interface BooksRecords {
  /** Why these are bookkeeping records. */
  reason: string;
  /**
   * SQL for the moment (ms since 1970) a row belongs to, which decides whether
   * it is still inside the retention period. A row where it is NULL counts as
   * inside: unknown age is never a reason to erase.
   */
  recordedAt: string;
  /** SQL condition for which rows are records, where a table holds other things too (the op log). */
  only?: string;
  csv?: BooksCsv;
}

/** SQL for the start (ms) of a `YYYY-MM-DD` day held in a column or expression - what `recordedAt` wants for a dated record. */
export const dayToMs = (dayExpr: string): string => `CAST(strftime('%s', ${dayExpr}) AS INTEGER) * 1000`;

/**
 * What becomes of one person's rows when they are removed from an account
 * that goes on (routes/team.ts). `erase` deletes them; `update` rewrites them
 * (the SET clause, e.g. to unlink a creator); `retain` leaves them, with a
 * written reason and period like any other retention.
 */
export type UserAction = 'erase' | { update: string } | Retain;

/** A table's rows that point at one user: which ones, and what happens to them when the user is removed. */
export interface UserLink {
  /** SQL condition that picks the person's rows, with `@userId` and `@email`. Left out for `userId = @userId`. */
  where?: string;
  onRemove: UserAction;
}

export interface AccountTable {
  table: string;
  /**
   * SQL condition that picks the account's rows, with `@accountId` for the
   * account. Left out for the usual `accountId = @accountId`.
   */
  where?: string;
  /** What the rows are, in a few words. */
  holds: string;
  /** Whose personal data is in them: 'none', or who (merchant, staff, customers...). */
  personal: string;
  onDelete: DataAction;
  onWipe: DataAction;
  export: ExportRule;
  /** Exports only the rows this SQL condition picks, where a table mixes records with what must stay (a cache holding sessions). */
  exportWhere?: { sql: string; reason: string };
  /** A module-made, credential-free rendering of what the rows hold, exported beside (or instead of) them. */
  exportView?: ExportView;
  /** Columns written to the export as files instead of inside the row. */
  files?: FileColumn[];
  books?: BooksRecords;
  /**
   * Set on every table with a column that names a user. Removing a staff
   * member runs from these, and a test asks the live schema which tables
   * mention a removed person - one without a decision here fails it.
   */
  user?: UserLink;
}

/** What a declaration may say beyond the essentials. */
export type TableExtras = Pick<AccountTable, 'files' | 'books' | 'exportWhere' | 'exportView'>;

/** A table that belongs to the server as a whole: no row of it is any one account's. */
export interface ServerTable {
  table: string;
  holds: string;
  /** Why no account's deletion has anything to remove from it. */
  reason: string;
}

const BY_ACCOUNT = 'accountId = @accountId';
const BY_USER = 'userId IN (SELECT id FROM users WHERE accountId = @accountId)';

/** A wipe resets the booth's data and nothing else (routes/account.ts): the account, its people and their devices go on. */
const STAYS_ON_WIPE: Retain = {
  retain: { reason: 'A wipe resets the booth data, not the account: its users, devices, sign-ins and settings stay', period: 'until the account is deleted' },
};

/** Declares a table that is erased both with the account and by a wipe - what most module tables are. */
export function erased(table: string, holds: string, personal: string, exportRule: ExportRule, extras: TableExtras = {}): AccountTable {
  return { table, holds, personal, onDelete: 'erase', onWipe: 'erase', export: exportRule, ...extras };
}

/** Why a credential is never exported - the reason most `redact` and `omit` rules give. */
export const CREDENTIAL = 'A credential: it opens the account or a connected service, and is of no use in an archive';
/** Leaves out the named columns as credentials. */
export const withoutCredentials = (...columns: string[]): ExportRule => ({ redact: columns, reason: CREDENTIAL });

/** Bookkeeping records kept under national law: the retention reason most `retain` rules on a wipe give. */
export function keptAsBooks(reason: string): Retain {
  return { retain: { reason, period: 'the bookkeeping retention period of the merchant\'s country (packages/shared retention.ts), or until the account is deleted' } };
}

/** Declares a table that is erased with the account but is not booth data, so a wipe leaves it. */
function accountOnly(table: string, holds: string, personal: string, exportRule: ExportRule, where?: string): AccountTable {
  return { table, holds, personal, onDelete: 'erase', onWipe: STAYS_ON_WIPE, export: exportRule, ...(where ? { where } : {}) };
}

/** The same table, with what happens to one person's rows when they are removed from the account. */
export function withUser(t: AccountTable, onRemove: UserAction, where?: string): AccountTable {
  return { ...t, user: { onRemove, ...(where ? { where } : {}) } };
}

/** Access a removed person held: it ends with them. */
const ENDS = 'erase' as const;

/** One-time secrets that live for minutes: of no use in an archive, and a way in while they last. */
const SHORT_LIVED_SECRET = { omit: 'One-time secrets in progress, hashed and minutes-lived: a credential, of no use in an archive' };

/**
 * Core's per-account tables, in the order they are erased: rows that point at
 * a user come before the users, and the account row goes last (below).
 */
export const CORE_ACCOUNT_TABLES: AccountTable[] = [
  // A sale names who rang it up (soldBy: user id and email) inside its payload. Those are the
  // merchant's bookkeeping records and stay exactly as written when the person leaves.
  withUser(
    erased('ops', 'The synced log: products, events, stock, sales, settings', 'merchant, staff; customers where a sale names one', 'rows', {
      books: {
        reason: 'Every sale and every sale taken back: the till\'s receipts, with their numbers, amounts and VAT',
        only: "type IN ('tx.create', 'tx.revert')",
        recordedAt: "COALESCE(json_extract(payload, '$.timestamp'), json_extract(payload, '$.revertedAt'), ts)",
      },
    }),
    { retain: { reason: "Sales are the merchant's bookkeeping records and keep who rang them up", period: 'as long as the account keeps its sales (wipe or deletion)' } },
    'instr(payload, @userId) > 0 OR instr(payload, @email) > 0',
  ),
  erased('images', 'Index of full-size product images on disk (written by older versions)', 'none', 'rows'),
  // Erased customers taken out of recorded sales (redaction.ts): which module record, which sales, and who asked -
  // never the text that was taken out. They go with the sales they describe; a wipe erases those sales too.
  // The sales rewritten for a redaction go before the redaction they point at.
  erased('redaction_sales', 'Which recorded sales an erasure rewrote, and how many lines', 'none', 'rows'),
  withUser(
    erased('redactions', 'Which module records (an erased loyalty member, a commission customer) were taken out of recorded sales, and when', 'staff (the user id of who asked)', 'rows'),
    { update: 'byUserId = NULL' },
    'byUserId = @userId',
  ),
  // Progress of a one-off clean-up over the account's stored sales (runLinkCleanup): a cursor, no record.
  erased('redaction_jobs', "How far a server clean-up over the account's recorded sales has got", 'none', { omit: 'Progress of a server maintenance job: a cursor into the op log, not a record of the booth' }),
  // A phone-only shop moved into the account (routes/sync-import.ts): progress and the lock, never the data,
  // which went into the op log like any device's. A wipe erases it with the sales it brought, and with it the lock.
  withUser(
    erased('sync_imports', 'Moves of a phone-only shop into the account: who started it, from which device, how far it got', 'staff (user id, device id)', 'rows'),
    { update: 'userId = NULL' },
  ),
  erased('event_files', 'Index of files attached to events (tickets, floor plans)', 'merchant', 'rows'),
  erased('metrics', 'Daily usage counters (logins, pushes, sales count)', 'none', 'rows'),
  accountOnly('logs', 'Index of diagnostic logs a device uploaded', 'staff (device names)', 'rows'),
  withUser(accountOnly('feedback', 'Bug reports and ideas sent from the app', 'staff (free text, user id)', 'rows'), {
    retain: { reason: 'A report already sent to the server owner; the id names nobody once the user is gone', period: 'until the account is deleted' },
  }),
  // A token the person made may have left with them: it is revoked, and no longer points at them.
  withUser(accountOnly('api_tokens', 'Hashed machine-access tokens', 'none', withoutCredentials('tokenHash')), { update: 'revokedAt = COALESCE(revokedAt, @now), createdBy = NULL' }, 'createdBy = @userId'),
  accountOnly('webhooks', 'Webhook targets and what they listen for', 'merchant (URLs)', withoutCredentials('doc.secret')),
  accountOnly('notifications', 'In-app notes under the bell', 'merchant, staff', 'rows'),
  accountOnly('reminders', 'The last day each reminder went out', 'none', 'rows'),
  accountOnly('problems', 'Failures reported to the owners and admins', 'merchant', 'rows'),
  // The audit trail (audit-log.ts). Deleting the account erases it: Zollify is the processor, and
  // nothing obliges it to keep a record of who signed in to an account that no longer exists.
  // A wipe keeps it - the wipe itself is one of its entries - and so does removing a person:
  // who did what has to outlive the person leaving, or it would only ever describe people still here.
  // It is exported as rows: it is the store's own record of who did what, and holds no secret.
  withUser(
    {
      table: 'audit_log',
      holds: 'Who did what to whom: sign-ins, people removed, roles, passwords, sessions, invites, tokens, 2FA, exports, erasures',
      personal: 'staff (user ids, truncated IP, device summary; the email of a removed person)',
      onDelete: 'erase',
      onWipe: { retain: { reason: 'A wipe resets booth data; the record of who did what, the wipe included, stays with the account', period: '18 months per entry, pruned daily' } },
      export: 'rows',
    },
    { retain: { reason: 'The trail must still say who did what after a person has left the account', period: '18 months per entry, pruned daily' } },
    "actorId = @userId OR target = @userId OR instr(COALESCE(detail, ''), @email) > 0",
  ),
  accountOnly('problem_settings', 'Whether problems are emailed as a digest', 'none', 'rows'),
  accountOnly('account_modules', 'Which modules the account switched on', 'none', 'rows'),
  withUser(accountOnly('account_exports', 'When a complete export was made, by whom, and a fingerprint of the books it held', 'staff (user id)', 'rows'), {
    retain: { reason: 'That the books were exported, and when, is what lets them be erased later; the id names nobody once the user is gone', period: 'until the account is deleted' },
  }),
  withUser(accountOnly('device_users', 'People added to a shared till, with their unlock state', 'staff', withoutCredentials('grantHash')), ENDS),
  accountOnly('device_revocations', 'When a removed device was signed out, so its old tokens are refused', 'none', 'rows'),
  // A removed device's refresh tokens, by hash, so its next refresh hears "removed" and wipes the device (routes/devices.ts).
  accountOnly('revoked_refresh_tokens', "Hashes of a removed device's sign-in tokens, kept a while so that device learns it was removed", 'none', {
    omit: 'Hashes of sign-in tokens that no longer work, kept only to tell a removed device so: a credential trace, not a record',
  }),
  // The device row carries their push token; a colleague signing in on the same device makes a new row.
  withUser(accountOnly('devices', 'Devices signed in to the account, with push token and time zone', 'staff', withoutCredentials('pushToken')), ENDS),
  withUser(accountOnly('refresh_tokens', 'Login sessions: device, IP address, rough location', 'staff', withoutCredentials('tokenHash'), BY_USER), ENDS),
  withUser(accountOnly('trusted_devices', 'Devices that may skip the 2FA code', 'staff', withoutCredentials('tokenHash'), BY_USER), ENDS),
  withUser(accountOnly('pin_misses', 'Wrong-PIN counter and lockout per user', 'staff', 'rows', BY_USER), ENDS),
  withUser(accountOnly('password_resets', 'Waiting password resets: a hashed one-time secret (minutes-lived)', 'staff', SHORT_LIVED_SECRET, BY_USER), ENDS),
  withUser(accountOnly('device_links', 'Waiting sign-ins by QR code (minutes-lived)', 'staff', { omit: 'Sign-ins in progress: one-time codes that live for minutes' }, BY_USER), ENDS),
  withUser(
    accountOnly('google_links', 'Waiting Google sign-ins (minutes-lived), by email', 'staff', { omit: 'Sign-ins in progress: one-time codes that live for minutes' }, 'email IN (SELECT email FROM users WHERE accountId = @accountId)'),
    ENDS,
    'email = @email',
  ),
  // An invite for a brand-new account has no accountId but still names the user who made or used it.
  // An invite a removed person made and nobody used yet would let someone in on their word; the one they used is spent.
  withUser(
    accountOnly(
      'invites',
      'Invite codes made for or by the account',
      'staff',
      // An unused code lets its holder join the account.
      withoutCredentials('code'),
      `${BY_ACCOUNT} OR createdBy IN (SELECT id FROM users WHERE accountId = @accountId) OR usedBy IN (SELECT id FROM users WHERE accountId = @accountId)`,
    ),
    ENDS,
    'createdBy = @userId OR usedBy = @userId',
  ),
];

/** The account itself: erased after everything that points at it, modules' tables included. */
export const ACCOUNT_ROOT_TABLES: AccountTable[] = [
  // Last of all when a person is removed: the login itself, with its password hash, 2FA secret, recovery codes, PIN, badge and Google link.
  withUser(accountOnly('users', 'Logins: email, password hash, 2FA secret, PIN, badge', 'staff', withoutCredentials('passwordHash', 'totpSecret', 'recoveryCodes', 'pinHash', 'badgeHash', 'badgeBox')), ENDS, 'id = @userId'),
  accountOnly('accounts', 'The account: name, business profile, VAT details', 'merchant', 'rows', 'id = @accountId'),
];

export const CORE_SERVER_TABLES: ServerTable[] = [
  { table: 'server_meta', holds: 'Whether the server was ever set up', reason: 'One flag for the whole server' },
  { table: 'server_settings', holds: 'Settings the server owner made in the admin panel, encrypted', reason: "The server's own configuration" },
  { table: 'file_removals', holds: 'Files a committed erasure still has to remove from disk', reason: 'A work queue, emptied as soon as the files are gone' },
];

/** Everything declared for a server: what core keeps and what each module said it keeps. */
export interface AccountData {
  /** Every per-account table, in erasure order. */
  tables: AccountTable[];
  serverTables: ServerTable[];
}

export function collectAccountData(modules: { id: string; accountData?: AccountTable[]; serverTables?: ServerTable[] }[]): AccountData {
  const data: AccountData = {
    tables: [...CORE_ACCOUNT_TABLES, ...modules.flatMap((m) => m.accountData ?? []), ...ACCOUNT_ROOT_TABLES],
    serverTables: [...CORE_SERVER_TABLES, ...modules.flatMap((m) => m.serverTables ?? [])],
  };
  checkAccountData(data);
  return data;
}

const isRetain = (action: DataAction): action is Retain => action !== 'erase';
const blank = (s: string | undefined): boolean => !s || !s.trim();

const isOmitted = (rule: ExportRule): rule is { omit: string } => typeof rule === 'object' && 'omit' in rule;

/** What is wrong with what a table says about the export, if anything. */
function exportProblem(t: AccountTable): string | null {
  const rule = t.export as ExportRule | undefined;
  if (rule === undefined) return 'does not say whether its rows are exported';
  if (rule !== 'rows' && blank(isOmitted(rule) ? rule.omit : rule.reason)) return 'is left out of the export, or redacted, without a written reason';
  if (rule !== 'rows' && !isOmitted(rule) && !rule.redact.length) return 'redacts no column';
  if (t.books && (blank(t.books.reason) || blank(t.books.recordedAt))) return 'is marked as bookkeeping records without a reason and a date';
  // The merchant must be able to take along whatever the law makes them keep.
  if (t.books && (isOmitted(rule) || t.exportWhere)) return 'holds bookkeeping records and so cannot be left out of the export, in whole or in part';
  if (t.exportView && (!/^[a-z][a-z0-9_]*$/.test(t.exportView.as) || blank(t.exportView.holds))) return 'has an export view without a plain file name and a word on what it holds';
  if (t.exportWhere && (blank(t.exportWhere.sql) || blank(t.exportWhere.reason))) return 'exports only some rows without a written reason';
  return null;
}

/** What is wrong with one table's declaration, if anything. */
function declarationProblem(t: AccountTable): string | null {
  if (!/^[a-z][a-z0-9_]*$/.test(t.table)) return 'is not a plain table name';
  if (blank(t.holds) || blank(t.personal)) return 'must say what it holds and whose personal data that is';
  const kept = t.user && typeof t.user.onRemove === 'object' && 'retain' in t.user.onRemove ? [t.user.onRemove] : [];
  for (const action of [t.onDelete, t.onWipe, ...kept]) {
    if (isRetain(action) && (blank(action.retain.reason) || blank(action.retain.period))) return 'is retained without a written reason and period';
  }
  return exportProblem(t);
}

/**
 * Refuses a declaration nobody could review: a table declared twice, or one
 * retained without saying why and for how long. Run at boot, so a mistake
 * stops the server before it can lose or keep the wrong thing.
 */
export function checkAccountData(data: AccountData): void {
  const seen = new Set<string>();
  for (const t of data.tables) {
    const problem = declarationProblem(t);
    if (problem) throw new Error(`Account data: ${t.table} ${problem}`);
  }
  for (const { table } of [...data.tables, ...data.serverTables]) {
    if (seen.has(table)) throw new Error(`Account data: ${table} is declared twice`);
    seen.add(table);
  }
  // A view's file sits beside the tables' files, so it shares their names.
  for (const t of data.tables) {
    if (!t.exportView) continue;
    if (seen.has(t.exportView.as)) throw new Error(`Account data: the export view ${t.exportView.as} of ${t.table} has the name of a table or of another view`);
    seen.add(t.exportView.as);
  }
}

export const actionFor = (t: { onDelete: DataAction; onWipe: DataAction }, mode: ErasureMode): DataAction => (mode === 'delete' ? t.onDelete : t.onWipe);
export const whereOf = (t: AccountTable): string => t.where ?? BY_ACCOUNT;
export const isExported = (t: AccountTable): boolean => !isOmitted(t.export);
/** The columns, and `column.key` paths, a table keeps out of the export. */
export const redactedOf = (t: AccountTable): string[] => (typeof t.export === 'object' && 'redact' in t.export ? t.export.redact : []);

export function tableExists(db: Database.Database, table: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
}

/** How many rows of a declared table belong to the account. */
export function accountRows(db: Database.Database, t: AccountTable, accountId: string): number {
  if (!tableExists(db, t.table)) return 0;
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${t.table} WHERE ${whereOf(t)}`).get({ accountId }) as { n: number }).n;
}

/**
 * Removes the account's rows from every table whose action for this mode is
 * `erase`, in declared order. Call it inside a transaction. A table that does
 * not exist is skipped: a module whose migration failed must not be what
 * stops someone's data from being erased.
 */
export function eraseAccountRows(db: Database.Database, tables: AccountTable[], accountId: string, mode: ErasureMode): void {
  for (const t of tables) {
    if (actionFor(t, mode) !== 'erase' || !tableExists(db, t.table)) continue;
    db.prepare(`DELETE FROM ${t.table} WHERE ${whereOf(t)}`).run({ accountId });
  }
}

/** Who is being removed: the id rows point at, and the email a few tables use instead. */
export interface RemovedUser {
  userId: string;
  email: string;
}

const userWhereOf = (link: UserLink): string => link.where ?? 'userId = @userId';
const isUpdate = (action: UserAction): action is { update: string } => typeof action === 'object' && 'update' in action;

/** The declared tables that point at users, in erasure order (the users row last). */
export const userLinkedTables = (tables: AccountTable[]): (AccountTable & { user: UserLink })[] =>
  tables.filter((t): t is AccountTable & { user: UserLink } => !!t.user);

/** Only the parameters a statement names may be bound. */
function namedParams(sql: string, all: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(all).filter(([name]) => sql.includes(`@${name}`)));
}

/**
 * Removes one person from an account that goes on: every declared table that
 * points at a user is erased, rewritten or left, as it says. Call it inside a
 * transaction. The users row is declared too, so the login goes with it.
 */
export function removeUserRows(db: Database.Database, tables: AccountTable[], who: RemovedUser, now = Date.now()): void {
  for (const t of userLinkedTables(tables)) {
    if (!tableExists(db, t.table)) continue;
    const action = t.user.onRemove;
    if (action !== 'erase' && !isUpdate(action)) continue;
    const sql = action === 'erase' ? `DELETE FROM ${t.table} WHERE ${userWhereOf(t.user)}` : `UPDATE ${t.table} SET ${action.update} WHERE ${userWhereOf(t.user)}`;
    db.prepare(sql).run(namedParams(sql, { userId: who.userId, email: who.email, now }));
  }
}
