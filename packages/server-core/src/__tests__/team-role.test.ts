import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openTeam, saleOp, type Person, type Team } from './team-kit';

/**
 * Changing a person's role and which events they are tied to. What must hold:
 * the same people who may remove someone may change them, the account keeps
 * someone to run it, and the change applies to the token the person already
 * holds - on their very next request, not after they sign in again.
 */

let team: Team;
beforeEach(async () => {
  team = await openTeam();
});
afterEach(async () => {
  await team.close();
});

const setRole = (by: Person, target: Person, body: object) => team.call(by, 'PUT', `/api/team/members/${target.id}/role`, body);
const roleOf = (p: Person): string => (team.app.zollify.db.prepare('SELECT role FROM users WHERE id = ?').get(p.id) as { role: string }).role;
const salesSeenBy = async (p: Person): Promise<string[]> =>
  ((await team.call(p, 'GET', '/api/sync/pull?since=0')).json().ops as { type: string; payload: { id: string } }[]).filter((o) => o.type === 'tx.create').map((o) => o.payload.id).sort();

describe('changing a role', () => {
  it('applies to the token the person already holds, both ways', async () => {
    const sam = await team.join('sam@team.test');
    expect((await team.call(sam, 'GET', '/api/users')).statusCode).toBe(403);

    expect((await setRole(team.owner, sam, { role: 'admin' })).statusCode).toBe(200);
    expect((await team.call(sam, 'GET', '/api/users')).statusCode).toBe(200);

    expect((await setRole(team.owner, sam, { role: 'member' })).statusCode).toBe(200);
    expect((await team.call(sam, 'GET', '/api/users')).statusCode).toBe(403);
    expect((await team.call(sam, 'POST', '/api/invites', { role: 'member' })).statusCode).toBe(403);
  });

  it('an admin promotes staff, but cannot demote another admin or touch the owner', async () => {
    const ada = await team.join('ada@team.test', 'admin');
    const bob = await team.join('bob@team.test', 'admin');
    const sam = await team.join('sam@team.test');
    expect((await setRole(ada, sam, { role: 'admin' })).statusCode).toBe(200);
    expect((await setRole(ada, bob, { role: 'member' })).statusCode).toBe(403);
    expect((await setRole(ada, team.owner, { role: 'member' })).statusCode).toBe(403);
    expect([roleOf(bob), roleOf(team.owner)]).toEqual(['admin', 'owner']);
  });

  it('staff change nobody, and nobody changes themselves', async () => {
    const sam = await team.join('sam@team.test');
    const kim = await team.join('kim@team.test');
    expect((await setRole(sam, kim, { role: 'admin' })).statusCode).toBe(403);
    expect((await setRole(sam, sam, { role: 'admin' })).statusCode).toBe(403);
    expect((await setRole(team.owner, team.owner, { role: 'member' })).statusCode).toBe(409);
    expect([roleOf(sam), roleOf(kim), roleOf(team.owner)]).toEqual(['member', 'member', 'owner']);
  });

  it('cannot hand out the owner role, and refuses a body it does not understand', async () => {
    const sam = await team.join('sam@team.test');
    expect((await setRole(team.owner, sam, { role: 'owner' })).statusCode).toBe(400);
    expect((await setRole(team.owner, sam, { role: 'member', allowedEventIds: 'e1' })).statusCode).toBe(400);
    expect(roleOf(sam)).toBe('member');
  });

  it('is refused from a shared till', async () => {
    const ada = await team.join('ada@team.test', 'admin');
    const sam = await team.join('sam@team.test');
    const added = await team.call(team.owner, 'POST', '/api/device-users', { deviceId: 'owner-device', email: ada.email, password: 'correct horse battery staple', pin: '4821' });
    const unlocked = await team.call(team.owner, 'POST', '/api/auth/unlock', { deviceId: 'owner-device', userId: ada.id, pin: '4821', grant: added.json().grant });
    const res = await team.call(unlocked.json().accessToken as string, 'PUT', `/api/team/members/${sam.id}/role`, { role: 'admin' });
    expect(res.statusCode).toBe(403);
    expect(roleOf(sam)).toBe('member');
  });
});

describe('tying staff to events', () => {
  it('hides the other events from their very next pull, and opens them again when lifted', async () => {
    const sam = await team.join('sam@team.test');
    await team.call(team.owner, 'POST', '/api/sync/push', { deviceId: 'owner-device', ops: [saleOp('owner-device', 'sale-e1', 'e1'), saleOp('owner-device', 'sale-e2', 'e2')] });
    expect(await salesSeenBy(sam)).toEqual(['sale-e1', 'sale-e2']);

    const res = await setRole(team.owner, sam, { role: 'member', allowedEventIds: ['e1'] });
    expect(res.json()).toEqual({ ok: true, role: 'member', allowedEventIds: ['e1'] });
    expect(await salesSeenBy(sam)).toEqual(['sale-e1']);
    expect((await team.call(sam, 'GET', '/api/auth/me')).json().user.allowedEventIds).toEqual(['e1']);

    await setRole(team.owner, sam, { role: 'member', allowedEventIds: [] });
    expect(await salesSeenBy(sam)).toEqual(['sale-e1', 'sale-e2']);
  });

  it('drops a sale they push for an event they were just taken off', async () => {
    const sam = await team.join('sam@team.test', 'member', ['e1', 'e2']);
    await setRole(team.owner, sam, { role: 'member', allowedEventIds: ['e1'] });
    await team.call(sam, 'POST', '/api/sync/push', { deviceId: 'sams-phone', ops: [saleOp('sams-phone', 'late-e2', 'e2'), saleOp('sams-phone', 'ok-e1', 'e1')] });
    expect(await salesSeenBy(team.owner)).toEqual(['ok-e1']);
  });

  it('is lifted when they become an admin: an admin sees everything', async () => {
    const sam = await team.join('sam@team.test', 'member', ['e1']);
    const res = await setRole(team.owner, sam, { role: 'admin', allowedEventIds: ['e1'] });
    expect(res.json()).toEqual({ ok: true, role: 'admin', allowedEventIds: null });
    expect((await team.call(sam, 'GET', '/api/auth/me')).json().user.allowedEventIds).toBeNull();
  });
});
