import type { WebSocket } from 'ws';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PASSWORD, openTeam, type Person, type Team } from './team-kit';

/**
 * Signing out everywhere: yourself on your other devices, a colleague, or the
 * whole account. What must hold: it bites at once - an access token still in
 * its 15 minutes, a shared till unlocked for the shift and an open socket all
 * stop - and signing in again is all it takes to come back.
 */

let team: Team;
beforeEach(async () => {
  team = await openTeam();
});
afterEach(async () => {
  await team.close();
});

const native = { 'x-zollify-client': 'native' };
type Session = { accessToken: string; refreshToken: string };
const session = async (email: string, deviceId: string): Promise<Session> =>
  (await team.app.inject({ method: 'POST', url: '/api/auth/login', headers: native, payload: { email, password: PASSWORD, deviceId } })).json() as Session;
const works = async (token: string): Promise<boolean> => (await team.call(token, 'GET', '/api/auth/me')).statusCode === 200;
const refreshes = async (s: Session): Promise<boolean> =>
  (await team.app.inject({ method: 'POST', url: '/api/auth/refresh', headers: native, payload: { refreshToken: s.refreshToken } })).statusCode === 200;

async function unlockTillAs(p: Person): Promise<{ token: string; grant: string }> {
  const added = await team.call(team.owner, 'POST', '/api/device-users', { deviceId: 'owner-device', email: p.email, password: PASSWORD, pin: '4821' });
  const grant = added.json().grant as string;
  const unlocked = await team.call(team.owner, 'POST', '/api/auth/unlock', { deviceId: 'owner-device', userId: p.id, pin: '4821', grant });
  return { token: unlocked.json().accessToken, grant };
}

describe('signing yourself out on your other devices', () => {
  it('stops the other device at once - its access token too - and keeps this one', async () => {
    await team.join('sam@team.test');
    const here = await session('sam@team.test', 'here');
    const there = await session('sam@team.test', 'there');

    const res = await team.call(here.accessToken, 'POST', '/api/sessions/revoke-others', { deviceId: 'here' });
    expect(res.statusCode).toBe(200);

    expect(await works(there.accessToken)).toBe(false);
    expect(await refreshes(there)).toBe(false);
    expect(await works(res.json().accessToken as string)).toBe(true);
    expect(await refreshes(here)).toBe(true);
  });

  it('locks a shared till that is unlocked as you', async () => {
    const sam = await team.join('sam@team.test');
    const till = await unlockTillAs(sam);
    const mine = await session(sam.email, 'sams-phone');

    await team.call(mine.accessToken, 'POST', '/api/sessions/revoke-others', { deviceId: 'sams-phone' });

    expect(await works(till.token)).toBe(false);
    const renew = await team.call(team.owner, 'POST', '/api/auth/unlock/renew', { deviceId: 'owner-device', userId: sam.id, grant: till.grant });
    expect(renew.statusCode).toBe(403); // locked: the PIN again, not the password
    const again = await team.call(team.owner, 'POST', '/api/auth/unlock', { deviceId: 'owner-device', userId: sam.id, pin: '4821', grant: till.grant });
    expect(await works(again.json().accessToken as string)).toBe(true);
  });
});

describe('signing a colleague out everywhere', () => {
  const signOut = (by: Person | string, target: Person) => team.call(by, 'POST', `/api/team/members/${target.id}/sign-out`);

  it('ends every session, token, till unlock and socket of theirs, and nobody else\'s', async () => {
    const sam = await team.join('sam@team.test');
    const phone = await session(sam.email, 'sams-phone');
    const till = await unlockTillAs(sam);
    const socket: WebSocket = await team.app.injectWS(`/api/sync/ws?token=${phone.accessToken}&deviceId=sams-phone`);
    const closed = new Promise<number>((resolve) => socket.on('close', (code) => resolve(code)));

    const res = await signOut(team.owner, sam);
    expect(res.statusCode).toBe(200);
    expect(res.json().sessionsEnded).toBeGreaterThanOrEqual(1);

    expect(await closed).toBe(4001);
    expect([await works(phone.accessToken), await refreshes(phone), await works(till.token)]).toEqual([false, false, false]);
    expect(await works(team.owner.token)).toBe(true);
    // Nothing else changed: the same password signs them in again.
    expect(await works((await session(sam.email, 'sams-phone')).accessToken)).toBe(true);
  });

  it('follows the team rules', async () => {
    const ada = await team.join('ada@team.test', 'admin');
    const bob = await team.join('bob@team.test', 'admin');
    const sam = await team.join('sam@team.test');
    expect((await signOut(sam, ada)).statusCode).toBe(403);
    expect((await signOut(ada, bob)).statusCode).toBe(403);
    expect((await signOut(ada, team.owner)).statusCode).toBe(403);
    expect((await signOut(ada, sam)).statusCode).toBe(200);
    const till = await unlockTillAs(ada);
    expect((await signOut(till.token, sam)).statusCode).toBe(403);
  });
});

describe('signing the whole account out', () => {
  it('ends everyone\'s sessions, the caller\'s included, and locks every till; another account is untouched', async () => {
    const sam = await team.join('sam@team.test');
    const phone = await session(sam.email, 'sams-phone');
    const till = await unlockTillAs(sam);
    process.env.REGISTRATION_OPEN = '1';
    const other = await team.app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'other@elsewhere.test', password: PASSWORD, accountName: 'Elsewhere' } });
    delete process.env.REGISTRATION_OPEN;

    const res = await team.call(team.owner, 'POST', '/api/team/sign-out-all');
    expect(res.statusCode).toBe(200);

    expect([await works(team.owner.token), await works(phone.accessToken), await refreshes(phone), await works(till.token)]).toEqual([false, false, false, false]);
    expect(await works(other.json().accessToken as string)).toBe(true);
    expect(await works((await session(sam.email, 'sams-phone')).accessToken)).toBe(true);
  });

  it('is for owners and admins with their own sign-in', async () => {
    const sam = await team.join('sam@team.test');
    const ada = await team.join('ada@team.test', 'admin');
    expect((await team.call(sam, 'POST', '/api/team/sign-out-all')).statusCode).toBe(403);
    const till = await unlockTillAs(ada);
    expect((await team.call(till.token, 'POST', '/api/team/sign-out-all')).statusCode).toBe(403);
    expect(await works(sam.token)).toBe(true);
    expect((await team.call(ada, 'POST', '/api/team/sign-out-all')).statusCode).toBe(200);
    expect(await works(sam.token)).toBe(false);
  });
});
