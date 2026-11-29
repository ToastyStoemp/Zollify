import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildGateway } from '@zollify/server-core';
import { taxServerModule } from '../modules/tax/index';

/**
 * The receipt behind an expense may be a photo of the paper receipt now, not only a PDF: the
 * phone shrinks it to a JPEG, the server takes JPEG, PNG and WebP by their bytes, keeps the type
 * with the file, and serves and exports it as what it is.
 */

const SECRET = 'test-secret-value-long-enough-for-signing';
const PASSWORD = 'correct horse battery staple';
const OWNER = 'owner@example.test';
const M = '/api/m/tax';
let app: FastifyInstance;
let dataDir: string;
let owner = '';
let staff = '';
const as = (t: string) => ({ authorization: `Bearer ${t}` });
const expense = (over: Record<string, unknown>) => ({ eventId: 'ev-1', category: 'food', amount: 7.5, currency: 'EUR', date: '2026-03-07', vendor: 'Pretzels', note: '', paidFrom: 'cash', ...over });
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n').toString('base64');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9]).toString('base64');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]).toString('base64');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x1a, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(14)]).toString('base64');
const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(12)]).toString('base64');
const GIF = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;').toString('base64');
const rows = (id: string) => (app.zollify.db.prepare('SELECT COUNT(*) AS n FROM tax_expenses WHERE id = ?').get(id) as { n: number }).n;
let seq = 0;
const nextId = () => `photo-0000-0000-${String(++seq).padStart(4, '0')}`;
const add = (invoice: { base64: string; filename: string }, id = nextId()) =>
  app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: as(staff), payload: expense({ id, invoice }) }).then((res) => ({ id, res }));

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'zollify-receipt-'));
  process.env.OWNER_EMAIL = OWNER;
  process.env.OWNER_PASSWORD = PASSWORD;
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
  owner = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: OWNER, password: PASSWORD, deviceName: 'Test' } })).json().accessToken;
  const invite = await app.inject({ method: 'POST', url: '/api/invites', headers: as(owner), payload: { role: 'member' } });
  staff = (await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'helper@example.test', password: PASSWORD, inviteCode: invite.json().code } })).json().accessToken;
});

afterAll(async () => {
  try {
    app.zollify?.db?.close();
  } catch {
    /* closed */
  }
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('a receipt photo sent with a quick expense', () => {
  it.each([
    ['JPEG', JPEG, 'IMG_2041.jpg', 'image/jpeg'],
    ['PNG', PNG, 'screenshot.png', 'image/png'],
    ['WebP', WEBP, 'receipt.webp', 'image/webp'],
    ['PDF', PDF, 'bill.pdf', 'application/pdf'],
  ])('takes a %s by its bytes, keeps its type, and serves it back as that type', async (_label, base64, filename, mime) => {
    const { id, res } = await add({ base64, filename });
    expect(res.statusCode).toBe(201);
    expect(res.json().expense.invoice).toMatchObject({ filename, mime });
    expect(app.zollify.db.prepare('SELECT invoiceMime FROM tax_expenses WHERE id = ?').get(id)).toEqual({ invoiceMime: mime });
    const file = await app.inject({ method: 'GET', url: `${M}/ledger/expenses/${id}/invoice`, headers: as(owner) });
    expect(file.statusCode).toBe(200);
    expect(file.json()).toEqual({ filename, mime, base64 });
    expect(file.headers['x-content-type-options']).toBe('nosniff');
  });

  it('names a photo sent without an extension for what it is', async () => {
    const { id, res } = await add({ base64: JPEG, filename: 'receipt' });
    expect(res.json().expense.invoice).toMatchObject({ filename: 'receipt.jpg', mime: 'image/jpeg' });
    expect((await app.inject({ method: 'GET', url: `${M}/ledger/expenses/${id}/invoice`, headers: as(owner) })).json().filename).toBe('receipt.jpg');
  });

  it('serves a name that is safe to save under', async () => {
    const { id } = await add({ base64: JPEG, filename: '../../"evil"\r\nx.jpg' });
    const name = (await app.inject({ method: 'GET', url: `${M}/ledger/expenses/${id}/invoice`, headers: as(owner) })).json().filename as string;
    expect(name).toMatch(/^[\w.\- ]+\.jpg$/);
    expect(name).not.toMatch(/^\./);
  });

  it('refuses a photo named as a PDF, and a PDF named as a photo, recording nothing', async () => {
    for (const [base64, filename] of [[JPEG, 'invoice.pdf'], [PDF, 'receipt.jpg'], [PNG, 'receipt.jpeg']] as const) {
      const { id, res } = await add({ base64, filename });
      expect(res.statusCode, filename).toBe(415);
      expect(res.json()).toMatchObject({ error: 'type_mismatch' });
      expect(rows(id)).toBe(0);
    }
  });

  it('refuses other types: an iPhone HEIC photo with a plain message, a GIF, plain text', async () => {
    const heic = await add({ base64: HEIC, filename: 'IMG_0001.HEIC' });
    expect(heic.res.statusCode).toBe(415);
    expect(heic.res.json().message).toMatch(/HEIC.*JPEG/);
    expect(rows(heic.id)).toBe(0);
    expect((await add({ base64: GIF, filename: 'r.gif' })).res.statusCode).toBe(415);
    expect((await add({ base64: Buffer.from('just some text').toString('base64'), filename: 'r.txt' })).res.statusCode).toBe(415);
  });

  it('keeps the size limit it always had: 10 MB, for a photo as for a PDF', async () => {
    const big = Buffer.concat([Buffer.from(JPEG, 'base64'), Buffer.alloc(10 * 1024 * 1024)]).toString('base64');
    const { id, res } = await add({ base64: big, filename: 'huge.jpg' });
    expect([413]).toContain(res.statusCode);
    expect(rows(id)).toBe(0);
  });

  it('is attached later in the ledger as a photo too', async () => {
    const id = nextId();
    expect((await app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: as(owner), payload: expense({ id }) })).statusCode).toBe(201);
    const bad = await app.inject({ method: 'POST', url: `${M}/ledger/expenses/${id}/invoice`, headers: as(owner), payload: { base64: PNG, filename: 'scan.pdf' } });
    expect(bad.statusCode).toBe(415);
    const ok = await app.inject({ method: 'POST', url: `${M}/ledger/expenses/${id}/invoice`, headers: as(owner), payload: { base64: PNG, filename: 'scan' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().expense.invoice).toMatchObject({ filename: 'scan.png', mime: 'image/png' });
  });

  it('goes into the accountant\'s zip under its own extension', async () => {
    const { id } = await add({ base64: JPEG, filename: 'IMG_2041.jpg' });
    const out = (await app.inject({ method: 'GET', url: `${M}/export?from=2026-03-01&to=2026-03-31`, headers: as(owner) })).json();
    const { unzipSync } = await import('fflate');
    const names = Object.keys(unzipSync(Buffer.from(out.base64, 'base64')));
    expect(names).toContain(`invoices/2026-03-07_Pretzels_${id.slice(0, 8)}.jpg`);
    expect(names.filter((n) => n.startsWith('invoices/') && n.endsWith('.pdf')).length).toBeGreaterThan(0);
  });

  it('reads a file kept before the type was stored as a PDF, or as what its bytes are', async () => {
    const id = nextId();
    await add({ base64: JPEG, filename: 'old.jpg' }, id);
    app.zollify.db.prepare('UPDATE tax_expenses SET invoiceMime = NULL WHERE id = ?').run(id);
    expect((await app.inject({ method: 'GET', url: `${M}/ledger/expenses/${id}/invoice`, headers: as(owner) })).json().mime).toBe('image/jpeg');
  });
});
