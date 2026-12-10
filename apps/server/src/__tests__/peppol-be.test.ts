import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildGateway, setEnabled, type MailMessage } from '@zollify/server-core';
import type { PeppolDocument } from '@zollify/shared';
import { peppolServerModule } from '../modules/peppol-be';
import { pushOps, sale } from './account-fixture';

/**
 * Belgian e-invoices: numbers must run without gaps and never repeat, an
 * issued invoice must never change, and one business must never see
 * another's invoices or customers.
 */

const PASSWORD = 'correct horse battery staple';
const kbo = (b: string): string => `${b}${String(97 - (Number(b) % 97)).padStart(2, '0')}`;
const SELLER = kbo('04031707');
const BUYER = kbo('08765432');
let app: FastifyInstance;
let dataDir: string;
let owner: string;
let accountId: string;

const auth = (t: string) => ({ authorization: `Bearer ${t}` });
const call = (t: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url: `/api/m/peppol-be${url}`, headers: auth(t), ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
const buyer = { name: 'Café Lumière', vatNumber: `BE${BUYER}`, companyId: BUYER, street: 'Meir 2', city: 'Antwerp', postalCode: '2000', country: 'BE', peppolScheme: '0208', peppolId: BUYER };
const invoice = (extra: Record<string, unknown> = {}) => ({
  issueDate: '2026-10-06',
  dueDate: '2026-11-05',
  buyer,
  buyerReference: 'PO-77',
  lines: [{ description: 'Fox print', quantity: 2, unitPrice: 100, vatCategory: 'S', vatRate: 21 }],
  ...extra,
});

const mails: MailMessage[] = [];

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'zollify-peppol-'));
  process.env.OWNER_EMAIL = 'owner@peppol.test';
  process.env.OWNER_PASSWORD = PASSWORD;
  process.env.REQUIRE_CAPTCHA = '0';
  app = await buildGateway({
    dataDir,
    moduleStoreDir: join(dataDir, 'modules'),
    jwtSecret: 'test-secret-value-long-enough-for-signing',
    serverModules: [peppolServerModule('test-secret-value-long-enough-for-signing')],
    defaultModules: ['peppol-be'],
    allowedOrigins: [],
    requireHttps: false,
    trustProxy: false,
    logLevel: 'silent',
    mailer: { enabled: true, send: async (m) => (mails.push(m), true) },
  });
  await app.ready();
  const login = (await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'owner@peppol.test', password: PASSWORD } })).json();
  owner = login.accessToken;
  accountId = login.user.accountId;
  setEnabled(app.zollify.db, accountId, 'peppol-be', true);
});

afterAll(async () => {
  await app.close();
  rmSync(dataDir, { recursive: true, force: true });
  delete process.env.REQUIRE_CAPTCHA;
  vi.restoreAllMocks();
});

describe('issuing', () => {
  let first: PeppolDocument;

  it('refuses to issue until the details are complete, and says why', async () => {
    const created = await call(owner, 'POST', '/documents', invoice());
    if (created.statusCode !== 201) throw new Error(created.body);
    const draft = created.json();
    expect(draft.document).toMatchObject({ status: 'draft', number: null });
    const res = await call(owner, 'POST', `/documents/${draft.document.id}/issue`);
    expect(res.statusCode).toBe(422);
    expect(res.json().problems.map((p: { rule: string }) => p.rule)).toContain('PEPPOL-EN16931-R020');
    first = draft.document;
  });

  it('numbers issued invoices in order, without gaps from discarded drafts, and freezes them', async () => {
    await call(owner, 'PUT', '/settings', { name: 'Kunsthaus BV', vatNumber: `BE${SELLER}`, companyId: SELLER, street: 'Rue Haute 1', city: 'Brussels', postalCode: '1000', country: 'BE', peppolScheme: '0208', peppolId: SELLER, iban: 'BE68539007547034' });
    const discarded = (await call(owner, 'POST', '/documents', invoice())).json().document;
    expect((await call(owner, 'DELETE', `/documents/${discarded.id}`)).statusCode).toBe(200);
    const a = (await call(owner, 'POST', `/documents/${first.id}/issue`)).json().document;
    const second = (await call(owner, 'POST', '/documents', invoice())).json().document;
    const b = (await call(owner, 'POST', `/documents/${second.id}/issue`)).json().document;
    expect([a.number, b.number]).toEqual(['INV-2026-0001', 'INV-2026-0002']);
    expect(a.paymentReference).toMatch(/^\+\+\+\d{3}\/\d{4}\/\d{5}\+\+\+$/);
    // Issued: no changes, no deleting, no issuing twice.
    expect((await call(owner, 'PUT', `/documents/${a.id}`, invoice({ buyerReference: 'changed' }))).statusCode).toBe(409);
    expect((await call(owner, 'DELETE', `/documents/${a.id}`)).statusCode).toBe(409);
    expect((await call(owner, 'POST', `/documents/${a.id}/issue`)).statusCode).toBe(409);
    first = a;
  });

  it('serves the UBL as issued', async () => {
    const res = await call(owner, 'GET', `/documents/${first.id}/xml`);
    expect(res.headers['content-type']).toMatch(/application\/xml/);
    expect(res.headers['content-disposition']).toContain('INV-2026-0001.xml');
    expect(res.body).toContain('<cbc:ID>INV-2026-0001</cbc:ID>');
    expect(res.body).toContain('<cbc:PayableAmount currencyID="EUR">242.00</cbc:PayableAmount>');
    // Later settings changes never touch an issued invoice.
    await call(owner, 'PUT', '/settings', { name: 'Renamed BV', vatNumber: `BE${SELLER}`, companyId: SELLER, street: 'Rue Haute 1', city: 'Brussels', postalCode: '1000', country: 'BE', peppolScheme: '0208', peppolId: SELLER, iban: 'BE68539007547034' });
    expect((await call(owner, 'GET', `/documents/${first.id}/xml`)).body).toContain('Kunsthaus BV');
  });

  it('corrects with a credit note in its own series, referring to the invoice', async () => {
    const credit = (await call(owner, 'POST', `/documents/${first.id}/credit`)).json().document;
    expect(credit).toMatchObject({ kind: 'credit', status: 'draft', invoiceRef: { number: 'INV-2026-0001' } });
    const issued = (await call(owner, 'POST', `/documents/${credit.id}/issue`)).json().document;
    expect(issued.number).toBe('CN-2026-0001');
    const xml = (await call(owner, 'GET', `/documents/${credit.id}/xml`)).body;
    expect(xml).toContain('<cbc:CreditNoteTypeCode>381</cbc:CreditNoteTypeCode>');
    expect(xml).toContain('<cbc:ID>INV-2026-0001</cbc:ID>');
  });
});

describe('sending', () => {
  it('needs an access point, keeps its key on the server, and sends once through Storecove', async () => {
    const doc = (await call(owner, 'GET', '/documents')).json().documents.find((d: { number: string }) => d.number === 'INV-2026-0002');
    expect((await call(owner, 'POST', `/documents/${doc.id}/send`)).statusCode).toBe(400);
    expect((await call(owner, 'PUT', '/access-point', { provider: 'nobody', apiKey: 'k' })).statusCode).toBe(400);
    await call(owner, 'PUT', '/access-point', { provider: 'storecove', apiKey: 'secret-key-123', accountRef: '4242' });
    const settings = (await call(owner, 'GET', '/settings')).body;
    expect(settings).not.toContain('secret-key-123');
    expect(JSON.parse(settings).accessPoint).toMatchObject({ provider: 'storecove', accountRef: '4242', hasKey: true });

    const real = globalThis.fetch;
    const seen: { url: string; body: { legalEntityId: number; idempotencyGuid: string; routing: { eIdentifiers: { scheme: string; id: string }[] }; document: { rawDocumentData: { document: string } } }; auth: string }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (!String(url).startsWith('https://api.storecove.com/')) return real(url, init);
      seen.push({ url: String(url), body: JSON.parse(String(init?.body)), auth: String((init?.headers as Record<string, string>).authorization) });
      return new Response(JSON.stringify({ guid: 'sc-guid-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const res = await call(owner, 'POST', `/documents/${doc.id}/send`);
    expect(res.json()).toMatchObject({ reference: 'sc-guid-1', document: { status: 'sent', sentVia: { provider: 'storecove' } } });
    expect(seen[0]!.auth).toBe('Bearer secret-key-123');
    expect(seen[0]!.body).toMatchObject({ legalEntityId: 4242, idempotencyGuid: doc.id, routing: { eIdentifiers: [{ scheme: 'BE:EN', id: BUYER }] } });
    expect(Buffer.from(seen[0]!.body.document.rawDocumentData.document, 'base64').toString()).toContain('<cbc:ID>INV-2026-0002</cbc:ID>');
    vi.restoreAllMocks();
  });
});

describe('isolation', () => {
  it("keeps one business's invoices from another and from staff", async () => {
    const invite = await app.inject({ method: 'POST', url: '/api/invites', headers: auth(owner), payload: { newAccount: true } });
    const other = (await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'other@peppol.test', password: PASSWORD, inviteCode: invite.json().code } })).json();
    setEnabled(app.zollify.db, other.user.accountId, 'peppol-be', true);
    const mine = (await call(owner, 'GET', '/documents')).json().documents[0];
    expect((await call(other.accessToken, 'GET', '/documents')).json().documents).toEqual([]);
    expect((await call(other.accessToken, 'GET', `/documents/${mine.id}`)).statusCode).toBe(404);
    expect((await call(other.accessToken, 'GET', `/documents/${mine.id}/xml`)).statusCode).toBe(404);
    expect((await call(other.accessToken, 'POST', `/documents/${mine.id}/credit`)).statusCode).toBe(404);

    const staffInvite = await app.inject({ method: 'POST', url: '/api/invites', headers: auth(owner), payload: { role: 'member' } });
    const staff = (await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'staff@peppol.test', password: PASSWORD, inviteCode: staffInvite.json().code } })).json().accessToken;
    expect((await call(staff, 'GET', '/documents')).statusCode).toBe(403);
  });

  it('refuses odd lookup input before it reaches the directory', async () => {
    expect((await call(owner, 'GET', '/lookup?scheme=0208&id=../../etc')).statusCode).toBe(400);
    expect((await call(owner, 'GET', '/lookup?scheme=abc&id=0123')).statusCode).toBe(400);
  });
});

describe('seller from the business profile', () => {
  let token: string;
  const putProfile = (artist: Record<string, string>) => app.inject({ method: 'PUT', url: '/api/account/profile', headers: auth(token), payload: { artist } });

  it('fills the seller from the profile, so nothing is asked twice', async () => {
    const invite = await app.inject({ method: 'POST', url: '/api/invites', headers: auth(owner), payload: { newAccount: true } });
    const reg = (await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'profile@peppol.test', password: PASSWORD, inviteCode: invite.json().code } })).json();
    token = reg.accessToken;
    setEnabled(app.zollify.db, reg.user.accountId, 'peppol-be', true);
    const put = await putProfile({ companyName: 'Atelier Rose', street: 'Rue Haute 1', postCodeCity: '1000 Brussels', countryOfOrigin: 'Belgium', email: 'rose@example.test', enterpriseNumber: SELLER });
    expect(put.statusCode, put.body).toBe(200);

    // Only the Peppol-specific details are saved in the module.
    const saved = await call(token, 'PUT', '/settings', { iban: 'BE68539007547034', name: '', vatNumber: '' });
    expect(saved.statusCode, saved.body).toBe(200);
    const { settings, overrides, fromProfile } = (await call(token, 'GET', '/settings')).json();
    expect(overrides).toMatchObject({ name: '', street: '', iban: 'BE68539007547034' });
    expect(settings).toMatchObject({ name: 'Atelier Rose', street: 'Rue Haute 1', postalCode: '1000', city: 'Brussels', country: 'BE', email: 'rose@example.test', vatNumber: `BE${SELLER}`, peppolScheme: '0208', peppolId: SELLER });
    expect(fromProfile.name).toBe('Atelier Rose');

    const draft = (await call(token, 'POST', '/documents', invoice())).json().document;
    const issued = await call(token, 'POST', `/documents/${draft.id}/issue`);
    expect(issued.statusCode, issued.body).toBe(200);
    const xml = (await call(token, 'GET', `/documents/${draft.id}/xml`)).body;
    expect(xml).toContain('Atelier Rose');
    expect(xml).toContain('Rue Haute 1');

    // A later profile change reaches new invoices and never the issued one.
    await putProfile({ companyName: 'Atelier Rose BV' });
    expect((await call(token, 'GET', `/documents/${draft.id}/xml`)).body).not.toContain('Atelier Rose BV');
    expect((await call(token, 'GET', '/settings')).json().settings.name).toBe('Atelier Rose BV');
  });

  it('keeps a value that differs from the profile, and what an account had before', async () => {
    await call(token, 'PUT', '/settings', { iban: 'BE68539007547034', name: 'Rose Trading' });
    expect((await call(token, 'GET', '/settings')).json().settings).toMatchObject({ name: 'Rose Trading', street: 'Rue Haute 1' });
    // The full settings an older version stored still load as they were.
    expect((await call(owner, 'GET', '/settings')).json().settings).toMatchObject({ name: 'Renamed BV', companyId: SELLER });
  });

  it('refuses a settings change that is not valid', async () => {
    expect((await call(token, 'PUT', '/settings', { country: 'Belgium' })).statusCode).toBe(400);
    expect((await call(token, 'PUT', '/settings', { peppolScheme: 'abc' })).statusCode).toBe(400);
  });
});

describe('a German business', () => {
  it('issues to a consumer without Peppol, keeps the seller as issued, and has nothing to send', async () => {
    const invite = await app.inject({ method: 'POST', url: '/api/invites', headers: auth(owner), payload: { newAccount: true } });
    const reg = (await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'fuchs@peppol.test', password: PASSWORD, inviteCode: invite.json().code } })).json();
    const token: string = reg.accessToken;
    setEnabled(app.zollify.db, reg.user.accountId, 'peppol-be', true);
    const put = await app.inject({ method: 'PUT', url: '/api/account/profile', headers: auth(token), payload: { artist: { companyName: 'Atelier Fuchs', street: 'Torstr. 1', postCodeCity: '10115 Berlin', countryOfOrigin: 'Germany', vatId: '12/345/67890' } } });
    expect(put.statusCode, put.body).toBe(200);
    await call(token, 'PUT', '/settings', { iban: 'DE89370400440532013000', smallBusinessExempt: true });

    const body = { issueDate: '2026-10-06', deliveryDate: '2026-10-06', buyer: { name: 'Erika Muster', country: 'DE' }, lines: [{ description: 'Fox print', quantity: 1, unitPrice: 40, vatCategory: 'E', vatRate: 0 }] };
    const draft = (await call(token, 'POST', '/documents', body)).json();
    expect(draft.problems).toEqual([]);
    const issued = await call(token, 'POST', `/documents/${draft.document.id}/issue`);
    expect(issued.statusCode, issued.body).toBe(200);
    const doc = issued.json().document;
    // No Belgian structured reference: the buyer quotes the invoice number.
    expect(doc).toMatchObject({ number: 'INV-2026-0001', paymentReference: 'INV-2026-0001', seller: { name: 'Atelier Fuchs', taxNumber: '12/345/67890', country: 'DE' } });
    expect((await call(token, 'GET', `/documents/${doc.id}/xml`)).body).toContain('§19 UStG');
    expect((await call(token, 'POST', `/documents/${doc.id}/send`)).json().error).toBe('no_peppol_address');
    // The credit note is a new draft and takes its own seller when issued.
    expect((await call(token, 'POST', `/documents/${doc.id}/credit`)).json().document.seller).toBeUndefined();
    // A half-filled draft saves; a buyer on Peppol does not stop a German invoice, it only cannot be sent there.
    expect((await call(token, 'POST', '/documents', { issueDate: '2026-10-06', deliveryDate: '', buyer: { name: '' }, lines: [{ description: '', quantity: 1, unitPrice: 0 }] })).statusCode).toBe(201);
    const onPeppol = (await call(token, 'POST', '/documents', { ...body, buyer: { name: 'Laden GmbH', country: 'DE', peppolScheme: '9930', peppolId: 'DE123456789' } })).json();
    expect(onPeppol.problems.every((p: { level?: string }) => p.level === 'warning')).toBe(true);
    expect((await call(token, 'POST', `/documents/${onPeppol.document.id}/issue`)).statusCode).toBe(200);
    expect((await call(token, 'POST', `/documents/${onPeppol.document.id}/send`)).json().error).toBe('no_peppol_address');
    // The PDF carries the invoice as XML inside it (Factur-X), with the seller as issued.
    const pdf = (await call(token, 'GET', `/documents/${doc.id}/pdf`)).json();
    expect(pdf.filename).toBe('INV-2026-0001.pdf');
    const bytes = Buffer.from(pdf.pdf, 'base64');
    expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
    const raw = bytes.toString('latin1');
    for (const part of ['factur-x.xml', '/AFRelationship /Alternative', '/OutputIntents', '<pdfaid:part>3</pdfaid:part>', 'urn:factur-x:pdfa:CrossIndustryDocument:invoice:1p0#']) expect(raw).toContain(part);
    // Twice the same invoice is twice the same file.
    expect((await call(token, 'GET', `/documents/${doc.id}/pdf`)).json().pdf).toBe(pdf.pdf);
    if (process.env.INVOICE_PDF_OUT) writeFileSync(process.env.INVOICE_PDF_OUT, bytes);
    // An XRechnung needs what this invoice to a consumer lacks.
    const xr = await call(token, 'GET', `/documents/${doc.id}/xrechnung`);
    expect(xr.statusCode).toBe(422);
    expect(xr.json().problems.map((p: { rule: string }) => p.rule)).toContain('BR-DE-15');
    // Nothing to invoice from while the other modules are not on this server.
    expect((await call(token, 'GET', '/sources')).json()).toEqual({ orders: [], commissions: [] });
    expect((await call(token, 'POST', '/from-order/o1')).statusCode).toBe(404);
    // No wholesale module on this server: nothing to copy.
    expect((await call(token, 'GET', '/wholesale-customers')).json()).toEqual({ customers: [] });
  });
});

describe('an invoice from something else', () => {
  it('drafts from a wholesale order, a commission and an earlier invoice', async () => {
    const invite = await app.inject({ method: 'POST', url: '/api/invites', headers: auth(owner), payload: { newAccount: true } });
    const reg = (await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'quellen@peppol.test', password: PASSWORD, inviteCode: invite.json().code } })).json();
    const token: string = reg.accessToken;
    const accountId: string = reg.user.accountId;
    const db = app.zollify.db;
    setEnabled(db, accountId, 'peppol-be', true);
    await app.inject({ method: 'PUT', url: '/api/account/profile', headers: auth(token), payload: { artist: { companyName: 'Atelier Fuchs', street: 'Torstr. 1', postCodeCity: '10115 Berlin', countryOfOrigin: 'Germany', vatId: 'DE123456789' } } });

    // The other modules' tables, as those modules make them.
    db.exec(`
      CREATE TABLE IF NOT EXISTS wholesale_customers (accountId TEXT NOT NULL, id TEXT NOT NULL, doc TEXT NOT NULL, createdAt INTEGER NOT NULL, PRIMARY KEY (accountId, id));
      CREATE TABLE IF NOT EXISTS wholesale_orders (accountId TEXT NOT NULL, id TEXT NOT NULL, number INTEGER NOT NULL, status TEXT NOT NULL, doc TEXT NOT NULL, createdAt INTEGER NOT NULL, PRIMARY KEY (accountId, id));
      CREATE TABLE IF NOT EXISTS commissions (accountId TEXT NOT NULL, id TEXT NOT NULL, doc TEXT NOT NULL, token TEXT NOT NULL UNIQUE, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, PRIMARY KEY (accountId, id));
      CREATE TABLE IF NOT EXISTS commission_customers (accountId TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, email TEXT NOT NULL, phone TEXT NOT NULL, phoneDigits TEXT NOT NULL, keepFrom INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, PRIMARY KEY (accountId, id));
    `);
    const shop = (id: string, country: string, vatNumber: string) =>
      db.prepare('INSERT INTO wholesale_customers VALUES (?, ?, ?, 1)').run(accountId, id, JSON.stringify({ id, company: `Laden ${id}`, email: 'a@laden.test', vatNumber, enterpriseNumber: '', address: 'Hauptstr. 5\n50667 Köln', country, archived: false }));
    const order = (id: string, number: number, customerId: string, status: string) =>
      db.prepare('INSERT INTO wholesale_orders VALUES (?, ?, ?, ?, ?, ?)').run(accountId, id, number, status, JSON.stringify({ id, number, status, customerId, currency: 'EUR', note: '', lines: [{ productId: 'p', variantId: null, title: 'Print', variantLabel: 'A4', sku: 'FX-1', qty: 10, unitPrice: 8 }], shippedAt: Date.UTC(2026, 9, 6, 10) }), number);
    shop('de', 'DE', 'DE987654321');
    shop('nl', 'NL', 'NL123456789B01');
    order('o1', 7, 'de', 'shipped');
    order('o2', 8, 'nl', 'confirmed');
    order('o3', 9, 'de', 'cancelled');
    db.prepare('INSERT INTO commission_customers VALUES (?, ?, ?, ?, ?, ?, 0, 1, 1)').run(accountId, 'k1', 'Erika Muster', 'erika@muster.test', '', '');
    db.prepare('INSERT INTO commissions VALUES (?, ?, ?, ?, 1, 1)').run(accountId, 'c1', JSON.stringify({ id: 'c1', title: 'Portrait', currency: 'EUR', price: 119, status: 'ready', customerId: 'k1' }), 'tok-c1');

    const sources = (await call(token, 'GET', '/sources')).json();
    expect(sources.orders.map((o: { number: number }) => o.number)).toEqual([8, 7]);
    expect(sources.orders[1]).toMatchObject({ customer: 'Laden de', total: 80 });
    expect(sources.commissions).toEqual([{ id: 'c1', title: 'Portrait', status: 'ready', customer: 'Erika Muster', total: 119, currency: 'EUR', invoiced: null }]);

    // Trade prices are net: the home customer gets the standard rate on top.
    const home = (await call(token, 'POST', '/from-order/o1')).json().document;
    expect(home).toMatchObject({ status: 'draft', orderReference: '7', deliveryDate: '2026-10-06', buyer: { name: 'Laden de', city: 'Köln', vatNumber: 'DE987654321' } });
    expect(home.lines).toEqual([{ description: 'Print (A4) - FX-1', quantity: 10, unitCode: 'C62', unitPrice: 8, vatCategory: 'S', vatRate: 19 }]);
    // A business in another EU country: an intra-EU supply, no VAT.
    expect((await call(token, 'POST', '/from-order/o2')).json().document.lines[0]).toMatchObject({ vatCategory: 'K', vatRate: 0 });
    expect((await call(token, 'POST', '/from-order/o3')).statusCode).toBe(409);

    // A commission's price includes VAT: 119 is 100 net.
    const piece = (await call(token, 'POST', '/from-commission/c1')).json().document;
    expect(piece.buyer).toMatchObject({ name: 'Erika Muster', email: 'erika@muster.test', country: 'DE' });
    expect(piece.lines).toEqual([{ description: 'Portrait', quantity: 1, unitCode: 'C62', unitPrice: 100, vatCategory: 'S', vatRate: 19 }]);

    // By email: the PDF goes to the buyer, replies go to the seller, and the invoice counts as sent.
    expect((await call(token, 'POST', `/documents/${piece.id}/email`)).statusCode).toBe(409);
    await call(token, 'POST', `/documents/${piece.id}/issue`);
    const mailed = await call(token, 'POST', `/documents/${piece.id}/email`);
    expect(mailed.statusCode, mailed.body).toBe(200);
    expect(mailed.json().document).toMatchObject({ status: 'sent', sentVia: { provider: 'email', reference: 'erika@muster.test' } });
    const mail = mails.at(-1)!;
    expect(mail).toMatchObject({ to: 'erika@muster.test', subject: `Rechnung ${mailed.json().document.number} von Atelier Fuchs` });
    expect(mail.attachments![0]).toMatchObject({ filename: `${mailed.json().document.number}.pdf`, contentType: 'application/pdf' });
    expect(Buffer.from(mail.attachments![0]!.content as Uint8Array).subarray(0, 5).toString()).toBe('%PDF-');
    expect((await call(token, 'POST', `/documents/${piece.id}/email`, { to: 'not an address' })).statusCode).toBe(400);
    // With words of the seller's own, and a copy to the seller.
    await app.inject({ method: 'PUT', url: '/api/account/profile', headers: auth(token), payload: { artist: { companyName: 'Atelier Fuchs', street: 'Torstr. 1', postCodeCity: '10115 Berlin', countryOfOrigin: 'Germany', vatId: 'DE123456789', email: 'hallo@fuchs.test' } } });
    const before = mails.length;
    // The seller as issued had no address yet, so there is nobody to copy.
    expect((await call(token, 'POST', `/documents/${piece.id}/email`, { message: 'Danke für den Auftrag!', copyToSelf: true })).json().copied).toBe(false);
    expect(mails.length).toBe(before + 1);
    expect(mails.at(-1)!.text).toContain('Danke für den Auftrag!');
    expect(mails.at(-1)!.text).not.toContain('anbei');

    // Not twice by accident: asking again opens the same draft; once issued it takes "again" to make another.
    expect((await call(token, 'POST', '/from-order/o1')).json().document.id).toBe(home.id);
    expect((await call(token, 'GET', '/sources')).json().orders[1].invoiced).toBe('draft');
    const first = (await call(token, 'POST', `/documents/${home.id}/issue`)).json().document;
    const second = await call(token, 'POST', '/from-order/o1');
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ error: 'already_invoiced', documentId: home.id, number: first.number });
    expect((await call(token, 'GET', '/sources')).json().orders[1]).toMatchObject({ invoiced: first.number, status: 'invoiced' });
    const another = await call(token, 'POST', '/from-order/o1', { again: true });
    expect(another.statusCode).toBe(201);
    expect(another.json().document.id).not.toBe(home.id);
    // A copy is its own invoice: it does not stand for the order.
    expect((await call(token, 'POST', `/documents/${home.id}/copy`)).json().document.source).toBeUndefined();

    // A copy of an issued invoice is a fresh draft: no number, nothing of the old issue.
    const issued = first;
    expect(issued.number).toBeTruthy();
    const copy = (await call(token, 'POST', `/documents/${issued.id}/copy`)).json().document;
    expect(copy).toMatchObject({ status: 'draft', number: null, paymentReference: null, saleId: null, orderReference: '7', lines: home.lines });
    expect(copy.id).not.toBe(issued.id);
    expect(copy.seller).toBeUndefined();
    // Issued now that the seller has an address: the copy arrives there, marked as one.
    await call(token, 'PUT', `/documents/${copy.id}`, { ...copy, buyer: { ...copy.buyer, email: 'a@laden.test' } });
    await call(token, 'POST', `/documents/${copy.id}/issue`);
    const count = mails.length;
    expect((await call(token, 'POST', `/documents/${copy.id}/email`, { copyToSelf: true })).json().copied).toBe(true);
    expect(mails.slice(count).map((m) => m.to)).toEqual(['a@laden.test', 'hallo@fuchs.test']);
    expect(mails.at(-1)!.subject).toMatch(/^Copy: Rechnung /);
  });

  it('drafts from a till sale: net prices, the buyer at home, once', async () => {
    const invite = await app.inject({ method: 'POST', url: '/api/invites', headers: auth(owner), payload: { newAccount: true } });
    const reg = (await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: 'kasse@peppol.test', password: PASSWORD, inviteCode: invite.json().code } })).json();
    const token: string = reg.accessToken;
    setEnabled(app.zollify.db, reg.user.accountId, 'peppol-be', true);
    await app.inject({ method: 'PUT', url: '/api/account/profile', headers: auth(token), payload: { artist: { companyName: 'Atelier Fuchs', street: 'Torstr. 1', postCodeCity: '10115 Berlin', countryOfOrigin: 'Germany', vatId: 'DE123456789' } } });
    const now = Date.now();
    await pushOps(app, { accountId: reg.user.accountId, userId: reg.user.id, email: 'kasse@peppol.test', headers: auth(token) }, [
      ['k1', 'tx.create', sale('sale-1', now, 'cash', [['Print', 2, 11.9]])],
      ['k2', 'tx.create', sale('sale-2', now + 1, 'cash', [['Pin', 1, 3]])],
      ['k3', 'tx.revert', { id: 'sale-2', revertedAt: now + 2 }],
    ]);

    const made = await call(token, 'POST', '/from-sale/sale-1');
    expect(made.statusCode, made.body).toBe(201);
    const draft: PeppolDocument = made.json().document;
    // The till took 11.90 with 19 % in it; the invoice line carries 10.00 and the rate.
    expect(draft.lines).toEqual([expect.objectContaining({ description: 'Print', quantity: 2, unitPrice: 10, vatCategory: 'S', vatRate: 19 })]);
    // Nobody named the buyer: a German seller's customer is taken to be German, not Belgian.
    expect(draft.buyer).toMatchObject({ name: 'Customer', country: 'DE' });
    expect(draft).toMatchObject({ status: 'draft', saleId: 'sale-1', currency: 'EUR' });

    // Asked again, the same draft comes back; nothing is made twice.
    const again = await call(token, 'POST', '/from-sale/sale-1');
    expect(again.statusCode).toBe(200);
    expect(again.json().document.id).toBe(draft.id);
    expect((await call(token, 'POST', '/from-sale/sale-2')).statusCode).toBe(409);
    expect((await call(token, 'POST', '/from-sale/nope')).statusCode).toBe(404);

    // The receipt logo, where the POS module keeps it, is drawn on the PDF; a broken one is left out.
    const pdf = async (): Promise<string> => Buffer.from((await call(token, 'GET', `/documents/${draft.id}/pdf`)).json().pdf, 'base64').toString('latin1');
    expect(await pdf()).not.toContain('/Subtype /Image');
    const db = app.zollify.db;
    db.exec('CREATE TABLE IF NOT EXISTS pos_branding (accountId TEXT PRIMARY KEY, logo TEXT, footer TEXT, updatedAt INTEGER)');
    const brand = db.prepare('INSERT OR REPLACE INTO pos_branding (accountId, logo, footer, updatedAt) VALUES (?, ?, NULL, 0)');
    brand.run(reg.user.accountId, 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==');
    expect(await pdf()).toContain('/Subtype /Image');
    brand.run(reg.user.accountId, Buffer.from('not a png').toString('base64'));
    expect(await pdf()).toMatch(/^%PDF-/);
  });
});
