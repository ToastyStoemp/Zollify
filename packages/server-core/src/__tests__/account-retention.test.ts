import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildGateway } from '../app';

/**
 * The guard in front of wiping an account's data and deleting the account:
 * bookkeeping records still inside their retention period go only after a
 * complete export that holds them as they are. Every branch, for both routes.
 * Nothing the client claims is believed - only what the server recorded.
 */

const OWNER_EMAIL = 'owner@example.test';
const PASSWORD = 'correct horse battery staple';
const THIS_YEAR = new Date().getUTCFullYear();

interface Booth {
  app: FastifyInstance;
  accountId: string;
  headers: { authorization: string };
}

const open: { app: FastifyInstance; dataDir: string }[] = [];

async function booth(): Promise<Booth> {
  const dataDir = mkdtempSync(join(tmpdir(), 'zollify-retention-'));
  process.env.OWNER_EMAIL = OWNER_EMAIL;
  process.env.OWNER_PASSWORD = PASSWORD;
  process.env.REQUIRE_CAPTCHA = '0';
  const app = await buildGateway({ dataDir, moduleStoreDir: join(dataDir, 'modules'), jwtSecret: 'test-secret-value-long-enough-for-signing', serverModules: [], defaultModules: [], allowedOrigins: [], requireHttps: false, trustProxy: false, logLevel: 'silent' });
  await app.ready();
  open.push({ app, dataDir });
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: OWNER_EMAIL, password: PASSWORD, deviceId: 'till', deviceName: 'till' } });
  const { accessToken, user } = res.json() as { accessToken: string; user: { accountId: string } };
  return { app, accountId: user.accountId, headers: { authorization: `Bearer ${accessToken}` } };
}

afterEach(async () => {
  for (const { app, dataDir } of open.splice(0)) {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
  for (const name of ['OWNER_EMAIL', 'OWNER_PASSWORD', 'REQUIRE_CAPTCHA']) delete process.env[name];
});

let opCount = 0;
/** Rings up one sale dated `at`, through the real sync path. */
async function sell(b: Booth, at: number): Promise<string> {
  const id = `sale-${++opCount}`;
  const payload = { id, eventId: 'e', deviceId: 'till', timestamp: at, method: 'cash', payments: [], items: [], discounts: [], total: 1, currency: 'EUR' };
  const res = await b.app.inject({ method: 'POST', url: '/api/sync/push', headers: b.headers, payload: { deviceId: 'till', ops: [{ opId: `op-${id}`.padEnd(16, '0'), deviceId: 'till', ts: at, type: 'tx.create', payload }] } });
  expect(res.statusCode).toBe(200);
  return id;
}

/** Something that is no bookkeeping record: a product. */
async function addProduct(b: Booth): Promise<void> {
  const id = `product-${++opCount}`;
  const res = await b.app.inject({ method: 'POST', url: '/api/sync/push', headers: b.headers, payload: { deviceId: 'till', ops: [{ opId: `op-${id}`.padEnd(16, '0'), deviceId: 'till', ts: Date.now(), type: 'product.upsert', payload: { id, name: 'Print', updatedAt: Date.now() } }] } });
  expect(res.statusCode).toBe(200);
}

const exportAll = async (b: Booth): Promise<void> => {
  expect((await b.app.inject({ method: 'GET', url: '/api/account/export', headers: b.headers })).statusCode).toBe(200);
};
const wipe = (b: Booth, payload: object = { confirm: true }) => b.app.inject({ method: 'POST', url: '/api/account/wipe', headers: b.headers, payload: { password: PASSWORD, ...payload } });
const deleteAccount = (b: Booth) => b.app.inject({ method: 'POST', url: '/api/account/delete', headers: b.headers, payload: { password: PASSWORD } });
const verdictFor = async (b: Booth, mode: 'wipe' | 'delete') => (await b.app.inject({ method: 'GET', url: `/api/account/retention?for=${mode}`, headers: b.headers })).json();
const opsLeft = (b: Booth): number => (b.app.zollify.db.prepare('SELECT COUNT(*) AS n FROM ops WHERE accountId = ?').get(b.accountId) as { n: number }).n;
const accountLeft = (b: Booth): boolean => !!b.app.zollify.db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(b.accountId);

const erasures = [
  { name: 'wiping the data', mode: 'wipe' as const, run: (b: Booth) => wipe(b), gone: (b: Booth) => opsLeft(b) === 0 },
  { name: 'deleting the account', mode: 'delete' as const, run: (b: Booth) => deleteAccount(b), gone: (b: Booth) => !accountLeft(b) },
];

describe.each(erasures)('$name', ({ mode, run, gone }) => {
  it('goes ahead with no export when the account holds no bookkeeping records', async () => {
    const b = await booth();
    await addProduct(b);
    expect(await verdictFor(b, mode)).toMatchObject({ allowed: true, reason: 'nothing-to-keep', records: [] });

    expect((await run(b)).statusCode).toBe(200);
    expect(gone(b)).toBe(true);
  });

  it('goes ahead with no export when every sale is past its retention period', async () => {
    const b = await booth();
    await sell(b, Date.UTC(THIS_YEAR - 11, 5, 1));
    expect(await verdictFor(b, mode)).toMatchObject({ allowed: true, reason: 'nothing-to-keep', years: 10 });

    expect((await run(b)).statusCode).toBe(200);
    expect(gone(b)).toBe(true);
  });

  it('is refused while sales inside the period were never exported, and says so in words and as data', async () => {
    const b = await booth();
    await sell(b, Date.now());
    await sell(b, Date.UTC(THIS_YEAR - 11, 5, 1));

    const res = await run(b);

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'retention', reason: 'export-needed', allowed: false, years: 10, lastExportAt: null, records: [{ table: 'ops', rows: 1 }] });
    expect(res.json().message).toBe('1 bookkeeping record here is still inside the 10 years you have to keep it. Download everything for your records first.');
    expect(gone(b)).toBe(false);
    expect(opsLeft(b)).toBe(2);
  });

  it('goes ahead once a complete export holds every record as it is now', async () => {
    const b = await booth();
    await sell(b, Date.now());
    await exportAll(b);
    expect(await verdictFor(b, mode)).toMatchObject({ allowed: true, reason: 'exported', changed: [] });

    expect((await run(b)).statusCode).toBe(200);
    expect(gone(b)).toBe(true);
  });

  it('is refused when a sale was made after the export, and names what changed', async () => {
    const b = await booth();
    await sell(b, Date.now());
    await exportAll(b);
    await sell(b, Date.now());

    const res = await run(b);

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'retention', reason: 'export-outdated', changed: [{ table: 'ops', rows: 2 }] });
    expect(res.json().lastExportAt).toBeGreaterThan(0);
    expect(res.json().message).toContain('some changed after your last download');
    expect(gone(b)).toBe(false);
    // A fresh export covers the new sale too.
    await exportAll(b);
    expect((await run(b)).statusCode).toBe(200);
  });

  it('is refused when a sale was taken back after the export', async () => {
    const b = await booth();
    const id = await sell(b, Date.now());
    await exportAll(b);
    await b.app.inject({ method: 'POST', url: '/api/sync/push', headers: b.headers, payload: { deviceId: 'till', ops: [{ opId: 'op-revert-000000', deviceId: 'till', ts: Date.now(), type: 'tx.revert', payload: { id, revertedAt: Date.now() } }] } });

    expect((await run(b)).json()).toMatchObject({ reason: 'export-outdated' });
  });

  it('does not ask for a new export over changes that are no bookkeeping records', async () => {
    const b = await booth();
    await sell(b, Date.now());
    await exportAll(b);
    await addProduct(b);

    expect((await run(b)).statusCode).toBe(200);
  });

  it('does not count an export that was started but never finished', async () => {
    const b = await booth();
    await sell(b, Date.now());
    await exportAll(b);
    b.app.zollify.db.prepare('UPDATE account_exports SET completedAt = NULL').run();

    expect((await run(b)).json()).toMatchObject({ reason: 'export-needed' });
  });

  it("does not count another account's export", async () => {
    const b = await booth();
    await sell(b, Date.now());
    await exportAll(b);
    b.app.zollify.db.prepare("INSERT INTO accounts (id, name, createdAt) VALUES ('other', 'Other', 1)").run();
    b.app.zollify.db.prepare("UPDATE account_exports SET accountId = 'other'").run();

    expect((await run(b)).json()).toMatchObject({ reason: 'export-needed' });
  });
});

describe('what the client says', () => {
  it('is not believed: the old "a backup was saved" flag erases nothing', async () => {
    const b = await booth();
    await sell(b, Date.now());

    const res = await wipe(b, { archived: true, confirm: true });

    expect(res.statusCode).toBe(409);
    expect(opsLeft(b)).toBe(1);
  });

  it('is still asked: a wipe that takes exported records needs the caller to confirm it', async () => {
    const b = await booth();
    await sell(b, Date.now());
    await exportAll(b);

    const unconfirmed = await wipe(b, {});

    expect(unconfirmed.statusCode).toBe(409);
    expect(unconfirmed.json()).toMatchObject({ error: 'retention', reason: 'confirm-needed', allowed: false });
    expect(opsLeft(b)).toBe(1);
    expect((await wipe(b, { confirm: true })).json()).toMatchObject({ ok: true, removedOps: 1 });
  });
});

describe('the retention period', () => {
  const setProfile = (b: Booth, profile: object): void => {
    b.app.zollify.db.prepare('UPDATE accounts SET profile = ? WHERE id = ?').run(JSON.stringify(profile), b.accountId);
  };

  it('follows the country of the business: a Danish booth keeps five years', async () => {
    const b = await booth();
    setProfile(b, { artist: { countryOfOrigin: 'Denmark' } });
    await sell(b, Date.UTC(THIS_YEAR - 6, 5, 1));

    expect(await verdictFor(b, 'wipe')).toMatchObject({ allowed: true, reason: 'nothing-to-keep', years: 5, countries: ['DK'] });
  });

  it('is the longest of the countries the business answers to', async () => {
    const b = await booth();
    setProfile(b, { artist: { countryOfOrigin: 'Denmark' }, vat: { vatNumbers: [{ country: 'DE', number: 'DE123456789' }] } });
    await sell(b, Date.UTC(THIS_YEAR - 6, 5, 1));

    expect(await verdictFor(b, 'wipe')).toMatchObject({ allowed: false, reason: 'export-needed', years: 10, countries: ['DK', 'DE'] });
  });

  it('runs to the end of the calendar year: a sale from the last year inside it still counts', async () => {
    const b = await booth();
    await sell(b, Date.UTC(THIS_YEAR - 10, 0, 1));

    expect(await verdictFor(b, 'delete')).toMatchObject({ allowed: false, records: [{ table: 'ops', rows: 1 }] });
  });

  it('is only told to an owner or admin', async () => {
    const b = await booth();
    const invite = await b.app.inject({ method: 'POST', url: '/api/invites', headers: b.headers, payload: { role: 'member' } });
    const reg = await b.app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'helper@example.test', password: PASSWORD, inviteCode: invite.json().code } });

    const res = await b.app.inject({ method: 'GET', url: '/api/account/retention?for=wipe', headers: { authorization: `Bearer ${reg.json().accessToken}` } });

    expect(res.statusCode).toBe(403);
  });
});
