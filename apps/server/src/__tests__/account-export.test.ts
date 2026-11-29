import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { accountRows, collectAccountData, columnsOf, isExported, redactedOf, type AccountTable } from '@zollify/server-core';
import { BOOTH_EMAIL, INVOICE_PDF, OWNER_EMAIL, PASSWORD, PDF_BYTES, PEPPOL_XML, closeServers, downloadExport, keepBooks, openBooth, populate, server, signIn, type Session } from './account-fixture';

/**
 * The complete account export, checked against the real database of this
 * deploy: an account filled in every table is exported, the zip is opened,
 * and it is asked what is in it - and what must never be.
 */

afterEach(closeServers);

type Zip = Record<string, Buffer>;

interface Manifest {
  schemaVersion: number;
  account: { id: string; name: string };
  tables: { table: string; file: string; rows: number; redacted: string[]; books: boolean }[];
  omitted: { table: string; reason: string }[];
  files: { path: string; bytes: number; sha256: string; rows?: number }[];
  books: Record<string, { rows: number; digest: string }>;
}

const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');
const manifestOf = (zip: Zip): Manifest => JSON.parse(zip['manifest.json']!.toString('utf8')) as Manifest;
const linesOf = (zip: Zip, path: string): Record<string, unknown>[] => zip[path]!.toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
/** A sheet as rows of cells; the sheets tested here hold no quoted commas. */
const sheetOf = (zip: Zip, path: string): string[][] => zip[path]!.toString('utf8').replace(/^\uFEFF/, '').trim().split('\n').map((l) => l.split(','));
const everyByte = (zip: Zip): Buffer => Buffer.concat(Object.entries(zip).flatMap(([path, bytes]) => [Buffer.from(path), bytes]));

/** Rows the export should hold for a table: the account's, less what the declaration keeps back. */
function expectedRows(app: FastifyInstance, t: AccountTable, accountId: string): number {
  if (!t.exportWhere) return accountRows(app.zollify.db, t, accountId);
  return accountRows(app.zollify.db, { ...t, where: `(${t.where ?? 'accountId = @accountId'}) AND (${t.exportWhere.sql})` }, accountId);
}

async function populatedOwner(app: FastifyInstance, dataDir: string): Promise<Session> {
  const owner = await signIn(app, OWNER_EMAIL, 'owner-till');
  await populate(app, dataDir, owner);
  await keepBooks(app, owner);
  return owner;
}

describe('what the export decides per table', () => {
  it('is said for every table: no declaration without an export decision gets past the boot check', () => {
    const undecided = { table: 'things', holds: 'Things', personal: 'none', onDelete: 'erase', onWipe: 'erase' } as unknown as AccountTable;
    expect(() => collectAccountData([{ id: 'm', accountData: [undecided] }])).toThrow(/things does not say whether its rows are exported/);
    expect(() => collectAccountData([{ id: 'm', accountData: [{ ...undecided, export: { omit: ' ' } }] }])).toThrow(/without a written reason/);
    expect(() => collectAccountData([{ id: 'm', accountData: [{ ...undecided, export: { redact: [], reason: 'Secret' } }] }])).toThrow(/redacts no column/);
  });

  it('never leaves bookkeeping records out', () => {
    const books = { reason: 'Invoices', recordedAt: 'createdAt' };
    const omitted = { table: 'things', holds: 'Things', personal: 'none', onDelete: 'erase', onWipe: 'erase', export: { omit: 'Too big' }, books } as AccountTable;
    expect(() => collectAccountData([{ id: 'm', accountData: [omitted] }])).toThrow(/cannot be left out of the export/);
  });

  it('keeps back every column that is named like a credential', async () => {
    const { app } = await server();
    // Counts and labels that only sound like one. A new column matching the pattern fails here until it is redacted or listed.
    const notCredentials = new Set(['tax_ai_usage.tokens', 'account_exports.manifestSha256', 'users.passwordChangedAt']);
    const exposed = app.zollify.accountData.tables.filter(isExported).flatMap((t) =>
      columnsOf(app.zollify.db, t.table)
        .map((c) => c.name)
        .filter((c) => /hash|token|secret|password|p256dh|recovery|credential/i.test(c) && !redactedOf(t).includes(c) && !notCredentials.has(`${t.table}.${c}`))
        .map((c) => `${t.table}.${c}`),
    );
    expect(exposed).toEqual([]);
  });

  it('gives every file column of an exported table a name to be written under', async () => {
    const { app } = await server();
    const unnamed = app.zollify.accountData.tables.filter(isExported).flatMap((t) =>
      columnsOf(app.zollify.db, t.table)
        .filter((c) => c.type.toUpperCase().includes('BLOB') && !redactedOf(t).includes(c.name) && !t.files?.some((f) => f.column === c.name))
        .map((c) => `${t.table}.${c.name}`),
    );
    expect(unnamed).toEqual([]);
  });
});

describe('exporting a fully populated account', () => {
  it('holds every exportable table with every row, and a manifest whose checksums match', async () => {
    const { app, dataDir } = await server();
    const owner = await populatedOwner(app, dataDir);
    const { tables } = app.zollify.accountData;

    const zip = await downloadExport(app, owner);
    const manifest = manifestOf(zip);

    // The row counts are taken after the download: the export records itself, in a table it also exports.
    const exported = Object.fromEntries(manifest.tables.map((t) => [t.table, t.rows]));
    const expected = Object.fromEntries(tables.filter(isExported).map((t) => [t.table, expectedRows(app, t, owner.accountId)]));
    // One row more by now: the export's own entry on the audit trail, written once the zip had gone out.
    expect(exported).toEqual({ ...expected, audit_log: expected.audit_log! - 1 });
    expect(Object.values(expected).filter((n) => n === 0)).toEqual([]);
    for (const t of manifest.tables) expect(linesOf(zip, t.file)).toHaveLength(t.rows);
    // What is left out is left out entirely, and says why.
    expect(manifest.omitted.map((o) => o.table).sort()).toEqual(tables.filter((t) => !isExported(t)).map((t) => t.table).sort());
    for (const o of manifest.omitted) expect(zip[`data/${o.table}.ndjson`]).toBeUndefined();
    // Every file is listed with its true size and checksum; nothing is in the zip unlisted.
    expect(manifest.files.map((f) => f.path).sort()).toEqual(Object.keys(zip).filter((p) => p !== 'manifest.json').sort());
    for (const f of manifest.files) expect({ path: f.path, bytes: zip[f.path]!.length, sha256: sha256(zip[f.path]!) }).toEqual({ path: f.path, bytes: f.bytes, sha256: f.sha256 });
    expect(manifest).toMatchObject({ schemaVersion: 1, account: { id: owner.accountId } });
    const readme = zip['README.txt']!.toString('utf8');
    expect(readme).toContain(owner.accountId);
    expect(readme).toContain('It contains personal data');
  });

  it('carries no credential: not a password hash, a token, a 2FA secret or a key of a connected service', async () => {
    const { app, dataDir } = await server();
    const db = app.zollify.db;
    const owner = await populatedOwner(app, dataDir);
    // Known values in the places real ones live.
    db.prepare("UPDATE users SET totpSecret = 'TOTP-SECRET-CANARY', recoveryCodes = 'RECOVERY-CANARY', pinHash = 'PIN-HASH-CANARY', badgeHash = 'BADGE-HASH-CANARY', badgeBox = 'BADGE-BOX-CANARY' WHERE id = ?").run(owner.userId);
    db.prepare("UPDATE sumup_links SET tokens = 'SUMUP-OAUTH-CANARY' WHERE accountId = ?").run(owner.accountId);
    db.prepare("UPDATE shopify_connections SET tokenBlob = 'SHOPIFY-TOKEN-CANARY' WHERE accountId = ?").run(owner.accountId);
    db.prepare("UPDATE economic_settings SET grantToken = 'ECONOMIC-GRANT-CANARY' WHERE accountId = ?").run(owner.accountId);
    db.prepare("UPDATE tax_config SET blob = 'LEXWARE-KEY-CANARY' WHERE accountId = ?").run(owner.accountId);
    db.prepare("UPDATE peppol_settings SET accessPoint = 'PEPPOL-AP-CANARY' WHERE accountId = ?").run(owner.accountId);
    db.prepare("UPDATE loyalty_google SET serviceAccount = 'GOOGLE-KEY-CANARY' WHERE accountId = ?").run(owner.accountId);
    db.prepare("UPDATE webhooks SET doc = ? WHERE accountId = ?").run(JSON.stringify({ url: 'https://hooks.example.test/in', secret: 'WEBHOOK-SECRET-CANARY' }), owner.accountId);
    db.prepare("INSERT INTO tax_cache (accountId, key, value) VALUES (?, 'mypos-session', 'MYPOS-SESSION-CANARY')").run(owner.accountId);
    const { passwordHash } = db.prepare('SELECT passwordHash FROM users WHERE id = ?').get(owner.userId) as { passwordHash: string };
    const sessions = db.prepare('SELECT tokenHash FROM refresh_tokens WHERE userId = ?').all(owner.userId) as { tokenHash: string }[];

    const zip = await downloadExport(app, owner);
    const bytes = everyByte(zip);

    const secrets = [passwordHash, ...sessions.map((r) => r.tokenHash), 'CANARY'];
    // The made-up value of every column a declaration keeps back, and of every table it leaves out.
    for (const t of app.zollify.accountData.tables) {
      if (!isExported(t)) secrets.push(`seed-${t.table}-`);
      for (const column of redactedOf(t).filter((c) => !c.includes('.'))) secrets.push(`seed-${t.table}-${column}-`);
    }
    expect(sessions.length).toBeGreaterThan(0);
    expect(secrets.filter((s) => bytes.includes(s))).toEqual([]);
    // The rows themselves are there: it is the columns that are gone.
    expect(linesOf(zip, 'data/users.ndjson').find((u) => u.id === owner.userId)).toMatchObject({ email: OWNER_EMAIL, role: 'owner' });
    expect(linesOf(zip, 'data/webhooks.ndjson').map((w) => w.doc)).toContainEqual({ url: 'https://hooks.example.test/in' });
    expect(manifestOf(zip).tables.find((t) => t.table === 'users')!.redacted).toEqual(expect.arrayContaining(['passwordHash', 'totpSecret']));
  });

  it('writes stored documents out as files, byte for byte, and points each row at its file', async () => {
    const { app, dataDir } = await server();
    const owner = await populatedOwner(app, dataDir);

    const zip = await downloadExport(app, owner);

    const expense = linesOf(zip, 'data/tax_expenses.ndjson').find((e) => e.id === 'exp-printer')!;
    const invoice = expense.invoiceBytes as { file: string; bytes: number; sha256: string };
    expect(invoice.file).toMatch(/^files\/tax_expenses\/\d{4}-\d{2}-\d{2}_Druckerei-Mu-?ller_exp-prin\.pdf$/);
    expect(zip[invoice.file]!.equals(INVOICE_PDF)).toBe(true);
    expect(invoice).toMatchObject({ bytes: INVOICE_PDF.length, sha256: sha256(INVOICE_PDF) });
    // An issued e-invoice is a document too: its XML is a file, under its number.
    expect(zip['files/peppol_documents/INV-2026-0001.xml']!.toString('utf8')).toBe(PEPPOL_XML);
    // Files kept on disk: an event's attachment under its event and real name, a product image, an uploaded log.
    expect(zip['files/event-files/ev-1/plan.pdf']!.equals(PDF_BYTES)).toBe(true);
    expect(zip['files/images/product.jpg']!.toString()).toBe('jpeg');
    expect(Object.keys(zip).filter((p) => /^files\/logs\/.+\.log$/.test(p))).toHaveLength(1);
    // The sheet names the same file.
    const expenses = sheetOf(zip, 'books/expenses.csv');
    expect(expenses.find((r) => r.at(-1) === 'exp-printer')).toEqual(expect.arrayContaining(['Druckerei Müller', '119', 'EUR', invoice.file]));
  });

  it('writes a receipt photo out as the picture it is, named with its own extension', async () => {
    const { app, dataDir } = await server();
    const owner = await populatedOwner(app, dataDir);
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 0xff, 0xd9]);
    const now = Date.now();
    const insert = app.zollify.db.prepare(
      `INSERT INTO tax_expenses (accountId, id, eventId, category, amountMinor, currency, date, vendor, note, invoiceName, invoiceMime, invoiceBytes, invoiceAt, createdAt, updatedAt)
       VALUES (?, ?, 'ev-1', 'parking', 500, 'EUR', '2026-03-07', 'Parkhaus', '', ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(owner.accountId, 'exp-photo', 'IMG_2041.jpg', 'image/jpeg', jpeg, now, now, now);
    // A name that says otherwise (kept by hand, or before names were checked): the bytes decide.
    insert.run(owner.accountId, 'exp-named', 'beleg.pdf', null, jpeg, now, now, now);

    const zip = await downloadExport(app, owner);

    const rows = linesOf(zip, 'data/tax_expenses.ndjson');
    for (const id of ['exp-photo', 'exp-named']) {
      const file = (rows.find((e) => e.id === id)!.invoiceBytes as { file: string }).file;
      expect(file, id).toMatch(/^files\/tax_expenses\/2026-03-07_Parkhaus_exp-.+\.jpg$/);
      expect(zip[file]!.equals(jpeg)).toBe(true);
      expect(sheetOf(zip, 'books/expenses.csv').find((r) => r.at(-1) === id)).toContain(file);
    }
  });

  it('gives the books as sheets that add up: every sale, every line, every issued invoice', async () => {
    const { app, dataDir } = await server();
    const owner = await populatedOwner(app, dataDir);

    const zip = await downloadExport(app, owner);

    expect(zip['books/sales.csv']!.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    const [header, ...sales] = sheetOf(zip, 'books/sales.csv');
    const col = (name: string): number => header!.indexOf(name);
    expect(header).toEqual(expect.arrayContaining(['Date', 'Receipt', 'Event', 'Status', 'Payment', 'Payment legs', 'Currency', 'Gross', 'VAT', 'Net', 'Exchange rate', 'Sale id']));
    expect(sales.map((r) => [r[col('Receipt')], r[col('Event')], r[col('Status')], r[col('Payment')], r[col('Gross')]])).toEqual([
      ['T1-1', 'Leipzig Con', 'sold', 'cash', '37.5'],
      ['T1-2', 'Leipzig Con', 'sold', 'card', '9.99'],
      ['T1-3', 'Leipzig Con', 'reverted', 'cash', '12'],
    ]);
    expect(sales[0]![col('Date')]).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // Gross is net plus VAT on every row, and the lines of a sale sum to its gross.
    const [lineHeader, ...lines] = sheetOf(zip, 'books/sale-lines.csv');
    const lineCol = (name: string): number => lineHeader!.indexOf(name);
    for (const s of sales) {
      expect(Number(s[col('Net')]) + Number(s[col('VAT')])).toBeCloseTo(Number(s[col('Gross')]), 2);
      const ofSale = lines.filter((l) => l[lineCol('Sale id')] === s[col('Sale id')]);
      expect(ofSale.reduce((sum, l) => sum + Number(l[lineCol('Line total')]), 0)).toBeCloseTo(Number(s[col('Gross')]), 2);
    }
    expect(lines).toHaveLength(4);
    expect(lines.every((l) => l[lineCol('VAT %')] === '19')).toBe(true);
    // The sheets and the data are the same sales.
    const state = linesOf(zip, 'data/state/sales.ndjson') as { total: number; revertedAt?: number }[];
    expect(state.reduce((sum, t) => sum + t.total, 0)).toBeCloseTo(sales.reduce((sum, s) => sum + Number(s[col('Gross')]), 0), 2);
    expect(state.filter((t) => t.revertedAt)).toHaveLength(1);

    // Issued documents, by number.
    expect(sheetOf(zip, 'books/peppol-invoices.csv').slice(1).map((r) => r.slice(0, 3))).toContainEqual(['INV-2026-0001', 'invoice', 'issued']);
    expect(sheetOf(zip, 'books/peppol-invoices.csv').find((r) => r[0] === 'INV-2026-0001')).toEqual(expect.arrayContaining(['Galerie Nord', '200', '42', '242', 'files/peppol_documents/INV-2026-0001.xml']));
    expect(sheetOf(zip, 'books/consignment-invoices.csv').find((r) => r[0] === 'A-2026-0001')).toEqual(expect.arrayContaining(['Ada Artist', 'EUR', '100']));
    expect(sheetOf(zip, 'books/consignment-payouts.csv').find((r) => r.at(-1) === 'payout-1')).toEqual(expect.arrayContaining(['artist-1', '100', 'EUR']));
    expect(sheetOf(zip, 'books/wholesale-orders.csv').find((r) => r[0] === '7001')).toEqual(expect.arrayContaining(['confirmed', '150']));
  });

  it('holds nothing of another account on the same server', async () => {
    const { app, dataDir } = await server();
    const owner = await populatedOwner(app, dataDir);
    const booth = await openBooth(app);
    await populate(app, dataDir, booth);
    await keepBooks(app, booth);

    const bytes = everyByte(await downloadExport(app, owner));

    expect(bytes.includes(owner.accountId)).toBe(true);
    expect([booth.accountId, booth.userId, BOOTH_EMAIL].filter((needle) => bytes.includes(needle))).toEqual([]);
  });
});

describe('who may export, and what is remembered of it', () => {
  const exportAs = (app: FastifyInstance, token: string) => app.inject({ method: 'GET', url: '/api/account/export', headers: { authorization: `Bearer ${token}` } });

  it('refuses a member, and an admin who is only unlocked at a shared till', async () => {
    const { app } = await server();
    const owner = await signIn(app, OWNER_EMAIL, 'owner-till');
    const join = async (role: 'admin' | 'member', email: string): Promise<{ id: string; token: string }> => {
      const invite = await app.inject({ method: 'POST', url: '/api/invites', headers: owner.headers, payload: { role } });
      const reg = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email, password: PASSWORD, inviteCode: invite.json().code } });
      return { id: reg.json().user.id as string, token: reg.json().accessToken as string };
    };
    const member = await join('member', 'helper@example.test');
    const admin = await join('admin', 'admin@example.test');
    const grant = (await app.inject({ method: 'POST', url: '/api/device-users', headers: owner.headers, payload: { deviceId: 'counter', email: 'admin@example.test', password: PASSWORD, pin: '4711' } })).json().grant;
    const till = (await app.inject({ method: 'POST', url: '/api/auth/unlock', headers: owner.headers, payload: { deviceId: 'counter', userId: admin.id, pin: '4711', grant } })).json().accessToken as string;

    expect((await exportAs(app, member.token)).statusCode).toBe(403);
    expect((await exportAs(app, till)).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/account/export' })).statusCode).toBe(401);
    // Nothing was recorded for the refused ones; the admin's own sign-in may.
    expect(app.zollify.db.prepare('SELECT COUNT(*) AS n FROM account_exports').get()).toEqual({ n: 0 });
    const ok = await exportAs(app, admin.token);
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.headers['content-disposition']).toMatch(/^attachment; filename="zollify-export-[\w.-]+-\d{4}-\d{2}-\d{2}\.zip"$/);
  });

  it('records a finished export with the checksum of its manifest and what it held', async () => {
    const { app, dataDir } = await server();
    const owner = await populatedOwner(app, dataDir);
    app.zollify.db.prepare('DELETE FROM account_exports').run();

    const zip = await downloadExport(app, owner);

    const row = app.zollify.db.prepare('SELECT userId, completedAt, manifestSha256, summary, books FROM account_exports WHERE accountId = ?').get(owner.accountId) as { userId: string; completedAt: number; manifestSha256: string; summary: string; books: string };
    expect(row.userId).toBe(owner.userId);
    expect(row.completedAt).toBeGreaterThan(0);
    expect(row.manifestSha256).toBe(sha256(zip['manifest.json']!));
    expect(JSON.parse(row.summary)).toMatchObject({ rows: { tax_expenses: 2, peppol_documents: 2 } });
    expect(JSON.parse(row.books)).toEqual(manifestOf(zip).books);
    // The sales are fingerprinted as records: three sales and one revert, not the whole log.
    expect(manifestOf(zip).books.ops).toMatchObject({ rows: 4 });
  });

  it('does not count an export whose download broke off', async () => {
    const { app, dataDir } = await server();
    const owner = await populatedOwner(app, dataDir);
    app.zollify.db.prepare('DELETE FROM account_exports').run();
    // A sale the server cannot read: the export fails once it gets there, after the download has begun.
    app.zollify.db.prepare("INSERT INTO ops (accountId, seq, opId, deviceId, ts, type, payload, receivedAt) VALUES (?, 99999, 'broken-op', 'till', 1, 'tx.create', 'null', 1)").run(owner.accountId);

    await app.inject({ method: 'GET', url: '/api/account/export', headers: owner.headers }).catch(() => undefined);

    expect(app.zollify.db.prepare('SELECT completedAt FROM account_exports WHERE accountId = ?').all(owner.accountId)).toEqual([{ completedAt: null }]);
  });
});
