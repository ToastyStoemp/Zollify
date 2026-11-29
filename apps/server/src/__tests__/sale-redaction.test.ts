import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildGateway, redactSaleLines, redactionLog, saleMessage } from '@zollify/server-core';
import { WORKSHOP_SIGNUP_KEEP_DAYS, type ServerOp, type Transaction } from '@zollify/shared';
import { loyaltyServerModule, setWalletFetch } from '../modules/loyalty';
import { resetWalletTokens } from '../modules/google-wallet';
import { commissionsServerModule } from '../modules/commissions';
import { sweepSignups } from '../modules/consignment-programme';

/**
 * Erasing a customer takes them out of the sales already recorded - the op
 * log every device replays, the online receipt, what a webhook is told - and
 * out of nothing else: every amount, rate, timestamp, receipt number and the
 * order of the log stay exactly as they were written.
 */

process.env.RECEIPT_CAPTCHA_BITS = '10';
process.env.RECEIPT_LOOKUPS_PER_MIN = '1000';
const { receiptsServerModule } = await import('../modules/receipts');
const { consignmentServerModule } = await import('../modules/consignment');

const PASSWORD = 'correct horse battery staple';
const SECRET = 'test-secret-value-long-enough-for-signing';
/** The member who is erased, and one whose name differs by a letter and must be left alone. */
const ANNELIES = { id: 'mem-annelies', code: 'LY-0123456789ABCDEF', name: 'Annelies Vandenberghe' };
const ANNELIE = { id: 'mem-annelie', code: 'LY-FEDCBA9876543210', name: 'Annelie Vandenberghe' };
const RECEIPT = 'LoyaltyReceiptToken001';
const COMMISSION_RECEIPT = 'CommissionReceiptTok02';
const NEW_COMMISSION_RECEIPT = 'CommissionReceiptTok03';

let app: FastifyInstance;
let dataDir: string;
let owner = '';
let staff = '';
let accountId = '';
const google: { method: string; url: string; body: Record<string, unknown> | undefined }[] = [];
let googleDown = false;

const auth = (t: string) => ({ authorization: `Bearer ${t}` });
const mod = (t: string, m: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: Record<string, unknown>) =>
  app.inject({ method, url: `/api/m/${m}${url}`, headers: auth(t), ...(payload ? { payload } : {}) });
const op = (opId: string, type: string, payload: unknown, deviceId = 'till-1') => ({ opId: `${opId}:`.padEnd(16, '0'), deviceId, ts: 1, type, payload });
const push = async (ops: unknown[], deviceId = 'till-1', t = owner) => {
  const res = await app.inject({ method: 'POST', url: '/api/sync/push', headers: auth(t), payload: { deviceId, ops } });
  await new Promise((r) => setTimeout(r, 30));
  return res;
};
const pull = async (since: number, device?: string): Promise<{ ops: ServerOp[]; latestSeq: number }> =>
  (await app.inject({ method: 'GET', url: `/api/sync/pull?since=${since}${device ? `&device=${device}` : ''}`, headers: auth(owner) })).json();

/** An op written straight into the log, the way a server from before this change had stored it. */
function storedLongAgo(o: { opId: string; deviceId: string; ts: number; type: string; payload: unknown }): void {
  const db = app.zollify.db;
  const seq = (db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM ops WHERE accountId = ?').get(accountId) as { m: number }).m + 1;
  db.prepare('INSERT INTO ops (accountId, seq, opId, deviceId, ts, type, payload, receivedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(accountId, seq, o.opId, o.deviceId, o.ts, o.type, JSON.stringify(o.payload), 1);
}

interface OpRow { seq: number; opId: string; deviceId: string; ts: number; type: string; payload: string; receivedAt: number }
const opRows = (): OpRow[] => app.zollify.db.prepare('SELECT seq, opId, deviceId, ts, type, payload, receivedAt FROM ops WHERE accountId = ? ORDER BY seq').all(accountId) as OpRow[];
const saleRow = (txId: string): OpRow => opRows().find((r) => r.type === 'tx.create' && (JSON.parse(r.payload) as Transaction).id === txId)!;
const stored = (txId: string): Transaction => JSON.parse(saleRow(txId).payload) as Transaction;
/** Everything the server holds for the account's sync, as one string to search. */
const wholeLog = (): string => opRows().map((r) => r.payload).join('\n');

let tick = 0;
/** Yesterday: recent enough for the online receipt, which is only served for some 400 days. */
const SOLD_AT = Date.now() - 86_400_000;
/** A sale with the fields the books care about: VAT, a receipt number, a payment leg, a discount. */
const sale = (id: string, items: Record<string, unknown>[], over: Record<string, unknown> = {}) => {
  const total = items.reduce((s, i) => s + Number(i.lineTotal), 0);
  return {
    id, eventId: 'ev-1', deviceId: 'till-1', timestamp: SOLD_AT + ++tick * 1000, method: 'cash',
    payments: [{ kind: 'cash', amount: total, provider: 'manual' }], items, discounts: [], total, currency: 'EUR',
    receiptNumber: `T1-${String(tick).padStart(5, '0')}`,
    tax: { country: 'BE', exempt: false, rates: items.map(() => 21) },
    asCharged: { listTotals: items.map((i) => Number(i.lineTotal)), discounts: [] },
    ...over,
  };
};
const print = { pid: 'p-fox', vid: null, title: 'Fox print', qty: 2, unitPrice: 12.5, lineTotal: 25 };
/** The member's line as tills wrote it before: "<programme> · <member>". */
const oldMemberLine = (m: typeof ANNELIES) => ({ pid: 'module:loyalty:member', vid: null, title: `Ink Club · ${m.name}`, qty: 1, unitPrice: 0, lineTotal: 0, ref: { moduleId: 'loyalty', kind: 'member', id: m.id } });
/** And as they write it now. */
const newMemberLine = (m: typeof ANNELIES) => ({ ...oldMemberLine(m), title: 'Loyalty card - Ink Club' });

function solve(nonce: string, difficulty: number): string {
  for (let i = 0; ; i++) {
    const d = createHash('sha256').update(`${nonce}:${i}`).digest();
    let bits = 0;
    for (const b of d) {
      if (b === 0) { bits += 8; continue; }
      bits += Math.clz32(b) - 24;
      break;
    }
    if (bits >= difficulty) return String(i);
  }
}
/** The online receipt as the customer's browser gets it. */
async function receipt(token: string): Promise<{ lines: { title: string; qty: number; amount: number }[]; total: number; number: string; at: number; follow?: { path: string }[] }> {
  const ch = (await app.inject({ method: 'GET', url: '/p/pos/r/challenge' })).json() as { token: string; nonce: string; difficulty: number };
  const res = await app.inject({ method: 'POST', url: '/p/pos/r/lookup', payload: { token, captchaToken: ch.token, captchaSolution: solve(ch.nonce, ch.difficulty) } });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}

/** A pretend Google Wallet: takes a token request and patches, or is down. */
function pretendGoogle(url: string, init?: RequestInit): Promise<Response> {
  const raw = init?.body ? String(init.body) : '';
  google.push({ method: init?.method ?? 'GET', url, body: raw.startsWith('{') ? JSON.parse(raw) : undefined });
  const reply = (status: number, json: unknown) => Promise.resolve(new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } }));
  if (url.includes('oauth2.googleapis.com')) return reply(200, { access_token: 'tok', expires_in: 3600 });
  return googleDown ? reply(503, { error: { message: 'down' } }) : reply(200, {});
}

function addMember(m: typeof ANNELIES): void {
  app.zollify.db.prepare('INSERT INTO loyalty_members (accountId, id, code, email, name, createdAt, confirmedAt) VALUES (?, ?, ?, ?, ?, ?, ?)').run(accountId, m.id, m.code, `${m.id}@example.test`, m.name, 1, 1);
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'zollify-redaction-'));
  process.env.OWNER_EMAIL = 'shop@example.test';
  process.env.OWNER_PASSWORD = PASSWORD;
  process.env.REQUIRE_CAPTCHA = '0';
  setWalletFetch(pretendGoogle);
  app = await buildGateway({
    dataDir,
    moduleStoreDir: join(dataDir, 'modules'),
    jwtSecret: SECRET,
    serverModules: [loyaltyServerModule(SECRET), commissionsServerModule, consignmentServerModule, receiptsServerModule(SECRET)],
    defaultModules: ['loyalty', 'commissions', 'consignment', 'pos'],
    allowedOrigins: [],
    requireHttps: false,
    trustProxy: false,
    logLevel: 'silent',
    mailer: { enabled: false, send: async () => true },
  });
  await app.ready();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'shop@example.test', password: PASSWORD } });
  owner = login.json().accessToken;
  accountId = login.json().user.accountId;
  const invite = await app.inject({ method: 'POST', url: '/api/invites', headers: auth(owner), payload: { role: 'member' } });
  staff = (await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'staff@example.test', password: PASSWORD, inviteCode: invite.json().code } })).json().accessToken;
  await push([op('ev', 'event.upsert', { id: 'ev-1', name: 'Ink shop', kind: 'store', venue: { country: 'Belgium' }, currency: 'EUR', status: 'active', updatedAt: 1 })]);
  addMember(ANNELIES);
  addMember(ANNELIE);
});

afterAll(async () => {
  setWalletFetch(null);
  resetWalletTokens();
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
  delete process.env.REQUIRE_CAPTCHA;
});

describe('erasing a loyalty member', () => {
  let before: OpRow[] = [];
  /** Where the second till stood before the erase. */
  let cursor = 0;

  it('starts from sales that name her, as tills wrote them', async () => {
    await push([
      op('t1', 'tx.create', sale('t1', [print, oldMemberLine(ANNELIES)], { receiptToken: RECEIPT })),
      op('t2', 'tx.create', sale('t2', [print, oldMemberLine(ANNELIE)])),
      op('t3', 'tx.create', sale('t3', [print, newMemberLine(ANNELIES)])),
      op('t1r', 'tx.revert', { id: 't3', revertedAt: 5, revertedBy: 't1r' }),
    ]);
    // A bell note quotes a sale's lines; this is one as the server writes it.
    app.zollify.db.prepare("INSERT INTO notifications (id, accountId, title, body, link, createdAt) VALUES ('n1', ?, 'Sale: EUR 25.00', ?, '/history', 1)").run(accountId, saleMessage(stored('t1'), 'Ink shop').body);
    before = opRows();
    cursor = (await pull(0)).latestSeq;
    expect(wholeLog()).toContain(ANNELIES.name);
    expect((await receipt(RECEIPT)).lines.map((l) => l.title)).toContain(`Ink Club · ${ANNELIES.name}`);
    expect(saleMessage(stored('t1'), null).body).toContain(ANNELIES.name);
    // The seller's screens can still ask who a line was for.
    expect((await mod(staff, 'loyalty', 'POST', '/members/names', { ids: [ANNELIES.id, 'nobody'] })).json()).toEqual({ names: { [ANNELIES.id]: ANNELIES.name } });
  });

  it('is the admin\'s to do, and takes her name out of every sale the server holds', async () => {
    expect((await mod(staff, 'loyalty', 'DELETE', `/members/${ANNELIES.id}`)).statusCode).toBe(403);
    expect((await mod(owner, 'loyalty', 'DELETE', `/members/${ANNELIES.id}`)).statusCode).toBe(200);
    expect(wholeLog()).not.toContain(ANNELIES.name);
    expect(wholeLog()).not.toContain('Annelies');
    expect(stored('t1').items[1]).toMatchObject({ title: 'Loyalty card', qty: 1, lineTotal: 0, ref: { moduleId: 'loyalty', kind: 'member', id: ANNELIES.id } });
    expect((await mod(staff, 'loyalty', 'POST', '/members/names', { ids: [ANNELIES.id] })).json()).toEqual({ names: {} });
  });

  it('changes nothing else: the stored sale is byte for byte what it was, but for that label', () => {
    const was = before.find((r) => r.opId === saleRow('t1').opId)!;
    const now = saleRow('t1');
    expect(now.payload).toBe(was.payload.replace(JSON.stringify(`Ink Club · ${ANNELIES.name}`), JSON.stringify('Loyalty card')));
    expect({ ...now, payload: '' }).toEqual({ ...was, payload: '' });
    const a = JSON.parse(was.payload) as Transaction;
    const b = JSON.parse(now.payload) as Transaction;
    for (const k of ['total', 'timestamp', 'receiptNumber', 'tax', 'payments', 'asCharged', 'currency', 'method', 'discounts'] as const) expect(b[k]).toEqual(a[k]);
  });

  it('leaves every other op exactly as it was: the near-namesake, a sale already neutral, the order of the log', () => {
    const now = opRows();
    for (const was of before) {
      if (was.opId === saleRow('t1').opId) continue;
      expect(now.find((r) => r.seq === was.seq)).toEqual(was);
    }
    expect(stored('t2').items[1]!.title).toBe(`Ink Club · ${ANNELIE.name}`);
    expect(stored('t3').items[1]!.title).toBe('Loyalty card - Ink Club');
    // What was added: one redaction op, after everything that was there.
    const added = now.filter((r) => !before.some((b) => b.seq === r.seq));
    expect(added.map((r) => r.type)).toEqual(['tx.redact']);
    expect(added[0]!.seq).toBeGreaterThan(Math.max(...before.map((b) => b.seq)));
  });

  it('gives a new device a log without her', async () => {
    const first = await pull(0);
    expect(JSON.stringify(first)).not.toContain('Annelies');
    expect(first.ops.find((o) => o.type === 'tx.create' && (o.payload as Transaction).id === 't1')).toBeTruthy();
  });

  it('tells a device that already has the sale which lines to rewrite', async () => {
    const next = await pull(cursor, 'till-2');
    expect(next.ops).toHaveLength(1);
    expect(next.ops[0]).toMatchObject({ type: 'tx.redact', deviceId: 'server:redaction', payload: { id: 't1', eventId: 'ev-1', lines: [{ index: 1, title: 'Loyalty card' }] } });
    // The till that made the sale gets it too: it is not one of its own ops.
    expect((await pull(cursor, 'till-1')).ops.map((o) => o.type)).toEqual(['tx.redact']);
    // And a build that skipped it once can ask again.
    const all = (await app.inject({ method: 'GET', url: '/api/sync/redactions', headers: auth(owner) })).json() as { ops: ServerOp[] };
    expect(all.ops.map((o) => (o.payload as { id: string }).id)).toEqual(['t1']);
  });

  it('shows the neutral label on the online receipt, the bell and a webhook, with the same amounts', async () => {
    const r = await receipt(RECEIPT);
    expect(JSON.stringify(r)).not.toContain('Annelies');
    expect(r.lines).toMatchObject([{ title: 'Fox print', qty: 2, amount: 25 }, { title: 'Loyalty card', qty: 1, amount: 0 }]);
    expect(r).toMatchObject({ total: 25, number: stored('t1').receiptNumber, at: stored('t1').timestamp });
    const msg = saleMessage(stored('t1'), 'Ink shop');
    expect(JSON.stringify(msg)).not.toContain('Annelies');
    expect(msg.body).toContain('1 × Loyalty card - ');
    const note = app.zollify.db.prepare("SELECT body FROM notifications WHERE id = 'n1'").get() as { body: string };
    expect(note.body).toBe(msg.body);
  });

  it('puts the redaction on record: who, when, which sales - not what was taken out', () => {
    const log = redactionLog(app.zollify.db, accountId).filter((r) => r.what === 'loyalty member');
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ what: 'loyalty member', sales: ['t1'] });
    expect(log[0]!.by).toBeTruthy();
    const tables = JSON.stringify([app.zollify.db.prepare('SELECT * FROM redactions').all(), app.zollify.db.prepare('SELECT * FROM redaction_sales').all()]);
    expect(tables).not.toContain('Annelies');
    expect(tables).not.toContain(ANNELIES.code);
  });

  it('is idempotent: asked again, it rewrites nothing and writes no op', () => {
    const was = opRows();
    const again = redactSaleLines(app.zollify.db, { accountId, what: 'loyalty member', by: null, targets: [{ moduleId: 'loyalty', kind: 'member', refId: ANNELIES.id, label: 'Loyalty card', keepPrefix: 'Loyalty card - ' }] });
    expect(again).toEqual({ sales: [], lines: 0 });
    expect(opRows()).toEqual(was);
    expect(redactionLog(app.zollify.db, accountId).filter((r) => r.what === 'loyalty member')).toHaveLength(1);
  });

  it('does not let a till that was offline bring her back', async () => {
    const late = sale('t-late', [print, oldMemberLine(ANNELIES)]);
    const res = await push([op('tlate', 'tx.create', late, 'till-3')], 'till-3');
    expect(res.json()).toMatchObject({ accepted: 1 });
    expect(wholeLog()).not.toContain('Annelies');
    expect(stored('t-late')).toEqual({ ...late, soldBy: stored('t-late').soldBy, items: [print, { ...oldMemberLine(ANNELIES), title: 'Loyalty card' }] });
    // The late till still holds the name: it is told to rewrite its own copy.
    const forIt = (await pull(saleRow('t-late').seq - 1, 'till-3')).ops;
    expect(forIt).toMatchObject([{ type: 'tx.redact', payload: { id: 't-late', lines: [{ index: 1, title: 'Loyalty card' }] } }]);
    expect(res.json().latestSeq).toBe(Math.max(...opRows().map((r) => r.seq)));
  });

  it('takes a redaction from the server only, never from a device', async () => {
    const forged = op('forged', 'tx.redact', { id: 't2', redactionId: 'x', at: 1, lines: [{ index: 0, title: 'Defaced' }] });
    const res = await push([forged]);
    expect(res.json()).toMatchObject({ accepted: 0, refused: [forged.opId] });
    expect(opRows().some((r) => r.opId === forged.opId)).toBe(false);
  });
});

describe('the Google Wallet pass of an erased member', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const serviceAccountJson = JSON.stringify({ type: 'service_account', client_email: 'wallet@proj.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  const waiting = () => app.zollify.db.prepare('SELECT memberId, attempts FROM loyalty_wallet_revocations').all();
  const settle = () => new Promise((r) => setTimeout(r, 60));

  it('is expired at Google, and waits in a queue while Google cannot be reached', async () => {
    expect((await mod(owner, 'loyalty', 'PUT', '/google', { issuerId: '3388000000012345678', serviceAccountJson, logoUrl: '' })).statusCode).toBe(200);
    googleDown = true;
    google.length = 0;
    expect((await mod(owner, 'loyalty', 'DELETE', `/members/${ANNELIE.id}`)).statusCode).toBe(200);
    await settle();
    expect(waiting()).toEqual([{ memberId: ANNELIE.id, attempts: 1 }]);

    googleDown = false;
    google.length = 0;
    // The next erase (or the daily sweep) takes the queue with it.
    addMember({ id: 'mem-third', code: 'LY-AAAAAAAAAAAAAAAA', name: 'Third Member' });
    expect((await mod(owner, 'loyalty', 'DELETE', '/members/mem-third')).statusCode).toBe(200);
    await settle();
    expect(waiting()).toEqual([]);
    const patches = google.filter((g) => g.method === 'PATCH');
    expect(patches.map((p) => p.url.split('/').pop())).toEqual([`3388000000012345678.${ANNELIE.id}`, '3388000000012345678.mem-third']);
    expect(patches[0]!.body).toEqual({ state: 'EXPIRED', accountName: 'Member' });
  });
});

describe('erasing a commission customer', () => {
  let commission: { id: string; token: string; publicPath: string; customerId: string };
  let fresh: { id: string; publicPath: string };

  it('starts from a sale whose line carries the tracking page, as tills wrote it', async () => {
    commission = (await mod(owner, 'commissions', 'POST', '/commissions', { customer: { name: 'Mirela Castellanos', email: 'mirela@example.test' }, title: 'Dog portrait', price: 60, depositAsked: 20, dueDate: '2099-01-01', currency: 'EUR' })).json();
    fresh = (await mod(owner, 'commissions', 'POST', '/commissions', { customer: { name: 'Otto Brandt', email: 'otto@example.test' }, title: 'Cat portrait', price: 40, depositAsked: 10, dueDate: '2099-01-01', currency: 'EUR' })).json();
    const oldLine = { pid: `module:commission:${commission.id}`, vid: null, title: 'Deposit · Dog portrait', qty: 1, unitPrice: 20, lineTotal: 20, ref: { moduleId: 'commissions', kind: 'commission', id: commission.id }, link: { label: 'Follow your commission', path: commission.publicPath } };
    // From before lines had a ref: only the product id says which commission.
    const olderLine = { pid: `module:commission:${commission.id}`, vid: null, title: 'Balance · Dog portrait for Mirela Castellanos', qty: 1, unitPrice: 40, lineTotal: 40, link: { label: 'Follow your commission', path: commission.publicPath } };
    const newLine = { pid: `module:commission:${fresh.id}`, vid: null, title: 'Commission deposit - Cat portrait', qty: 1, unitPrice: 10, lineTotal: 10, ref: { moduleId: 'commissions', kind: 'commission', id: fresh.id } };
    // The two old sales are put in the log as an earlier server stored them: one pushed today would lose its link on arrival.
    storedLongAgo(op('c1', 'tx.create', sale('c1', [oldLine], { receiptToken: COMMISSION_RECEIPT })));
    storedLongAgo(op('c2', 'tx.create', sale('c2', [olderLine])));
    await push([op('c3', 'tx.create', sale('c3', [newLine], { receiptToken: NEW_COMMISSION_RECEIPT }))]);
    expect(wholeLog()).toContain(commission.token);
    expect((await receipt(COMMISSION_RECEIPT)).follow).toEqual([{ label: 'Follow your commission', path: commission.publicPath }]);
  });

  it('a sale made now holds no token, and its receipt still leads to the tracking page', async () => {
    expect(JSON.stringify(stored('c3'))).not.toContain('/p/commissions/');
    expect((await receipt(NEW_COMMISSION_RECEIPT)).follow).toEqual([{ label: 'Follow your commission', path: fresh.publicPath }]);
  });

  it('takes the token and her name out of the sales, and keeps what was paid', async () => {
    const was = { c1: stored('c1'), c2: stored('c2'), c3: saleRow('c3') };
    for (const status of ['accepted', 'collected']) await mod(owner, 'commissions', 'POST', `/commissions/${commission.id}/updates`, { status, message: '' });
    expect((await mod(owner, 'commissions', 'POST', `/customers/${commission.customerId}/erase`)).statusCode).toBe(200);
    expect(wholeLog()).not.toContain(commission.token);
    expect(wholeLog()).not.toContain('Mirela');
    const strip = (tx: Transaction) => ({ ...tx, items: tx.items.map(({ title: _t, link: _l, ...rest }) => rest) });
    expect(strip(stored('c1'))).toEqual(strip(was.c1));
    expect(strip(stored('c2'))).toEqual(strip(was.c2));
    expect(stored('c1').items[0]).toMatchObject({ title: 'Commission payment', lineTotal: 20 });
    expect(stored('c2').items[0]).toMatchObject({ title: 'Commission payment', lineTotal: 40 });
    expect(stored('c1').items[0]).not.toHaveProperty('link');
    // Someone else's commission is untouched, link and all.
    expect(saleRow('c3')).toEqual(was.c3);
    expect((await receipt(COMMISSION_RECEIPT)).follow).toBeUndefined();
    expect((await receipt(NEW_COMMISSION_RECEIPT)).follow).toHaveLength(1);
    // The commission still knows what was paid on it.
    const after = (await mod(owner, 'commissions', 'GET', `/commissions/${commission.id}`)).json();
    expect(after).toMatchObject({ paid: 20 });
  });
});

describe('workshop bookings', () => {
  const day = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
  const signups = () => (app.zollify.db.prepare('SELECT id FROM consignment_signups WHERE accountId = ?').all(accountId) as { id: string }[]).map((r) => r.id);
  let quist = '';
  let other = '';

  it('starts from a booking paid at the till, the participant named on the sale', async () => {
    expect((await mod(owner, 'consignment', 'PUT', '/workshops/w1', { storeId: 'ev-1', title: 'Linocut basics', date: day, time: '18:00', durationMin: 90, capacity: 6, price: 35, currency: 'EUR' })).statusCode).toBe(200);
    quist = (await mod(owner, 'consignment', 'POST', '/workshops/w1/signups', { name: 'Bartholomew Quist', email: 'bq@example.test', seats: 2, note: 'left-handed' })).json().signup.id;
    other = (await mod(owner, 'consignment', 'POST', '/workshops/w1/signups', { name: 'Bartholomea Quist', seats: 1 })).json().signup.id;
    const place = (id: string, name: string, seats: number) => ({ pid: `module:signup:${id}`, vid: null, title: `Linocut basics · ${name}`, qty: seats, unitPrice: 35, lineTotal: 35 * seats, ref: { moduleId: 'consignment', kind: 'workshop-signup', id } });
    await push([op('w1', 'tx.create', sale('w1', [place(quist, 'Bartholomew Quist', 2)])), op('w2', 'tx.create', sale('w2', [place(other, 'Bartholomea Quist', 1)]))]);
    expect((await mod(staff, 'consignment', 'POST', '/signups/names', { ids: [quist] })).json()).toEqual({ names: { [quist]: 'Bartholomew Quist' } });
  });

  it('can be erased by an owner or admin, not by staff; the sale keeps the place and loses the name', async () => {
    const was = stored('w1');
    expect((await mod(staff, 'consignment', 'DELETE', `/signups/${quist}`)).statusCode).toBe(403);
    expect((await mod(owner, 'consignment', 'DELETE', `/signups/${quist}`)).statusCode).toBe(200);
    expect(signups()).toEqual([other]);
    expect(wholeLog()).not.toContain('Bartholomew');
    expect(stored('w1')).toEqual({ ...was, items: [{ ...was.items[0], title: 'Workshop place - Linocut basics' }] });
    expect(stored('w2').items[0]!.title).toBe('Linocut basics · Bartholomea Quist');
    expect((await mod(staff, 'consignment', 'POST', '/signups/names', { ids: [quist] })).json()).toEqual({ names: {} });
    expect((await mod(owner, 'consignment', 'DELETE', `/signups/${quist}`)).statusCode).toBe(404);
  });

  it('are kept for a period after the workshop, then erased by the server itself', () => {
    const db = app.zollify.db;
    const DAY = 86_400_000;
    // A year, so last year's participants can be invited to this year's workshop.
    const KEEP = WORKSHOP_SIGNUP_KEEP_DAYS;
    expect(KEEP).toBe(365);
    const held = Date.parse(`${day}T00:00:00Z`);
    // Not while the workshop is still to come, nor in the months after it.
    expect(sweepSignups(db, Date.now())).toBe(0);
    expect(sweepSignups(db, held + (KEEP - 1) * DAY)).toBe(0);
    // The period also runs from the day the rule arrived on the server: deploying erases nothing.
    db.prepare('UPDATE consignment_signup_retention SET since = ?').run(held + 100 * DAY);
    expect(sweepSignups(db, held + (KEEP + 70) * DAY)).toBe(0);
    db.prepare('UPDATE consignment_signup_retention SET since = 1').run();
    expect(sweepSignups(db, held + (KEEP + 1) * DAY)).toBe(1);
    expect(sweepSignups(db, held + (KEEP + 1) * DAY)).toBe(0);
    expect(signups()).toEqual([]);
    expect(wholeLog()).not.toContain('Bartholomea');
    expect(redactionLog(db, accountId).filter((r) => r.what === 'workshop booking' && r.by === null).length).toBeGreaterThan(0);
  });

  it('go with their workshop when it is deleted, once nobody is expected any more', async () => {
    await mod(owner, 'consignment', 'PUT', '/workshops/w2', { storeId: 'ev-1', title: 'Riso zines', date: day, time: '10:00', durationMin: 60, capacity: 4, price: 20, currency: 'EUR' });
    const id = (await mod(owner, 'consignment', 'POST', '/workshops/w2/signups', { name: 'Kim Achterberg', seats: 1 })).json().signup.id as string;
    await push([op('w3', 'tx.create', sale('w3', [{ pid: `module:signup:${id}`, vid: null, title: 'Riso zines · Kim Achterberg', qty: 1, unitPrice: 20, lineTotal: 20 }]))]);
    // Still to come, with someone on it: call it off first, so they are told.
    expect((await mod(owner, 'consignment', 'DELETE', '/workshops/w2')).statusCode).toBe(409);
    await mod(owner, 'consignment', 'POST', '/workshops/w2/cancel');
    expect((await mod(owner, 'consignment', 'DELETE', '/workshops/w2')).json()).toEqual({ ok: true, erased: 1 });
    expect(signups()).toEqual([]);
    expect(wholeLog()).not.toContain('Achterberg');
    // A sale from before lines had a ref is found by its product id.
    expect(stored('w3').items[0]).toMatchObject({ title: 'Workshop place - Riso zines', lineTotal: 20 });
  });
});
