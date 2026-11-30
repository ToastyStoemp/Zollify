import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildGateway } from '@zollify/server-core';
import { taxServerModule } from '../modules/tax/index';
import { strFromU8, unzipSync } from 'fflate';

/**
 * The server half without any real provider: secrets stay secret, mock mode
 * feeds the importer, a dry run builds a correct voucher, the ledger sums, and
 * cash comes from the account's own sales.
 */

const OWNER_EMAIL = 'owner@example.test';
const OWNER_PASSWORD = 'correct horse battery staple';
const SECRET = 'test-secret-value-long-enough-for-signing';

let app: FastifyInstance;
let dataDir: string;
let token: string;
const auth = () => ({ authorization: `Bearer ${token}` });
const M = '/api/m/tax';

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'zollify-tax-'));
  process.env.OWNER_EMAIL = OWNER_EMAIL;
  process.env.OWNER_PASSWORD = OWNER_PASSWORD;
  process.env.REQUIRE_CAPTCHA = '0';
  app = await buildGateway({
    dataDir,
    moduleStoreDir: join(dataDir, 'modules'),
    jwtSecret: SECRET,
    serverModules: [taxServerModule(SECRET)],
    defaultModules: ['tax'],
    allowedOrigins: [],
    requireHttps: false,
    trustProxy: false,
    logLevel: 'silent',
  });
  await app.ready();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: OWNER_EMAIL, password: OWNER_PASSWORD, deviceName: 'Test' } });
  token = login.json().accessToken;

  // One event and two sales - one cash, one card, one reverted - through the real sync path.
  const op = (opId: string, type: string, payload: unknown) => ({ opId: opId.padEnd(16, '0'), deviceId: 'dev-1', ts: 1, type, payload });
  const tx = (id: string, kind: 'cash' | 'card', amount: number) => ({
    id, eventId: 'ev-1', deviceId: 'dev-1', timestamp: 1, method: kind, payments: [{ kind, amount }], items: [], discounts: [], total: amount, currency: 'EUR',
  });
  const push = await app.inject({
    method: 'POST',
    url: '/api/sync/push',
    headers: auth(),
    payload: {
      deviceId: 'dev-1',
      ops: [
        op('ev', 'event.upsert', { id: 'ev-1', name: 'Leipzig Con', dateStart: '2026-03-07', dateEnd: '2026-03-08', venue: { country: 'Germany' }, currency: 'EUR', status: 'closed', updatedAt: 1 }),
        op('t1', 'tx.create', tx('t1', 'cash', 40)),
        op('t2', 'tx.create', tx('t2', 'card', 25)),
        op('t3', 'tx.create', tx('t3', 'cash', 99)),
        op('r3', 'tx.revert', { id: 't3', revertedAt: 2, revertedBy: 'r3' }),
      ],
    },
  });
  expect(push.statusCode).toBe(200);
});

describe('the year in review', () => {
  it('has no materials figure without Sourcing', async () => {
    const res = await app.inject({ method: 'GET', url: `${M}/year/2026`, headers: auth() });
    expect(res.json()).toEqual({ materials: { spent: 0, orders: 0, byType: {} }, waste: { qty: 0, cost: 0, byMaterial: [] } });
  });
});

afterAll(async () => {
  try {
    app.zollify?.db?.close();
  } catch {
    /* closed */
  }
  await app.close();
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* temp */
  }
  delete process.env.OWNER_EMAIL;
  delete process.env.OWNER_PASSWORD;
  delete process.env.REQUIRE_CAPTCHA;
});

describe('tax module', () => {
  it('stores secrets encrypted and never echoes them', async () => {
    const put = await app.inject({
      method: 'PUT',
      url: `${M}/config`,
      headers: auth(),
      payload: { set: { LEXWARE_API_KEY: 'lx-secret-123', LEXWARE_DOMESTIC_VAT: '19' } },
    });
    expect(put.statusCode).toBe(200);
    const values = put.json().values;
    expect(values.LEXWARE_API_KEY).toBeUndefined();
    expect(values.LEXWARE_API_KEY__set).toBe(true);
    expect(values.LEXWARE_DOMESTIC_VAT).toBe('19');

    const row = app.zollify.db.prepare('SELECT blob FROM tax_config').get() as { blob: string };
    expect(row.blob).not.toContain('lx-secret-123');
    expect(row.blob.startsWith('v1.')).toBe(true);
  });

  it('keeps a saved secret when the field is left blank, and clears it on request', async () => {
    await app.inject({ method: 'PUT', url: `${M}/config`, headers: auth(), payload: { set: { LEXWARE_API_KEY: '' } } });
    let cfg = await app.inject({ method: 'GET', url: `${M}/config`, headers: auth() });
    expect(cfg.json().values.LEXWARE_API_KEY__set).toBe(true);
    await app.inject({ method: 'PUT', url: `${M}/config`, headers: auth(), payload: { clear: ['LEXWARE_API_KEY'] } });
    cfg = await app.inject({ method: 'GET', url: `${M}/config`, headers: auth() });
    expect(cfg.json().values.LEXWARE_API_KEY__set).toBe(false);
  });

  it('serves mock transactions from every source when nothing is configured', async () => {
    const st = await app.inject({ method: 'GET', url: `${M}/status`, headers: auth() });
    expect(st.json().mypos.mode).toBe('mock');
    const my = await app.inject({ method: 'GET', url: `${M}/mypos/transactions?from=2026-03-01&to=2026-03-31`, headers: auth() });
    expect(my.json().transactions.length).toBeGreaterThan(0);
    expect(my.json().transactions[0]).toMatchObject({ source: 'mypos', type: 'Payment' });
    const sh = await app.inject({ method: 'GET', url: `${M}/shopify/orders?from=2026-03-01&to=2026-03-31`, headers: auth() });
    expect(sh.json().orders.some((o: { isOnline: boolean }) => o.isOnline)).toBe(true);
    const su = await app.inject({ method: 'GET', url: `${M}/sumup/transactions?from=2026-03-01&to=2026-03-31`, headers: auth() });
    expect(su.json().transactions.some((t: { type: string }) => t.type === 'Fee')).toBe(true);
  });

  it('rejects a malformed range', async () => {
    const res = await app.inject({ method: 'GET', url: `${M}/mypos/transactions?from=march&to=april`, headers: auth() });
    expect(res.statusCode).toBe(400);
  });

  it('builds a gross revenue voucher on a dry run without touching Lexware', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `${M}/lexware/book`,
      headers: auth(),
      payload: {
        kind: 'revenue',
        dryRun: true,
        voucherNumber: 'PN_2026_03_001_P',
        totalGrossAmount: 119,
        event: { name: 'Leipzig Con', country: 'Germany', startDate: '2026-03-07', endDate: '2026-03-08', vatRate: 19 },
      },
    });
    expect(res.statusCode).toBe(200);
    const v = res.json().voucher;
    expect(v.type).toBe('salesinvoice');
    expect(v.totalGrossAmount).toBe(119);
    expect(v.totalTaxAmount).toBe(19);
    expect(v.voucherDate).toMatch(/^2026-03-07T00:00:00\.000\+01:00$/);
    expect(res.json().customerName).toBe('Revenue - Leipzig Con');
  });

  it('refuses a fees voucher until a fee category is set', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `${M}/lexware/book`,
      headers: auth(),
      payload: { kind: 'fees', dryRun: true, voucherNumber: 'PN_2026_03_F', voucherDate: '2026-03-28', totalGrossAmount: 12.5 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toMatch(/fee expense category/i);
  });

  it('refuses a live booking with no API key rather than failing at Lexware', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `${M}/lexware/book`,
      headers: auth(),
      payload: { kind: 'revenue', dryRun: false, voucherNumber: 'X', totalGrossAmount: 1, voucherDate: '2026-03-07', taxRatePercent: 0 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('not_configured');
  });

  it('reads cash for an event from the op-log, skipping reverted sales', async () => {
    const res = await app.inject({ method: 'GET', url: `${M}/events/ev-1/cash`, headers: auth() });
    expect(res.json()).toMatchObject({ cash: 40, count: 1, currency: 'EUR' });
  });

  it('keeps a ledger and folds it into a per-event P&L', async () => {
    const add = await app.inject({
      method: 'POST',
      url: `${M}/ledger/expenses`,
      headers: auth(),
      payload: { eventId: 'ev-1', category: 'accommodation', amount: 12.34, currency: 'EUR', date: '2026-03-06', vendor: 'Hotel' },
    });
    expect(add.statusCode).toBe(201);
    const id = add.json().expense.id;

    const pdf = Buffer.from('%PDF-1.4 test').toString('base64');
    const att = await app.inject({ method: 'POST', url: `${M}/ledger/expenses/${id}/invoice`, headers: auth(), payload: { base64: pdf, filename: 'hotel.pdf' } });
    expect(att.json().expense.invoice.filename).toBe('hotel.pdf');
    const back = await app.inject({ method: 'GET', url: `${M}/ledger/expenses/${id}/invoice`, headers: auth() });
    expect(back.json().base64).toBe(pdf);

    const pnl = await app.inject({ method: 'GET', url: `${M}/ledger/pnl`, headers: auth() });
    const row = pnl.json().rows.find((r: { eventId: string }) => r.eventId === 'ev-1');
    // 40 cash + 25 card, the reverted 99 excluded; minus the hotel.
    expect(row).toMatchObject({ revenue: 65, expenses: 12.34, margin: 52.66, expenseCount: 1, unbooked: 1 });
    expect(row.byCategory.accommodation).toBe(12.34);
  });

  it('is off for the invoice reader until a key is saved', async () => {
    const res = await app.inject({ method: 'POST', url: `${M}/ledger/parse`, headers: auth(), payload: { base64: 'AAAA' } });
    expect(res.statusCode).toBe(503);
  });
});

describe('costs worked out from the event', () => {
  it('splits a shared cost across events by their days, whole cents, and remembers how', async () => {
    const ops = (ids: string[]) => ids.map((id, i) => ({ opId: `op-shared-${id}`.padEnd(16, '0'), deviceId: 'dev-1', ts: 10 + i, type: 'event.upsert', payload: { id, name: id, venue: {}, currency: 'EUR', status: 'closed', updatedAt: 10 + i, dateStart: '2026-06-01', dateEnd: i === 0 ? '2026-06-03' : '2026-06-01' } }));
    await app.inject({ method: 'POST', url: '/api/sync/push', headers: auth(), payload: { deviceId: 'dev-1', ops: ops(['ev-long', 'ev-short']) } });
    const res = await app.inject({ method: 'POST', url: `${M}/ledger/expenses/shared`, headers: auth(), payload: { eventIds: ['ev-long', 'ev-short'], method: 'days', category: 'insurance', amount: 100, currency: 'EUR', date: '2026-06-01', vendor: 'Allianz', note: 'Liability' } });
    expect(res.statusCode).toBe(201);
    const made = res.json().expenses as { eventId: string; amount: number; note: string; detail: { kind: string; of: number } }[];
    expect(made.map((e) => [e.eventId, e.amount])).toEqual([['ev-long', 75], ['ev-short', 25]]);
    expect(made[0]!.note).toBe('Liability · Share of 100.00 EUR split by days over 2 events');
    expect(made[0]!.detail).toMatchObject({ kind: 'shared', method: 'days', total: 100, of: 2 });
    expect((made[0]!.detail as unknown as { groupId: string }).groupId).toBe((made[1]!.detail as unknown as { groupId: string }).groupId);
    expect((await app.inject({ method: 'POST', url: `${M}/ledger/expenses/shared`, headers: auth(), payload: { eventIds: ['nope'], amount: 1 } })).statusCode).toBe(400);
  });

  it('keeps the calculation of a per diem or mileage expense, and refuses a malformed one', async () => {
    const detail = { kind: 'perdiem', country: 'DK', start: '2026-03-05', end: '2026-03-07', people: 2, rate: { full: 75, reduced: 50 }, year: 2025 };
    const add = await app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: auth(), payload: { eventId: 'ev-1', category: 'perdiem', amount: 350, currency: 'EUR', date: '2026-03-05', detail } });
    expect(add.statusCode).toBe(201);
    expect(add.json().expense.detail).toEqual(detail);
    const list = await app.inject({ method: 'GET', url: `${M}/ledger/expenses?eventId=ev-1`, headers: auth() });
    expect(list.json().expenses.find((e: { id: string }) => e.id === add.json().expense.id).detail).toEqual(detail);
    expect(list.json().categories.map((c: { id: string }) => c.id)).toContain('mileage');
    const bad = await app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: auth(), payload: { eventId: 'ev-1', category: 'perdiem', amount: 1, detail: { kind: 'perdiem', people: 'two' } } });
    expect(bad.statusCode).toBe(400);
  });

  it('starts the rate table from the defaults for the home country, takes corrections, and resets', async () => {
    const first = await app.inject({ method: 'GET', url: `${M}/ledger/rates`, headers: auth() });
    expect(first.json().rates).toMatchObject({ homeCountry: 'DE', domestic: { full: 28, reduced: 14 }, mileagePerKm: 0.3 });
    expect(first.json().defaults).toEqual(['DE', 'BE']);
    const edited = { ...first.json().rates, domestic: { full: 30, reduced: 15 }, year: 2026 };
    expect((await app.inject({ method: 'PUT', url: `${M}/ledger/rates`, headers: auth(), payload: edited })).json().rates.domestic).toEqual({ full: 30, reduced: 15 });
    expect((await app.inject({ method: 'GET', url: `${M}/ledger/rates`, headers: auth() })).json().rates.year).toBe(2026);
    expect((await app.inject({ method: 'PUT', url: `${M}/ledger/rates`, headers: auth(), payload: { ...edited, mileagePerKm: -1 } })).statusCode).toBe(400);
    const reset = await app.inject({ method: 'POST', url: `${M}/ledger/rates/reset`, headers: auth(), payload: { homeCountry: 'BE' } });
    expect(reset.json().rates).toMatchObject({ homeCountry: 'BE', domestic: { full: 20.8 } });
  });

  it('keeps the share of the profit to put aside for taxes, starting at the default', async () => {
    expect((await app.inject({ method: 'GET', url: `${M}/ledger/set-aside`, headers: auth() })).json().settings).toEqual({ incomeRate: 30 });
    expect((await app.inject({ method: 'PUT', url: `${M}/ledger/set-aside`, headers: auth(), payload: { incomeRate: 42 } })).json().settings).toEqual({ incomeRate: 42 });
    expect((await app.inject({ method: 'GET', url: `${M}/ledger/set-aside`, headers: auth() })).json().settings).toEqual({ incomeRate: 42 });
    expect((await app.inject({ method: 'PUT', url: `${M}/ledger/set-aside`, headers: auth(), payload: { incomeRate: 120 } })).statusCode).toBe(400);
  });
});

describe('automatic per diems', () => {
  const op = (opId: string, type: string, payload: unknown) => ({ opId: opId.padEnd(16, '0'), deviceId: 'dev-1', ts: 2, type, payload });
  const closed = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id, dateStart: '2026-04-10', dateEnd: '2026-04-12', venue: { country: 'Germany' }, currency: 'EUR', status: 'closed', updatedAt: 2, ...extra });
  const perDiemsOn = async (eventId: string) => (await app.inject({ method: 'GET', url: `${M}/ledger/expenses?eventId=${eventId}`, headers: auth() })).json().expenses.filter((e: { category: string }) => e.category === 'perdiem');
  const settle = () => new Promise((r) => setTimeout(r, 40));

  it('turning the setting on gives the closed events their per diems, and says how many', async () => {
    // Closed before the setting existed, a store and the test event alongside; ev-1 has a per diem already.
    await app.inject({ method: 'POST', url: '/api/sync/push', headers: auth(), payload: { deviceId: 'dev-1', ops: [op('ea', 'event.upsert', closed('ev-auto')), op('es', 'event.upsert', closed('ev-shop', { kind: 'store' })), op('et', 'event.upsert', closed('ev-test', { test: true }))] } });
    await settle();
    expect(await perDiemsOn('ev-auto')).toEqual([]);

    const rates = (await app.inject({ method: 'POST', url: `${M}/ledger/rates/reset`, headers: auth(), payload: { homeCountry: 'DE' } })).json().rates;
    const saved = await app.inject({ method: 'PUT', url: `${M}/ledger/rates`, headers: auth(), payload: { ...rates, auto: { on: true, people: 2, travelDays: true, from: '2026-01-01' } } });
    expect(saved.statusCode).toBe(200);
    // Other closed events from the tests above get theirs too.
    expect(saved.json().added).toBeGreaterThanOrEqual(1);
    const [pd] = await perDiemsOn('ev-auto');
    // 9 to 13 April for two: three full days at 28 and two travel days at 14, twice.
    expect(pd).toMatchObject({ amount: 224, currency: 'EUR', date: '2026-04-09', createdBy: null, paidFrom: null, detail: { kind: 'perdiem', country: 'DE', start: '2026-04-09', end: '2026-04-13', people: 2, auto: true } });
    expect(pd.note).toContain('Per diems 2026-04-09 to 2026-04-13');
    expect(await perDiemsOn('ev-shop')).toEqual([]);
    expect(await perDiemsOn('ev-test')).toEqual([]);
    expect(await perDiemsOn('ev-1')).toHaveLength(1);
    // Saving again adds nothing more.
    expect((await app.inject({ method: 'PUT', url: `${M}/ledger/rates`, headers: auth(), payload: saved.json().rates })).json().added).toBe(0);
  });

  it('an event closing gets its per diem; one deleted stays gone', async () => {
    await app.inject({ method: 'POST', url: '/api/sync/push', headers: auth(), payload: { deviceId: 'dev-1', ops: [op('eb', 'event.upsert', closed('ev-later', { status: 'active' }))] } });
    await settle();
    expect(await perDiemsOn('ev-later')).toEqual([]);
    await app.inject({ method: 'POST', url: '/api/sync/push', headers: auth(), payload: { deviceId: 'dev-1', ops: [op('eb2', 'event.upsert', closed('ev-later', { updatedAt: 3 }))] } });
    await settle();
    const [pd] = await perDiemsOn('ev-later');
    expect(pd).toMatchObject({ amount: 224, detail: { auto: true } });

    expect((await app.inject({ method: 'DELETE', url: `${M}/ledger/expenses/${pd.id}`, headers: auth() })).statusCode).toBe(200);
    await app.inject({ method: 'POST', url: '/api/sync/push', headers: auth(), payload: { deviceId: 'dev-1', ops: [op('eb3', 'event.upsert', closed('ev-later', { updatedAt: 4, notes: 'stand 12' }))] } });
    await settle();
    expect(await perDiemsOn('ev-later')).toEqual([]);

    // Off again: a new closing adds nothing.
    const rates = (await app.inject({ method: 'GET', url: `${M}/ledger/rates`, headers: auth() })).json().rates;
    await app.inject({ method: 'PUT', url: `${M}/ledger/rates`, headers: auth(), payload: { ...rates, auto: { ...rates.auto, on: false } } });
    await app.inject({ method: 'POST', url: '/api/sync/push', headers: auth(), payload: { deviceId: 'dev-1', ops: [op('ec', 'event.upsert', closed('ev-off'))] } });
    await settle();
    expect(await perDiemsOn('ev-off')).toEqual([]);
  });

  it('a food expense on a covered day is flagged in the accountant export', async () => {
    await app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: auth(), payload: { eventId: 'ev-auto', category: 'food', amount: 4.5, currency: 'EUR', date: '2026-04-11', vendor: 'Hotdog stand' } });
    await app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: auth(), payload: { eventId: 'ev-auto', category: 'food', amount: 7, currency: 'EUR', date: '2026-04-20', vendor: 'Bakery' } });
    const res = await app.inject({ method: 'GET', url: `${M}/export?from=2026-04-01&to=2026-04-30`, headers: auth() });
    const lines = strFromU8(unzipSync(Buffer.from(res.json().base64, 'base64'))['expenses.csv']!).trim().split('\n');
    expect(lines[0]).toContain(',Paid with,Per diem covers it,Added by,');
    expect(lines.find((l) => l.includes('Hotdog stand'))).toMatch(/,yes,/);
    expect(lines.find((l) => l.includes('Bakery'))).not.toMatch(/,yes,/);
  });
});

describe('expenses from staff', () => {
  let staff = '';
  const as = (t: string) => ({ authorization: `Bearer ${t}` });
  const pdf = Buffer.from('%PDF-1.4 receipt').toString('base64');

  it('lets staff add an expense, kept with their name, and read the categories', async () => {
    const invite = await app.inject({ method: 'POST', url: '/api/invites', headers: auth(), payload: { role: 'member' } });
    staff = (await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'helper@example.test', password: OWNER_PASSWORD, inviteCode: invite.json().code } })).json().accessToken;
    expect((await app.inject({ method: 'GET', url: `${M}/ledger/categories`, headers: as(staff) })).json().categories.map((c: { id: string }) => c.id)).toContain('food');
    const add = await app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: as(staff), payload: { eventId: 'ev-1', category: 'food', amount: 15, currency: 'EUR', date: '2026-03-07', vendor: 'Snacks', detail: { kind: 'perdiem', country: 'DE', start: '2026-03-07', end: '2026-03-08', people: 9, rate: { full: 99, reduced: 99 }, year: 2026 } } });
    expect(add.statusCode).toBe(201);
    expect(add.json().expense).toMatchObject({ amount: 15, category: 'food', detail: null, createdBy: { email: 'helper@example.test' } });
    // Their receipt, once.
    const id = add.json().expense.id;
    expect((await app.inject({ method: 'POST', url: `${M}/ledger/expenses/${id}/invoice`, headers: as(staff), payload: { base64: pdf, filename: 'snacks.pdf' } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `${M}/ledger/expenses/${id}/invoice`, headers: as(staff), payload: { base64: pdf, filename: 'other.pdf' } })).statusCode).toBe(403);
  });

  it('keeps the books, and changing or deleting, to admins', async () => {
    expect((await app.inject({ method: 'GET', url: `${M}/ledger/expenses?eventId=ev-1`, headers: as(staff) })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `${M}/ledger/pnl`, headers: as(staff) })).statusCode).toBe(403);
    const list = (await app.inject({ method: 'GET', url: `${M}/ledger/expenses?eventId=ev-1`, headers: auth() })).json().expenses;
    const theirs = list.find((e: { vendor: string }) => e.vendor === 'Snacks');
    const mine = list.find((e: { vendor: string }) => e.vendor === 'Hotel');
    expect(theirs.createdBy.email).toBe('helper@example.test');
    expect((await app.inject({ method: 'PUT', url: `${M}/ledger/expenses/${theirs.id}`, headers: as(staff), payload: { ...theirs, amount: 1 } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: `${M}/ledger/expenses/${theirs.id}`, headers: as(staff) })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: `${M}/ledger/expenses/${mine.id}/invoice`, headers: as(staff), payload: { base64: pdf, filename: 'x.pdf' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'DELETE', url: `${M}/ledger/expenses/${theirs.id}`, headers: auth() })).statusCode).toBe(200);
  });
});

describe('the accountant export', () => {
  it('zips the period\'s sales, their lines, the expenses and the invoices, with a README', async () => {
    const add = await app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: auth(), payload: { eventId: 'ev-1', category: 'booth', amount: 150, currency: 'EUR', date: '2026-03-01', vendor: 'Messe Leipzig', note: 'table 12' } });
    const id = add.json().expense.id as string;
    const pdf = Buffer.from('%PDF-1.4\nhello\n');
    expect((await app.inject({ method: 'POST', url: `${M}/ledger/expenses/${id}/invoice`, headers: auth(), payload: { base64: pdf.toString('base64'), filename: 'Rechnung.PDF' } })).statusCode).toBe(200);
    await app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: auth(), payload: { eventId: '', category: 'insurance', amount: 60, currency: 'EUR', date: '2027-01-10', vendor: 'Later' } });

    // The test sales are stamped at the epoch, so the period starts there.
    const res = await app.inject({ method: 'GET', url: `${M}/export?from=1970-01-01&to=2026-12-31`, headers: auth() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ filename: 'zollify-books-1970-01-01-to-2026-12-31.zip', counts: { sales: 3, lines: 0 } });
    expect(res.json().counts.expenses).toBeGreaterThanOrEqual(1);
    const files = unzipSync(Buffer.from(res.json().base64, 'base64'));
    expect(Object.keys(files)).toEqual(expect.arrayContaining(['README.txt', 'expenses.csv', `invoices/2026-03-01_Messe-Leipzig_${id.slice(0, 8)}.pdf`, 'sale-lines.csv', 'sales.csv']));
    const sales = strFromU8(files['sales.csv']!).trim().split('\n');
    expect(sales[0]).toBe('Date,Time (UTC),Receipt,Event,Country,Status,Payment,Currency,Gross,VAT,Net,Book currency,Book total,Sale id');
    expect(sales.slice(1)).toEqual([
      '1970-01-01,00:00:00,t1,Leipzig Con,Germany,sold,cash,EUR,40,0,40,EUR,40,t1',
      '1970-01-01,00:00:00,t2,Leipzig Con,Germany,sold,card,EUR,25,0,25,EUR,25,t2',
      '1970-01-01,00:00:00,t3,Leipzig Con,Germany,reverted,cash,EUR,99,0,99,EUR,99,t3',
    ]);
    const expenses = strFromU8(files['expenses.csv']!).trim().split('\n');
    expect(expenses).toContain(`2026-03-01,Booth / table fee,Messe Leipzig,table 12,150,EUR,Leipzig Con,invoices/2026-03-01_Messe-Leipzig_${id.slice(0, 8)}.pdf,,,,${OWNER_EMAIL},${id}`);
    expect(expenses.some((l) => l.startsWith('2027-01-10'))).toBe(false);
    expect(Buffer.from(files[`invoices/2026-03-01_Messe-Leipzig_${id.slice(0, 8)}.pdf`]!)).toEqual(pdf);
    expect(strFromU8(files['README.txt']!)).toContain('sales.csv       One row per sale (3)');

    expect((await app.inject({ method: 'GET', url: `${M}/export?from=2026-12-31&to=2026-01-01`, headers: auth() })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `${M}/export?from=2026-1-1&to=2026-12-31`, headers: auth() })).statusCode).toBe(400);
  });
});
