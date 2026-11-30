import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import { audit, listAudit } from '../audit-log';
import type { JwtClaims } from '../auth';
import { tillRefusal } from '../team-rules';

/**
 * Reading the audit trail (audit-log.ts): admins (and the server owner), their own
 * account only, a page at a time. Under /api/team, so not from a shared till.
 */

const PAGE = 50;
const Query = z.object({
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(PAGE),
});

export function registerAuditRoutes(app: FastifyInstance, db: Database.Database): void {
  const auth = { preHandler: app.authenticate };

  app.get('/api/team/audit', auth, async (req, reply) => {
    const claims = req.user as JwtClaims;
    const till = tillRefusal(claims);
    if (till) return reply.code(till.code).send({ error: till.error });
    if (claims.role === 'member') return reply.code(403).send({ error: 'Admins only' });
    const query = Query.safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'Invalid request' });
    const entries = listAudit(db, claims.accountId, query.data);
    // A full page may have more behind it; the last id is where the next page starts.
    return { entries, nextBefore: entries.length === query.data.limit ? entries[entries.length - 1]!.id : null };
  });

  /**
   * A backup is built on the device and never passes through the server, so
   * the app says when one was saved. It records that an export happened and
   * by whom - not what was in it.
   */
  app.post('/api/audit/export', { ...auth, config: { rateLimit: { max: 20, timeWindow: '10 minutes' } } }, async (req) => {
    audit(db, req, 'data.exported', { detail: 'backup made on the device' });
    return { ok: true };
  });
}
