import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import { DeviceNotificationsSchema, isTimeZone, type DeviceSummary } from '@zollify/shared';
import type { JwtClaims } from '../auth';
import type { Push } from '../push';
import { audit } from '../audit-log';

/**
 * The account's known devices - backs pickers like "which Carbon terminal
 * to target" for the remote payment trigger, and the list under Device
 * settings. Scoped to the caller's own account; any logged-in member can
 * list these (unlike /api/admin/*, which is owner-only across every account).
 *
 * A device's id lives in the app's own storage, so a reinstall or a cleared
 * browser comes back as a new one and the old row lingers. Removing a row
 * also signs the device out: its refresh tokens go, and the access tokens
 * it still holds are refused from now on (see checkClaims). Signing in
 * again from it is allowed - that simply makes it a device on the account
 * again, with a fresh sign-in.
 */
/** How long a test push waits, matching the app's countdown. */
export const TEST_PUSH_DELAY_MS = 10_000;

export function registerDeviceRoutes(app: FastifyInstance, db: Database.Database, push?: Push): void {
  app.get('/api/devices', { preHandler: app.authenticate }, async (req): Promise<DeviceSummary[]> => {
    const claims = req.user as JwtClaims;
    return (db
      .prepare(
        `SELECT d.id, d.name, d.flavor, d.device, d.userId, u.email AS userEmail, d.lastSeenAt, d.createdAt, d.notifyKinds,
                (SELECT COUNT(*) FROM refresh_tokens r WHERE r.deviceId = d.id AND r.expiresAt > ? AND r.rotatedAt IS NULL
                   AND r.userId IN (SELECT id FROM users WHERE accountId = d.accountId)) AS sessions
         FROM devices d LEFT JOIN users u ON u.id = d.userId
         WHERE d.accountId = ? ORDER BY d.lastSeenAt DESC`,
      )
      .all(Date.now(), claims.accountId) as (Omit<DeviceSummary, 'notifyKinds'> & { notifyKinds: string | null })[])
      .map((d) => ({ ...d, notifyKinds: d.notifyKinds ? (JSON.parse(d.notifyKinds) as string[]) : [] }));
  });

  /** What this device wants told on its own screen; the server raises the reminders (yesterday's sales, a month closing) only for accounts where some device asked. */
  app.put('/api/devices/me/notifications', { preHandler: app.authenticate }, async (req, reply) => {
    const claims = req.user as JwtClaims;
    if (!claims.dev) return reply.code(400).send({ error: 'This sign-in named no device.' });
    const parsed = DeviceNotificationsSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'Check the categories.' });
    if (!isTimeZone(parsed.data.timeZone)) return reply.code(400).send({ error: 'Unknown time zone.' });
    const kinds = [...new Set(parsed.data.kinds)];
    const info = db.prepare('UPDATE devices SET notifyKinds = ?, timeZone = ? WHERE accountId = ? AND id = ?').run(kinds.length ? JSON.stringify(kinds) : null, parsed.data.timeZone, claims.accountId, claims.dev);
    if (!info.changes) return reply.code(404).send({ error: 'Device not found' });
    return { kinds };
  });

  /** This device's push token (the Android app's, from Firebase), or null to stop pushes to it. */
  app.put('/api/devices/me/push', { preHandler: app.authenticate }, async (req, reply) => {
    const claims = req.user as JwtClaims;
    if (!claims.dev) return reply.code(400).send({ error: 'This sign-in named no device.' });
    const token = (req.body as { token?: unknown } | null)?.token;
    if (token !== null && (typeof token !== 'string' || !/^[\w:.-]{20,4096}$/.test(token))) return reply.code(400).send({ error: 'Not a push token.' });
    const info = db.prepare('UPDATE devices SET pushToken = ? WHERE accountId = ? AND id = ?').run(token, claims.accountId, claims.dev);
    if (!info.changes) return reply.code(404).send({ error: 'Device not found' });
    return { ok: true };
  });

  /**
   * A test push to this device only, in a few seconds: time to lock the screen or switch apps,
   * to see a push arrive while Android keeps the app frozen.
   */
  app.post('/api/devices/me/test-push', { preHandler: app.authenticate }, async (req, reply) => {
    const claims = req.user as JwtClaims;
    if (!push?.configured()) return reply.code(409).send({ error: 'no_push', message: 'Push is not set up on this server (Server admin → Push notifications).' });
    const row = db.prepare('SELECT id, pushToken AS token FROM devices WHERE accountId = ? AND id = ?').get(claims.accountId, claims.dev ?? '') as { id: string; token: string | null } | undefined;
    if (!row?.token) return reply.code(409).send({ error: 'no_token', message: 'This device has not registered for push.' });
    const device = { id: row.id, token: row.token };
    setTimeout(() => void push.sendTo(device, { title: 'Test notification', body: 'Push notifications reach this device.', kind: 'test', level: 'normal' }), TEST_PUSH_DELAY_MS).unref();
    return { ok: true, inMs: TEST_PUSH_DELAY_MS };
  });

  /** Remove a device from the account and sign it out. Admins may remove any; a member only one they signed in. */
  app.delete<{ Params: { id: string } }>('/api/devices/:id', { preHandler: app.authenticate }, async (req, reply) => {
    const claims = req.user as JwtClaims;
    const { id } = req.params;
    const row = db.prepare('SELECT userId FROM devices WHERE accountId = ? AND id = ?').get(claims.accountId, id) as { userId: string } | undefined;
    if (!row) return reply.code(404).send({ error: 'Device not found' });
    if (claims.role === 'member' && row.userId !== claims.sub) return reply.code(403).send({ error: 'Only an admin can remove a device someone else signed in.' });
    if (id === claims.dev) return reply.code(409).send({ error: 'This is the device you are on - sign out instead.' });
    const now = Date.now();
    const revoked = db.transaction(() => {
      // Remembered before they go: the device's next refresh then learns it was removed (see /api/auth/refresh).
      db.prepare(
        'INSERT OR IGNORE INTO revoked_refresh_tokens (tokenHash, accountId, revokedAt) SELECT tokenHash, ?, ? FROM refresh_tokens WHERE deviceId = ? AND userId IN (SELECT id FROM users WHERE accountId = ?)',
      ).run(claims.accountId, now, id, claims.accountId);
      const sessions = db
        .prepare('DELETE FROM refresh_tokens WHERE deviceId = ? AND userId IN (SELECT id FROM users WHERE accountId = ?)')
        .run(id, claims.accountId).changes;
      db.prepare('DELETE FROM trusted_devices WHERE deviceId = ? AND userId IN (SELECT id FROM users WHERE accountId = ?)').run(id, claims.accountId);
      db.prepare('DELETE FROM device_users WHERE accountId = ? AND deviceId = ?').run(claims.accountId, id);
      db.prepare('DELETE FROM devices WHERE accountId = ? AND id = ?').run(claims.accountId, id);
      db.prepare('INSERT INTO device_revocations (accountId, deviceId, revokedAt) VALUES (?, ?, ?) ON CONFLICT (accountId, deviceId) DO UPDATE SET revokedAt = excluded.revokedAt').run(claims.accountId, id, now);
      return sessions;
    })();
    audit(db, req, 'device.removed', { target: id });
    return { ok: true, sessionsRevoked: revoked };
  });
}
