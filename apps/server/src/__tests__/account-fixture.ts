import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { expect } from 'vitest';
import { unzipSync } from 'fflate';
import { buildGateway, seedEveryAccountTable } from '@zollify/server-core';
import { serverModules } from '../server-modules';

/**
 * The server as deployed - every module - with accounts that hold something
 * in every table and directory. Shared by the tests that ask what happens to
 * all of an account's data: erasing it, exporting it, and the guard between
 * the two.
 */

export const OWNER_EMAIL = 'owner@example.test';
export const BOOTH_EMAIL = 'booth@example.test';
export const PASSWORD = 'correct horse battery staple';
export const SECRET = 'test-secret-value-long-enough-for-signing';
export const PDF_BYTES = Buffer.from('%PDF-1.4\n%%EOF\n');
const PDF = PDF_BYTES.toString('base64');

export interface Session {
  accountId: string;
  userId: string;
  email: string;
  headers: { authorization: string };
}

const open: { app: FastifyInstance; dataDir: string }[] = [];

export async function server(): Promise<{ app: FastifyInstance; dataDir: string }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'zollify-account-'));
  process.env.OWNER_EMAIL = OWNER_EMAIL;
  process.env.OWNER_PASSWORD = PASSWORD;
  process.env.REQUIRE_CAPTCHA = '0';
  process.env.REGISTRATION_OPEN = '1';
  const app = await buildGateway({ dataDir, moduleStoreDir: join(dataDir, 'modules'), jwtSecret: SECRET, serverModules: serverModules(SECRET), defaultModules: ['pos'], allowedOrigins: [], requireHttps: false, trustProxy: false, logLevel: 'silent' });
  await app.ready();
  open.push({ app, dataDir });
  return { app, dataDir };
}

/** Call from `afterEach`: stops every server a test started and removes its data. */
export async function closeServers(): Promise<void> {
  for (const { app, dataDir } of open.splice(0)) {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
  for (const name of ['OWNER_EMAIL', 'OWNER_PASSWORD', 'REQUIRE_CAPTCHA', 'REGISTRATION_OPEN']) delete process.env[name];
}

export async function signIn(app: FastifyInstance, email: string, deviceId: string): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password: PASSWORD, deviceId, deviceName: deviceId } });
  expect(res.statusCode).toBe(200);
  const { accessToken, user } = res.json() as { accessToken: string; user: { id: string; accountId: string } };
  return { accountId: user.accountId, userId: user.id, email, headers: { authorization: `Bearer ${accessToken}` } };
}

/** A second business on the server, with its admin signed in. */
export async function openBooth(app: FastifyInstance): Promise<Session> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email: BOOTH_EMAIL, password: PASSWORD, accountName: 'Booth' } });
  expect(res.statusCode).toBe(200);
  return signIn(app, BOOTH_EMAIL, 'booth-till');
}

/** Uses the account the way a booth would - a removed device, an uploaded log, files - then fills every table the API did not reach. */
export async function populate(app: FastifyInstance, dataDir: string, s: Session): Promise<void> {
  await signIn(app, s.email, `${s.email}-spare`);
  const call = async (method: 'DELETE' | 'POST' | 'PUT', url: string, payload?: object): Promise<void> => {
    expect((await app.inject({ method, url, headers: s.headers, payload })).statusCode).toBe(200);
  };
  await call('DELETE', `/api/devices/${encodeURIComponent(`${s.email}-spare`)}`);
  await call('POST', '/api/logs', { deviceId: 'till', log: 'card declined' });
  await call('PUT', '/api/events/ev-1/files/plan', { name: 'plan.pdf', mime: 'application/pdf', data: PDF });
  mkdirSync(join(dataDir, 'images', s.accountId), { recursive: true });
  writeFileSync(join(dataDir, 'images', s.accountId, 'product.jpg'), 'jpeg');
  seedEveryAccountTable(app.zollify.db, s);
}

/** Downloads the account's complete export the way the app does and opens it: path -> bytes. */
export async function downloadExport(app: FastifyInstance, s: Session): Promise<Record<string, Buffer>> {
  const res = await app.inject({ method: 'GET', url: '/api/account/export', headers: s.headers });
  expect(res.statusCode).toBe(200);
  return Object.fromEntries(Object.entries(unzipSync(res.rawPayload)).map(([path, bytes]) => [path, Buffer.from(bytes)]));
}

// ── Books: records of this year, the way the modules write them ─────────────

export const INVOICE_PDF = Buffer.from('%PDF-1.4\nprinter invoice 2026-0042\n%%EOF\n');
export const PEPPOL_XML = '<?xml version="1.0" encoding="UTF-8"?><Invoice><ID>INV-2026-0001</ID></Invoice>';

const day = (at: number): string => new Date(at).toISOString().slice(0, 10);

/** One sale of two lines at 19 % VAT, paid the given way. */
export function sale(id: string, at: number, method: 'cash' | 'card', lines: [title: string, qty: number, unitPrice: number][]): Record<string, unknown> {
  const items = lines.map(([title, qty, unitPrice]) => ({ pid: `p-${title}`, vid: null, title, qty, unitPrice, lineTotal: qty * unitPrice }));
  const total = items.reduce((sum, i) => sum + i.lineTotal, 0);
  return { id, eventId: 'ev-1', deviceId: 'till', timestamp: at, method, payments: [{ kind: method, amount: total }], items, discounts: [], total, currency: 'EUR', receiptNumber: `T1-${id.slice(-1)}`, tax: { country: 'DE', exempt: false, rates: items.map(() => 19) } };
}

export async function pushOps(app: FastifyInstance, s: Session, ops: [opId: string, type: string, payload: unknown][]): Promise<void> {
  const res = await app.inject({ method: 'POST', url: '/api/sync/push', headers: s.headers, payload: { deviceId: 'till', ops: ops.map(([opId, type, payload]) => ({ opId: `${opId}-${s.accountId}`.padEnd(16, '0'), deviceId: 'till', ts: Date.now(), type, payload })) } });
  expect(res.statusCode).toBe(200);
}

/**
 * Gives the account a small, real set of books dated now: an event with three
 * sales (one taken back), an expense with its invoice file, an issued
 * e-invoice with its XML, an artist invoice and payout, a trade order.
 */
export async function keepBooks(app: FastifyInstance, s: Session, now = Date.now()): Promise<void> {
  const db = app.zollify.db;
  await pushOps(app, s, [
    ['ev', 'event.upsert', { id: 'ev-1', name: 'Leipzig Con', dateStart: day(now), dateEnd: day(now), venue: { country: 'DE' }, currency: 'EUR', status: 'open', updatedAt: now }],
    ['s1', 'tx.create', sale('sale-1', now, 'cash', [['Print A3', 2, 15], ['Sticker', 3, 2.5]])],
    ['s2', 'tx.create', sale('sale-2', now + 1, 'card', [['Print A4', 1, 9.99]])],
    ['s3', 'tx.create', sale('sale-3', now + 2, 'cash', [['Pin', 4, 3]])],
    ['r3', 'tx.revert', { id: 'sale-3', revertedAt: now + 3 }],
  ]);
  db.prepare(
    `INSERT INTO tax_expenses (accountId, id, eventId, category, amountMinor, currency, date, vendor, note, invoiceName, invoiceBytes, invoiceAt, createdAt, updatedAt)
     VALUES (?, 'exp-printer', 'ev-1', 'marketing', 11900, 'EUR', ?, 'Druckerei Müller', 'Flyers', 'rechnung 42.pdf', ?, ?, ?, ?)`,
  ).run(s.accountId, day(now), INVOICE_PDF, now, now, now);
  const peppol = { id: 'doc-1', number: 'INV-2026-0001', kind: 'invoice', status: 'issued', issueDate: day(now), currency: 'EUR', buyer: { name: 'Galerie Nord', vatNumber: 'BE0123456789' }, lines: [{ description: 'Prints', quantity: 10, unitPrice: 20, vatCategory: 'S', vatRate: 21 }], createdAt: now, updatedAt: now };
  db.prepare("INSERT INTO peppol_documents (accountId, id, number, doc, xml, createdAt) VALUES (?, 'doc-1', 'INV-2026-0001', ?, ?, ?)").run(s.accountId, JSON.stringify(peppol), PEPPOL_XML, now);
  db.prepare("INSERT INTO peppol_counters (accountId, series, next) VALUES (?, 'INV-2026', 2) ON CONFLICT (accountId, series) DO UPDATE SET next = 2").run(s.accountId);
  const invoice = { number: 'A-2026-0001', date: day(now), period: { from: day(now), to: day(now) }, consignorId: 'artist-1', consignorName: 'Ada Artist', currency: 'EUR', lines: [{ kind: 'sales', text: 'Sales', amount: 100 }], total: 100, issuedAt: now };
  db.prepare("INSERT INTO consignment_invoices (accountId, number, year, seq, periodFrom, consignorId, currency, doc) VALUES (?, 'A-2026-0001', ?, 4001, ?, 'artist-1', 'EUR', ?)").run(s.accountId, day(now).slice(0, 4), day(now), JSON.stringify(invoice));
  db.prepare("INSERT INTO consignment_payouts (accountId, id, consignorId, doc, createdAt) VALUES (?, 'payout-1', 'artist-1', ?, ?)").run(s.accountId, JSON.stringify({ id: 'payout-1', consignorId: 'artist-1', storeId: null, amount: 100, currency: 'EUR', date: day(now), note: 'March' }), now);
  // The travel rates are settings kept in the tax module's cache table, next to sessions that are not exported.
  db.prepare("INSERT INTO tax_cache (accountId, key, value) VALUES (?, 'ledger.rates', ?)").run(s.accountId, JSON.stringify({ homeCountry: 'DE' }));
  const order = { id: 'order-1', number: 7001, status: 'confirmed', customerId: 'shop-1', currency: 'EUR', lines: [{ productId: 'p1', variantId: null, title: 'Print A3', variantLabel: '', sku: '', qty: 20, unitPrice: 7.5 }], note: '', createdAt: now };
  db.prepare("INSERT INTO wholesale_orders (accountId, id, number, status, doc, createdAt) VALUES (?, 'order-1', 7001, 'confirmed', ?, ?)").run(s.accountId, JSON.stringify(order), now);
}
