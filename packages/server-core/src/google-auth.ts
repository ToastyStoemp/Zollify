import { randomBytes, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { bumpMetric } from './db';
import { deviceTrusted, issueDeviceTrust, issueTokens, sha256, touchDevice, type UserRow } from './auth';
import { lookupGeo, parseDevice } from './session-info';
import { audit } from './audit-log';

/**
 * Sign in with Google. Google refuses OAuth inside an embedded WebView, so
 * the Android app cannot show Google's page itself: the sign-in happens in
 * the device's own browser and the result comes back the way sign-in by QR
 * does (see device-link.ts) - the waiting app polls with a secret only it
 * holds. The web does the same dance with a redirect instead of a poll loop,
 * so there is one flow, not two.
 *
 *   begin   the app registers a waiting sign-in and gets the start address
 *   start   (opened in a browser) sends the person to Google
 *   callback Google sends them back with a code; the server swaps it for the
 *            ID token and remembers who they are on the waiting row
 *   poll    the app asks what became of it: pending, needs an invite code
 *            (unknown person - the invite still decides who may join), needs
 *            the authenticator code (the account has 2FA), or approved with
 *            tokens - once, like the QR flow
 *
 * The ID token comes straight from Google over TLS in a server-to-server
 * exchange, which is the one case where Google's own guidance says its
 * signature need not be checked; the claims (issuer, audience, expiry,
 * verified email) are. A person who signs up this way has no password: the
 * users row carries an unusable hash, so the password form cannot reach it.
 *
 * Needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET from a web OAuth client in
 * Google Cloud, with PUBLIC_ORIGIN/api/auth/google/callback as its redirect
 * URI. Without them the buttons stay hidden (GET /api/auth/providers).
 */

export const GOOGLE_PASSWORD = '!google'; // never a valid argon2 hash: argon2.verify rejects it

/** Whole sign-in, Google's own pages and the confirmation included - as short as sign-in by QR. */
const LINK_TTL_MS = 5 * 60_000;
/**
 * Ties a waiting sign-in to one browser. Set where the browser half begins,
 * checked when Google sends the person back and when they confirm, so a
 * Google answer or a confirmation from any other browser counts for nothing.
 * Lax, not Strict: it has to survive the redirect back from Google.
 */
const BROWSER_COOKIE = 'zfy_g';
const COOKIE_PATH = '/api/auth/google';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

const BeginBody = z.object({
  deviceId: z.string().max(128).optional(),
  deviceName: z.string().max(128).optional(),
  flavor: z.string().max(32).optional(),
});
const ConfirmBody = z.object({ id: z.string().uuid(), c: z.string().min(32).max(128), answer: z.enum(['yes', 'no']) });
const PollBody = z.object({
  id: z.string().uuid(),
  pollSecret: z.string().min(32).max(128),
  inviteCode: z.string().max(64).optional(),
  accountName: z.string().max(120).optional(),
  code: z.string().max(32).optional(),
  trustToken: z.string().max(200).optional(),
  rememberDevice: z.boolean().optional(),
});

interface LinkRow {
  id: string;
  pollHash: string;
  stateHash: string;
  status: 'pending' | 'verified' | 'failed' | 'consumed';
  browserHash: string | null;
  confirmHash: string | null;
  googleSub: string | null;
  email: string | null;
  failure: string | null;
  deviceId: string | null;
  deviceName: string | null;
  flavor: string | null;
  ip: string | null;
  device: string | null;
  geo: string | null;
  createdAt: number;
  expiresAt: number;
}

export interface GoogleAuthDeps {
  signUp(req: FastifyRequest, input: { email: string; passwordHash: string; inviteCode?: string; accountName?: string; googleSub?: string }): { ok: true; user: UserRow } | { ok: false; code: number; error: string };
  has2fa(user: UserRow): boolean;
  secondFactor(user: UserRow, code: string | undefined): 'ok' | 'recovery' | 'missing' | 'invalid';
  rateLimit: { config: { rateLimit: { max: number; timeWindow: string } } };
}

export const googleConfigured = (): boolean => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);

/** PUBLIC_ORIGIN when set; else what Fastify derives, which honours forwarded headers only from a trusted proxy. */
export function publicOrigin(req: FastifyRequest): string {
  if (process.env.PUBLIC_ORIGIN) return process.env.PUBLIC_ORIGIN.trim().replace(/\/+$/, '');
  return `${req.protocol}://${req.host}`;
}

interface IdClaims {
  iss?: string;
  aud?: string;
  sub?: string;
  email?: string;
  email_verified?: boolean;
  exp?: number;
}

/** The claims of an ID token Google just handed us, or why they are no good. */
export function readIdToken(idToken: string, clientId: string, now = Date.now()): { ok: true; sub: string; email: string } | { ok: false; error: string } {
  const parts = idToken.split('.');
  if (parts.length !== 3) return { ok: false, error: 'Google returned something that is not an ID token.' };
  let claims: IdClaims;
  try {
    claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as IdClaims;
  } catch {
    return { ok: false, error: 'Google returned an unreadable ID token.' };
  }
  if (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com') return { ok: false, error: 'The ID token is not from Google.' };
  if (claims.aud !== clientId) return { ok: false, error: 'The ID token was issued for a different app.' };
  if (!claims.exp || claims.exp * 1000 < now) return { ok: false, error: 'The ID token has expired.' };
  if (!claims.sub || !claims.email) return { ok: false, error: 'Google did not say who signed in.' };
  if (claims.email_verified !== true) return { ok: false, error: 'This Google account has no verified email address.' };
  return { ok: true, sub: claims.sub, email: claims.email.toLowerCase() };
}

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const PAGE_STYLE =
  'body{font-family:system-ui,sans-serif;background:#0f1419;color:#e6edf3;display:grid;place-items:center;min-height:100vh;margin:0;padding:1rem}main{max-width:24rem;text-align:center}h1{font-size:1.25rem}p{color:#9aa4b2}' +
  'dl{text-align:left;background:#161d26;border:1px solid #2a3442;border-radius:.6rem;padding:.75rem 1rem;margin:1rem 0}dt{color:#9aa4b2;font-size:.8rem}dd{margin:0 0 .5rem;font-weight:600;word-break:break-word}' +
  '.warn{color:#f0b429;font-weight:600}form{display:grid;gap:.6rem}button{font:inherit;padding:.8rem 1rem;border-radius:.6rem;border:1px solid #2a3442;background:#161d26;color:#e6edf3;cursor:pointer}button.yes{background:#2f6feb;border-color:#2f6feb;color:#fff}';

/** Whether the device being signed in is the browser itself (the web app), not an app waiting behind a browser. */
const isWebFlavor = (flavor: string | null | undefined): boolean => !flavor || flavor === 'web';

/**
 * The step that stops "open this link" from signing a stranger's device in.
 * Whoever went through Google sees which device is waiting - what it is,
 * where it asked from, when - and that it is ANOTHER device, and must say
 * yes. Nothing is approved by arriving here.
 */
function confirmPage(row: LinkRow, email: string, confirmSecret: string, now: number): string {
  const minutes = Math.max(0, Math.round((now - row.createdAt) / 60_000));
  const where = [row.geo, row.ip].filter(Boolean).join(' - ') || 'unknown';
  const fields: [string, string][] = [
    ['Device asking', [row.deviceName, row.device].filter(Boolean).join(' - ') || 'unknown device'],
    ['Asked from', where],
    ['Asked', minutes < 1 ? 'less than a minute ago' : `${minutes} minute${minutes === 1 ? '' : 's'} ago`],
    ['Would be signed in as', email],
  ];
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Zollify - sign in another device?</title>
<style>${PAGE_STYLE}</style></head>
<body><main><h1>Sign in another device?</h1>
<p class="warn">You are about to sign in ANOTHER device to your Zollify account - not this browser.</p>
<dl>${fields.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
<p>Say yes only if that is the device in your hand and you started this yourself in the Zollify app. If someone sent you a link, say no: they would get into your account.</p>
<form method="post" action="${COOKIE_PATH}/confirm"><input type="hidden" name="id" value="${esc(row.id)}"><input type="hidden" name="c" value="${esc(confirmSecret)}">
<button class="yes" name="answer" value="yes">Yes, sign that device in</button><button name="answer" value="no">No, this was not me</button></form></main></body></html>`;
}

/** What the browser shows once Google has sent the person back - the app, not this page, finishes the sign-in. */
function donePage(ok: boolean, message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Zollify</title>
<style>${PAGE_STYLE}</style></head>
<body><main><h1>${ok ? 'Signed in with Google' : 'Could not sign in with Google'}</h1><p>${esc(message)}</p></main></body></html>`;
}

export function registerGoogleAuthRoutes(app: FastifyInstance, db: Database.Database, deps: GoogleAuthDeps): void {
  const POLL_LIMIT = { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } };
  const sweep = (): void => {
    db.prepare('DELETE FROM google_links WHERE expiresAt < ?').run(Date.now());
  };
  const notConfigured = (reply: FastifyReply) => reply.code(404).send({ error: 'Sign in with Google is not set up on this server.' });
  const expired = (reply: FastifyReply) => reply.code(410).type('text/html').send(donePage(false, 'This sign-in has expired. Go back to Zollify and try again.'));
  const otherBrowser = (reply: FastifyReply) =>
    reply.code(410).type('text/html').send(donePage(false, 'This sign-in was started in another browser or on another device. If someone sent you this link, do not continue. Otherwise go back to Zollify and start again there.'));

  /** Ties the waiting sign-in to this browser: a secret only it holds, as a cookie. */
  const bindBrowser = (req: FastifyRequest, reply: FastifyReply, id: string): void => {
    const secret = randomBytes(32).toString('base64url');
    db.prepare('UPDATE google_links SET browserHash = ? WHERE id = ?').run(sha256(secret), id);
    void reply.setCookie(BROWSER_COOKIE, secret, { httpOnly: true, secure: req.protocol === 'https', sameSite: 'lax', path: COOKIE_PATH, maxAge: LINK_TTL_MS / 1000 });
  };
  const sameBrowser = (req: FastifyRequest, row: Pick<LinkRow, 'browserHash'>): boolean => {
    const cookie = req.cookies?.[BROWSER_COOKIE];
    return !!cookie && !!row.browserHash && sha256(cookie) === row.browserHash;
  };

  /** Which sign-in methods the login screen may offer, besides a password. */
  app.get('/api/auth/providers', async () => ({ google: googleConfigured() }));

  app.post('/api/auth/google/begin', deps.rateLimit, async (req, reply) => {
    if (!googleConfigured()) return notConfigured(reply);
    const parsed = BeginBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid request' });
    sweep();
    const id = randomUUID();
    const pollSecret = randomBytes(32).toString('base64url');
    const startSecret = randomBytes(24).toString('base64url');
    const now = Date.now();
    db.prepare(
      `INSERT INTO google_links (id, pollHash, stateHash, status, deviceId, deviceName, flavor, ip, device, geo, createdAt, expiresAt)
       VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, sha256(pollSecret), sha256(startSecret), parsed.data.deviceId || null, parsed.data.deviceName || null, parsed.data.flavor || null, req.ip, parseDevice(req.headers['user-agent']), await lookupGeo(req.ip), now, now + LINK_TTL_MS);
    // The web app is itself the browser that goes to Google: tied to it from the first request,
    // so its start address is useless in anyone else's browser. An app cannot be (its browser
    // is another program), which is what the confirmation after Google is for.
    if (isWebFlavor(parsed.data.flavor)) bindBrowser(req, reply, id);
    const url = `${publicOrigin(req)}/api/auth/google/start?id=${encodeURIComponent(id)}&s=${encodeURIComponent(startSecret)}`;
    return { id, pollSecret, url, expiresAt: now + LINK_TTL_MS };
  });

  /** Opened in a browser: off to Google. The start secret keeps a stranger from attaching their own Google account to a waiting app. */
  app.get<{ Querystring: { id?: string; s?: string } }>('/api/auth/google/start', async (req, reply) => {
    if (!googleConfigured()) return notConfigured(reply);
    const { id = '', s = '' } = req.query;
    const row = db.prepare("SELECT id, flavor, browserHash FROM google_links WHERE id = ? AND stateHash = ? AND status = 'pending' AND expiresAt > ?").get(id, sha256(s), Date.now()) as
      | Pick<LinkRow, 'id' | 'flavor' | 'browserHash'>
      | undefined;
    if (!row) return expired(reply);
    if (isWebFlavor(row.flavor)) {
      if (!sameBrowser(req, row)) return otherBrowser(reply);
    } else bindBrowser(req, reply, row.id);
    const params = new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID!,
      redirect_uri: `${publicOrigin(req)}/api/auth/google/callback`,
      response_type: 'code',
      scope: 'openid email',
      state: `${id}.${s}`,
      prompt: 'select_account',
    });
    return reply.redirect(`${AUTH_URL}?${params}`);
  });

  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>('/api/auth/google/callback', async (req, reply) => {
    if (!googleConfigured()) return notConfigured(reply);
    const [id = '', s = ''] = String(req.query.state ?? '').split('.');
    const row = db.prepare("SELECT * FROM google_links WHERE id = ? AND stateHash = ? AND status = 'pending' AND expiresAt > ?").get(id, sha256(s), Date.now()) as LinkRow | undefined;
    if (!row) return expired(reply);
    // The OAuth state only counts in the browser that was sent to Google with it, and only once.
    if (!sameBrowser(req, row) || row.confirmHash) return otherBrowser(reply);

    const fail = (message: string) => {
      db.prepare("UPDATE google_links SET status = 'failed', failure = ? WHERE id = ?").run(message, id);
      return finish(false, message);
    };
    const finish = (ok: boolean, message: string) => {
      // The web app finishes in the tab it started in; the Android app is waiting behind the browser.
      if (!row.flavor || row.flavor === 'web') return reply.redirect(`${publicOrigin(req)}/#/login?google=${encodeURIComponent(id)}`);
      return reply.type('text/html').send(donePage(ok, ok ? 'Go back to the Zollify app to finish.' : `${message} Go back to the Zollify app and try again.`));
    };

    if (req.query.error || !req.query.code) return fail(req.query.error === 'access_denied' ? 'Google sign-in was cancelled.' : 'Google did not complete the sign-in.');
    let idToken = '';
    try {
      const res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: req.query.code,
          client_id: process.env.GOOGLE_CLIENT_ID!,
          client_secret: process.env.GOOGLE_CLIENT_SECRET!,
          redirect_uri: `${publicOrigin(req)}/api/auth/google/callback`,
          grant_type: 'authorization_code',
        }),
      });
      const body = (await res.json()) as { id_token?: string; error_description?: string; error?: string };
      if (!res.ok || !body.id_token) {
        req.log.warn({ status: res.status, error: body.error }, 'google token exchange failed');
        return fail('Google did not accept the sign-in.');
      }
      idToken = body.id_token;
    } catch (err) {
      req.log.warn({ err }, 'google token exchange failed');
      return fail('Could not reach Google.');
    }
    const who = readIdToken(idToken, process.env.GOOGLE_CLIENT_ID!);
    if (!who.ok) return fail(who.error);
    if (isWebFlavor(row.flavor)) {
      // The browser being signed in is the one that just proved who it is: nothing to confirm.
      db.prepare("UPDATE google_links SET status = 'verified', googleSub = ?, email = ? WHERE id = ? AND status = 'pending'").run(who.sub, who.email, id);
      return finish(true, '');
    }
    // An app is waiting somewhere - maybe in this person's hand, maybe in a stranger's who sent
    // them the link. Google's answer is kept, and nothing is approved until they say yes below.
    const confirmSecret = randomBytes(32).toString('base64url');
    db.prepare("UPDATE google_links SET googleSub = ?, email = ?, confirmHash = ? WHERE id = ? AND status = 'pending'").run(who.sub, who.email, sha256(confirmSecret), id);
    return reply.type('text/html').header('cache-control', 'no-store').send(confirmPage(row, who.email, confirmSecret, Date.now()));
  });

  // The confirmation is a plain HTML form (the page runs no script), so this one route reads a
  // form body. In a scope of its own: no other route starts accepting forms because of it.
  void app.register(async (scope) => {
    scope.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(String(body)))));
    scope.post('/api/auth/google/confirm', deps.rateLimit, async (req, reply) => {
      if (!googleConfigured()) return notConfigured(reply);
      const parsed = ConfirmBody.safeParse(req.body);
      if (!parsed.success) return expired(reply);
      const { id, c, answer } = parsed.data;
      const row = db.prepare("SELECT * FROM google_links WHERE id = ? AND confirmHash = ? AND status = 'pending' AND expiresAt > ?").get(id, sha256(c), Date.now()) as LinkRow | undefined;
      if (!row || !row.googleSub) return expired(reply);
      if (!sameBrowser(req, row)) return otherBrowser(reply);
      void reply.clearCookie(BROWSER_COOKIE, { path: COOKIE_PATH });
      if (answer !== 'yes') {
        db.prepare("UPDATE google_links SET status = 'failed', failure = ?, confirmHash = NULL WHERE id = ? AND status = 'pending'").run('The sign-in was refused in the browser.', id);
        return reply.type('text/html').send(donePage(false, 'Nothing was signed in. You can close this page.'));
      }
      // Single use: the confirmation is spent with the yes.
      const done = db.prepare("UPDATE google_links SET status = 'verified', confirmHash = NULL WHERE id = ? AND status = 'pending' AND confirmHash = ?").run(id, sha256(c));
      if (done.changes !== 1) return expired(reply);
      return reply.type('text/html').send(donePage(true, 'Go back to the Zollify app to finish.'));
    });
  });

  app.post('/api/auth/google/poll', POLL_LIMIT, async (req, reply) => {
    const parsed = PollBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid request' });
    const p = parsed.data;
    const now = Date.now();
    const row = db.prepare('SELECT * FROM google_links WHERE id = ? AND pollHash = ?').get(p.id, sha256(p.pollSecret)) as LinkRow | undefined;
    if (!row || row.expiresAt <= now || row.status === 'consumed') return reply.code(410).send({ status: 'expired', error: 'This sign-in has expired. Try again.' });
    if (row.status === 'failed') {
      db.prepare('DELETE FROM google_links WHERE id = ?').run(row.id);
      return reply.code(403).send({ status: 'failed', error: row.failure ?? 'Google sign-in failed.' });
    }
    // Still pending while the person has been through Google but has not said yes to this device.
    if (row.status === 'pending') return { status: 'pending', expiresAt: row.expiresAt };

    // Verified: Google vouched for an email. Known by Google id, else by that
    // email (a person who had a password and now uses Google), else new.
    let user = db.prepare('SELECT * FROM users WHERE googleSub = ?').get(row.googleSub) as UserRow | undefined;
    if (!user) user = db.prepare('SELECT * FROM users WHERE email = ?').get(row.email) as UserRow | undefined;
    let deviceTrustToken: string | undefined;
    if (user) {
      if (deps.has2fa(user) && !deviceTrusted(db, user.id, row.deviceId ?? undefined, p.trustToken)) {
        const second = deps.secondFactor(user, p.code);
        if (second === 'missing') return { status: 'needs2fa', email: row.email };
        if (second === 'invalid') {
          audit(db, req, 'signin.failed', { accountId: user.accountId, actorId: user.id, detail: 'google, 2fa' });
          return reply.code(401).send({ status: 'needs2fa', email: row.email, error: 'Invalid authenticator code.' });
        }
      }
      if (deps.has2fa(user) && p.rememberDevice && row.deviceId) deviceTrustToken = issueDeviceTrust(db, user.id, row.deviceId);
    } else {
      if (!p.inviteCode?.trim()) return { status: 'needsInvite', email: row.email };
      const made = deps.signUp(req, { email: row.email!, passwordHash: GOOGLE_PASSWORD, inviteCode: p.inviteCode, accountName: p.accountName, googleSub: row.googleSub! });
      if (!made.ok) return reply.code(made.code).send({ status: 'needsInvite', email: row.email, error: made.error });
      user = made.user;
    }

    // Single use: only the poll that flips verified → consumed gets tokens.
    const claimed = db.prepare("UPDATE google_links SET status = 'consumed' WHERE id = ? AND status = 'verified'").run(row.id);
    if (claimed.changes !== 1) return reply.code(410).send({ status: 'expired', error: 'This sign-in has expired. Try again.' });
    db.prepare('DELETE FROM google_links WHERE id = ?').run(row.id);
    db.prepare('UPDATE users SET lastLoginAt = ?, googleSub = COALESCE(googleSub, ?) WHERE id = ?').run(now, row.googleSub, user.id);
    touchDevice(db, user.accountId, user.id, row.deviceId ?? undefined, row.deviceName ?? undefined, row.device ?? undefined, row.flavor);
    bumpMetric(db, user.accountId, 'logins');
    audit(db, req, 'signin.ok', { accountId: user.accountId, actorId: user.id, detail: 'google' });
    const tokens = await issueTokens(app, db, user, { deviceId: row.deviceId, deviceName: row.deviceName, flavor: row.flavor, ip: row.ip, device: row.device, geo: row.geo });
    return { status: 'approved', ...tokens, ...(deviceTrustToken ? { deviceTrustToken } : {}) };
  });
}
