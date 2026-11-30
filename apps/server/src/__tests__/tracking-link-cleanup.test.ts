import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildGateway, linkCleanupStep, redactionLog, runLinkCleanup, saleMessage } from '@zollify/server-core';
import type { ServerOp, Transaction } from '@zollify/shared';
import { TRACKING_LINK_CLEANUP, commissionsServerModule } from '../modules/commissions';

/**
 * Sales recorded before this release carry a commission's tracking page on
 * its payment line - and that address is the token that opens the customer's
 * page. The one-off clean-up takes the link off every such line, in every
 * account, and nothing else: not the label, not an amount, not the order of
 * the log. The receipt still leads to the page, looked up by the commission's id.
 */

process.env.RECEIPT_CAPTCHA_BITS = '10';
process.env.RECEIPT_LOOKUPS_PER_MIN = '1000';
const { receiptsServerModule } = await import('../modules/receipts');

const PASSWORD = 'correct horse battery staple';
const SECRET = 'test-secret-value-long-enough-for-signing';
const RECEIPT = 'TrackingReceiptToken01';
const SOLD_AT = Date.now() - 86_400_000;
/** The job under another name, so a test can run it again from the start. */
const job = (name: string) => ({ ...TRACKING_LINK_CLEANUP, name });

let app: FastifyInstance;
let dataDir: string;
let owner = '';
let accountId = '';
let otherAccountId = '';
let dog: { id: string; token: string; publicPath: string; customerId: string };
const OTHER_TOKEN = 'zzOtherAccountTrackingToken00000';

const auth = (t: string) => ({ authorization: `Bearer ${t}` });
const commissions = (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) =>
  app.inject({ method, url: `/api/m/commissions${url}`, headers: auth(owner), ...(payload ? { payload } : {}) });
const pull = async (since: number, device?: string): Promise<{ ops: ServerOp[]; latestSeq: number }> =>
  (await app.inject({ method: 'GET', url: `/api/sync/pull?since=${since}${device ? `&device=${device}` : ''}`, headers: auth(owner) })).json();

interface OpRow { accountId: string; seq: number; opId: string; deviceId: string; ts: number; type: string; payload: string; receivedAt: number }
const opRows = (): OpRow[] => app.zollify.db.prepare('SELECT accountId, seq, opId, deviceId, ts, type, payload, receivedAt FROM ops ORDER BY accountId, seq').all() as OpRow[];
const wholeLog = (): string => opRows().map((r) => r.payload).join('\n');
const saleRow = (txId: string): OpRow => opRows().find((r) => r.type.endsWith('.create') && (JSON.parse(r.payload) as Transaction).id === txId)!;
const stored = (txId: string): Transaction => JSON.parse(saleRow(txId).payload) as Transaction;

/** An op written straight into the log, the way a server from before this change had stored it. */
function storedLongAgo(account: string, opId: string, type: string, payload: unknown): void {
  const db = app.zollify.db;
  const seq = (db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM ops WHERE accountId = ?').get(account) as { m: number }).m + 1;
  db.prepare('INSERT INTO ops (accountId, seq, opId, deviceId, ts, type, payload, receivedAt) VALUES (?, ?, ?, ?, ?, ?, ?, 1)').run(account, seq, `${opId}:`.padEnd(16, '0'), 'till-1', 1, type, JSON.stringify(payload));
}
let tick = 0;
const sale = (id: string, items: Record<string, unknown>[], over: Record<string, unknown> = {}) => {
  const total = items.reduce((s, i) => s + Number(i.lineTotal), 0);
  return {
    id, eventId: 'ev-1', deviceId: 'till-1', timestamp: SOLD_AT + ++tick * 1000, method: 'cash', payments: [{ kind: 'cash', amount: total, provider: 'manual' }],
    items, discounts: [], total, currency: 'EUR', receiptNumber: `T1-${String(tick).padStart(5, '0')}`, tax: { country: 'BE', exempt: false, rates: items.map(() => 21) }, ...over,
  };
};
const follow = (path: string) => ({ label: 'Follow your commission', path });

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
async function receipt(token: string): Promise<{ follow?: { label: string; path: string }[]; total: number }> {
  const ch = (await app.inject({ method: 'GET', url: '/p/pos/r/challenge' })).json() as { token: string; nonce: string; difficulty: number };
  return (await app.inject({ method: 'POST', url: '/p/pos/r/lookup', payload: { token, captchaToken: ch.token, captchaSolution: solve(ch.nonce, ch.difficulty) } })).json();
}

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'zollify-link-cleanup-'));
  process.env.OWNER_EMAIL = 'shop@example.test';
  process.env.OWNER_PASSWORD = PASSWORD;
  process.env.REQUIRE_CAPTCHA = '0';
  app = await buildGateway({
    dataDir, moduleStoreDir: join(dataDir, 'modules'), jwtSecret: SECRET,
    serverModules: [commissionsServerModule, receiptsServerModule(SECRET)], defaultModules: ['commissions', 'pos'],
    allowedOrigins: [], requireHttps: false, trustProxy: false, logLevel: 'silent', mailer: { enabled: false, send: async () => true },
  });
  await app.ready();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'shop@example.test', password: PASSWORD } });
  owner = login.json().accessToken;
  accountId = login.json().user.accountId;
  const invite = await app.inject({ method: 'POST', url: '/api/invites', headers: auth(owner), payload: { newAccount: true } });
  otherAccountId = (await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'other@example.test', password: PASSWORD, inviteCode: invite.json().code } })).json().user.accountId;
  await app.inject({ method: 'POST', url: '/api/sync/push', headers: auth(owner), payload: { deviceId: 'till-1', ops: [{ opId: 'op-ev-0000000000001', deviceId: 'till-1', ts: 1, type: 'event.upsert', payload: { id: 'ev-1', name: 'Ink shop', kind: 'store', venue: {}, currency: 'EUR', status: 'active', updatedAt: 1 } }] } });
  dog = (await commissions('POST', '/commissions', { customer: { name: 'Mirela Castellanos', email: 'mirela@example.test' }, title: 'Dog portrait', price: 60, depositAsked: 20, dueDate: '2099-01-01', currency: 'EUR' })).json();

  // What an older server holds: payment lines with the tracking page on them.
  const byRef = { pid: `module:commission:${dog.id}`, vid: null, title: 'Deposit · Dog portrait', qty: 1, unitPrice: 20, lineTotal: 20, ref: { moduleId: 'commissions', kind: 'commission', id: dog.id }, link: follow(dog.publicPath) };
  const byProductId = { pid: `module:commission:${dog.id}`, vid: null, title: 'Balance · Dog portrait for Mirela Castellanos', qty: 1, unitPrice: 40, lineTotal: 40, link: follow(dog.publicPath) };
  const print = { pid: 'p-fox', vid: null, title: 'Fox print', qty: 1, unitPrice: 12, lineTotal: 12 };
  // Not a commission's line: another module's link is not this job's to touch.
  const elsewhere = { pid: 'module:raffle:r1', vid: null, title: 'Raffle ticket', qty: 1, unitPrice: 2, lineTotal: 2, ref: { moduleId: 'raffle', kind: 'ticket', id: 'r1' }, link: { label: 'See the draw', path: '/p/raffle/r1' } };
  storedLongAgo(accountId, 's1', 'tx.create', sale('s1', [print, byRef], { receiptToken: RECEIPT }));
  storedLongAgo(accountId, 's2', 'tx.create', sale('s2', [byProductId]));
  storedLongAgo(accountId, 's3', 'tx.create', sale('s3', [print, elsewhere]));
  storedLongAgo(accountId, 's4', 'tx.test.create', sale('s4', [byRef], { testRun: 'run-1' }));
  storedLongAgo(accountId, 's5', 'tx.create', sale('s5', [print]));
  storedLongAgo(otherAccountId, 'o1', 'tx.create', sale('o1', [{ ...byRef, pid: 'module:commission:cx', ref: { moduleId: 'commissions', kind: 'commission', id: 'cx' }, link: follow(`/p/commissions/${OTHER_TOKEN}`) }]));
});

afterAll(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
  delete process.env.REQUIRE_CAPTCHA;
});

describe('the clean-up of tracking links in recorded sales', () => {
  let before: OpRow[] = [];
  let cursor = 0;

  it('starts from a log that holds the token, for a customer who was never erased', async () => {
    before = opRows();
    cursor = (await pull(0)).latestSeq;
    expect(wholeLog()).toContain(dog.token);
    expect(wholeLog()).toContain(OTHER_TOKEN);
    expect(JSON.stringify(await pull(0))).toContain(dog.token);
    // Never in what a webhook or the bell is told: that text is the lines' labels and amounts.
    expect(JSON.stringify(saleMessage(stored('s1'), 'Ink shop'))).not.toContain(dog.token);
  });

  it('works in steps, and a restart carries on where it stopped', async () => {
    const db = app.zollify.db;
    const run = job('test-steps');
    // One step over a span of two ops, then the process "restarts".
    db.prepare("INSERT INTO redaction_jobs (name, accountId, cursor, untilSeq) SELECT 'test-steps', id, 0, (SELECT COALESCE(MAX(seq), 0) FROM ops WHERE accountId = accounts.id) FROM accounts").run();
    expect(linkCleanupStep(db, run, 2)).toBe(true);
    const midway = db.prepare("SELECT cursor, doneAt FROM redaction_jobs WHERE name = 'test-steps' ORDER BY cursor").all() as { cursor: number; doneAt: number | null }[];
    expect(midway.filter((r) => r.cursor > 0)).toHaveLength(1);
    expect(midway.some((r) => r.doneAt === null)).toBe(true);
    // Whichever account went first, this one's later sales have not been reached yet.
    expect(wholeLog()).toContain(dog.token);

    const touched = await runLinkCleanup(db, run, { span: 2 });
    expect(touched).toBe(4);
    expect(db.prepare("SELECT COUNT(*) AS n FROM redaction_jobs WHERE name = 'test-steps' AND doneAt IS NULL").get()).toEqual({ n: 0 });
  });

  it('leaves no tracking token anywhere in the log, in any account', async () => {
    expect(wholeLog()).not.toContain(dog.token);
    expect(wholeLog()).not.toContain(OTHER_TOKEN);
    expect(wholeLog()).not.toContain('/p/commissions/');
    expect(JSON.stringify(await pull(0))).not.toContain(dog.token);
  });

  it('removes the link and nothing else: the stored sale is byte for byte what it was without it', () => {
    const linkJson = `,"link":${JSON.stringify(follow(dog.publicPath))}`;
    for (const id of ['s1', 's2', 's4']) {
      const now = saleRow(id);
      const was = before.find((r) => r.opId === now.opId)!;
      expect(was.payload).toContain(linkJson);
      expect(now.payload).toBe(was.payload.replace(linkJson, ''));
      expect({ ...now, payload: '' }).toEqual({ ...was, payload: '' });
    }
    // The label stays as it was written - even one that names the customer: she is still a customer.
    expect(stored('s1').items[1]!.title).toBe('Deposit · Dog portrait');
    expect(stored('s2').items[0]!.title).toBe('Balance · Dog portrait for Mirela Castellanos');
  });

  it('touches no other op: other lines, another module\'s link, sales without one', () => {
    const now = opRows();
    const cleaned = new Set(['s1', 's2', 's4', 'o1'].map((id) => saleRow(id).opId));
    for (const was of before) if (!cleaned.has(was.opId)) expect(now.find((r) => r.accountId === was.accountId && r.seq === was.seq)).toEqual(was);
    expect(stored('s3').items[1]).toMatchObject({ link: { label: 'See the draw', path: '/p/raffle/r1' } });
  });

  it('tells devices which lines lose their link, without repeating a label or the token', async () => {
    const next = await pull(cursor, 'till-2');
    expect(next.ops.map((o) => o.type)).toEqual(['tx.redact', 'tx.redact', 'tx.redact']);
    expect(next.ops.map((o) => o.payload)).toMatchObject([
      { id: 's1', eventId: 'ev-1', lines: [{ index: 1 }] },
      { id: 's2', lines: [{ index: 0 }] },
      { id: 's4', lines: [{ index: 0 }] },
    ]);
    expect(JSON.stringify(next)).not.toContain('title');
    expect(JSON.stringify(next)).not.toContain('Mirela');
  });

  it('is on record as a system run: which sales, not what was taken out', () => {
    const log = redactionLog(app.zollify.db, accountId).filter((r) => r.what === 'commission tracking link');
    expect(log).toMatchObject([{ by: null, sales: ['s1', 's2', 's4'] }]);
    expect(redactionLog(app.zollify.db, otherAccountId)).toMatchObject([{ what: 'commission tracking link', by: null, sales: ['o1'] }]);
    const tables = JSON.stringify([app.zollify.db.prepare('SELECT * FROM redactions').all(), app.zollify.db.prepare('SELECT * FROM redaction_sales').all()]);
    expect(tables).not.toContain(dog.token);
  });

  it('changes nothing when it is run again', async () => {
    const was = opRows();
    expect(await runLinkCleanup(app.zollify.db, job('test-again'))).toBe(0);
    expect(await runLinkCleanup(app.zollify.db, job('test-steps'))).toBe(4);
    expect(opRows()).toEqual(was);
  });

  it('still leads the receipt to the tracking page, looked up by the commission\'s id', async () => {
    const r = await receipt(RECEIPT);
    expect(r.follow).toEqual([follow(dog.publicPath)]);
    expect(r.total).toBe(32);
  });

  it('stores a sale from an older till without its link from now on, label untouched', async () => {
    const late = sale('s-late', [{ pid: `module:commission:${dog.id}`, vid: null, title: 'Payment · Dog portrait', qty: 1, unitPrice: 5, lineTotal: 5, ref: { moduleId: 'commissions', kind: 'commission', id: dog.id }, link: follow(dog.publicPath) }]);
    const res = await app.inject({ method: 'POST', url: '/api/sync/push', headers: auth(owner), payload: { deviceId: 'till-old', ops: [{ opId: 'op-late-00000000001', deviceId: 'till-old', ts: 1, type: 'tx.create', payload: late }] } });
    expect(res.json()).toMatchObject({ accepted: 1 });
    expect(wholeLog()).not.toContain(dog.token);
    expect(stored('s-late').items[0]).toEqual({ pid: `module:commission:${dog.id}`, vid: null, title: 'Payment · Dog portrait', qty: 1, unitPrice: 5, lineTotal: 5, ref: { moduleId: 'commissions', kind: 'commission', id: dog.id } });
    const forIt = (await pull(saleRow('s-late').seq - 1, 'till-old')).ops;
    expect(forIt.map((o) => o.payload)).toMatchObject([{ id: 's-late', lines: [{ index: 0 }] }]);
  });

  it('does not stand in the way of erasing her later: then the label that names her goes too', async () => {
    for (const status of ['accepted', 'collected']) await commissions('POST', `/commissions/${dog.id}/updates`, { status, message: '' });
    expect((await commissions('POST', `/customers/${dog.customerId}/erase`)).statusCode).toBe(200);
    expect(stored('s2').items[0]).toMatchObject({ title: 'Commission payment', lineTotal: 40 });
    expect(wholeLog()).not.toContain('Mirela');
  });
});
