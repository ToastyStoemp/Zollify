import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance, LightMyRequestResponse as InjectResponse } from 'fastify';
import { buildGateway, type GatewayOptions } from '../app';

/**
 * A booth with people in it, for the team tests: the server owner's account,
 * and helpers to add an admin, a staff member, or a helper tied to events.
 */

export const PASSWORD = 'correct horse battery staple';
export const OWNER_EMAIL = 'owner@team.test';

export interface Person {
  id: string;
  email: string;
  token: string;
  accountId: string;
}

export interface Team {
  app: FastifyInstance;
  owner: Person;
  close(): Promise<void>;
  /** Signs in with the password, optionally naming a device. */
  signIn(email: string, deviceId?: string, password?: string): Promise<Person>;
  /** A new person in the owner's account, registered with an invite. */
  join(email: string, role?: 'admin' | 'member', allowedEventIds?: string[]): Promise<Person>;
  call(who: Person | string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object): Promise<InjectResponse>;
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

export async function openTeam(extra: Partial<GatewayOptions> = {}): Promise<Team> {
  const dataDir = mkdtempSync(join(tmpdir(), 'zollify-team-'));
  process.env.OWNER_EMAIL = OWNER_EMAIL;
  process.env.OWNER_PASSWORD = PASSWORD;
  process.env.REQUIRE_CAPTCHA = '0';
  const app = await buildGateway({
    dataDir,
    moduleStoreDir: join(dataDir, 'modules'),
    jwtSecret: 'test-secret-value-long-enough-for-signing',
    serverModules: [],
    defaultModules: [],
    allowedOrigins: [],
    requireHttps: false,
    trustProxy: false,
    logLevel: 'silent',
    ...extra,
  });
  await app.ready();

  const call: Team['call'] = (who, method, url, payload) =>
    app.inject({ method, url, headers: bearer(typeof who === 'string' ? who : who.token), ...(payload ? { payload } : {}) });

  const signIn: Team['signIn'] = async (email, deviceId, password = PASSWORD) => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password, ...(deviceId ? { deviceId, deviceName: deviceId } : {}) } });
    if (res.statusCode !== 200) throw new Error(`sign-in of ${email} failed: ${res.statusCode} ${res.body}`);
    const { accessToken, user } = res.json() as { accessToken: string; user: { id: string; accountId: string } };
    return { id: user.id, email, token: accessToken, accountId: user.accountId };
  };

  const owner = await signIn(OWNER_EMAIL, 'owner-device');

  const join_: Team['join'] = async (email, role = 'member', allowedEventIds) => {
    const invite = await call(owner, 'POST', '/api/invites', { role, ...(allowedEventIds ? { allowedEventIds } : {}) });
    const reg = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email, password: PASSWORD, inviteCode: invite.json().code } });
    if (reg.statusCode !== 200) throw new Error(`registering ${email} failed: ${reg.statusCode} ${reg.body}`);
    const { accessToken, user } = reg.json() as { accessToken: string; user: { id: string; accountId: string } };
    return { id: user.id, email, token: accessToken, accountId: user.accountId };
  };

  return {
    app,
    owner,
    signIn,
    join: join_,
    call,
    async close() {
      await app.close();
      rmSync(dataDir, { recursive: true, force: true });
      for (const name of ['OWNER_EMAIL', 'OWNER_PASSWORD', 'REQUIRE_CAPTCHA']) delete process.env[name];
    },
  };
}

let n = 0;
/** A sale op as a till would push it. */
export function saleOp(deviceId: string, id: string, eventId = 'e1') {
  n += 1;
  return {
    opId: `op-team-${String(n).padStart(10, '0')}`,
    deviceId,
    ts: n,
    type: 'tx.create',
    payload: { id, eventId, deviceId, timestamp: n, method: 'cash', payments: [], items: [], discounts: [], total: 0, currency: 'CHF' },
  };
}
