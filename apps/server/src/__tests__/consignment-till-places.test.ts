import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildGateway, type MailMessage } from '@zollify/server-core';
import { addMonths, workshopPlaceLineKey, workshopPlaceLineName, type AppNotification, type Signup } from '@zollify/shared';
import { consignmentArtistServerModule, consignmentServerModule } from '../modules/consignment';
import { catchUpTillPlaces, tellAdmins } from '../modules/consignment-till-places';

/**
 * A workshop place sold at the till to someone with no booking - at an event
 * with no connection, say. The till only records the sale; the server books
 * the place when the sale syncs. Pinned here: one booking per sale line
 * whatever is pushed again, an overbooked place is booked and flagged with
 * one notice to the admins, the name follows separately and never sits in the
 * sale, and a lost follow-up is caught up on the next read.
 */

const PASSWORD = 'correct horse battery staple';
const sent: MailMessage[] = [];
let app: FastifyInstance;
let dataDir: string;
let store: string;
let accountId: string;
const day = addMonths(new Date().toISOString().slice(0, 10), 1);
const auth = (t: string) => ({ authorization: `Bearer ${t}` });
const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: Record<string, unknown>) =>
  app.inject({ method, url: `/api/m/consignment${url}`, headers: auth(store), ...(payload ? { payload } : {}) });
let opSeq = 0;
const push = (type: string, payload: unknown, opId = `op-place-${String(++opSeq).padStart(10, '0')}`) =>
  app.inject({ method: 'POST', url: '/api/sync/push', headers: auth(store), payload: { deviceId: 'till', ops: [{ opId, deviceId: 'till', ts: 1, type, payload }] } });
/** onOps follows a push after it was answered; let it run, and the mail it sends. */
const settle = () => new Promise((r) => setTimeout(r, 30));

/** A sale of `seats` places on `workshopId` for a booking the till minted, as the till writes it. */
function placeSale(saleId: string, workshopId: string, signupId: string, seats: number, title = 'Linocut') {
  return {
    id: saleId,
    eventId: 'zh',
    deviceId: 'till',
    timestamp: Date.now(),
    method: 'cash',
    payments: [],
    items: [
      { pid: 'module:pin', vid: null, title: 'A pin', qty: 1, unitPrice: 5, lineTotal: 5 },
      { pid: `module:${workshopPlaceLineKey(workshopId, signupId)}`, vid: null, title: workshopPlaceLineName(title), qty: seats, unitPrice: 30, lineTotal: 30 * seats, ref: { moduleId: 'consignment', kind: 'workshop-signup', id: signupId } },
    ],
    discounts: [],
    total: 5 + 30 * seats,
    currency: 'CHF',
  };
}

const signups = async (workshopId: string) => (await call('GET', `/workshops/${workshopId}/signups`)).json().signups as Signup[];
const notices = async () => (await app.inject({ method: 'GET', url: '/api/notifications', headers: auth(store) })).json().notifications as AppNotification[];
const ledger = () => app.zollify.db.prepare('SELECT saleId, line, signupId, problem, notifiedAt FROM consignment_till_places WHERE accountId = ? ORDER BY createdAt, saleId').all(accountId) as { saleId: string; signupId: string; problem: string | null; notifiedAt: number | null }[];

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'zollify-till-places-'));
  process.env.OWNER_EMAIL = 'shop@example.test';
  process.env.OWNER_PASSWORD = PASSWORD;
  app = await buildGateway({
    dataDir,
    moduleStoreDir: join(dataDir, 'modules'),
    jwtSecret: 'test-secret-value-long-enough-for-signing',
    serverModules: [consignmentServerModule, consignmentArtistServerModule],
    defaultModules: ['consignment'],
    allowedOrigins: [],
    requireHttps: false,
    trustProxy: true,
    logLevel: 'silent',
    mailer: { enabled: true, send: async (m) => (sent.push(m), true) },
  });
  await app.ready();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'shop@example.test', password: PASSWORD } });
  store = login.json().accessToken;
  accountId = login.json().user.accountId;
  await push('event.upsert', { id: 'zh', name: 'Zurich shop', kind: 'store', venue: { city: 'Zurich' }, currency: 'CHF', status: 'active', updatedAt: 1 });
  await call('PUT', '/workshops/lino', { storeId: 'zh', title: 'Linocut', date: day, time: '10:00', capacity: 4, price: 30, currency: 'CHF' });
  await call('PUT', '/workshops/tiny', { storeId: 'zh', title: 'Tiny class', date: day, time: '14:00', capacity: 2, price: 30, currency: 'CHF' });
});

afterAll(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('a place sold at the till is booked from the synced sale', () => {
  it('books the place when the sale arrives: paid at the till, no name in it, nothing flagged', async () => {
    await push('tx.create', placeSale('sale-1', 'lino', 'place-1', 2));
    await settle();
    const [s] = await signups('lino');
    expect(s).toMatchObject({ id: 'place-1', workshopId: 'lino', seats: 2, status: 'booked', source: 'till', name: '', email: '', paidAtTill: true });
    expect(s!.overbooked).toBeUndefined();
    const till = (await call('GET', '/till/workshops?storeId=zh')).json();
    expect(till.workshops.find((w: { id: string }) => w.id === 'lino')).toMatchObject({ booked: 2, waiting: 0, unpaid: [] });
    expect(till.counted).toEqual(['sale-1']);
  });

  it('never books twice: the same op again, the same sale under a new op, a catch-up', async () => {
    await push('tx.create', placeSale('sale-1', 'lino', 'place-1', 2), 'op-place-0000000001');
    await push('tx.create', placeSale('sale-1', 'lino', 'place-1', 2), 'op-place-replayed-01');
    await settle();
    expect(catchUpTillPlaces({ db: app.zollify.db }, accountId)).toBe(0);
    const list = await signups('lino');
    expect(list.map((s) => s.id)).toEqual(['place-1']);
    expect(ledger().filter((r) => r.saleId === 'sale-1')).toHaveLength(1);
  });

  it('another sale naming the same booking books nothing more', async () => {
    await push('tx.create', placeSale('sale-1b', 'lino', 'place-1', 2));
    await settle();
    expect((await signups('lino')).reduce((n, s) => n + s.seats, 0)).toBe(2);
  });

  it('a booking erased since is not brought back by a replay', async () => {
    await push('tx.create', placeSale('sale-2', 'lino', 'place-2', 1));
    await settle();
    expect((await signups('lino')).map((s) => s.id)).toContain('place-2');
    expect((await call('DELETE', '/signups/place-2')).statusCode).toBe(200);
    await push('tx.create', placeSale('sale-2', 'lino', 'place-2', 1), 'op-place-replayed-02');
    await settle();
    catchUpTillPlaces({ db: app.zollify.db }, accountId);
    expect((await signups('lino')).map((s) => s.id)).not.toContain('place-2');
  });

  it('a sale whose follow-up never ran is booked on the next read', async () => {
    // Stored as a push stores it, but no module heard it (a crash right after the answer).
    const tx = placeSale('sale-3', 'lino', 'place-3', 1);
    app.zollify.db
      .prepare("INSERT INTO ops (accountId, seq, opId, deviceId, ts, type, payload, receivedAt) VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM ops WHERE accountId = ?), 'op-place-lost-000001', 'till', 1, 'tx.create', ?, ?)")
      .run(accountId, accountId, JSON.stringify(tx), Date.now());
    const lino = (await call('GET', '/till/workshops?storeId=zh')).json().workshops.find((w: { id: string }) => w.id === 'lino');
    expect(lino.booked).toBe(3);
  });

  it('the name follows separately, only for the booking, and the participant gets their booking email once', async () => {
    sent.length = 0;
    const early = (await call('POST', '/signups/details', { details: [{ id: 'place-9', name: 'Ada Lovelace', email: 'ada@example.test' }] })).json();
    expect(early).toEqual({ done: [], waiting: ['place-9'], gone: [] });

    await push('tx.create', placeSale('sale-9', 'lino', 'place-9', 1));
    await settle();
    const first = (await call('POST', '/signups/details', { details: [{ id: 'place-9', name: 'Ada Lovelace', email: 'ada@example.test' }, { id: 'place-2', name: 'Gone Person' }] })).json();
    expect(first).toEqual({ done: ['place-9'], waiting: [], gone: ['place-2'] });
    expect((await signups('lino')).find((s) => s.id === 'place-9')).toMatchObject({ name: 'Ada Lovelace', email: 'ada@example.test', paidAtTill: true });
    expect(sent.filter((m) => m.to === 'ada@example.test')).toHaveLength(1);
    expect(sent[0]?.text).toContain('/p/consignment/cancel#');

    // Sent again (the till did not hear the answer): nothing changes, nobody is emailed again.
    expect((await call('POST', '/signups/details', { details: [{ id: 'place-9', name: 'Someone Else' }] })).json().done).toEqual(['place-9']);
    expect((await signups('lino')).find((s) => s.id === 'place-9')?.name).toBe('Ada Lovelace');
    expect(sent.filter((m) => m.to === 'ada@example.test')).toHaveLength(1);

    // The stored sale never had the name.
    const stored = app.zollify.db.prepare("SELECT payload FROM ops WHERE accountId = ? AND type = 'tx.create' AND payload LIKE '%place-9%'").all(accountId) as { payload: string }[];
    expect(stored.length).toBeGreaterThan(0);
    for (const r of stored) expect(r.payload).not.toContain('Ada');
  });

  it('does not let details name a booking made any other way', async () => {
    const booked = (await call('POST', '/workshops/lino/signups', { name: 'Kim', seats: 1 })).json().signup as Signup;
    expect((await call('POST', '/signups/details', { details: [{ id: booked.id, name: 'Not Kim' }] })).json().waiting).toEqual([booked.id]);
    expect((await signups('lino')).find((s) => s.id === booked.id)?.name).toBe('Kim');
  });
});

describe('a place sold when the workshop was already full', () => {
  it('is booked anyway, flagged overbooked, and an admin is told once, in the bell and by email', async () => {
    sent.length = 0;
    const before = (await notices()).length;
    await push('tx.create', placeSale('sale-t1', 'tiny', 'place-t1', 2, 'Tiny class'));
    await push('tx.create', placeSale('sale-t2', 'tiny', 'place-t2', 1, 'Tiny class'));
    await settle();
    const list = await signups('tiny');
    expect(list.map((s) => [s.id, s.status, !!s.overbooked])).toEqual([
      ['place-t1', 'booked', false],
      ['place-t2', 'booked', true],
    ]);
    expect(ledger().find((r) => r.signupId === 'place-t2')).toMatchObject({ problem: 'overbooked', notifiedAt: expect.any(Number) });

    const bell = (await notices()).slice(0, (await notices()).length - before);
    expect(bell).toHaveLength(1);
    expect(bell[0]).toMatchObject({ title: 'Tiny class is overbooked', level: 'urgent', link: '/m/consignment/events' });
    expect(bell[0]!.body).toContain('3 booked for 2 seats');
    expect(sent.filter((m) => m.to === 'shop@example.test' && m.subject === 'Tiny class is overbooked')).toHaveLength(1);

    // Pushed again, caught up again, read again: still one notice and one email.
    await push('tx.create', placeSale('sale-t2', 'tiny', 'place-t2', 1, 'Tiny class'), 'op-place-replayed-t2');
    await settle();
    catchUpTillPlaces({ db: app.zollify.db }, accountId);
    expect(await tellAdmins({ db: app.zollify.db, notify: () => {}, mail: { enabled: true, send: async () => true } }, accountId)).toBe(0);
    await call('GET', '/programme');
    await settle();
    expect((await notices()).length - before).toBe(1);
    expect(sent.filter((m) => m.subject === 'Tiny class is overbooked')).toHaveLength(1);
    expect((await signups('tiny')).length).toBe(2);
  });

  it('a place for a workshop called off is booked and flagged the same way', async () => {
    await call('PUT', '/workshops/off', { storeId: 'zh', title: 'Called off', date: day, time: '18:00', capacity: 10, price: 30, currency: 'CHF' });
    await call('POST', '/workshops/off/cancel');
    sent.length = 0;
    await push('tx.create', placeSale('sale-off', 'off', 'place-off', 1, 'Called off'));
    await settle();
    expect((await signups('off')).find((s) => s.id === 'place-off')).toMatchObject({ status: 'booked', overbooked: true });
    expect((await notices())[0]?.title).toBe('A place was sold for Called off, which was called off');
    expect(sent.filter((m) => m.to === 'shop@example.test')).toHaveLength(1);
  });

  it('a place for a workshop that no longer exists books nothing, and is told once', async () => {
    sent.length = 0;
    await push('tx.create', placeSale('sale-gone', 'deleted-ws', 'place-gone', 1));
    await settle();
    expect(ledger().find((r) => r.signupId === 'place-gone')).toMatchObject({ problem: 'missing' });
    expect((await notices())[0]?.title).toBe('A place was sold for a workshop that no longer exists');
    catchUpTillPlaces({ db: app.zollify.db }, accountId);
    await settle();
    expect(sent.filter((m) => m.to === 'shop@example.test')).toHaveLength(1);
  });

  it('a refund at the till un-pays the place, as for any booking, and leaves it booked', async () => {
    await push('tx.revert', { id: 'sale-t1', revertedAt: Date.now() });
    await settle();
    catchUpTillPlaces({ db: app.zollify.db }, accountId);
    const s = (await signups('tiny')).find((x) => x.id === 'place-t1');
    expect(s).toMatchObject({ status: 'booked', paidAtTill: false });
  });
});

describe('a sale voided before its place was booked', () => {
  it('books nothing when the void comes in the same push, and tells nobody', async () => {
    const before = (await notices()).length;
    await app.inject({
      method: 'POST',
      url: '/api/sync/push',
      headers: auth(store),
      payload: {
        deviceId: 'till',
        ops: [
          { opId: 'op-void-same-push-001', deviceId: 'till', ts: 1, type: 'tx.create', payload: placeSale('sale-v1', 'lino', 'place-v1', 1) },
          { opId: 'op-void-same-push-002', deviceId: 'till', ts: 2, type: 'tx.revert', payload: { id: 'sale-v1', revertedAt: Date.now() } },
        ],
      },
    });
    await settle();
    catchUpTillPlaces({ db: app.zollify.db }, accountId);
    expect((await signups('lino')).map((s) => s.id)).not.toContain('place-v1');
    expect(ledger().find((r) => r.signupId === 'place-v1')).toMatchObject({ problem: 'voided' });
    expect((await notices()).length).toBe(before);
  });

  it('books nothing when the void arrived before the first booking pass', async () => {
    // The sale was stored but its follow-up never ran; then the void came.
    app.zollify.db
      .prepare("INSERT INTO ops (accountId, seq, opId, deviceId, ts, type, payload, receivedAt) VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM ops WHERE accountId = ?), 'op-void-lost-0000001', 'till', 1, 'tx.create', ?, ?)")
      .run(accountId, accountId, JSON.stringify(placeSale('sale-v2', 'lino', 'place-v2', 1)), Date.now());
    await push('tx.revert', { id: 'sale-v2', revertedAt: Date.now() });
    await settle();
    expect((await signups('lino')).map((s) => s.id)).not.toContain('place-v2');
    expect(ledger().find((r) => r.signupId === 'place-v2')).toMatchObject({ problem: 'voided' });
  });

  it('a sale stored as voided already books nothing either', async () => {
    await push('tx.create', { ...placeSale('sale-v3', 'lino', 'place-v3', 1), revertedAt: Date.now() });
    await settle();
    expect((await signups('lino')).map((s) => s.id)).not.toContain('place-v3');
  });
});

describe('a place sold at another store\'s till', () => {
  it('is not booked, and an admin is told once', async () => {
    sent.length = 0;
    const before = (await notices()).length;
    await push('tx.create', { ...placeSale('sale-elsewhere', 'lino', 'place-elsewhere', 1), eventId: 'other-shop' });
    await settle();
    catchUpTillPlaces({ db: app.zollify.db }, accountId);
    await call('GET', '/programme');
    await settle();
    expect((await signups('lino')).map((s) => s.id)).not.toContain('place-elsewhere');
    expect(ledger().find((r) => r.signupId === 'place-elsewhere')).toMatchObject({ problem: 'wrong-store', notifiedAt: expect.any(Number) });
    const fresh = (await notices()).slice(0, (await notices()).length - before);
    expect(fresh.map((n) => n.title)).toEqual(["A place for Linocut was sold at another store's till"]);
    expect(sent.filter((m) => m.to === 'shop@example.test')).toHaveLength(1);
  });
});
