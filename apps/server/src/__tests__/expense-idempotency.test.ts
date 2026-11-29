import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildGateway } from '@zollify/server-core';
import { taxServerModule } from '../modules/tax/index';

/**
 * A quick expense typed in offline waits on the phone and is sent until the phone hears back.
 * The device's id for it makes every repeat - a dropped answer, a restart mid-send, two sends
 * racing - land as the one expense, with its receipt, never as a second.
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
const rows = (id: string) => (app.zollify.db.prepare('SELECT COUNT(*) AS n FROM tax_expenses WHERE id = ?').get(id) as { n: number }).n;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'zollify-idem-'));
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

describe('an expense sent again under the device\'s id', () => {
  it('is recorded once: the repeat gets the same expense back, marked a duplicate', async () => {
    const id = 'quick-0000-0000-0001';
    const first = await app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: as(staff), payload: expense({ id }) });
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({ duplicate: false, expense: { id, amount: 7.5, paidFrom: 'cash' } });
    const again = await app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: as(staff), payload: expense({ id }) });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ duplicate: true, expense: { id, amount: 7.5 } });
    expect(rows(id)).toBe(1);
    const cash = (await app.inject({ method: 'GET', url: `${M}/ledger/cash-spent?eventId=ev-1`, headers: as(owner) })).json().expenses as { id: string }[];
    expect(cash.filter((e) => e.id === id)).toHaveLength(1);
  });

  it('is recorded once when two sends of it race', async () => {
    const id = 'quick-0000-0000-0002';
    const sends = await Promise.all([1, 2, 3].map(() => app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: as(staff), payload: expense({ id }) })));
    expect(sends.map((r) => r.statusCode).sort()).toEqual([200, 200, 201]);
    expect(rows(id)).toBe(1);
  });

  it('keeps the receipt sent with it, once, and a repeat does not replace it', async () => {
    const id = 'quick-0000-0000-0003';
    const first = await app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: as(staff), payload: expense({ id, invoice: { base64: PDF, filename: 'receipt.pdf' } }) });
    expect(first.statusCode).toBe(201);
    expect(first.json().expense.invoice).toMatchObject({ filename: 'receipt.pdf' });
    const again = await app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: as(staff), payload: expense({ id, invoice: { base64: PDF, filename: 'other.pdf' } }) });
    expect(again.json().expense.invoice).toMatchObject({ filename: 'receipt.pdf' });
    const file = await app.inject({ method: 'GET', url: `${M}/ledger/expenses/${id}/invoice`, headers: as(owner) });
    expect(file.json().base64).toBe(PDF);
  });

  it('records nothing when the receipt is refused, so the next send can still succeed', async () => {
    const id = 'quick-0000-0000-0004';
    const bad = await app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: as(staff), payload: expense({ id, invoice: { base64: Buffer.from('not a pdf at all').toString('base64'), filename: 'x.pdf' } }) });
    expect(bad.statusCode).toBe(415);
    expect(bad.json().message).toBeTruthy();
    expect(rows(id)).toBe(0);
    expect((await app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: as(staff), payload: expense({ id }) })).statusCode).toBe(201);
  });

  it('shows nothing of someone else\'s expense under an id they already used', async () => {
    const id = 'quick-0000-0000-0005';
    await app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: as(owner), payload: expense({ id, vendor: 'Owner secret' }) });
    const clash = await app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: as(staff), payload: expense({ id }) });
    expect(clash.statusCode).toBe(409);
    expect(JSON.stringify(clash.json())).not.toContain('Owner secret');
    expect(rows(id)).toBe(1);
  });

  it('refuses an id that is not one a device makes', async () => {
    expect((await app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: as(staff), payload: expense({ id: 'short' }) })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: as(staff), payload: expense({ id: "x'; DROP TABLE tax_expenses;--" }) })).statusCode).toBe(400);
  });

  it('without an id, still adds a new expense each time (the ledger form)', async () => {
    const a = await app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: as(owner), payload: expense({ vendor: 'Ledger form' }) });
    const b = await app.inject({ method: 'POST', url: `${M}/ledger/expenses`, headers: as(owner), payload: expense({ vendor: 'Ledger form' }) });
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    expect(a.json().expense.id).not.toBe(b.json().expense.id);
  });
});
