import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MailMessage } from '../mailer';
import { generateSecret, generateToken } from '../totp';
import { makeSecretBox } from '../secretbox';
import { PASSWORD, openTeam, type Person, type Team } from './team-kit';

/**
 * Passwords: changing your own, and getting back in after forgetting it.
 * What must hold: a change takes the current password and signs every other
 * device out; a reset is single-use, short-lived, kept hashed, says nothing
 * about which addresses are logins, signs everyone out and never steps
 * around 2FA.
 */

const NEW_PASSWORD = 'a brand new passphrase';
const SECRET = 'test-secret-value-long-enough-for-signing';
let team: Team;
let sent: MailMessage[];

beforeEach(async () => {
  sent = [];
  team = await openTeam({ mailer: { enabled: true, send: async (m) => (sent.push(m), true) } });
});
afterEach(async () => {
  await team.close();
});

const native = { 'x-zollify-client': 'native' };
const post = (url: string, payload: object) => team.app.inject({ method: 'POST', url, payload });
const login = (email: string, password: string, extra: object = {}) => team.app.inject({ method: 'POST', url: '/api/auth/login', headers: native, payload: { email, password, ...extra } });
const resetRows = (): { tokenHash: string; kind: string }[] => team.app.zollify.db.prepare('SELECT tokenHash, kind FROM password_resets').all() as { tokenHash: string; kind: string }[];
const tokenIn = (mail: MailMessage): string => /#\/reset-password\?token=([\w-]+)/.exec(mail.text)![1]!;
const settle = () => new Promise((r) => setTimeout(r, 10));

/** Switches 2FA on for a person the way the server stores it, and returns a way to make codes. */
async function with2fa(p: Person): Promise<() => string> {
  const secret = generateSecret();
  team.app.zollify.db.prepare('UPDATE users SET totpSecret = ?, totpEnabled = 1 WHERE id = ?').run(makeSecretBox(SECRET).encrypt(secret), p.id);
  return () => generateToken(secret);
}

describe('changing your own password', () => {
  it('takes the current password, and the new one must pass the rule', async () => {
    const sam = await team.join('sam@team.test');
    expect((await team.call(sam, 'POST', '/api/auth/password', { currentPassword: 'not it', newPassword: NEW_PASSWORD })).statusCode).toBe(403);
    expect((await team.call(sam, 'POST', '/api/auth/password', { currentPassword: PASSWORD, newPassword: 'short' })).statusCode).toBe(400);
    expect((await login(sam.email, PASSWORD)).statusCode).toBe(200);

    const res = await team.call(sam, 'POST', '/api/auth/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(res.statusCode).toBe(200);
    expect((await login(sam.email, PASSWORD)).statusCode).toBe(401);
    expect((await login(sam.email, NEW_PASSWORD)).statusCode).toBe(200);
  });

  it('signs every other device out at once and keeps the one that made the change', async () => {
    await team.join('sam@team.test');
    const here = (await login('sam@team.test', PASSWORD, { deviceId: 'here' })).json() as { accessToken: string; refreshToken: string };
    const there = (await login('sam@team.test', PASSWORD, { deviceId: 'there' })).json() as { accessToken: string; refreshToken: string };

    const res = await team.app.inject({ method: 'POST', url: '/api/auth/password', headers: { ...native, authorization: `Bearer ${here.accessToken}` }, payload: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, refreshToken: here.refreshToken } });
    expect(res.statusCode).toBe(200);
    expect(res.json().sessionsEnded).toBe(2); // the other device, and the one the invite sign-up made

    // The other device: its access token, still inside its 15 minutes, and its refresh token.
    expect((await team.call(there.accessToken, 'GET', '/api/auth/me')).statusCode).toBe(401);
    expect((await team.app.inject({ method: 'POST', url: '/api/auth/refresh', headers: native, payload: { refreshToken: there.refreshToken } })).statusCode).toBe(401);
    // This device: the token it is handed works, and so does its refresh token.
    expect((await team.call(res.json().accessToken as string, 'GET', '/api/auth/me')).statusCode).toBe(200);
    expect((await team.app.inject({ method: 'POST', url: '/api/auth/refresh', headers: native, payload: { refreshToken: here.refreshToken } })).statusCode).toBe(200);
  });

  it('asks for the authenticator code where 2FA is on', async () => {
    const sam = await team.join('sam@team.test');
    const code = await with2fa(sam);
    const without = await team.call(sam, 'POST', '/api/auth/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(without.statusCode).toBe(403);
    expect(without.json().needs2fa).toBe(true);
    expect((await team.call(sam, 'POST', '/api/auth/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, code: '000000' })).statusCode).toBe(403);
    expect((await team.call(sam, 'POST', '/api/auth/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD, code: code() })).statusCode).toBe(200);
  });

  it('is refused from a shared till, and tells the person by mail when it happens', async () => {
    const sam = await team.join('sam@team.test');
    const added = await team.call(team.owner, 'POST', '/api/device-users', { deviceId: 'owner-device', email: sam.email, password: PASSWORD, pin: '4821' });
    const unlocked = await team.call(team.owner, 'POST', '/api/auth/unlock', { deviceId: 'owner-device', userId: sam.id, pin: '4821', grant: added.json().grant });
    expect((await team.call(unlocked.json().accessToken as string, 'POST', '/api/auth/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD })).statusCode).toBe(403);

    await team.call(sam, 'POST', '/api/auth/password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    await settle();
    expect(sent.map((m) => [m.to, m.subject])).toEqual([['sam@team.test', 'Your Zollify password was changed']]);
    expect(JSON.stringify(sent)).not.toContain(NEW_PASSWORD);
  });
});

describe('forgot password, by email', () => {
  it('answers the same for a login and for an address nobody has, and mails only the login', async () => {
    await team.join('sam@team.test');
    const known = await post('/api/auth/password/forgot', { email: 'sam@team.test' });
    const unknown = await post('/api/auth/password/forgot', { email: 'nobody@team.test' });
    await settle();
    expect([known.statusCode, known.body]).toEqual([unknown.statusCode, unknown.body]);
    expect(known.json()).toEqual({ ok: true });
    expect(sent.map((m) => m.to)).toEqual(['sam@team.test']);
  });

  it('mails a link with the secret after the #, keeps only its hash, and the secret is 256 bits', async () => {
    await team.join('sam@team.test');
    await post('/api/auth/password/forgot', { email: 'SAM@team.test' });
    await settle();
    const token = tokenIn(sent[0]!);
    // Everything after the # stays in the browser: the secret is in no request line.
    const link = /https?:\/\/\S+/.exec(sent[0]!.text)![0];
    expect(new URL(link).hash).toContain(token);
    expect(new URL(link).pathname + new URL(link).search).toBe('/');
    expect(Buffer.from(token, 'base64url').length).toBe(32);
    const rows = resetRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tokenHash).not.toBe(token);
    expect(JSON.stringify(team.app.zollify.db.prepare('SELECT * FROM password_resets').all())).not.toContain(token);
  });

  it('sets the password once: the link is spent, every session ends, and the person is told', async () => {
    const sam = await team.join('sam@team.test');
    const session = (await login(sam.email, PASSWORD, { deviceId: 'phone' })).json() as { accessToken: string; refreshToken: string };
    await post('/api/auth/password/forgot', { email: sam.email });
    await settle();
    const token = tokenIn(sent[0]!);

    const res = await post('/api/auth/password/reset', { token, password: NEW_PASSWORD });
    expect(res.statusCode).toBe(200);
    // A reset signs nobody in.
    expect(res.json()).toEqual({ ok: true });
    expect((await team.call(session.accessToken, 'GET', '/api/auth/me')).statusCode).toBe(401);
    expect((await team.app.inject({ method: 'POST', url: '/api/auth/refresh', headers: native, payload: { refreshToken: session.refreshToken } })).statusCode).toBe(401);
    expect((await login(sam.email, PASSWORD)).statusCode).toBe(401);
    expect((await login(sam.email, NEW_PASSWORD)).statusCode).toBe(200);

    expect((await post('/api/auth/password/reset', { token, password: 'another passphrase' })).statusCode).toBe(400);
    expect((await login(sam.email, NEW_PASSWORD)).statusCode).toBe(200);
    await settle();
    expect(sent.at(-1)!.subject).toBe('Your Zollify password was changed');
  });

  it('refuses a link after 45 minutes, a made-up one, and a password that breaks the rule (without spending the link)', async () => {
    const sam = await team.join('sam@team.test');
    await post('/api/auth/password/forgot', { email: sam.email });
    await settle();
    const token = tokenIn(sent[0]!);
    expect((await post('/api/auth/password/reset', { token: 'x'.repeat(43), password: NEW_PASSWORD })).statusCode).toBe(400);
    expect((await post('/api/auth/password/reset', { token, password: 'short' })).statusCode).toBe(400);
    expect(resetRows()).toHaveLength(1);

    team.app.zollify.db.prepare('UPDATE password_resets SET expiresAt = ?').run(Date.now() - 1);
    expect((await post('/api/auth/password/reset', { token, password: NEW_PASSWORD })).statusCode).toBe(400);
    expect((await login(sam.email, PASSWORD)).statusCode).toBe(200);
  });

  it('expires in 45 minutes', async () => {
    const sam = await team.join('sam@team.test');
    const before = Date.now();
    await post('/api/auth/password/forgot', { email: sam.email });
    const { expiresAt } = team.app.zollify.db.prepare('SELECT expiresAt FROM password_resets').get() as { expiresAt: number };
    expect(expiresAt - before).toBeGreaterThanOrEqual(45 * 60_000 - 5);
    expect(expiresAt - before).toBeLessThanOrEqual(45 * 60_000 + 5000);
  });

  it('does not step around 2FA: the next sign-in still asks for the code, trusted device or not', async () => {
    const sam = await team.join('sam@team.test');
    const code = await with2fa(sam);
    const trusted = (await login(sam.email, PASSWORD, { deviceId: 'phone', code: code(), rememberDevice: true })).json() as { deviceTrustToken: string };
    expect((await login(sam.email, PASSWORD, { deviceId: 'phone', trustToken: trusted.deviceTrustToken })).statusCode).toBe(200);
    await post('/api/auth/password/forgot', { email: sam.email });
    await settle();

    expect((await post('/api/auth/password/reset', { token: tokenIn(sent[0]!), password: NEW_PASSWORD })).statusCode).toBe(200);

    const afterReset = await login(sam.email, NEW_PASSWORD, { deviceId: 'phone', trustToken: trusted.deviceTrustToken });
    expect(afterReset.statusCode).toBe(401);
    expect(afterReset.json().needs2fa).toBe(true);
    expect((await login(sam.email, NEW_PASSWORD, { deviceId: 'phone', code: code() })).statusCode).toBe(200);
  });

  it('sends one address at most three mails an hour, still answering the same', async () => {
    await team.join('sam@team.test');
    const answers = [];
    for (let i = 0; i < 4; i++) answers.push((await post('/api/auth/password/forgot', { email: 'sam@team.test' })).body);
    await settle();
    expect(new Set(answers).size).toBe(1);
    expect(sent).toHaveLength(3);
  });

  it('limits one IP to five requests in ten minutes', async () => {
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push((await post('/api/auth/password/forgot', { email: `anyone${i}@team.test` })).statusCode);
    expect(codes).toEqual([200, 200, 200, 200, 200, 429]);
  });

  it('asks for the proof-of-work the other public forms ask for', async () => {
    await team.join('sam@team.test');
    delete process.env.REQUIRE_CAPTCHA;
    const res = await post('/api/auth/password/forgot', { email: 'sam@team.test' });
    process.env.REQUIRE_CAPTCHA = '0';
    await settle();
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/CAPTCHA/);
    expect(sent).toEqual([]);
  });
});

describe('a server without outgoing email', () => {
  it('answers "forgot password" the same and sends nothing; the sign-in screen is told email reset is off', async () => {
    await team.close();
    team = await openTeam();
    await team.join('sam@team.test');
    expect((await team.app.inject({ method: 'GET', url: '/api/auth/password/options' })).json()).toEqual({ emailReset: false });
    expect((await post('/api/auth/password/forgot', { email: 'sam@team.test' })).json()).toEqual({ ok: true });
    expect(resetRows()).toEqual([]);
  });
});

describe('a reset code issued by an owner or admin', () => {
  const issue = (by: Person, target: Person) => team.call(by, 'POST', `/api/team/members/${target.id}/reset-code`);

  it('is shown once, kept hashed, and sets the password together with the email, once', async () => {
    const sam = await team.join('sam@team.test');
    const res = await issue(team.owner, sam);
    expect(res.statusCode).toBe(200);
    const code = res.json().code as string;
    expect(code.replace(/-/g, '')).toMatch(/^[A-HJ-NP-Z2-9]{26}$/); // 26 x 5 bits = 130 bits
    expect(JSON.stringify(team.app.zollify.db.prepare('SELECT * FROM password_resets').all())).not.toContain(code.replace(/-/g, ''));

    expect((await post('/api/auth/password/reset', { email: 'someone-else@team.test', code, password: NEW_PASSWORD })).statusCode).toBe(400);
    // The wrong email spent it: a code is not a thing to try addresses with.
    expect((await post('/api/auth/password/reset', { email: sam.email, code, password: NEW_PASSWORD })).statusCode).toBe(400);

    const second = (await issue(team.owner, sam)).json().code as string;
    expect((await post('/api/auth/password/reset', { email: sam.email, code: second.toLowerCase(), password: NEW_PASSWORD })).statusCode).toBe(200);
    expect((await post('/api/auth/password/reset', { email: sam.email, code: second, password: 'yet another one' })).statusCode).toBe(400);
    expect((await login(sam.email, NEW_PASSWORD)).statusCode).toBe(200);
  });

  it('lasts 30 minutes, and a new one replaces the last', async () => {
    const sam = await team.join('sam@team.test');
    const first = (await issue(team.owner, sam)).json() as { code: string; expiresAt: number };
    expect(first.expiresAt - Date.now()).toBeLessThanOrEqual(30 * 60_000);
    await issue(team.owner, sam);
    expect(resetRows()).toHaveLength(1);
    expect((await post('/api/auth/password/reset', { email: sam.email, code: first.code, password: NEW_PASSWORD })).statusCode).toBe(400);
  });

  it('follows the team rules: staff issue none, an admin only for staff, never from a shared till', async () => {
    const ada = await team.join('ada@team.test', 'admin');
    const bob = await team.join('bob@team.test', 'admin');
    const sam = await team.join('sam@team.test');
    expect((await issue(sam, ada)).statusCode).toBe(403);
    expect((await issue(ada, bob)).statusCode).toBe(403);
    expect((await issue(ada, team.owner)).statusCode).toBe(403);
    expect((await issue(ada, sam)).statusCode).toBe(200);
    expect((await issue(team.owner, team.owner)).statusCode).toBe(409);
  });

  it('does not let the issuer in where 2FA is on', async () => {
    const sam = await team.join('sam@team.test');
    await with2fa(sam);
    const code = (await issue(team.owner, sam)).json().code as string;
    expect((await post('/api/auth/password/reset', { email: sam.email, code, password: NEW_PASSWORD })).statusCode).toBe(200);
    const res = await login(sam.email, NEW_PASSWORD);
    expect(res.statusCode).toBe(401);
    expect(res.json().needs2fa).toBe(true);
  });
});
