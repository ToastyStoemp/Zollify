import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { importFigures, type ImportFigures } from '@zollify/shared';
import { reduceTransactions } from '../reduce';
import { openTeam, PASSWORD, type Person, type Team } from './team-kit';

/**
 * A phone-only shop moving into a sync account (routes/sync-import.ts): only
 * into an empty account, by its owner, locked against other devices while it
 * runs, a chunk sent twice stores nothing twice, the seller is the importing
 * owner, no webhook or bell hears the old sales, and the lock lifts only when
 * the server holds what the phone holds.
 */

let team: Team;
const PHONE = 'phone-moving-in';

let n = 0;
const id = (kind: string) => `${kind}-${String(++n).padStart(6, '0')}-import-test`;
const product = (pid: string, updatedAt = 1) => ({ opId: id('op'), deviceId: PHONE, ts: n, type: 'product.upsert', payload: { id: pid, title: `Print ${pid}`, price: 20, forSale: true, updatedAt } });
const event = (eid: string) => ({ opId: id('op'), deviceId: PHONE, ts: n, type: 'event.upsert', payload: { id: eid, name: 'Summer fair', venue: {}, currency: 'CHF', status: 'active', updatedAt: 1 } });
const stock = (eid: string, pid: string) => ({ opId: id('op'), deviceId: PHONE, ts: n, type: 'stock.set', payload: { eventId: eid, productId: pid, variantId: '', broughtQty: 5, updatedAt: 1 } });
const sale = (txId: string, eid: string, total: number, title = 'Print') => ({
  opId: id('op'),
  deviceId: PHONE,
  ts: n,
  type: 'tx.create',
  payload: {
    id: txId,
    eventId: eid,
    deviceId: PHONE,
    timestamp: 1_700_000_000_000 + n,
    method: 'cash',
    payments: [{ kind: 'cash', amount: total }],
    items: [{ pid: 'p1', vid: null, title, qty: 1, unitPrice: total, lineTotal: total }],
    discounts: [],
    total,
    currency: 'CHF',
    soldBy: { userId: 'local-owner', email: null },
  },
});
const revert = (txId: string) => ({ opId: id('op'), deviceId: PHONE, ts: n, type: 'tx.revert', payload: { id: txId, revertedAt: 1_700_000_100_000, revertedBy: 'local-op' } });

/** A new account of its own, registered openly: its first person is its lead admin. */
async function newAccount(email: string): Promise<Person> {
  const reg = await team.app.inject({ method: 'POST', url: '/api/auth/register', payload: { email, password: PASSWORD, accountName: 'Moved shop' } });
  if (reg.statusCode !== 200) throw new Error(`register ${email}: ${reg.statusCode} ${reg.body}`);
  return team.signIn(email, PHONE);
}

const start = (who: Person, deviceId = PHONE) => team.call(who, 'POST', '/api/sync/import/start', { deviceId });
const chunk = (who: Person, importId: string, ops: unknown[], deviceId = PHONE) => team.call(who, 'POST', '/api/sync/import', { importId, deviceId, ops });
const status = async (who: Person) => (await team.call(who, 'GET', '/api/sync/import/status')).json();
const opsOf = (accountId: string, type?: string) =>
  team.app.zollify.db.prepare(`SELECT opId, deviceId, type, payload FROM ops WHERE accountId = ?${type ? ' AND type = ?' : ''} ORDER BY seq`).all(...(type ? [accountId, type] : [accountId])) as {
    opId: string;
    deviceId: string;
    type: string;
    payload: string;
  }[];

beforeAll(async () => {
  process.env.REGISTRATION_OPEN = '1';
  team = await openTeam();
});
afterAll(async () => {
  delete process.env.REGISTRATION_OPEN;
  await team.close();
});

describe('which account a shop may move into', () => {
  it('an empty one: an account with a product in it is refused in plain words', async () => {
    const busy = await newAccount('busy@import.test');
    expect(await status(busy)).toEqual({ state: 'empty' });
    // Settings alone do not count: a fresh account may have some.
    expect((await team.call(busy, 'POST', '/api/sync/push', { deviceId: 'tablet', ops: [{ opId: id('op'), deviceId: 'tablet', ts: 1, type: 'setting.upsert', payload: { key: 'k', value: 1, updatedAt: 1 } }] })).statusCode).toBe(200);
    expect(await status(busy)).toEqual({ state: 'empty' });
    expect((await team.call(busy, 'POST', '/api/sync/push', { deviceId: 'tablet', ops: [{ ...product('p-busy'), deviceId: 'tablet' }] })).statusCode).toBe(200);
    expect(await status(busy)).toEqual({ state: 'has-data' });
    const refused = await start(busy);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toMatch(/only move into a new, empty account/);
  });

  it('only by its owner or lead admin, never by staff', async () => {
    const staff = await team.join('staff@import.test', 'member');
    expect((await team.call(staff, 'GET', '/api/sync/import/status')).statusCode).toBe(403);
    expect((await start(staff)).statusCode).toBe(403);
  });
});

describe('a move', () => {
  let mover: Person;
  let importId = '';
  const events = [event('e-summer')];
  const products = [product('p1'), product('p2')];
  const stocks = [stock('e-summer', 'p1')];
  const sales = [sale('t1', 'e-summer', 20), sale('t2', 'e-summer', 35.5), sale('t3', 'e-summer', 12)];
  const reverts = [revert('t3')];

  beforeAll(async () => {
    mover = await newAccount('mover@import.test');
  });

  it('locks the account: one move, from one phone, and other devices wait', async () => {
    const res = await start(mover);
    expect(res.statusCode).toBe(200);
    importId = res.json().importId;
    expect(await status(mover)).toMatchObject({ state: 'importing', importId, deviceId: PHONE });
    // The same phone after being killed: the same move.
    expect((await start(mover)).json()).toMatchObject({ importId, resumed: true });
    // Another phone may not join in.
    expect((await start(mover, 'other-phone')).statusCode).toBe(409);
    // A tablet already signed in waits, told why; nothing of its push is stored.
    const push = await team.call(mover, 'POST', '/api/sync/push', { deviceId: 'tablet', ops: [{ ...product('p-tablet'), deviceId: 'tablet' }] });
    expect(push.statusCode).toBe(423);
    expect(push.json().error).toMatch(/being filled from a phone/);
    expect(opsOf(mover.accountId).filter((o) => o.deviceId === 'tablet')).toHaveLength(0);
  });

  it('stores a chunk sent twice once, and tells no webhook or bell about old sales', async () => {
    const onOps = vi.spyOn(team.app.zollify.webhooks, 'onOps');
    const first = await chunk(mover, importId, [...products, ...events, ...stocks]);
    expect(first.json()).toMatchObject({ accepted: 4, duplicates: 0 });
    const again = await chunk(mover, importId, [...products, ...events, ...stocks]);
    expect(again.json()).toMatchObject({ accepted: 0, duplicates: 4 });
    // A dropped connection mid-upload: the first sale arrived, the phone resends from it.
    expect((await chunk(mover, importId, sales.slice(0, 2))).json().accepted).toBe(2);
    expect((await chunk(mover, importId, [...sales.slice(1), ...reverts])).json()).toMatchObject({ accepted: 2, duplicates: 1 });
    expect(opsOf(mover.accountId, 'tx.create')).toHaveLength(3);
    expect(new Set(opsOf(mover.accountId).map((o) => o.opId)).size).toBe(opsOf(mover.accountId).length);
    await new Promise((r) => setTimeout(r, 50));
    expect(onOps).not.toHaveBeenCalled();
    const bell = team.app.zollify.db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE accountId = ?').get(mover.accountId) as { n: number };
    expect(bell.n).toBe(0);
    onOps.mockRestore();
  });

  it("puts the importing owner's name on the sales, never the phone's local person", async () => {
    for (const row of opsOf(mover.accountId, 'tx.create')) {
      expect(JSON.parse(row.payload).soldBy).toEqual({ userId: mover.id, email: mover.email });
      expect(row.deviceId).toBe(PHONE);
    }
  });

  it('refuses an op only the server writes', async () => {
    const redact = { opId: id('op'), deviceId: PHONE, ts: n, type: 'tx.redact', payload: { id: 't1', redactionId: 'r1', at: 1, lines: [{ index: 0, title: 'x' }] } };
    const res = await chunk(mover, importId, [redact]);
    expect(res.json()).toMatchObject({ accepted: 0, refused: [redact.opId] });
    expect(opsOf(mover.accountId, 'tx.redact')).toHaveLength(0);
  });

  it('verifies with the same rebuild every server read uses', async () => {
    const verify = (await team.call(mover, 'GET', `/api/sync/import/${importId}/verify`)).json() as { figures: ImportFigures };
    const rebuilt = reduceTransactions(opsOf(mover.accountId).map((o) => ({ opId: o.opId, type: o.type, payload: JSON.parse(o.payload) })));
    expect(verify.figures.sales).toBe(rebuilt.length);
    const live = rebuilt.filter((t) => !t.revertedBy);
    expect(verify.figures.totals['e-summer|CHF']).toBe(live.reduce((s, t) => s + t.total, 0));
    expect(verify.figures).toMatchObject({ products: 2, events: 1, stock: 1, sales: 3, reverted: 1, totals: { 'e-summer|CHF': 55.5 } });
  });

  it('commits only when the phone holds the same, then the account is open again', async () => {
    const phone = importFigures({
      products: products.map((o) => o.payload) as never,
      events: events.map((o) => o.payload) as never,
      stock: stocks.map((o) => o.payload) as never,
      transactions: sales.map((o) => (o.payload.id === 't3' ? { ...o.payload, revertedBy: 'x' } : o.payload)) as never,
    });
    const wrong = await team.call(mover, 'POST', `/api/sync/import/${importId}/commit`, { figures: { ...phone, sales: 4 } });
    expect(wrong.statusCode).toBe(409);
    expect(wrong.json().differences).toEqual(['sales: 4 on this phone, 3 on the server']);
    expect(await status(mover)).toMatchObject({ state: 'importing' });

    const ok = await team.call(mover, 'POST', `/api/sync/import/${importId}/commit`, { figures: phone });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ committed: true, epoch: 0 });
    expect(await status(mover)).toEqual({ state: 'has-data' });
    // Nothing more goes in through the move, and devices push again - now announced as usual.
    expect((await chunk(mover, importId, [product('p9')])).statusCode).toBe(409);
    const onOps = vi.spyOn(team.app.zollify.webhooks, 'onOps');
    expect((await team.call(mover, 'POST', '/api/sync/push', { deviceId: 'tablet', ops: [{ ...product('p-tablet-2'), deviceId: 'tablet' }] })).statusCode).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    expect(onOps).toHaveBeenCalledTimes(1);
    onOps.mockRestore();
  });

  it('records the move on the audit trail, with counts only', async () => {
    const rows = team.app.zollify.db.prepare("SELECT action, detail FROM audit_log WHERE accountId = ? AND action LIKE 'data.import%' ORDER BY id").all(mover.accountId) as { action: string; detail: string | null }[];
    expect(rows.map((r) => r.action)).toEqual(['data.import_started', 'data.imported']);
    expect(rows[1]!.detail).toMatch(/^\d+ changes$/);
  });
});

describe('giving a move up', () => {
  it('takes out what it brought: the account is empty and open again', async () => {
    const quitter = await newAccount('quitter@import.test');
    const importId = (await start(quitter)).json().importId as string;
    await chunk(quitter, importId, [product('q1'), sale('tq1', 'e-q', 10)]);
    expect(opsOf(quitter.accountId)).toHaveLength(2);
    const res = await team.call(quitter, 'DELETE', `/api/sync/import/${importId}`);
    expect(res.json()).toMatchObject({ abandoned: true, removed: 2 });
    expect(opsOf(quitter.accountId)).toHaveLength(0);
    expect(await status(quitter)).toEqual({ state: 'empty' });
    expect((await team.call(quitter, 'POST', '/api/sync/push', { deviceId: 'tablet', ops: [{ ...product('q2'), deviceId: 'tablet' }] })).statusCode).toBe(200);
  });
});
