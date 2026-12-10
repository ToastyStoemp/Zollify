import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildGateway } from '../app';
import { PASSWORD, bearer, openTeam, type Person, type Team } from './team-kit';

/**
 * Role `owner` is the server owner: it unlocks /api/admin/* across every
 * account. A store's people are admins and staff, and the store is led by its
 * longest-standing admin, its lead admin. What must hold:
 *
 * - no route ever makes anyone the server owner;
 * - a store's lead admin runs their store and staff and nothing of the
 *   server: every /api/admin route answers them 403, and nothing of another
 *   account is theirs to read;
 * - only the lead admin (or the server owner in their own account) wipes or
 *   deletes a store, with their password, never from a shared till.
 */

let team: Team;
beforeEach(async () => {
  team = await openTeam();
});
afterEach(async () => {
  await team.close();
});

const roleOf = (id: string): string => (team.app.zollify.db.prepare('SELECT role FROM users WHERE id = ?').get(id) as { role: string }).role;
const owners = (): number => (team.app.zollify.db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'owner'").get() as { n: number }).n;

async function register(email: string, inviteCode?: string): Promise<Person> {
  const res = await team.app.inject({ method: 'POST', url: '/api/auth/register', payload: { email, password: PASSWORD, ...(inviteCode ? { inviteCode } : {}) } });
  if (res.statusCode !== 200) throw new Error(`registering ${email} failed: ${res.statusCode} ${res.body}`);
  const { accessToken, user } = res.json() as { accessToken: string; user: { id: string; accountId: string } };
  return { id: user.id, email, token: accessToken, accountId: user.accountId };
}

/** A store of its own on the server, the way the server owner brings one in: a new-account invite. Its first person leads it. */
async function store(): Promise<{ lead: Person; join(email: string, role?: 'admin' | 'member', events?: string[]): Promise<Person> }> {
  const invite = await team.call(team.owner, 'POST', '/api/invites', { newAccount: true });
  const lead = await register('lead@store.test', invite.json().code);
  const join_ = async (email: string, role: 'admin' | 'member' = 'member', events?: string[]) => {
    const inv = await team.call(lead, 'POST', '/api/invites', { role, ...(events ? { allowedEventIds: events } : {}) });
    expect(inv.statusCode).toBe(200);
    return register(email, inv.json().code);
  };
  return { lead, join: join_ };
}

/** Every route the gateway serves under /api/admin, with its methods, read from the router itself. */
function adminRoutes(): { method: string; url: string }[] {
  const out: { method: string; url: string }[] = [];
  for (const line of team.app.printRoutes({ commonPrefix: false }).split('\n')) {
    const m = /(\/api\/admin\S*) \(([^)]+)\)/.exec(line);
    if (!m) continue;
    for (const method of m[2]!.split(',').map((s) => s.trim())) {
      if (method === 'HEAD' || method === 'OPTIONS') continue;
      out.push({ method, url: m[1]!.replace(/:(\w+)/g, 'x-$1') });
    }
  }
  return out;
}

describe('nobody is made the server owner', () => {
  it('a new-account invite makes its first person an admin who leads the store, not an owner', async () => {
    const { lead } = await store();
    expect(roleOf(lead.id)).toBe('admin');
    expect(lead.accountId).not.toBe(team.owner.accountId);
    const me = (await team.call(lead, 'GET', '/api/auth/me')).json().user;
    expect(me).toMatchObject({ role: 'admin', lead: true });
    expect(owners()).toBe(1);
  });

  it('a role change offers admin and staff only, to the server owner and a lead admin alike', async () => {
    const { lead, join } = await store();
    const sam = await join('sam@store.test');
    expect((await team.call(lead, 'PUT', `/api/team/members/${sam.id}/role`, { role: 'owner' })).statusCode).toBe(400);
    const kim = await team.join('kim@team.test');
    expect((await team.call(team.owner, 'PUT', `/api/team/members/${kim.id}/role`, { role: 'owner' })).statusCode).toBe(400);
    expect([roleOf(sam.id), roleOf(kim.id), owners()]).toEqual(['member', 'member', 1]);
  });

  it('an invite asked for as owner stores staff, and whoever joins with it is staff', async () => {
    const { lead } = await store();
    for (const by of [lead, team.owner]) {
      const invite = await team.call(by, 'POST', '/api/invites', { role: 'owner' });
      expect(invite.statusCode).toBe(200);
      expect(team.app.zollify.db.prepare('SELECT role FROM invites WHERE code = ?').get(invite.json().code)).toEqual({ role: 'member' });
      const joined = await register(`joined-${by.id}@x.test`, invite.json().code);
      expect(roleOf(joined.id)).toBe('member');
    }
    expect(owners()).toBe(1);
  });

  it('only the server owner makes new-account invites, and only a lead admin invites an admin', async () => {
    const { lead, join } = await store();
    expect((await team.call(lead, 'POST', '/api/invites', { newAccount: true })).statusCode).toBe(403);
    const ada = await join('ada@store.test', 'admin');
    expect(roleOf(ada.id)).toBe('admin');
    // Ada runs the store day to day, but adding an admin is the lead admin's call - as making one is.
    expect((await team.call(ada, 'POST', '/api/invites', { role: 'admin' })).statusCode).toBe(403);
    expect((await team.call(ada, 'POST', '/api/invites', { role: 'member' })).statusCode).toBe(200);
  });

  it('resetting a password, by code or by the lead admin, changes nobody\'s role', async () => {
    const { lead, join } = await store();
    const sam = await join('sam@store.test');
    const issued = await team.call(lead, 'POST', `/api/team/members/${sam.id}/reset-code`);
    expect(issued.statusCode).toBe(200);
    const reset = await team.app.inject({ method: 'POST', url: '/api/auth/password/reset', payload: { email: sam.email, code: issued.json().code, password: 'a brand new passphrase' } });
    expect(reset.statusCode).toBe(200);
    expect([roleOf(sam.id), roleOf(lead.id), owners()]).toEqual(['member', 'admin', 1]);
  });
});

describe('who signs up first', () => {
  it('only the very first person on an empty server becomes its owner; a second open sign-up is an admin', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'zollify-first-'));
    const saved = { email: process.env.OWNER_EMAIL, password: process.env.OWNER_PASSWORD };
    delete process.env.OWNER_EMAIL;
    delete process.env.OWNER_PASSWORD;
    process.env.REGISTRATION_OPEN = '1';
    const app = await buildGateway({ dataDir, moduleStoreDir: join(dataDir, 'modules'), jwtSecret: 'test-secret-value-long-enough-for-signing', serverModules: [], defaultModules: [], allowedOrigins: [], requireHttps: false, trustProxy: false, logLevel: 'silent' });
    await app.ready();
    try {
      const signUp = async (email: string) => (await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email, password: PASSWORD } })).json().user as { role: string; accountId: string };
      const first = await signUp('first@x.test');
      const second = await signUp('second@x.test');
      const third = await signUp('third@x.test');
      expect([first.role, second.role, third.role]).toEqual(['owner', 'admin', 'admin']);
      expect(new Set([first.accountId, second.accountId, third.accountId]).size).toBe(3);
    } finally {
      await app.close();
      rmSync(dataDir, { recursive: true, force: true });
      delete process.env.REGISTRATION_OPEN;
      process.env.OWNER_EMAIL = saved.email;
      process.env.OWNER_PASSWORD = saved.password;
    }
  });
});

describe("a store's lead admin and the server", () => {
  it('is refused on every /api/admin route the server has', async () => {
    const { lead } = await store();
    const routes = adminRoutes();
    // The panel's own routes, so a router listing that reads nothing cannot pass for "all refused".
    for (const url of ['/api/admin/overview', '/api/admin/accounts', '/api/admin/settings', '/api/admin/logs', '/api/admin/feedback', '/api/admin/sessions']) {
      expect(routes.map((r) => r.url)).toContain(url);
    }
    for (const r of routes) {
      const res = await team.app.inject({ method: r.method as 'GET', url: r.url, headers: bearer(lead.token), payload: {} });
      expect(res.statusCode, `${r.method} ${r.url}`).toBe(403);
    }
    // The server owner is let in to the same panel.
    expect((await team.call(team.owner, 'GET', '/api/admin/overview')).statusCode).toBe(200);
  });

  it("reads and manages nothing of another account", async () => {
    const { lead } = await store();
    const kim = await team.join('kim@team.test');
    expect((await team.call(lead, 'GET', `/api/admin/accounts/${team.owner.accountId}`)).statusCode).toBe(403);
    expect((await team.call(lead, 'DELETE', `/api/team/members/${kim.id}`)).statusCode).toBe(404);
    expect((await team.call(lead, 'PUT', `/api/team/members/${team.owner.id}/role`, { role: 'member' })).statusCode).toBe(404);
    expect((await team.call(lead, 'POST', `/api/team/members/${kim.id}/reset-code`)).statusCode).toBe(404);
    expect((await team.call(lead, 'PUT', `/api/users/${kim.id}/events`, { allowedEventIds: ['e1'] })).statusCode).toBe(404);
    const people = (await team.call(lead, 'GET', '/api/users')).json().users as { email: string }[];
    expect(people.map((p) => p.email)).toEqual(['lead@store.test']);
    const trail = (await team.call(lead, 'GET', '/api/team/audit')).json().entries as { actorEmail: string | null }[];
    expect(trail.every((e) => e.actorEmail !== 'owner@team.test' && e.actorEmail !== 'kim@team.test')).toBe(true);
    expect([roleOf(kim.id), roleOf(team.owner.id)]).toEqual(['member', 'owner']);
  });
});

describe('wiping and deleting a store', () => {
  const wipe = (who: Person | string, body: object = { password: PASSWORD, confirm: true }) => team.call(who, 'POST', '/api/account/wipe', body);
  const remove = (who: Person | string) => team.call(who, 'POST', '/api/account/delete', { password: PASSWORD });
  const retention = (who: Person | string, mode: 'wipe' | 'delete') => team.call(who, 'GET', `/api/account/retention?for=${mode}`);
  const accountLeft = (id: string): boolean => !!team.app.zollify.db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(id);
  const wipes = (accountId: string): number => (team.app.zollify.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE accountId = ? AND action = 'account.wipe'").get(accountId) as { n: number }).n;

  /** The lead admin unlocked at the store's shared till, which a colleague signed in. */
  async function tillToken(lead: Person, colleague: Person): Promise<string> {
    const device = await team.signIn(colleague.email, 'counter');
    const grant = (await team.call(device, 'POST', '/api/device-users', { deviceId: 'counter', email: lead.email, password: PASSWORD, pin: '4711' })).json().grant;
    const res = await team.call(device, 'POST', '/api/auth/unlock', { deviceId: 'counter', userId: lead.id, pin: '4711', grant });
    expect(res.statusCode).toBe(200);
    return res.json().accessToken as string;
  }

  it('staff, a helper and an admin who does not lead are refused; the store stays', async () => {
    const { lead, join } = await store();
    const sam = await join('sam@store.test');
    const hal = await join('hal@store.test', 'member', ['e1']);
    const ada = await join('ada@store.test', 'admin');
    for (const who of [sam, hal, ada]) {
      expect((await wipe(who)).statusCode, who.email).toBe(403);
      expect((await remove(who)).statusCode, who.email).toBe(403);
      expect((await retention(who, 'wipe')).statusCode, who.email).toBe(403);
    }
    expect((await team.call(ada, 'GET', '/api/auth/me')).json().user.lead).toBe(false);
    expect(accountLeft(lead.accountId)).toBe(true);
    expect(wipes(lead.accountId)).toBe(0);
  });

  it('the lead admin wipes their own store, with their password, on the audit trail', async () => {
    const { lead } = await store();
    expect((await retention(lead, 'wipe')).json()).toMatchObject({ allowed: true });
    expect((await wipe(lead, { confirm: true })).statusCode).toBe(401);
    expect((await wipe(lead, { password: 'not my password', confirm: true })).statusCode).toBe(401);
    expect(wipes(lead.accountId)).toBe(0);
    const res = await wipe(lead);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true });
    expect(wipes(lead.accountId)).toBe(1);
    // Only their own: the server owner's account was not touched.
    expect(wipes(team.owner.accountId)).toBe(0);
  });

  it('the lead admin deletes their own store', async () => {
    const { lead } = await store();
    expect((await retention(lead, 'delete')).statusCode).toBe(200);
    expect((await remove(lead)).statusCode).toBe(200);
    expect(accountLeft(lead.accountId)).toBe(false);
    expect(accountLeft(team.owner.accountId)).toBe(true);
  });

  it('not from a shared till, even as the lead admin', async () => {
    const { lead, join } = await store();
    const till = await tillToken(lead, await join('sam@store.test'));
    expect((await wipe(till)).statusCode).toBe(403);
    expect((await remove(till)).statusCode).toBe(403);
    expect((await retention(till, 'wipe')).statusCode).toBe(403);
    expect(accountLeft(lead.accountId)).toBe(true);
    expect(wipes(lead.accountId)).toBe(0);
  });

  it('the server owner keeps wiping and deleting their own account; their admins do not', async () => {
    const ada = await team.join('ada@team.test', 'admin');
    expect((await team.call(ada, 'GET', '/api/auth/me')).json().user.lead).toBe(false);
    expect((await wipe(ada)).statusCode).toBe(403);
    expect((await remove(ada)).statusCode).toBe(403);
    expect((await wipe(team.owner)).statusCode).toBe(200);
    expect(wipes(team.owner.accountId)).toBe(1);
    expect((await remove(team.owner)).statusCode).toBe(200);
    expect(accountLeft(team.owner.accountId)).toBe(false);
  });
});
