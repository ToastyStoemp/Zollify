import type { WebSocket } from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PASSWORD, openTeam, saleOp, type Person, type Team } from './team-kit';

/**
 * Taking a person off an account. What must hold: only someone above them can
 * do it and only with their own sign-in, the account is never left without
 * anyone to run it, every way in ends in the same moment - a token still in
 * its 15 minutes, a shared till unlocked as them, an open socket - and the
 * sales they rang up stay in the books under their name.
 */

let team: Team;
beforeEach(async () => {
  team = await openTeam();
});
afterEach(async () => {
  await team.close();
});

const remove = (by: Person | string, target: Person) => team.call(by, 'DELETE', `/api/team/members/${target.id}`);
const exists = (p: Person): boolean => !!team.app.zollify.db.prepare('SELECT 1 FROM users WHERE id = ?').get(p.id);

/** Adds a person to a shared till signed in by the owner and unlocks it as them: their till token and grant. */
async function unlockTillAs(p: Person, till: string): Promise<{ token: string; grant: string }> {
  const added = await team.call(team.owner, 'POST', '/api/device-users', { deviceId: till, email: p.email, password: PASSWORD, pin: '4821' });
  expect(added.statusCode).toBe(201);
  const grant = added.json().grant as string;
  const unlocked = await team.call(team.owner, 'POST', '/api/auth/unlock', { deviceId: till, userId: p.id, pin: '4821', grant });
  expect(unlocked.statusCode).toBe(200);
  return { token: unlocked.json().accessToken, grant };
}

describe('who may remove whom', () => {
  it('an owner removes a staff member and an admin', async () => {
    const sam = await team.join('sam@team.test');
    const ada = await team.join('ada@team.test', 'admin');
    expect((await remove(team.owner, sam)).statusCode).toBe(200);
    expect((await remove(team.owner, ada)).statusCode).toBe(200);
    expect([exists(sam), exists(ada)]).toEqual([false, false]);
  });

  it('an admin removes staff, but not another admin and not the owner', async () => {
    const ada = await team.join('ada@team.test', 'admin');
    const bob = await team.join('bob@team.test', 'admin');
    const sam = await team.join('sam@team.test');
    expect((await remove(ada, sam)).statusCode).toBe(200);
    expect((await remove(ada, bob)).statusCode).toBe(403);
    expect((await remove(ada, team.owner)).statusCode).toBe(403);
    expect([exists(bob), exists(team.owner)]).toEqual([true, true]);
  });

  it('staff remove nobody, and are not told who exists', async () => {
    const sam = await team.join('sam@team.test');
    const kim = await team.join('kim@team.test');
    expect((await remove(sam, kim)).statusCode).toBe(403);
    expect((await team.call(sam, 'DELETE', '/api/team/members/no-such-user')).statusCode).toBe(403);
    expect(exists(kim)).toBe(true);
  });

  it('nobody removes themselves here, and the last owner stays', async () => {
    expect((await remove(team.owner, team.owner)).statusCode).toBe(409);
    expect(exists(team.owner)).toBe(true);
  });

  it('a person of another account is not found', async () => {
    process.env.REGISTRATION_OPEN = '1';
    const reg = await team.app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'other@elsewhere.test', password: PASSWORD, accountName: 'Elsewhere' } });
    delete process.env.REGISTRATION_OPEN;
    const other = reg.json().user as { id: string };
    const res = await team.call(team.owner, 'DELETE', `/api/team/members/${other.id}`);
    expect(res.statusCode).toBe(404);
    expect(team.app.zollify.db.prepare('SELECT 1 FROM users WHERE id = ?').get(other.id)).toBeTruthy();
  });

  it('in an account without an owner, the longest-standing admin removes an admin, and the last admin stays', async () => {
    process.env.REGISTRATION_OPEN = '1';
    const reg = await team.app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'founder@booth.test', password: PASSWORD, accountName: 'Booth' } });
    delete process.env.REGISTRATION_OPEN;
    const founder: Person = { id: reg.json().user.id, email: 'founder@booth.test', token: reg.json().accessToken, accountId: reg.json().user.accountId };
    const invite = await team.call(founder, 'POST', '/api/invites', { role: 'admin' });
    const second = await team.app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'second@booth.test', password: PASSWORD, inviteCode: invite.json().code } });
    const later: Person = { id: second.json().user.id, email: 'second@booth.test', token: second.json().accessToken, accountId: founder.accountId };

    expect((await remove(later, founder)).statusCode).toBe(403);
    expect((await remove(founder, later)).statusCode).toBe(200);
    expect([exists(founder), exists(later)]).toEqual([true, false]);
  });

  it('is refused from a shared till, even one unlocked as an admin', async () => {
    const ada = await team.join('ada@team.test', 'admin');
    const sam = await team.join('sam@team.test');
    const till = await unlockTillAs(ada, 'owner-device');
    const res = await remove(till.token, sam);
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toMatch(/shared till/);
    expect(exists(sam)).toBe(true);
  });
});

describe('a removed person', () => {
  it('is refused at once: the access token still in its 15 minutes, the refresh token, a new sign-in', async () => {
    const login = await team.app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'x-zollify-client': 'native' }, payload: { email: 'sam@team.test', password: PASSWORD } });
    expect(login.statusCode).toBe(401); // not a user yet
    const sam = await team.join('sam@team.test');
    const session = await team.app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'x-zollify-client': 'native' }, payload: { email: sam.email, password: PASSWORD, deviceId: 'sams-phone' } });
    const { accessToken, refreshToken } = session.json() as { accessToken: string; refreshToken: string };
    expect((await team.call(accessToken, 'GET', '/api/auth/me')).statusCode).toBe(200);

    expect((await remove(team.owner, sam)).statusCode).toBe(200);

    expect((await team.call(accessToken, 'GET', '/api/auth/me')).statusCode).toBe(401);
    const refresh = await team.app.inject({ method: 'POST', url: '/api/auth/refresh', headers: { 'x-zollify-client': 'native' }, payload: { refreshToken } });
    expect(refresh.statusCode).toBe(401);
    const again = await team.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: sam.email, password: PASSWORD } });
    expect(again.statusCode).toBe(401);
  });

  it("has their device's next sync refused with a plain 401, and nothing of the push is stored", async () => {
    const sam = await team.join('sam@team.test');
    await remove(team.owner, sam);
    const push = await team.call(sam, 'POST', '/api/sync/push', { deviceId: 'sams-phone', ops: [saleOp('sams-phone', 'after-removal')] });
    expect(push.statusCode).toBe(401);
    expect(push.json()).toEqual({ error: 'Not authenticated' });
    expect((await team.call(sam, 'GET', '/api/sync/pull?since=0')).statusCode).toBe(401);
    const ops = (await team.call(team.owner, 'GET', '/api/sync/pull?since=0')).json().ops as { payload: { id?: string } }[];
    expect(ops.some((o) => o.payload.id === 'after-removal')).toBe(false);
  });

  it('is locked out of a shared till that is unlocked as them: the till token, its renewal, and a new unlock', async () => {
    const sam = await team.join('sam@team.test');
    const till = await unlockTillAs(sam, 'owner-device');
    expect((await team.call(till.token, 'GET', '/api/auth/me')).statusCode).toBe(200);

    expect((await remove(team.owner, sam)).statusCode).toBe(200);

    expect((await team.call(till.token, 'GET', '/api/auth/me')).statusCode).toBe(401);
    expect((await team.call(till.token, 'POST', '/api/sync/push', { deviceId: 'owner-device', ops: [saleOp('owner-device', 'till-after')] })).statusCode).toBe(401);
    const renew = await team.call(team.owner, 'POST', '/api/auth/unlock/renew', { deviceId: 'owner-device', userId: sam.id, grant: till.grant });
    expect(renew.statusCode).toBe(404);
    expect(renew.json().removed).toBe(true);
    const unlock = await team.call(team.owner, 'POST', '/api/auth/unlock', { deviceId: 'owner-device', userId: sam.id, pin: '4821', grant: till.grant });
    expect(unlock.statusCode).toBe(404);
    // The till itself, signed in by the owner, goes on.
    expect((await team.call(team.owner, 'POST', '/api/sync/push', { deviceId: 'owner-device', ops: [saleOp('owner-device', 'owner-sale')] })).statusCode).toBe(200);
  });

  it('has their open socket closed in the same moment, and a colleague keeps theirs', async () => {
    const sam = await team.join('sam@team.test');
    const closed = (ws: WebSocket) => new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
    const samSocket = await team.app.injectWS(`/api/sync/ws?token=${sam.token}&deviceId=sams-phone`);
    const ownerSocket = await team.app.injectWS(`/api/sync/ws?token=${team.owner.token}&deviceId=owner-device`);
    const samClosed = closed(samSocket);

    expect((await remove(team.owner, sam)).statusCode).toBe(200);

    expect(await samClosed).toBe(4001);
    expect(ownerSocket.readyState).toBe(ownerSocket.OPEN);
    ownerSocket.terminate();
  });

  it('leaves the sales they rang up in the books, still under their id and email', async () => {
    const sam = await team.join('sam@team.test');
    expect((await team.call(sam, 'POST', '/api/sync/push', { deviceId: 'sams-phone', ops: [saleOp('sams-phone', 'sams-sale')] })).statusCode).toBe(200);

    expect((await remove(team.owner, sam)).statusCode).toBe(200);

    const ops = (await team.call(team.owner, 'GET', '/api/sync/pull?since=0')).json().ops as { type: string; payload: { id: string; soldBy?: unknown } }[];
    expect(ops.find((o) => o.type === 'tx.create' && o.payload.id === 'sams-sale')?.payload.soldBy).toEqual({ userId: sam.id, email: 'sam@team.test' });
  });

  it('takes with them what they could have left open: unused invites and API tokens they made', async () => {
    const ada = await team.join('ada@team.test', 'admin');
    const invite = (await team.call(ada, 'POST', '/api/invites', { role: 'member' })).json().code as string;
    const apiTokenId = (await team.call(ada, 'POST', '/api/tokens', { name: 'bridge' })).json().id as string;
    const tokenRow = () => team.app.zollify.db.prepare('SELECT revokedAt, createdBy FROM api_tokens WHERE id = ?').get(apiTokenId) as { revokedAt: number | null; createdBy: string | null };
    expect(tokenRow()).toEqual({ revokedAt: null, createdBy: ada.id });

    expect((await remove(team.owner, ada)).statusCode).toBe(200);

    const reg = await team.app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'friend@team.test', password: PASSWORD, inviteCode: invite } });
    expect(reg.statusCode).toBe(403);
    expect(tokenRow()).toEqual({ revokedAt: expect.any(Number), createdBy: null });
  });

  it('can be invited again with the same email', async () => {
    const sam = await team.join('sam@team.test');
    await remove(team.owner, sam);
    const back = await team.join('sam@team.test');
    expect(back.id).not.toBe(sam.id);
  });
});

describe('what the Remove dialog is told', () => {
  const listed = async (p: Person) => ((await team.call(team.owner, 'GET', '/api/users')).json().users as { id: string; apiTokens: number; pendingInvites: number }[]).find((u) => u.id === p.id);

  it('counts the API tokens still working and the unused invites a person made, and both stop with the removal', async () => {
    const ada = await team.join('ada@team.test', 'admin');
    const t1 = (await team.call(ada, 'POST', '/api/tokens', { name: 'bridge' })).json() as { id: string; token: string };
    const t2 = (await team.call(ada, 'POST', '/api/tokens', { name: 'old' })).json() as { id: string };
    await team.call(ada, 'DELETE', `/api/tokens/${t2.id}`);
    await team.call(ada, 'POST', '/api/invites', { role: 'member' });
    await team.call(ada, 'POST', '/api/invites', { role: 'member', allowedEventIds: ['e1'] });
    const used = (await team.call(ada, 'POST', '/api/invites', { role: 'member' })).json().code as string;
    await team.app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'kim@team.test', password: PASSWORD, inviteCode: used } });
    expect(await listed(ada)).toMatchObject({ apiTokens: 1, pendingInvites: 2 });
    expect(await listed(team.owner)).toMatchObject({ apiTokens: 0, pendingInvites: 0 });

    expect((await remove(team.owner, ada)).statusCode).toBe(200);
    const db = team.app.zollify.db;
    expect(db.prepare('SELECT revokedAt IS NOT NULL AS gone FROM api_tokens WHERE id = ?').get(t1.id)).toEqual({ gone: 1 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM invites WHERE usedBy IS NULL').get()).toEqual({ n: 0 });
    // The token itself is refused from the next request on.
    expect((await team.app.inject({ method: 'GET', url: '/api/sync/pull?since=0', headers: { authorization: `Bearer ${t1.token}` } })).statusCode).toBe(401);
  });
});
