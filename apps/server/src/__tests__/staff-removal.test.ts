import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { accountFootprint, buildGateway, seedEveryAccountTable, userLinkedTables, type AccountNeedles } from '@zollify/server-core';
import { serverModules } from '../server-modules';

/**
 * Removing a staff member, checked against the real database of this deploy,
 * every module included: a row in every table that can point at a person, the
 * person removed, and the schema asked what still mentions them. A table that
 * names a user and has no decision for it (`user` in its declaration) fails
 * here, so a new one cannot quietly keep a removed person's access or data.
 */

const OWNER_EMAIL = 'owner@example.test';
const STAFF_EMAIL = 'helper@example.test';
const PASSWORD = 'correct horse battery staple';
const SECRET = 'test-secret-value-long-enough-for-signing';

const open: { app: FastifyInstance; dataDir: string }[] = [];

async function server(): Promise<FastifyInstance> {
  const dataDir = mkdtempSync(join(tmpdir(), 'zollify-staff-removal-'));
  process.env.OWNER_EMAIL = OWNER_EMAIL;
  process.env.OWNER_PASSWORD = PASSWORD;
  process.env.REQUIRE_CAPTCHA = '0';
  const app = await buildGateway({ dataDir, moduleStoreDir: join(dataDir, 'modules'), jwtSecret: SECRET, serverModules: serverModules(SECRET), defaultModules: ['pos'], allowedOrigins: [], requireHttps: false, trustProxy: false, logLevel: 'silent' });
  await app.ready();
  open.push({ app, dataDir });
  return app;
}

/** The owner signed in, and a staff member who joined with an invite. */
async function ownerAndStaff(app: FastifyInstance): Promise<{ owner: { authorization: string }; accountId: string; staff: AccountNeedles & { id: string } }> {
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: OWNER_EMAIL, password: PASSWORD, deviceId: 'owner-till' } });
  const owner = { authorization: `Bearer ${login.json().accessToken}` };
  const invite = await app.inject({ method: 'POST', url: '/api/invites', headers: owner, payload: { role: 'member' } });
  const reg = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: STAFF_EMAIL, password: PASSWORD, inviteCode: invite.json().code } });
  expect(reg.statusCode).toBe(200);
  const id = reg.json().user.id as string;
  // No account id among the needles: the account goes on, only the person is looked for.
  return { owner, accountId: login.json().user.accountId, staff: { id, accountId: '', userIds: [id], emails: [STAFF_EMAIL] } };
}

afterEach(async () => {
  for (const { app, dataDir } of open.splice(0)) {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
  for (const name of ['OWNER_EMAIL', 'OWNER_PASSWORD', 'REQUIRE_CAPTCHA']) delete process.env[name];
});

describe('removing a staff member from a fully populated account', () => {
  it('has a decision for every table that can name a person', async () => {
    const app = await server();
    const { db, accountData } = app.zollify;
    const { accountId, staff } = await ownerAndStaff(app);
    seedEveryAccountTable(db, { accountId, userId: staff.id, email: STAFF_EMAIL });

    const decided = new Set(userLinkedTables(accountData.tables).map((t) => t.table));
    // A table that shows up here names a user, and nobody decided what happens to those rows when the user is removed.
    expect(Object.keys(accountFootprint(db, staff)).filter((t) => !decided.has(t))).toEqual([]);
  });

  it('leaves no row that mentions them, except in tables declared as retained with a reason', async () => {
    const app = await server();
    const { db, accountData } = app.zollify;
    const { owner, accountId, staff } = await ownerAndStaff(app);
    seedEveryAccountTable(db, { accountId, userId: staff.id, email: STAFF_EMAIL });
    // A sale they rang up, the way the sync push stores it.
    db.prepare("INSERT INTO ops (accountId, seq, opId, deviceId, ts, type, payload, receivedAt) VALUES (?, 9001, 'op-their-sale', 'till', 1, 'tx.create', ?, 1)").run(
      accountId,
      JSON.stringify({ id: 'their-sale', soldBy: { userId: staff.id, email: STAFF_EMAIL } }),
    );
    const before = accountFootprint(db, staff);

    const res = await app.inject({ method: 'DELETE', url: `/api/team/members/${staff.id}`, headers: owner });

    expect(res.statusCode).toBe(200);
    const retained = userLinkedTables(accountData.tables).filter((t) => typeof t.user.onRemove === 'object' && 'retain' in t.user.onRemove);
    const after = accountFootprint(db, staff);
    expect(Object.keys(after).filter((t) => !retained.some((r) => r.table === t))).toEqual([]);
    // What is retained is untouched: the sale is still theirs.
    // (The audit trail gains one row: the removal itself.)
    for (const t of retained) expect(after[t.table] ?? 0).toBe((before[t.table] ?? 0) + (t.table === 'audit_log' ? 1 : 0));
    expect(after.ops).toBe(1);
  });

  it('retains only what is listed here, each with its reason', async () => {
    const app = await server();
    const retained = userLinkedTables(app.zollify.accountData.tables).filter((t) => typeof t.user.onRemove === 'object' && 'retain' in t.user.onRemove);
    expect(retained.map((t) => t.table).sort()).toEqual(['account_exports', 'audit_log', 'commission_customers', 'feedback', 'loyalty_members', 'ops', 'print_desk_requests', 'print_farm_requests', 'tax_deadline_done', 'tax_expenses']);
  });
});
