import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { ProfileUpdateSchema, VatProfileSchema, cleanArtistUpdate, cleanProfileLinks, type AccountProfile } from '@zollify/shared';
import { parseProfile, toAuthUser, type JwtClaims, type UserRow } from '../auth';
import { audit } from '../audit-log';

/**
 * The account profile: who the booth is, and whether first-run setup has been
 * done. Held on the server rather than synced as ops because it is one record
 * per account with no offline write path worth building - the wizard runs on
 * a signed-in device, and every other device reads it at its next login.
 */
/**
 * How long sales are kept: five years from the end of the financial year is
 * the common EU floor (DK bogføringsloven, BE, NL); DE and CH want ten.
 * Counted from the calendar year of the sale, which is the strictest reading
 * for a financial year that follows the calendar.
 */
export const SALES_RETENTION_YEARS = 10;

/** Sales on the log made in a year whose retention has not yet run out. */
export function salesInRetention(db: Database.Database, accountId: string, now = new Date()): number {
  const cutoff = Date.UTC(now.getUTCFullYear() - SALES_RETENTION_YEARS, 0, 1);
  const row = db
    .prepare(`SELECT count(*) AS n FROM ops WHERE accountId = ? AND type = 'tx.create' AND json_extract(payload, '$.timestamp') >= ?`)
    .get(accountId, cutoff) as { n: number };
  return row.n;
}

export function registerAccountRoutes(
  app: FastifyInstance,
  db: Database.Database,
  /** Erases what a wipe erases, in one transaction, and returns how many ops went (account-erasure.ts). */
  wipeAccount: (accountId: string) => number,
): void {
  /**
   * Starts the booth over: every synced op, image and metric row for the
   * account is dropped, with what each module keeps for it, and the sync
   * epoch is bumped, so devices that still hold the old log throw it away on
   * their next pull. Users, devices and the profile stay - it is the data
   * that is reset, not the account. Table by table: account-data.ts.
   */
  app.post('/api/account/wipe', { preHandler: app.authenticate }, async (req, reply) => {
    const claims = req.user as JwtClaims;
    if (claims.role !== 'owner') {
      return reply.code(403).send({ error: 'forbidden', message: 'Only the owner can erase the account data.' });
    }
    // Sales are accounting records: kept for the retention period, whatever the
    // owner wants erased. The app only sends `archived` after a backup with the
    // sales in it was saved, so the records survive outside this server.
    const archived = (req.body as { archived?: unknown } | null)?.archived === true;
    const inPeriod = salesInRetention(db, claims.accountId);
    if (inPeriod && !archived) {
      return reply.code(409).send({
        error: 'retention',
        message: `${inPeriod} sale${inPeriod === 1 ? '' : 's'} must be kept for ${SALES_RETENTION_YEARS} years after the end of the year they were made. Save a backup that includes sales first.`,
        sales: inPeriod,
      });
    }
    const removedOps = wipeAccount(claims.accountId);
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
