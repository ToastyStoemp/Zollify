import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AUDIT_RETENTION_MS, audit, pruneAudit, summariseIp } from '../audit-log';
import { PASSWORD, openTeam, type Person, type Team } from './team-kit';

/**
 * The audit trail. What must hold: the actions that decide who can get in
 * are on it with who did them and to whom; nothing secret is; only owners and
 * admins read it, and only their own account's; rows cannot be changed; and
 * it does not grow for ever.
 */

let team: Team;
beforeEach(async () => {
  team = await openTeam({ mailer: { enabled: true, send: async () => true } });
});
afterEach(async () => {
  await team.close();
});

type Row = { id: number; action: string; actorId: string | null; target: string | null; detail: string | null; ip: string | null; device: string | null; actorEmail: string | null; targetEmail: string | null };
const log = async (by: Person | string = team.owner, query = ''): Promise<Row[]> => (await team.call(by, 'GET', `/api/team/audit${query}`)).json().entries as Row[];
const actions = async (): Promise<string[]> => (await log()).map((r) => r.action);
const last = async (action: string): Promise<Row> => (await log()).find((r) => r.action === action)!;

describe('what is recorded', () => {
  it('sign-ins: a success, a wrong password, and nothing for an address nobody has', async () => {
    const sam = await team.join('sam@team.test');
    await team.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: sam.email, password: 'wrong password' } });
    await team.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'nobody@team.test', password: 'wrong password' } });
    await team.signIn(sam.email);
    const mine = (await log()).filter((r) => r.actorId === sam.id).map((r) => [r.action, r.detail]);
    expect(mine).toEqual([['signin.ok', 'password'], ['signin.failed', 'password'], ['invite.used', 'member']]);
    expect(JSON.stringify(await log())).not.toContain('nobody@team.test');
  });

  it('team changes: role, sign-out, reset code, removal - with who did it to whom', async () => {
    const sam = await team.join('sam@team.test');
    await team.call(team.owner, 'PUT', `/api/team/members/${sam.id}/role`, { role: 'admin' });
    await team.call(team.owner, 'POST', `/api/team/members/${sam.id}/sign-out`);
    await team.call(team.owner, 'POST', `/api/team/members/${sam.id}/reset-code`);
    expect(await last('user.role_changed')).toMatchObject({ actorId: team.owner.id, actorEmail: 'owner@team.test', target: sam.id, targetEmail: 'sam@team.test', detail: 'member -> admin, events: all' });
    await team.call(team.owner, 'DELETE', `/api/team/members/${sam.id}`);

    expect((await actions()).slice(0, 4)).toEqual(['user.removed', 'password.reset_code_issued', 'sessions.revoked', 'user.role_changed']);
    // The removed person has no users row any more: the entry itself says who it was.
    expect(await last('user.removed')).toMatchObject({ actorId: team.owner.id, target: sam.id, targetEmail: null, detail: 'sam@team.test (admin)' });
  });

  it('passwords, sessions, invites, API tokens, devices, exports and wipes', async () => {
    const sam = await team.join('sam@team.test');
    await team.signIn(sam.email, 'sams-phone');
    await team.call(sam, 'POST', '/api/auth/password', { currentPassword: PASSWORD, newPassword: 'a brand new passphrase' });
    await team.app.inject({ method: 'POST', url: '/api/auth/password/forgot', payload: { email: sam.email } });
    await team.call(team.owner, 'POST', '/api/sessions/revoke-others', { deviceId: 'owner-device' });
    const owner = await team.signIn('owner@team.test', 'owner-device');
    const token = (await team.call(owner, 'POST', '/api/tokens', { name: 'bridge' })).json() as { id: string; token: string };
    await team.call(owner, 'DELETE', `/api/tokens/${token.id}`);
    await team.call(owner, 'DELETE', '/api/devices/sams-phone');
    await team.call(owner, 'POST', '/api/audit/export');
    await team.call(owner, 'POST', '/api/account/wipe', { archived: true, password: PASSWORD });

    const seen = new Set((await log(owner)).map((r) => r.action));
    for (const action of ['password.changed', 'password.reset_requested', 'sessions.revoked', 'invite.created', 'invite.used', 'token.created', 'token.revoked', 'device.removed', 'data.exported', 'account.wipe', 'signin.ok']) {
      expect(seen, action).toContain(action);
    }
    // Nothing secret: not a password, not the API token, not a reset link's secret.
    const everything = JSON.stringify(team.app.zollify.db.prepare('SELECT * FROM audit_log').all());
    expect(everything).not.toContain(PASSWORD);
    expect(everything).not.toContain('a brand new passphrase');
    expect(everything).not.toContain(token.token);
    const resets = team.app.zollify.db.prepare('SELECT tokenHash FROM password_resets').all() as { tokenHash: string }[];
    for (const r of resets) expect(everything).not.toContain(r.tokenHash);
  });

  it('a complete export, once it has gone out, and a delete that was asked for', async () => {
    const zip = await team.call(team.owner, 'GET', '/api/account/export');
    expect(zip.statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    const exportId = (team.app.zollify.db.prepare('SELECT id FROM account_exports WHERE completedAt IS NOT NULL').get() as { id: string }).id;
    expect(await last('data.exported')).toMatchObject({ actorId: team.owner.id, target: exportId, detail: 'everything the server holds' });

    // A deletion takes the trail with it, so the entry is seen when the erasure itself fails.
    const db = team.app.zollify.db;
    db.exec("CREATE TRIGGER keep_account BEFORE DELETE ON accounts BEGIN SELECT RAISE(ABORT, 'kept for the test'); END;");
    expect((await team.call(team.owner, 'POST', '/api/account/delete', { password: PASSWORD })).statusCode).toBe(500);
    db.exec('DROP TRIGGER keep_account');
    expect(await last('account.delete')).toMatchObject({ actorId: team.owner.id });
  });

  it('the schema is at migration 30: exports (24), sessions and resets (25), the trail (26), sign-in confirmation (27), sale redactions (28), removed-device tokens (29), moving a phone-only shop in (30)', async () => {
    const db = team.app.zollify.db;
    expect(db.pragma('user_version', { simple: true })).toBe(30);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    for (const t of ['account_exports', 'password_resets', 'audit_log', 'redactions', 'redaction_sales', 'redaction_jobs', 'revoked_refresh_tokens', 'sync_imports']) expect(tables, t).toContain(t);
  });

  it('keeps where it came from as a network and a device summary, not a full address', async () => {
    await team.app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '203.0.113.77', headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 7 Build/UQ1A) Chrome/120 Mobile Safari/537.36' }, payload: { email: 'owner@team.test', password: PASSWORD } });
    expect(await last('signin.ok')).toMatchObject({ ip: '203.0.113.0/24', device: 'Chrome on Android (Pixel 7)' });
    expect(summariseIp('2001:db8:1234:5678::1')).toBe('2001:db8:1234::/48');
    expect(summariseIp(undefined)).toBeNull();
  });
});

describe('who may read it', () => {
  it('owners and admins of the account; not staff, not a shared till, not another account', async () => {
    const sam = await team.join('sam@team.test');
    const ada = await team.join('ada@team.test', 'admin');
    expect((await team.call(sam, 'GET', '/api/team/audit')).statusCode).toBe(403);
    expect((await team.call(ada, 'GET', '/api/team/audit')).statusCode).toBe(200);
    const added = await team.call(team.owner, 'POST', '/api/device-users', { deviceId: 'owner-device', email: ada.email, password: PASSWORD, pin: '4821' });
    const till = await team.call(team.owner, 'POST', '/api/auth/unlock', { deviceId: 'owner-device', userId: ada.id, pin: '4821', grant: added.json().grant });
    expect((await team.call(till.json().accessToken as string, 'GET', '/api/team/audit')).statusCode).toBe(403);

    process.env.REGISTRATION_OPEN = '1';
    const other = await team.app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'other@elsewhere.test', password: PASSWORD, accountName: 'Elsewhere' } });
    delete process.env.REGISTRATION_OPEN;
    const theirs = await log(other.json().accessToken as string);
    expect(theirs.every((r) => r.actorId === other.json().user.id || r.actorId === null)).toBe(true);
    expect(JSON.stringify(theirs)).not.toContain('team.test');
  });

  it('comes a page at a time, newest first', async () => {
    const db = team.app.zollify.db;
    for (let i = 0; i < 7; i++) audit(db, null, 'data.exported', { accountId: team.owner.accountId, actorId: team.owner.id, detail: `n${i}` });
    const first = (await team.call(team.owner, 'GET', '/api/team/audit?limit=3')).json() as { entries: Row[]; nextBefore: number | null };
    expect(first.entries.map((r) => r.detail)).toEqual(['n6', 'n5', 'n4']);
    const second = (await team.call(team.owner, 'GET', `/api/team/audit?limit=3&before=${first.nextBefore}`)).json() as { entries: Row[] };
    expect(second.entries.map((r) => r.detail)).toEqual(['n3', 'n2', 'n1']);
    expect((await team.call(team.owner, 'GET', '/api/team/audit?limit=100000')).statusCode).toBe(400);
  });
});

describe('the rows themselves', () => {
  it('cannot be changed once written', async () => {
    const db = team.app.zollify.db;
    expect(() => db.prepare("UPDATE audit_log SET action = 'signin.failed'").run()).toThrow(/append-only/);
  });

  it('are dropped after 18 months, and not a day earlier', async () => {
    const db = team.app.zollify.db;
    const before = (db.prepare('SELECT COUNT(*) AS n FROM audit_log').get() as { n: number }).n;
    expect(before).toBeGreaterThan(0);
    expect(pruneAudit(db, Date.now() + AUDIT_RETENTION_MS - 60_000)).toBe(0);
    expect(pruneAudit(db, Date.now() + AUDIT_RETENTION_MS + 60_000)).toBe(before);
  });

  it('never fail the action they describe', async () => {
    const db = team.app.zollify.db;
    db.exec('ALTER TABLE audit_log RENAME TO audit_log_gone');
    const sam = await team.join('sam@team.test');
    expect((await team.call(team.owner, 'DELETE', `/api/team/members/${sam.id}`)).statusCode).toBe(200);
    db.exec('ALTER TABLE audit_log_gone RENAME TO audit_log');
  });
});
