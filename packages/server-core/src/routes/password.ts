import type { FastifyInstance, FastifyRequest } from 'fastify';
import type Database from 'better-sqlite3';
import argon2 from 'argon2';
import { z } from 'zod';
import { audit } from '../audit-log';
import { checkSecondFactor, reissueAccessToken, sha256, type JwtClaims, type UserRow } from '../auth';
import { verifyChallenge } from '../captcha';
import { publicOrigin } from '../google-auth';
import type { Mailer } from '../mailer';
import {
  EMAIL_RESET_TTL_MS,
  NewPassword,
  RESETS_PER_ADDRESS_PER_HOUR,
  applyReset,
  claimReset,
  hashPassword,
  issueReset,
  recentResets,
} from '../password-reset';
import { makeSecretBox } from '../secretbox';
import { tillRefusal } from '../team-rules';
import { endSessions } from '../sessions';
import type { Rooms } from '../ws';

/**
 * Passwords: changing your own, and setting a new one after forgetting it.
 *
 * - Changing takes the current password (and the 2FA code where it is on),
 *   and signs every other device out; the one that made the change stays.
 * - Forgetting: "send me a link" answers the same whether or not the address
 *   is a login here, so nobody can ask which addresses are. The link carries
 *   its secret after the `#`, which browsers never send and no log sees; the
 *   app posts it in a body. Setting the password that way signs every device
 *   out, signs nobody in, and leaves 2FA exactly as it was.
 * - Servers without outgoing email: an owner or admin issues a one-time code
 *   for a colleague (routes/team.ts), spent here together with their email.
 *
 * Nothing here is logged: not a password, a link, a code, or whether an
 * address exists.
 */

export interface PasswordDeps {
  jwtSecret: string;
  mail: Mailer;
  rooms: Rooms;
}

const ChangeBody = z.object({
  currentPassword: z.string().min(1).max(500),
  newPassword: NewPassword,
  code: z.string().max(40).optional(),
  /** This device's own session, kept signed in: the cookie on the web (refresh-cookie.ts), sent by the Android app. */
  refreshToken: z.string().max(200).optional(),
});
const ForgotBody = z.object({
  email: z.string().trim().email().max(254),
  captchaToken: z.string().max(2000).optional(),
  captchaSolution: z.union([z.string().max(40), z.number()]).optional(),
});
/** Either the `token` of a mailed link, or a `code` an admin issued together with the `email` it was issued for. */
const ResetBody = z.object({
  token: z.string().min(20).max(200).optional(),
  email: z.string().trim().email().max(254).optional(),
  code: z.string().min(10).max(80).optional(),
  password: NewPassword,
});

const HOUR = 3600_000;
const NOT_VALID = 'That link or code is not valid any more - ask for a new one.';

export function registerPasswordRoutes(app: FastifyInstance, db: Database.Database, deps: PasswordDeps): void {
  const box = makeSecretBox(deps.jwtSecret);
  // Per client IP (the limiter's key). The per-address limit is counted in the database, below.
  const limit = (max: number, timeWindow: string) => ({ config: { rateLimit: { max, timeWindow } } });
  const CHANGE_LIMIT = limit(Number(process.env.AUTH_RATE_LIMIT_MAX || 20), '1 minute');
  const FORGOT_LIMIT = limit(Number(process.env.PASSWORD_FORGOT_RATE_LIMIT_MAX || 5), '10 minutes');
  const RESET_LIMIT = limit(Number(process.env.PASSWORD_RESET_RATE_LIMIT_MAX || 10), '10 minutes');
  const captchaRequired = (): boolean => process.env.REQUIRE_CAPTCHA !== '0';

  const userByEmail = (email: string): UserRow | undefined => db.prepare('SELECT * FROM users WHERE email = ?').get(email.toLowerCase()) as UserRow | undefined;

  /** Tells the person their password changed - the mail that gives a takeover away. Never awaited: mail must not slow or fail the change. */
  const tellChanged = (user: Pick<UserRow, 'email' | 'accountId'>): void => {
    void deps.mail.send({
      to: user.email,
      accountId: user.accountId,
      subject: 'Your Zollify password was changed',
      text: 'The password of your Zollify login was just changed, and every other device was signed out.\n\nIf that was you, there is nothing to do.\nIf it was not, use "Forgot password?" on the sign-in screen now to set a new one, and tell the owner of your account.',
    });
  };

  const sendResetLink = (req: FastifyRequest, user: UserRow): void => {
    const { secret } = issueReset(db, user.id, 'email');
    // After the # (the app's routes all are): never sent to a server, so in no access log, proxy log or Referer.
    const link = `${publicOrigin(req)}/#/reset-password?token=${secret}`;
    void deps.mail.send({
      to: user.email,
      accountId: user.accountId,
      subject: 'Set a new Zollify password',
      text: `Someone asked to set a new password for this Zollify login. Open this link within ${EMAIL_RESET_TTL_MS / 60_000} minutes to choose one:\n\n${link}\n\nThe link works once. If you did not ask for it, ignore this mail: your password stays as it is.`,
    });
  };

  /** Whether "send me a link" can work on this server - the sign-in screen offers the code form otherwise. */
  app.get('/api/auth/password/options', async () => ({ emailReset: deps.mail.enabled }));

  app.post('/api/auth/password', { preHandler: app.authenticate, ...CHANGE_LIMIT }, async (req, reply) => {
    const claims = req.user as JwtClaims;
    const till = tillRefusal(claims);
    if (till) return reply.code(till.code).send({ error: till.error });
    const body = ChangeBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues[0]?.message ?? 'Invalid request' });
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(claims.sub) as UserRow;
    // 403, not 401: a client reads 401 as an expired token and retries.
    if (!(await argon2.verify(user.passwordHash, body.data.currentPassword).catch(() => false))) return reply.code(403).send({ error: 'Your current password is not right.' });
    if (user.totpEnabled) {
      const second = checkSecondFactor(db, box, user, body.data.code);
      if (second === 'missing' || second === 'invalid') return reply.code(403).send({ error: 'Authenticator code required.', needs2fa: true });
    }
    const passwordHash = await hashPassword(body.data.newPassword);
    const kept = body.data.refreshToken
      ? (db.prepare('SELECT id FROM refresh_tokens WHERE tokenHash = ? AND userId = ?').get(sha256(body.data.refreshToken), user.id) as { id: string } | undefined)
      : undefined;
    const ended = db.transaction((): number => {
      db.prepare('UPDATE users SET passwordHash = ?, passwordChangedAt = ? WHERE id = ?').run(passwordHash, Date.now(), user.id);
      db.prepare('DELETE FROM password_resets WHERE userId = ?').run(user.id);
      return endSessions(db, user.id, kept?.id ?? null);
    })();
    deps.rooms.recheck(user.accountId);
    tellChanged(user);
    audit(db, req, 'password.changed', { target: user.id });
    // The token this request came with belongs to the sessions just ended; this one carries on.
    return { ok: true, sessionsEnded: ended, accessToken: reissueAccessToken(app, claims) };
  });

  app.post('/api/auth/password/forgot', FORGOT_LIMIT, async (req, reply) => {
    const body = ForgotBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'Enter your email address.' });
    if (captchaRequired()) {
      const cap = verifyChallenge(body.data.captchaToken ?? '', body.data.captchaSolution ?? '');
      if (!cap.ok) return reply.code(400).send({ error: cap.error });
    }
    const user = userByEmail(body.data.email);
    // The same answer whatever happens below: an unknown address, one that asked too often, a server without email.
    if (user && deps.mail.enabled && recentResets(db, user.id, 'email', Date.now() - HOUR) < RESETS_PER_ADDRESS_PER_HOUR) {
      sendResetLink(req, user);
      audit(db, req, 'password.reset_requested', { accountId: user.accountId, actorId: null, target: user.id });
    }
    return { ok: true };
  });

  app.post('/api/auth/password/reset', RESET_LIMIT, async (req, reply) => {
    const body = ResetBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: body.error.issues.find((i) => i.path[0] === 'password')?.message ?? NOT_VALID });
    const { token, email, code, password } = body.data;
    if (!token && !(email && code)) return reply.code(400).send({ error: NOT_VALID });
    // Hashed before the secret is spent, so a slow hash never sits between claiming it and using it.
    const passwordHash = await hashPassword(password);
    const userId = token ? claimReset(db, token, 'email') : claimReset(db, code!, 'code');
    const user = userId ? (db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow | undefined) : undefined;
    // A code only counts together with the email of the person it was issued for.
    if (!user || (!token && email!.toLowerCase() !== user.email)) return reply.code(400).send({ error: NOT_VALID });
    applyReset(db, user.id, passwordHash);
    deps.rooms.recheck(user.accountId);
    tellChanged(user);
    audit(db, req, 'password.reset_done', { accountId: user.accountId, actorId: null, target: user.id, detail: token ? 'mailed link' : 'code from an admin' });
    return { ok: true };
  });
}
