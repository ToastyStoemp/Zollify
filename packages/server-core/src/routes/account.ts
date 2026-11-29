import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { ProfileUpdateSchema, VatProfileSchema, cleanArtistUpdate, cleanProfileLinks, type AccountProfile } from '@zollify/shared';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { PassThrough } from 'node:stream';
import { ownPasswordOk, parseProfile, toAuthUser, type JwtClaims, type UserRow } from '../auth';
import { eraseRefusal } from '../team-rules';
import { audit } from '../audit-log';
import type { AccountData, ErasureMode } from '../account-data';
import type { AccountFiles } from '../account-files';
import { exportFileNameFor, writeAccountExport, type ExportSummary } from '../account-export';
import { retentionMessage, retentionVerdict } from '../account-retention';

/**
 * The account profile: who the booth is, and whether first-run setup has been
 * done. Held on the server rather than synced as ops because it is one record
 * per account with no offline write path worth building - the wizard runs on
 * a signed-in device, and every other device reads it at its next login.
 */
/** What the account routes need from the server around them. */
export interface AccountRouteDeps {
  /** Erases what a wipe erases, in one transaction, and returns how many ops went (account-erasure.ts). */
  wipeAccount: (accountId: string) => number;
  data: AccountData;
  files: AccountFiles[];
  dataDir: string;
  appVersion: string;
}

/** An export reads the whole account: a handful per window is plenty for a person, and too few to lean on the server with. */
const EXPORT_RATE_LIMIT = { max: Number(process.env.EXPORT_RATE_LIMIT_MAX || 6), timeWindow: '10 minutes' };

const erasureModeOf = (raw: unknown): ErasureMode => (raw === 'delete' ? 'delete' : 'wipe');

/** A wipe: the caller's own password, and `confirm` once the server said the records are in a download. */
const WipeBody = z.object({
  password: z.string().max(1024).optional(),
  confirm: z.boolean().optional(),
}).passthrough();

export function registerAccountRoutes(app: FastifyInstance, db: Database.Database, deps: AccountRouteDeps): void {
  /** Accounts with an export being written: a second one would only read the same rows twice. */
  const exporting = new Set<string>();

  const startExport = db.prepare('INSERT INTO account_exports (id, accountId, userId, createdAt) VALUES (?, ?, ?, ?)');
  const completeExport = db.prepare('UPDATE account_exports SET completedAt = ?, manifestSha256 = ?, summary = ?, books = ? WHERE id = ?');
  const markCompleted = (id: string, s: ExportSummary): void => {
    completeExport.run(Date.now(), s.manifestSha256, JSON.stringify({ files: s.files, bytes: s.bytes, rows: s.rows }), JSON.stringify(s.books), id);
  };

  /**
   * Everything the server holds for the account, as one zip (account-export.ts).
   * Admins (and the server owner), signed in as themselves - never from a shared till
   * (auth.ts TILL_DENIED). The export is recorded, and counts as made only
   * once the last byte was handed to the connection: that record is what
   * later lets the account's books be erased.
   */
  app.get('/api/account/export', { preHandler: app.authenticate, config: { rateLimit: EXPORT_RATE_LIMIT } }, async (req, reply) => {
    const claims = req.user as JwtClaims;
    if (claims.role === 'member') return reply.code(403).send({ error: 'forbidden', message: 'Only an admin can download the account data.' });
    const { accountId } = claims;
    if (exporting.has(accountId)) return reply.code(409).send({ error: 'busy', message: 'A download of this account is already being prepared. Wait for it to finish.' });
    exporting.add(accountId);

    const id = randomUUID();
    const at = new Date();
    startExport.run(id, accountId, claims.sub, at.getTime());
    const accountName = (db.prepare('SELECT name FROM accounts WHERE id = ?').get(accountId) as { name: string }).name;
    const out = new PassThrough();
    let summary: ExportSummary | null = null;
    let sent = false;
    const settle = (): void => {
      if (!summary || !sent) return;
      markCompleted(id, summary);
      // On the trail once it really went out: who took a complete copy of the account, and when - not what was in it.
      audit(db, req, 'data.exported', { target: id, detail: 'everything the server holds' });
    };
    // 'finish' is the response fully handed over; a connection that drops first never gets there.
    reply.raw.once('finish', () => {
      sent = true;
      settle();
    });
    writeAccountExport({ db, dataDir: deps.dataDir, data: deps.data, files: deps.files, accountId, appVersion: deps.appVersion, now: at }, out)
      .then((s) => {
        summary = s;
        settle();
        // Sizes only: nothing of the account's data belongs in a log.
        req.log.info({ exportId: id, files: s.files, bytes: s.bytes }, 'account export written');
      })
      .catch((err: unknown) => {
        req.log.warn({ exportId: id, reason: (err as Error).name }, 'account export failed');
        // Cuts the download short: a zip without its directory does not open, so it cannot pass for complete.
        out.destroy(err as Error);
      })
      .finally(() => exporting.delete(accountId));

    return reply
      .header('Content-Type', 'application/zip')
      .header('Content-Disposition', `attachment; filename="${exportFileNameFor(accountName, at)}"`)
      .header('Cache-Control', 'no-store')
      .send(out);
  });

  /**
   * Whether the account's data may be wiped (`?for=wipe`) or the account
   * deleted (`?for=delete`) right now, so the app can say what is missing
   * before the person has typed their password.
   */
  app.get('/api/account/retention', { preHandler: app.authenticate }, async (req, reply) => {
    const claims = req.user as JwtClaims;
    // Asked only by whoever may then go on to erase (team-rules.ts eraseRefusal).
    const refusal = eraseRefusal(db, claims);
    if (refusal) return reply.code(refusal.code).send({ error: 'forbidden', message: refusal.error });
    const verdict = await retentionVerdict(db, deps.data, claims.accountId, erasureModeOf((req.query as { for?: unknown }).for));
    return { ...verdict, message: retentionMessage(verdict) };
  });

  /**
   * Starts the booth over: every synced op, image and metric row for the
   * account is dropped, with what each module keeps for it, and the sync
   * epoch is bumped, so devices that still hold the old log throw it away on
   * their next pull. Users, devices and the profile stay - it is the data
   * that is reset, not the account. Table by table: account-data.ts.
   *
   * Bookkeeping records still inside their retention period go only when a
   * complete export holds them as they are now, and the caller says, with
   * `confirm`, that erasing them is meant (account-retention.ts). What the
   * client claims to have saved is not asked.
   *
   * Only the store's lead admin, or the server owner in their own account
   * (team-rules.ts eraseRefusal), signed in as themselves - never from a
   * shared till - and with their password typed again: whoever finds an
   * unlocked screen cannot start the booth over.
   */
  app.post('/api/account/wipe', { preHandler: app.authenticate }, async (req, reply) => {
    const claims = req.user as JwtClaims;
    const refusal = eraseRefusal(db, claims);
    if (refusal) return reply.code(refusal.code).send({ error: 'forbidden', message: refusal.error });
    const body = WipeBody.safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid', message: 'That request is not valid.' });
    if (!(await ownPasswordOk(db, claims.sub, body.data.password))) {
      return reply.code(401).send({ error: 'password', message: 'Password is incorrect.' });
    }
    const verdict = await retentionVerdict(db, deps.data, claims.accountId, 'wipe');
    const message = retentionMessage(verdict);
    if (!verdict.allowed) return reply.code(409).send({ error: 'retention', message, ...verdict });
    const confirmed = body.data.confirm === true;
    if (verdict.reason === 'exported' && !confirmed) {
      return reply.code(409).send({ error: 'retention', message: `${message} Confirm that you want them erased here.`, ...verdict, allowed: false, reason: 'confirm-needed' });
    }
    const removedOps = deps.wipeAccount(claims.accountId);
    audit(db, req, 'account.wipe');
    return { ok: true, removedOps };
  });

  app.get('/api/account/profile', { preHandler: app.authenticate }, async (req): Promise<AccountProfile> => {
    const claims = req.user as JwtClaims;
    const row = db.prepare('SELECT profile FROM accounts WHERE id = ?').get(claims.accountId) as
      | { profile: string | null }
      | undefined;
    return parseProfile(row?.profile);
  });

  app.put('/api/account/profile', { preHandler: app.authenticate }, async (req, reply) => {
    const claims = req.user as JwtClaims;
    if (claims.role === 'member') {
      return reply.code(403).send({ error: 'forbidden', message: 'Only an admin can change the business profile.' });
    }
    const parsed = ProfileUpdateSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid', message: 'That profile is not valid.' });
    const body = parsed.data;

    // Links and the enterprise number end up on pages and invoices, so they are checked here, in words a person can act on.
    let artistUpdate: typeof body.artist;
    let links: AccountProfile['links'];
    try {
      artistUpdate = body.artist && cleanArtistUpdate(body.artist);
    } catch (err) {
      return reply.code(400).send({ error: 'invalid', message: (err as Error).message });
    }

    if (body.name !== undefined && claims.role !== 'owner') {
      return reply.code(403).send({ error: 'forbidden', message: 'Only the owner can rename the account.' });
    }

    const row = db.prepare('SELECT profile FROM accounts WHERE id = ?').get(claims.accountId) as
      | { profile: string | null }
      | undefined;
    const current = parseProfile(row?.profile);
    try {
      if (body.links) {
        // Field by field, like the artist: naming one link leaves the others alone.
        links = cleanProfileLinks({ ...current.links, ...body.links });
      } else links = current.links;
    } catch (err) {
      return reply.code(400).send({ error: 'invalid', message: (err as Error).message });
    }
    const next: AccountProfile = {
      setupCompletedAt: body.setupCompleted ? (current.setupCompletedAt ?? Date.now()) : current.setupCompletedAt,
      artist: { ...current.artist, ...(artistUpdate ?? {}) },
      defaultCurrency: body.defaultCurrency ?? current.defaultCurrency,
      vat: VatProfileSchema.parse({ ...current.vat, ...(body.vat ?? {}) }),
      staffSeesTotals: body.staffSeesTotals ?? current.staffSeesTotals ?? false,
      ...(body.sells ?? current.sells ? { sells: body.sells ?? current.sells } : {}),
      ...(links ? { links } : {}),
      // Only its own call changes this (sandbox.ts), where the links are checked.
      ...(current.sandbox ? { sandbox: true } : {}),
    };

    db.transaction(() => {
      db.prepare('UPDATE accounts SET profile = ? WHERE id = ?').run(JSON.stringify(next), claims.accountId);
      if (body.name !== undefined) {
        db.prepare('UPDATE accounts SET name = ? WHERE id = ?').run(body.name, claims.accountId);
      }
    })();

    // Return the whole user so the client can refresh its snapshot in one step.
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(claims.sub) as UserRow;
    return { user: toAuthUser(db, user) };
  });
}
