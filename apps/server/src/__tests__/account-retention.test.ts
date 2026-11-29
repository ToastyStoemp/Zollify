import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { OWNER_EMAIL, PASSWORD, closeServers, downloadExport, keepBooks, server, signIn, type Session } from './account-fixture';

/**
 * The retention guard with every module's records behind it: bookkeeping is
 * more than sales. An expense, an invoice file, an issued invoice - each one
 * holds an erasure back until an export carries it, and what a wipe keeps
 * (numbered documents) is neither erased nor a reason to refuse.
 * The branches of the guard itself: server-core account-retention.test.ts.
 */

afterEach(closeServers);

async function owner(app: FastifyInstance): Promise<Session> {
  return signIn(app, OWNER_EMAIL, 'owner-till');
}

const wipe = (app: FastifyInstance, s: Session) => app.inject({ method: 'POST', url: '/api/account/wipe', headers: s.headers, payload: { confirm: true, password: PASSWORD } });
const deleteAccount = (app: FastifyInstance, s: Session) => app.inject({ method: 'POST', url: '/api/account/delete', headers: s.headers, payload: { password: PASSWORD } });
const count = (app: FastifyInstance, table: string, s: Session): number => (app.zollify.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE accountId = ?`).get(s.accountId) as { n: number }).n;
const today = (): string => new Date().toISOString().slice(0, 10);

function addExpense(app: FastifyInstance, s: Session, id: string, date = today()): void {
  app.zollify.db
    .prepare("INSERT INTO tax_expenses (accountId, id, eventId, category, amountMinor, currency, date, vendor, note, createdAt, updatedAt) VALUES (?, ?, 'ev-1', 'booth', 5000, 'EUR', ?, 'Messe', '', 1, 1)")
    .run(s.accountId, id, date);
}

describe('bookkeeping records of the modules', () => {
  it('are named by the registry: the sales, the ledger, every issued document, payouts and card payments', async () => {
    const { app } = await server();
    const books = app.zollify.accountData.tables.filter((t) => t.books).map((t) => t.table).sort();
    expect(books).toEqual(['consignment_fees', 'consignment_invoices', 'consignment_payouts', 'economic_bookings', 'ops', 'peppol_documents', 'tax_bookings', 'tax_card_payments', 'tax_expenses', 'wholesale_orders']);
  });

  it('hold an erasure back on their own: one expense, no sales, no export', async () => {
    const { app } = await server();
    const s = await owner(app);
    addExpense(app, s, 'exp-1');

    for (const res of [await wipe(app, s), await deleteAccount(app, s)]) {
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ reason: 'export-needed', records: [{ table: 'tax_expenses', rows: 1 }] });
    }
    expect(count(app, 'tax_expenses', s)).toBe(1);
  });

  it('do not hold it back once they are older than the period', async () => {
    const { app } = await server();
    const s = await owner(app);
    addExpense(app, s, 'exp-old', '2009-03-01');

    expect((await wipe(app, s)).statusCode).toBe(200);
    expect(count(app, 'tax_expenses', s)).toBe(0);
  });

  it('make an export outdated when one of them changes: an expense edited, an invoice file replaced', async () => {
    const { app } = await server();
    const s = await owner(app);
    await keepBooks(app, s);
    await downloadExport(app, s);
    const refusal = async () => (await deleteAccount(app, s)).json() as { reason?: string; changed?: { table: string }[] };

    app.zollify.db.prepare("UPDATE tax_expenses SET amountMinor = 12900 WHERE accountId = ? AND id = 'exp-printer'").run(s.accountId);
    expect(await refusal()).toMatchObject({ reason: 'export-outdated', changed: [{ table: 'tax_expenses' }] });

    await downloadExport(app, s);
    // Same name, same size, other content: only the bytes tell.
    app.zollify.db.prepare("UPDATE tax_expenses SET invoiceBytes = CAST(replace(CAST(invoiceBytes AS TEXT), '0042', '0043') AS BLOB) WHERE accountId = ? AND id = 'exp-printer'").run(s.accountId);
    expect(await refusal()).toMatchObject({ reason: 'export-outdated', changed: [{ table: 'tax_expenses' }] });

    await downloadExport(app, s);
    app.zollify.db.prepare("INSERT INTO consignment_payouts (accountId, id, consignorId, doc, createdAt) VALUES (?, 'payout-2', 'artist-1', ?, ?)").run(s.accountId, JSON.stringify({ date: today(), amount: 5, currency: 'EUR' }), Date.now());
    expect(await refusal()).toMatchObject({ reason: 'export-outdated', changed: [{ table: 'consignment_payouts' }] });

    await downloadExport(app, s);
    expect((await deleteAccount(app, s)).statusCode).toBe(200);
  });
});

describe('what a wipe does to numbered documents', () => {
  it('keeps every issued document and the counter that numbers the next one, and erases the rest of the books', async () => {
    const { app } = await server();
    const s = await owner(app);
    await keepBooks(app, s);
    const counters = () => app.zollify.db.prepare('SELECT series, next FROM peppol_counters WHERE accountId = ?').all(s.accountId);
    const before = counters();
    await downloadExport(app, s);

    expect((await wipe(app, s)).statusCode).toBe(200);

    expect(count(app, 'peppol_documents', s)).toBe(1);
    expect(counters()).toEqual(before);
    expect(before).toEqual([{ series: 'INV-2026', next: 2 }]);
    expect(count(app, 'consignment_invoices', s)).toBe(1);
    expect(count(app, 'wholesale_orders', s)).toBe(1);
    // Sales, the ledger and payouts are booth data: gone, and in the export.
    expect([count(app, 'ops', s), count(app, 'tax_expenses', s), count(app, 'consignment_payouts', s)]).toEqual([0, 0, 0]);
  });

  it('is not held back by a change to what it keeps, while deleting the account is', async () => {
    const { app } = await server();
    const s = await owner(app);
    await keepBooks(app, s);
    await downloadExport(app, s);
    // An e-invoice is marked paid after the export.
    app.zollify.db.prepare("UPDATE peppol_documents SET doc = json_set(doc, '$.status', 'paid') WHERE accountId = ?").run(s.accountId);

    expect((await deleteAccount(app, s)).json()).toMatchObject({ reason: 'export-outdated', changed: [{ table: 'peppol_documents' }] });
    expect((await wipe(app, s)).statusCode).toBe(200);
    expect(count(app, 'peppol_documents', s)).toBe(1);
  });
});
