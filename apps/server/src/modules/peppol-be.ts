import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  PeppolDocumentInputSchema,
  PeppolPartySchema,
  PeppolSettingsSchema,
  emptyPeppolSettings,
  localDay,
  PeppolStoredSettingsSchema,
  blocking,
  defaultLineVat,
  partyFromTradeCustomer,
  peppolSellerFromProfile,
  peppolTotals,
  resolvePeppolSettings,
  peppolUbl,
  structuredReference,
  validatePeppol,
  xrechnungProblems,
  type PeppolDocument,
  type PeppolLine,
  type PeppolParty,
  type PeppolSettings,
  type ArtistDetails,
  type TradeCustomer,
  type Commission,
  type WholesaleOrder,
  type Transaction,
} from '@zollify/shared';
import { erased, isPlainEmail, makeSecretBox, parseProfile, reduceMerges, reduceTransactions, reportProblem, resolveProblem, type ModuleContext, type ServerModule, withoutCredentials, exportFileName, keptAsBooks, type BooksRecords, dayToMs } from '@zollify/server-core';
import { invoiceLanguage, invoicePdf } from './invoice-pdf';
import { ACCESS_POINTS, AccessPointSchema, sendViaAccessPoint, type AccessPointConfig } from './peppol-access-points';

/** An invoice is dated by the seller's calendar, whatever the server's clock zone. Belgium and Germany keep the same time. */
const PEPPOL_TZ = 'Europe/Brussels';

/**
 * Invoices (Belgium and Germany) - the server half. The module keeps the id
 * it started with, 'peppol-be', so its data and addresses stay where they are.
 *
 * Documents live here rather than on devices because invoices need
 * one gap-free sequence: drafts carry no number, and issuing takes the next
 * one in a transaction, so two devices can never hand out the same number
 * and a discarded draft never leaves a hole. Once issued, an invoice is
 * frozen - its UBL is stored and served as it was - and corrections are
 * credit notes, as the law wants.
 *
 * Sending goes through a Peppol access point the business has an account
 * with; its API key is kept encrypted. Without one, the UBL downloads for
 * uploading anywhere.
 */

export const PEPPOL_MODULE_ID = 'peppol-be';

function migrate(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS peppol_settings (
      accountId TEXT PRIMARY KEY,
      doc       TEXT NOT NULL,
      accessPoint TEXT
    );
    CREATE TABLE IF NOT EXISTS peppol_customers (
      accountId TEXT NOT NULL,
      id        TEXT NOT NULL,
      doc       TEXT NOT NULL,
      updatedAt INTEGER NOT NULL,
      PRIMARY KEY (accountId, id)
    );
    CREATE TABLE IF NOT EXISTS peppol_documents (
      accountId TEXT NOT NULL,
      id        TEXT NOT NULL,
      number    TEXT,
      doc       TEXT NOT NULL,
      xml       TEXT,
      createdAt INTEGER NOT NULL,
      PRIMARY KEY (accountId, id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_peppol_number ON peppol_documents(accountId, number) WHERE number IS NOT NULL;
    CREATE TABLE IF NOT EXISTS peppol_counters (
      accountId TEXT NOT NULL,
      series    TEXT NOT NULL,
      next      INTEGER NOT NULL,
      PRIMARY KEY (accountId, series)
    );
  `);
}

// ── Data ────────────────────────────────────────────────────────────────────

/**
 * What the business stored here: only what differs from the business profile.
 * A blank seller field means "as on the profile" - see resolvePeppolSettings.
 */
function storedOf(db: Database.Database, accountId: string): z.infer<typeof PeppolStoredSettingsSchema> {
  const row = db.prepare('SELECT doc FROM peppol_settings WHERE accountId = ?').get(accountId) as { doc: string } | undefined;
  const parsed = PeppolStoredSettingsSchema.safeParse(row ? JSON.parse(row.doc) : {});
  return parsed.success ? parsed.data : PeppolStoredSettingsSchema.parse({});
}
function artistOf(db: Database.Database, accountId: string): ArtistDetails {
  const row = db.prepare('SELECT profile FROM accounts WHERE id = ?').get(accountId) as { profile: string | null } | undefined;
  return parseProfile(row?.profile).artist;
}
/** The settings invoices are made from: stored values over the business profile. Issued invoices keep their own stored UBL and never come back here. */
function settingsOf(db: Database.Database, accountId: string): PeppolSettings {
  return resolvePeppolSettings(storedOf(db, accountId), artistOf(db, accountId));
}
function docsOf(db: Database.Database, accountId: string): PeppolDocument[] {
  return (db.prepare('SELECT doc FROM peppol_documents WHERE accountId = ? ORDER BY createdAt DESC').all(accountId) as { doc: string }[]).map((r) => JSON.parse(r.doc) as PeppolDocument);
}
function docOf(db: Database.Database, accountId: string, id: string): { doc: PeppolDocument; xml: string | null } | null {
  const row = db.prepare('SELECT doc, xml FROM peppol_documents WHERE accountId = ? AND id = ?').get(accountId, id) as { doc: string; xml: string | null } | undefined;
  return row ? { doc: JSON.parse(row.doc) as PeppolDocument, xml: row.xml } : null;
}
function saveDoc(db: Database.Database, accountId: string, doc: PeppolDocument, xml: string | null = null): void {
  db.prepare(
    `INSERT INTO peppol_documents (accountId, id, number, doc, xml, createdAt) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (accountId, id) DO UPDATE SET number = excluded.number, doc = excluded.doc, xml = COALESCE(excluded.xml, peppol_documents.xml)`,
  ).run(accountId, doc.id, doc.number, JSON.stringify(doc), xml, doc.createdAt);
}

/** What the list shows of a document: enough to find and pay it, without every line. */
const summary = (d: PeppolDocument) => ({
  id: d.id,
  kind: d.kind,
  number: d.number,
  status: d.status,
  issueDate: d.issueDate,
  dueDate: d.dueDate ?? null,
  buyer: d.buyer.name,
  total: peppolTotals(d.lines).payable,
  currency: d.currency,
  sentVia: d.sentVia ?? null,
});

const EmailBody = z.object({ to: z.string().trim().max(254).default(''), message: z.string().trim().max(4000).default(''), copyToSelf: z.boolean().default(false) });
/** The few words of the mail an invoice travels in, in the invoice's language. */
const MAIL_WORDS = {
  de: { invoice: 'Rechnung', credit: 'Rechnungskorrektur', from: 'von', text: (what: string) => `Guten Tag,

anbei erhalten Sie ${what} als PDF.

Mit freundlichen Grüßen` },
  en: { invoice: 'Invoice', credit: 'Credit note', from: 'from', text: (what: string) => `Hello,

please find ${what} attached as a PDF.

Kind regards` },
  nl: { invoice: 'Factuur', credit: 'Creditnota', from: 'van', text: (what: string) => `Beste,

in bijlage vindt u ${what} als pdf.

Met vriendelijke groeten` },
  fr: { invoice: 'Facture', credit: 'Note de crédit', from: 'de', text: (what: string) => `Bonjour,

veuillez trouver ${what} en pièce jointe (PDF).

Cordialement` },
};
const StatusBody = z.object({ status: z.enum(['sent', 'paid', 'issued']) });
const CustomerBody = PeppolPartySchema;

/**
 * An issued e-invoice went to a customer under its number, and the next
 * number comes from the counter. A wipe that erased either would let the
 * booth issue the same number twice, so both stay until the account goes.
 */
const NUMBERED_DOCUMENTS_STAY = keptAsBooks('Issued e-invoices are bookkeeping records and their numbers must never be handed out twice: the documents and the counters that number them stay together');

const DOCUMENT_BOOKS: BooksRecords = {
  reason: 'E-invoices and credit notes issued to business customers',
  recordedAt: `COALESCE(${dayToMs("json_extract(doc, '$.issueDate')")}, createdAt)`,
  csv: {
    file: 'peppol-invoices.csv',
    header: ['Number', 'Kind', 'Status', 'Issue date', 'Due date', 'Customer', 'Customer VAT number', 'Currency', 'Net', 'VAT', 'Total', 'Corrects invoice', 'XML file', 'Document id'],
    row: (r, files) => {
      const d = (r.doc ?? {}) as Partial<PeppolDocument>;
      const totals = d.lines?.length ? peppolTotals(d.lines) : null;
      const buyer = (d.buyer ?? {}) as { name?: string; vatNumber?: string };
      return [r.number ?? '', d.kind ?? '', d.status ?? '', d.issueDate ?? '', d.dueDate ?? '', buyer.name ?? '', buyer.vatNumber ?? '', d.currency ?? '', totals?.taxExclusive ?? '', totals?.tax ?? '', totals?.taxInclusive ?? '', d.invoiceRef?.number ?? '', files.xml ?? '', r.id];
    },
  },
};

export function peppolServerModule(jwtSecret: string): ServerModule {
  const box = makeSecretBox(jwtSecret, 'zollify-peppol-v1');

  return {
    id: PEPPOL_MODULE_ID,
    minRole: 'admin',
    migrate,
    accountData: [
      erased('peppol_settings', 'E-invoicing settings and the encrypted access-point credentials', 'merchant', withoutCredentials('accessPoint')),
      erased('peppol_customers', 'Business customers invoiced over Peppol: name, address, VAT number', 'customers (business contacts)', 'rows'),
      { ...erased('peppol_documents', 'Issued e-invoices and credit notes, with their UBL XML', 'merchant, customers (business contacts)', 'rows', { files: [{ column: 'xml', name: (r) => exportFileName(`${String(r.number ?? `draft-${String(r.id).slice(0, 8)}`)}.xml`, 'application/xml', '') }], books: DOCUMENT_BOOKS }), onWipe: NUMBERED_DOCUMENTS_STAY },
      { ...erased('peppol_counters', 'The next invoice number per series', 'none', 'rows'), onWipe: NUMBERED_DOCUMENTS_STAY },
    ],

    routes: (ctx: ModuleContext) => async (app) => {
      const { db } = ctx;
      const who = (req: Parameters<ModuleContext['identity']>[0]) => ctx.identity(req).accountId;
      /** A table of another module, when that module is on this server. */
      const hasTable = (name: string): boolean => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
      /**
       * The logo set under POS, Receipts, for the invoice PDF. Taken as it is now, not as it was at issue.
       * ponytail: an issued invoice drawn again after the logo changed shows the new one; freeze it in the issued document if that ever matters.
       */
      const logoOf = (accountId: string): Buffer | null => {
        if (!hasTable('pos_branding')) return null;
        const row = db.prepare('SELECT logo FROM pos_branding WHERE accountId = ?').get(accountId) as { logo: string | null } | undefined;
        return row?.logo ? Buffer.from(row.logo, 'base64') : null;
      };
      /** Saves a new draft invoice made from something else - a sale, an order, a commission, an earlier invoice. */
      const newDraft = (accountId: string, from: Pick<PeppolDocument, 'currency' | 'buyer' | 'lines' | 'note'> & Partial<PeppolDocument>): { document: PeppolDocument; problems: ReturnType<typeof validatePeppol> } => {
        const settings = settingsOf(db, accountId);
        const now = Date.now();
        const doc: PeppolDocument = {
          buyerReference: '',
          orderReference: '',
          deliveryDate: localDay(now, PEPPOL_TZ),
          saleId: null,
          ...from,
          kind: 'invoice',
          issueDate: localDay(now, PEPPOL_TZ),
          dueDate: localDay(now + settings.paymentDays * 86_400_000, PEPPOL_TZ),
          invoiceRef: null,
          id: randomUUID(),
          number: null,
          status: 'draft',
          paymentReference: null,
          createdAt: now,
          updatedAt: now,
          issuedAt: null,
        };
        delete doc.seller;
        delete doc.sentVia;
        saveDoc(db, accountId, doc);
        return { document: doc, problems: validatePeppol(doc, settings) };
      };
      /**
       * Before a sale, an order or a commission becomes an invoice: is there
       * one already? A draft of it is opened again rather than made twice; an
       * issued one stops the request, until the caller says `again` - a
       * second invoice is sometimes right (the first was credited).
       */
      const earlier = (accountId: string, body: unknown, made: (d: PeppolDocument) => boolean): { code: number; body: object } | null => {
        if ((body as { again?: boolean } | null)?.again) return null;
        const docs = docsOf(db, accountId).filter((d) => d.kind === 'invoice' && made(d));
        const draft = docs.find((d) => d.status === 'draft');
        if (draft) return { code: 200, body: { document: draft, problems: validatePeppol(draft, settingsOf(db, accountId)) } };
        return docs[0] ? { code: 409, body: { error: 'already_invoiced', message: `Already invoiced as ${docs[0].number}.`, documentId: docs[0].id, number: docs[0].number } } : null;
      };
      const from = (kind: 'order' | 'commission', id: string) => (d: PeppolDocument): boolean => d.source?.kind === kind && d.source.id === id;
      /** A price that includes VAT, as the net price an invoice line carries. */
      const netOf = (gross: number, rate: number): number => Math.round((gross / (1 + rate / 100)) * 10000) / 10000;

      const accessPointOf = (accountId: string): AccessPointConfig | null => {
        const row = db.prepare('SELECT accessPoint FROM peppol_settings WHERE accountId = ?').get(accountId) as { accessPoint: string | null } | undefined;
        return row?.accessPoint ? box.decrypt<AccessPointConfig>(row.accessPoint) : null;
      };

      // ── Settings ────────────────────────────────────────────────────────

      app.get('/settings', async (req) => {
        const ap = accessPointOf(who(req));
        // The key never leaves the server; the screen only learns one is set.
        return { settings: settingsOf(db, who(req)), overrides: storedOf(db, who(req)), fromProfile: peppolSellerFromProfile(artistOf(db, who(req))), accessPoint: ap ? { provider: ap.provider, sandbox: ap.sandbox, accountRef: ap.accountRef, hasKey: !!ap.apiKey } : null, providers: ACCESS_POINTS, emailEnabled: ctx.mail.enabled };
      });

      app.put('/settings', async (req, reply) => {
        const body = PeppolStoredSettingsSchema.safeParse(req.body);
        if (!body.success) return reply.code(400).send({ error: 'invalid_request', message: body.error.issues[0]?.message ?? 'Check your details.' });
        db.prepare('INSERT INTO peppol_settings (accountId, doc) VALUES (?, ?) ON CONFLICT (accountId) DO UPDATE SET doc = excluded.doc').run(who(req), JSON.stringify(body.data));
        return { settings: settingsOf(db, who(req)), overrides: body.data, fromProfile: peppolSellerFromProfile(artistOf(db, who(req))) };
      });

      /** The access point account: provider, key (kept encrypted), sandbox or live. Null clears it. */
      app.put('/access-point', async (req, reply) => {
        const raw = req.body as { provider?: string | null } | null;
        if (!raw || raw.provider == null) {
          db.prepare('UPDATE peppol_settings SET accessPoint = NULL WHERE accountId = ?').run(who(req));
          return { accessPoint: null };
        }
        const body = AccessPointSchema.safeParse(req.body);
        if (!body.success) return reply.code(400).send({ error: 'invalid_request', message: body.error.issues[0]?.message ?? 'Check the access point.' });
        // Leaving the key empty keeps the one already saved.
        const apiKey = body.data.apiKey || accessPointOf(who(req))?.apiKey || '';
        if (!apiKey) return reply.code(400).send({ error: 'invalid_request', message: 'Enter the API key.' });
        const config: AccessPointConfig = { ...body.data, apiKey };
        db.prepare('INSERT INTO peppol_settings (accountId, doc, accessPoint) VALUES (?, ?, ?) ON CONFLICT (accountId) DO UPDATE SET accessPoint = excluded.accessPoint').run(
          who(req),
          JSON.stringify(storedOf(db, who(req))),
          box.encrypt(config),
        );
        return { accessPoint: { provider: config.provider, sandbox: config.sandbox, accountRef: config.accountRef, hasKey: true } };
      });

      // ── Customers ───────────────────────────────────────────────────────

      app.get('/customers', async (req) => ({
        customers: (db.prepare('SELECT id, doc FROM peppol_customers WHERE accountId = ? ORDER BY updatedAt DESC').all(who(req)) as { id: string; doc: string }[]).map((r) => ({
          id: r.id,
          ...(JSON.parse(r.doc) as PeppolParty),
        })),
      }));

      app.put<{ Params: { id: string } }>('/customers/:id', async (req, reply) => {
        if (!/^[\w-]{1,60}$/.test(req.params.id)) return reply.code(400).send({ error: 'invalid_request' });
        const body = CustomerBody.safeParse(req.body);
        if (!body.success) return reply.code(400).send({ error: 'invalid_request', message: body.error.issues[0]?.message ?? 'Check the customer.' });
        db.prepare('INSERT INTO peppol_customers (accountId, id, doc, updatedAt) VALUES (?, ?, ?, ?) ON CONFLICT (accountId, id) DO UPDATE SET doc = excluded.doc, updatedAt = excluded.updatedAt').run(
          who(req),
          req.params.id,
          JSON.stringify(body.data),
          Date.now(),
        );
        return { customer: { id: req.params.id, ...body.data } };
      });

      app.delete<{ Params: { id: string } }>('/customers/:id', async (req, reply) => {
        const info = db.prepare('DELETE FROM peppol_customers WHERE accountId = ? AND id = ?').run(who(req), req.params.id);
        return info.changes ? { ok: true } : reply.code(404).send({ error: 'not_found' });
      });

      /**
       * The wholesale module's trade customers, as invoice parties, to copy
       * one over rather than type it again. Empty when there are none.
       */
      app.get('/wholesale-customers', async (req) => {
        if (!hasTable('wholesale_customers')) return { customers: [] };
        const rows = db.prepare('SELECT doc FROM wholesale_customers WHERE accountId = ?').all(who(req)) as { doc: string }[];
        return { customers: rows.map((r) => JSON.parse(r.doc) as TradeCustomer).filter((c) => !c.archived).map(partyFromTradeCustomer) };
      });

      /**
       * Is this company on Peppol? Asks the public Peppol Directory. Only that
       * fixed host is ever contacted, with the identifier as a query value.
       */
      app.get<{ Querystring: { scheme?: string; id?: string } }>('/lookup', async (req, reply) => {
        const scheme = String(req.query.scheme ?? '');
        const id = String(req.query.id ?? '').replace(/[\s.]/g, '');
        if (!/^\d{4}$/.test(scheme) || !/^[A-Za-z0-9:_-]{2,50}$/.test(id)) return reply.code(400).send({ error: 'invalid_request' });
        const url = `https://directory.peppol.eu/search/1.0/json?participant=${encodeURIComponent(`iso6523-actorid-upis::${scheme}:${id}`)}`;
        try {
          const res = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: 'error' });
          if (!res.ok) return { registered: null, name: null, message: 'The Peppol Directory did not answer.' };
          const body = (await res.json()) as { matches?: { entities?: { name?: { name?: string }[]; countryCode?: string }[] }[] };
          const match = body.matches?.[0];
          const name = match?.entities?.[0]?.name?.[0]?.name ?? null;
          return { registered: !!match, name };
        } catch {
          return { registered: null, name: null, message: 'The Peppol Directory could not be reached.' };
        }
      });

      // ── Documents ───────────────────────────────────────────────────────

      app.get('/documents', async (req) => ({ documents: docsOf(db, who(req)).map(summary) }));

      app.get<{ Params: { id: string } }>('/documents/:id', async (req, reply) => {
        const found = docOf(db, who(req), req.params.id);
        if (!found) return reply.code(404).send({ error: 'not_found' });
        return { document: found.doc, totals: peppolTotals(found.doc.lines), problems: found.doc.status === 'draft' ? validatePeppol(found.doc, settingsOf(db, who(req))) : [] };
      });

      app.post('/documents', async (req, reply) => {
        const body = PeppolDocumentInputSchema.safeParse(req.body);
        if (!body.success) return reply.code(400).send({ error: 'invalid_request', message: body.error.issues[0]?.message ?? 'Check the invoice.' });
        const now = Date.now();
        const doc: PeppolDocument = { ...body.data, id: randomUUID(), number: null, status: 'draft', paymentReference: null, createdAt: now, updatedAt: now, issuedAt: null };
        saveDoc(db, who(req), doc);
        return reply.code(201).send({ document: doc, problems: validatePeppol(doc, settingsOf(db, who(req))) });
      });

      app.put<{ Params: { id: string } }>('/documents/:id', async (req, reply) => {
        const found = docOf(db, who(req), req.params.id);
        if (!found) return reply.code(404).send({ error: 'not_found' });
        if (found.doc.status !== 'draft') return reply.code(409).send({ error: 'issued', message: 'An issued invoice cannot change - make a credit note to correct it.' });
        const body = PeppolDocumentInputSchema.safeParse(req.body);
        if (!body.success) return reply.code(400).send({ error: 'invalid_request', message: body.error.issues[0]?.message ?? 'Check the invoice.' });
        const doc: PeppolDocument = { ...found.doc, ...body.data, kind: found.doc.kind, updatedAt: Date.now() };
        saveDoc(db, who(req), doc);
        return { document: doc, problems: validatePeppol(doc, settingsOf(db, who(req))) };
      });

      app.delete<{ Params: { id: string } }>('/documents/:id', async (req, reply) => {
        const found = docOf(db, who(req), req.params.id);
        if (!found) return reply.code(404).send({ error: 'not_found' });
        if (found.doc.status !== 'draft') return reply.code(409).send({ error: 'issued', message: 'Issued invoices are kept - make a credit note to cancel one.' });
        db.prepare('DELETE FROM peppol_documents WHERE accountId = ? AND id = ?').run(who(req), req.params.id);
        return { ok: true };
      });

      /**
       * Issuing: the checks must pass, then the next number in the series is
       * taken and the UBL frozen, in one transaction.
       */
      app.post<{ Params: { id: string } }>('/documents/:id/issue', async (req, reply) => {
        const accountId = who(req);
        const found = docOf(db, accountId, req.params.id);
        if (!found) return reply.code(404).send({ error: 'not_found' });
        if (found.doc.status !== 'draft') return reply.code(409).send({ error: 'issued', message: 'Already issued.' });
        const settings = settingsOf(db, accountId);
        const problems = blocking(validatePeppol(found.doc, settings));
        if (problems.length) return reply.code(422).send({ error: 'invalid', message: 'Fix these first.', problems });

        const issued = db.transaction((): { doc: PeppolDocument; xml: string } | null => {
          // Checked again inside the transaction: one draft never takes two numbers.
          if (docOf(db, who(req), req.params.id)?.doc.status !== 'draft') return null;
          const year = found.doc.issueDate.slice(0, 4);
          const prefix = found.doc.kind === 'credit' ? settings.creditPrefix : settings.invoicePrefix;
          const series = `${found.doc.kind}:${prefix}:${year}`;
          const row = db.prepare('SELECT next FROM peppol_counters WHERE accountId = ? AND series = ?').get(accountId, series) as { next: number } | undefined;
          const seq = row?.next ?? 1;
          db.prepare('INSERT INTO peppol_counters (accountId, series, next) VALUES (?, ?, ?) ON CONFLICT (accountId, series) DO UPDATE SET next = excluded.next').run(accountId, series, seq + 1);
          const number = `${prefix ? `${prefix}-` : ''}${year}-${String(seq).padStart(4, '0')}`;
          // The structured reference carries the year, the kind and the sequence, so it is unique too.
          const reference = structuredReference(`${year.slice(2)}${found.doc.kind === 'credit' ? 9 : 1}${String(seq).padStart(7, '0')}`);
          // The structured reference is Belgian; elsewhere the buyer quotes the invoice number.
          const paymentReference = found.doc.kind === 'credit' ? null : settings.country === 'BE' ? reference : number;
          const doc: PeppolDocument = { ...found.doc, number, status: 'issued', paymentReference, seller: settings, issuedAt: Date.now(), updatedAt: Date.now() };
          const xml = peppolUbl(doc, settings);
          saveDoc(db, accountId, doc, xml);
          return { doc, xml };
        }).immediate();
        if (!issued) return reply.code(409).send({ error: 'issued', message: 'Already issued.' });
        // A shipped wholesale order is now invoiced - the step its own screen offers next.
        const source = issued.doc.source;
        if (source?.kind === 'order' && issued.doc.kind === 'invoice' && hasTable('wholesale_orders')) {
          const row = db.prepare('SELECT doc FROM wholesale_orders WHERE accountId = ? AND id = ?').get(accountId, source.id) as { doc: string } | undefined;
          const order = row ? (JSON.parse(row.doc) as WholesaleOrder) : null;
          if (order?.status === 'shipped')
            db.prepare('UPDATE wholesale_orders SET status = ?, doc = ? WHERE accountId = ? AND id = ?').run('invoiced', JSON.stringify({ ...order, status: 'invoiced', updatedAt: Date.now() }), accountId, source.id);
        }
        return { document: issued.doc };
      });

      /** The UBL: as frozen when issued, or a preview of a draft (numbered DRAFT). */
      app.get<{ Params: { id: string } }>('/documents/:id/xml', async (req, reply) => {
        const found = docOf(db, who(req), req.params.id);
        if (!found) return reply.code(404).send({ error: 'not_found' });
        const xml = found.xml ?? peppolUbl(found.doc, settingsOf(db, who(req)));
        const name = (found.doc.number ?? 'draft').replace(/[^\w-]+/g, '-');
        return reply.header('content-type', 'application/xml; charset=utf-8').header('content-disposition', `attachment; filename="${name}.xml"`).send(xml);
      });

      /**
       * The invoice as a PDF with the invoice data inside it (Factur-X /
       * ZUGFeRD). Drawn from the seller as issued, so it always says what the
       * issued invoice said; a draft is marked as one. Sent as base64: the
       * module's HTTP client carries JSON and text.
       */
      app.get<{ Params: { id: string } }>('/documents/:id/pdf', async (req, reply) => {
        const found = docOf(db, who(req), req.params.id);
        if (!found) return reply.code(404).send({ error: 'not_found' });
        const bytes = await invoicePdf(found.doc, found.doc.seller ?? settingsOf(db, who(req)), logoOf(who(req)));
        return { filename: `${(found.doc.number ?? 'draft').replace(/[^\w-]+/g, '-')}.pdf`, pdf: Buffer.from(bytes).toString('base64') };
      });

      /** The invoice as an XRechnung (UBL), or what it lacks to be one. */
      app.get<{ Params: { id: string } }>('/documents/:id/xrechnung', async (req, reply) => {
        const found = docOf(db, who(req), req.params.id);
        if (!found) return reply.code(404).send({ error: 'not_found' });
        const seller = found.doc.seller ?? settingsOf(db, who(req));
        const problems = xrechnungProblems(found.doc, seller);
        if (problems.length) return reply.code(422).send({ error: 'invalid', message: 'This invoice cannot be an XRechnung as it is.', problems });
        const name = (found.doc.number ?? 'draft').replace(/[^\w-]+/g, '-');
        return reply.header('content-type', 'application/xml; charset=utf-8').header('content-disposition', `attachment; filename="${name}-xrechnung.xml"`).send(peppolUbl(found.doc, seller, 'xrechnung'));
      });

      /** A draft credit note correcting an issued invoice, with its lines to adjust. */
      app.post<{ Params: { id: string } }>('/documents/:id/credit', async (req, reply) => {
        const found = docOf(db, who(req), req.params.id);
        if (!found) return reply.code(404).send({ error: 'not_found' });
        if (found.doc.kind !== 'invoice' || found.doc.status === 'draft' || !found.doc.number) return reply.code(409).send({ error: 'not_issued', message: 'Only an issued invoice can be credited.' });
        const now = Date.now();
        const credit: PeppolDocument = {
          ...found.doc,
          id: randomUUID(),
          kind: 'credit',
          number: null,
          status: 'draft',
          issueDate: localDay(now, PEPPOL_TZ),
          invoiceRef: { number: found.doc.number, issueDate: found.doc.issueDate },
          paymentReference: null,
          seller: undefined,
          sentVia: undefined,
          createdAt: now,
          updatedAt: now,
          issuedAt: null,
        };
        delete credit.dueDate;
        saveDoc(db, who(req), credit);
        return reply.code(201).send({ document: credit });
      });

      app.post<{ Params: { id: string } }>('/documents/:id/status', async (req, reply) => {
        const found = docOf(db, who(req), req.params.id);
        if (!found) return reply.code(404).send({ error: 'not_found' });
        if (found.doc.status === 'draft') return reply.code(409).send({ error: 'draft', message: 'Issue it first.' });
        const body = StatusBody.safeParse(req.body);
        if (!body.success) return reply.code(400).send({ error: 'invalid_request' });
        const doc: PeppolDocument = { ...found.doc, status: body.data.status, updatedAt: Date.now() };
        saveDoc(db, who(req), doc);
        return { document: doc };
      });

      /** Sends an issued document through the business's access point. */
      app.post<{ Params: { id: string } }>('/documents/:id/send', async (req, reply) => {
        const accountId = who(req);
        const found = docOf(db, accountId, req.params.id);
        if (!found) return reply.code(404).send({ error: 'not_found' });
        if (found.doc.status === 'draft' || !found.xml) return reply.code(409).send({ error: 'draft', message: 'Issue it first.' });
        if (!found.doc.buyer.peppolId) return reply.code(400).send({ error: 'no_peppol_address', message: 'This buyer has no Peppol address - send them the invoice file instead.' });
        // The frozen UBL names the seller's Peppol address as it was when issued; without one it cannot travel.
        if (found.doc.seller && !found.doc.seller.peppolId)
          return reply.code(400).send({ error: 'no_peppol_address', message: 'This invoice was issued without a Peppol address of your own, so it cannot go over Peppol - send the file instead.' });
        const ap = accessPointOf(accountId);
        if (!ap) return reply.code(400).send({ error: 'no_access_point', message: 'Set up a Peppol access point in the settings, or download the XML and upload it to yours.' });
        const result = await sendViaAccessPoint(ap, found.doc, found.xml);
        if (!result.ok) {
          const status = /\((\d{3})\)/.exec(result.message)?.[1];
          reportProblem(ctx, accountId, { kind: 'peppol.send', key: ap.provider, severity: 'warning', message: 'Sending an e-invoice through your Peppol access point failed', detail: status ? `HTTP ${status}` : 'Access point not reached or setup incomplete', link: '/settings?panel=peppol-be.peppol' });
          return reply.code(502).send({ error: 'send_failed', message: result.message });
        }
        resolveProblem(ctx, accountId, 'peppol.send', ap.provider);
        const doc: PeppolDocument = { ...found.doc, status: found.doc.status === 'paid' ? 'paid' : 'sent', sentVia: { provider: ap.provider, at: Date.now(), reference: result.reference ?? null }, updatedAt: Date.now() };
        saveDoc(db, accountId, doc);
        return { document: doc, reference: result.reference ?? null };
      });

      /**
       * Emails an issued document to the buyer: the PDF, which carries the
       * invoice data inside it, from the server's own mail account with the
       * seller as the address to reply to.
       */
      app.post<{ Params: { id: string } }>('/documents/:id/email', async (req, reply) => {
        const accountId = who(req);
        const found = docOf(db, accountId, req.params.id);
        if (!found) return reply.code(404).send({ error: 'not_found' });
        if (found.doc.status === 'draft' || !found.doc.number) return reply.code(409).send({ error: 'draft', message: 'Issue it first.' });
        if (!ctx.mail.enabled) return reply.code(409).send({ error: 'no_mail', message: 'This server cannot send email - download the PDF and send it yourself.' });
        const body = EmailBody.safeParse(req.body ?? {});
        if (!body.success) return reply.code(400).send({ error: 'invalid_request' });
        const to = body.data.to || found.doc.buyer.email;
        if (!isPlainEmail(to)) return reply.code(400).send({ error: 'no_address', message: "Enter the buyer's email address." });
        const seller = found.doc.seller ?? settingsOf(db, accountId);
        const t = MAIL_WORDS[invoiceLanguage(found.doc, seller)];
        const what = `${found.doc.kind === 'credit' ? t.credit : t.invoice} ${found.doc.number}`;
        const mail = {
          accountId,
          subject: `${what} ${t.from} ${seller.name}`,
          text: `${body.data.message || t.text(what)}

${seller.name}
`,
          ...(isPlainEmail(seller.email) ? { replyTo: seller.email } : {}),
          attachments: [{ filename: `${found.doc.number}.pdf`, content: await invoicePdf(found.doc, seller, logoOf(accountId)), contentType: 'application/pdf' }],
        };
        const sent = await ctx.mail.send({ ...mail, to });
        // The seller's own copy is a courtesy: the invoice went out whether or not it arrives.
        const copied = sent && body.data.copyToSelf && isPlainEmail(seller.email) ? await ctx.mail.send({ ...mail, to: seller.email, subject: `Copy: ${mail.subject}` }) : false;
        if (!sent) return reply.code(502).send({ error: 'send_failed', message: 'The email could not be sent - try again, or download the PDF and send it yourself.' });
        const doc: PeppolDocument = { ...found.doc, status: found.doc.status === 'paid' ? 'paid' : 'sent', sentVia: { provider: 'email', at: Date.now(), reference: to }, updatedAt: Date.now() };
        saveDoc(db, accountId, doc);
        return { document: doc, copied };
      });

      /** A draft invoice from a sale at the till - a business customer who wants a proper invoice. */
      app.post<{ Params: { saleId: string } }>('/from-sale/:saleId', async (req, reply) => {
        const accountId = who(req);
        const ops = (
          db.prepare("SELECT opId, type, payload FROM ops WHERE accountId = ? AND type IN ('tx.create', 'tx.revert', 'product.merge') ORDER BY seq").all(accountId) as {
            opId: string;
            type: string;
            payload: string;
          }[]
        ).map((o) => ({ opId: o.opId, type: o.type, payload: JSON.parse(o.payload) as unknown }));
        const tx = (reduceTransactions(ops, reduceMerges(ops)) as Transaction[]).find((t) => t.id === req.params.saleId);
        if (!tx) return reply.code(404).send({ error: 'not_found', message: 'No such sale.' });
        if (tx.revertedAt || tx.revertedBy) return reply.code(409).send({ error: 'reverted', message: 'That sale was reverted.' });
        const dup = earlier(accountId, req.body, (d) => d.saleId === tx.id);
        if (dup) return reply.code(dup.code).send(dup.body);
        const settings = settingsOf(db, accountId);
        // Till prices include VAT; an invoice line carries the net price and the rate.
        const lines: PeppolLine[] = tx.items.map((i, n) => {
          const rate = tx.tax && !tx.tax.exempt ? (tx.tax.rates[n] ?? 0) : 0;
          const gross = i.lineTotal / i.qty;
          const category = settings.smallBusinessExempt ? 'E' : rate > 0 ? 'S' : 'Z';
          return {
            description: i.variantLabel ? `${i.title} (${i.variantLabel})` : i.title,
            quantity: i.qty,
            unitCode: 'C62',
            unitPrice: netOf(gross, category === 'S' ? rate : 0),
            vatCategory: category,
            vatRate: category === 'S' ? rate : 0,
          };
        });
        const body = (req.body ?? {}) as { customerId?: string };
        const customer = body.customerId
          ? (db.prepare('SELECT doc FROM peppol_customers WHERE accountId = ? AND id = ?').get(accountId, body.customerId) as { doc: string } | undefined)
          : undefined;
        return reply.code(201).send(
          newDraft(accountId, {
            currency: tx.currency,
            // A buyer not yet known is taken to be at home, not in Belgium whatever the seller's country.
            buyer: customer ? PeppolPartySchema.parse(JSON.parse(customer.doc)) : PeppolPartySchema.parse({ name: 'Customer', country: settings.country }),
            lines,
            note: `Sale of ${localDay(tx.timestamp, PEPPOL_TZ)}, already paid at the till.`,
            deliveryDate: localDay(tx.timestamp, PEPPOL_TZ),
            saleId: tx.id,
          }),
        );
      });

      // ── From an order, a commission, an earlier invoice ─────────────────

      /**
       * What an invoice can be made from besides a till sale: the wholesale
       * module's orders and the commissions, newest first. Empty where the
       * module is not on this server.
       */
      app.get('/sources', async (req) => {
        const accountId = who(req);
        // What each was invoiced as: its number, or "draft" while it is one.
        const invoices = docsOf(db, accountId).filter((d) => d.kind === 'invoice' && d.source);
        const invoiced = (kind: 'order' | 'commission', id: string): string | null => {
          const d = invoices.filter(from(kind, id));
          return d.length ? (d.find((x) => x.number)?.number ?? 'draft') : null;
        };
        const orders = hasTable('wholesale_orders')
          ? (db.prepare("SELECT doc FROM wholesale_orders WHERE accountId = ? AND status NOT IN ('draft', 'cancelled') ORDER BY createdAt DESC LIMIT 40").all(accountId) as { doc: string }[]).map((r) => {
              const o = JSON.parse(r.doc) as WholesaleOrder;
              const c = db.prepare('SELECT doc FROM wholesale_customers WHERE accountId = ? AND id = ?').get(accountId, o.customerId) as { doc: string } | undefined;
              return { id: o.id, number: o.number, status: o.status, customer: c ? (JSON.parse(c.doc) as TradeCustomer).company : '', total: Math.round(o.lines.reduce((sum, l) => sum + l.qty * l.unitPrice, 0) * 100) / 100, currency: o.currency, invoiced: invoiced('order', o.id) };
            })
          : [];
        const commissions = hasTable('commissions')
          ? (db.prepare('SELECT doc FROM commissions WHERE accountId = ? ORDER BY updatedAt DESC LIMIT 80').all(accountId) as { doc: string }[])
              .map((r) => JSON.parse(r.doc) as Commission)
              .filter((c) => c.status !== 'cancelled' && c.status !== 'requested' && !c.test)
              .slice(0, 40)
              .map((c) => {
                const person = c.customerId ? (db.prepare('SELECT name FROM commission_customers WHERE accountId = ? AND id = ?').get(accountId, c.customerId) as { name: string } | undefined) : undefined;
                return { id: c.id, title: c.title, status: c.status, customer: person?.name ?? '', total: c.price, currency: c.currency, invoiced: invoiced('commission', c.id) };
              })
          : [];
        return { orders, commissions };
      });

      /**
       * A draft invoice for a wholesale order: the trade customer as buyer,
       * the order's lines at their trade prices, which are net of VAT.
       */
      app.post<{ Params: { id: string } }>('/from-order/:id', async (req, reply) => {
        const accountId = who(req);
        const row = hasTable('wholesale_orders') ? (db.prepare('SELECT doc FROM wholesale_orders WHERE accountId = ? AND id = ?').get(accountId, req.params.id) as { doc: string } | undefined) : undefined;
        if (!row) return reply.code(404).send({ error: 'not_found', message: 'No such order.' });
        const order = JSON.parse(row.doc) as WholesaleOrder;
        if (order.status === 'cancelled') return reply.code(409).send({ error: 'cancelled', message: 'That order was cancelled.' });
        const dup = earlier(accountId, req.body, from('order', order.id));
        if (dup) return reply.code(dup.code).send(dup.body);
        const customer = db.prepare('SELECT doc FROM wholesale_customers WHERE accountId = ? AND id = ?').get(accountId, order.customerId) as { doc: string } | undefined;
        const buyer = customer ? partyFromTradeCustomer(JSON.parse(customer.doc) as TradeCustomer) : PeppolPartySchema.parse({ name: 'Customer', country: settingsOf(db, accountId).country });
        const vat = defaultLineVat(settingsOf(db, accountId), buyer);
        return reply.code(201).send(
          newDraft(accountId, {
            currency: order.currency,
            buyer,
            lines: order.lines.map((l) => ({ description: [l.variantLabel ? `${l.title} (${l.variantLabel})` : l.title, l.sku].filter(Boolean).join(' - '), quantity: l.qty, unitCode: 'C62', unitPrice: l.unitPrice, ...vat })),
            note: '',
            orderReference: String(order.number),
            source: { kind: 'order', id: order.id },
            ...(order.shippedAt ? { deliveryDate: localDay(order.shippedAt, PEPPOL_TZ) } : {}),
          }),
        );
      });

      /**
       * A draft invoice for a commission: one line, the piece at its price.
       * A commission's price is what the customer pays, VAT included.
       */
      app.post<{ Params: { id: string } }>('/from-commission/:id', async (req, reply) => {
        const accountId = who(req);
        const row = hasTable('commissions') ? (db.prepare('SELECT doc FROM commissions WHERE accountId = ? AND id = ?').get(accountId, req.params.id) as { doc: string } | undefined) : undefined;
        if (!row) return reply.code(404).send({ error: 'not_found', message: 'No such commission.' });
        const c = JSON.parse(row.doc) as Commission;
        const dup = earlier(accountId, req.body, from('commission', c.id));
        if (dup) return reply.code(dup.code).send(dup.body);
        const customer = c.customerId ? (db.prepare('SELECT name, email FROM commission_customers WHERE accountId = ? AND id = ?').get(accountId, c.customerId) as { name: string; email: string } | undefined) : undefined;
        const settings = settingsOf(db, accountId);
        const buyer = PeppolPartySchema.parse({ name: customer?.name ?? 'Customer', email: customer?.email ?? '', country: settings.country });
        const vat = defaultLineVat(settings, buyer);
        return reply.code(201).send(
          newDraft(accountId, {
            currency: c.currency,
            buyer,
            lines: [{ description: c.title, quantity: 1, unitCode: 'C62', unitPrice: netOf(c.price, vat.vatRate), ...vat }],
            note: '',
            source: { kind: 'commission', id: c.id },
          }),
        );
      });

      /** A new draft with the buyer and lines of an earlier invoice - the same job again next month. */
      app.post<{ Params: { id: string } }>('/documents/:id/copy', async (req, reply) => {
        const found = docOf(db, who(req), req.params.id);
        if (!found) return reply.code(404).send({ error: 'not_found' });
        if (found.doc.kind !== 'invoice') return reply.code(409).send({ error: 'not_invoice', message: 'Only an invoice can be copied.' });
        const { currency, buyer, lines, note, buyerReference, orderReference } = found.doc;
        return reply.code(201).send(newDraft(who(req), { currency, buyer, lines, note, buyerReference, orderReference }));
      });
    },
  };
}
