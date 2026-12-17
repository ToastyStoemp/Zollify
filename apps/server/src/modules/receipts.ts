import type Database from 'better-sqlite3';
import type { FastifyRequest } from 'fastify';
import {
  EMPTY_PROFILE_LINKS,
  GIVEN_AWAY,
  GIVEN_AWAY_LABEL,
  adoptLegacyLinks,
  base64BodyLimit,
  cleanProfileLinks,
  cleanReceiptToggles,
  fmtRate,
  isReceiptToken,
  maxBytesFor,
  receiptBreakdown,
  receiptFooterLinks,
  receiptLinksOf,
  vatBreakdown,
  vatIdLabel,
  vatNumberFor,
  type ProfileLinks,
  type PublicEvent,
  type ReceiptFooterLink,
  type ReceiptSocials,
  type SalesEvent,
  type Transaction,
} from '@zollify/shared';
import {
  decodeUpload,
  erased,
  issueChallenge,
  makeSecretBox,
  parseProfile,
  type ModuleContext,
  reduceTransactions,
  verifyChallenge,
  type PublicModuleContext,
  type ServerModule,
} from '@zollify/server-core';
import { POW_SOLVER_JS } from './pow-client';
import { commissionFollowLinks } from './commissions';
import { nextPublicEvents } from './public-events';
import { SMARTPOS_ACCOUNT_TABLES, migrateSmartpos, registerSmartpos, registerSmartposPublic, smartposApps } from './smartpos';
import { SUMUP_ACCOUNT_TABLES, migrateSumupCloud, registerSumupCloud, registerSumupCloudPublic, sumupLinks } from './sumup-cloud';

/**
 * Online receipts - the server half of the POS module's receipt QR code.
 *
 * A customer scans `/p/pos/r#<token>`. The token never reaches this server in
 * a URL: it lives in the fragment, and the page's script sends it in a POST
 * body, so it stays out of access logs, proxies and Referer headers. The
 * shell page and its script are static and hold no data at all.
 *
 * Layers against scraping, cheapest first for an honest visitor:
 *   - the token is 128 random bits, unrelated to the sale id - nothing to
 *     enumerate;
 *   - every lookup costs a fresh proof-of-work, purpose-bound so it cannot be
 *     spent anywhere else (see captcha.ts) - a fraction of a second on a phone,
 *     real money across millions of guesses;
 *   - per-IP rate limits on both the challenge and the lookup, and an IP that
 *     keeps asking for receipts that do not exist is shut out for an hour;
 *   - not-yet-synced, unknown, expired and switched-off all answer the same
 *     404, so the endpoint is no oracle;
 *   - responses are no-store, noindex and same-origin only.
 *
 * What leaves is built field by field in `publicReceipt` - never a spread of
 * the stored sale. Device ids, card auth codes, processor references, cost and
 * base-currency bookkeeping all stay here.
 */

const MODULE_ID = 'pos';
const DIFFICULTY = Math.min(22, Math.max(10, Number(process.env.RECEIPT_CAPTCHA_BITS || 15)));
const LOOKUPS_PER_MIN = Math.max(1, Number(process.env.RECEIPT_LOOKUPS_PER_MIN || 20));
const TTL_DAYS = Math.max(1, Number(process.env.RECEIPT_TTL_DAYS || 400));
const MISS_WINDOW_MS = 15 * 60_000;
const MISS_LIMIT = 10;
const BLOCK_MS = 60 * 60_000;

function migrate(db: Database.Database): void {
  // Partial expression index: the lookup below must repeat this exact
  // expression and WHERE clause for SQLite to use it.
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_ops_receipt_token
      ON ops (json_extract(payload, '$.receiptToken'))
      WHERE type = 'tx.create';
    CREATE INDEX IF NOT EXISTS idx_ops_test_receipt_token
      ON ops (json_extract(payload, '$.receiptToken'))
      WHERE type = 'tx.test.create';
    CREATE TABLE IF NOT EXISTS pos_branding (
      accountId TEXT PRIMARY KEY,
      logo      TEXT,
      footer    TEXT,
      updatedAt INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pos_receipt_socials (
      accountId TEXT PRIMARY KEY,
      socials   TEXT NOT NULL,
      updatedAt INTEGER NOT NULL
    );
  `);
}

// ── Branding ────────────────────────────────────────────────────────────────
// The logo and footer line a booth sets under POS → Receipts live on each
// device; a copy is kept here so the online receipt and every customer
// display can carry them too.

const FOOTER_MAX = 500;

export interface Branding {
  /** Base64 PNG, no data: prefix. */
  logo: string | null;
  footer: string | null;
}

function readBranding(db: Database.Database, accountId: string): Branding {
  const row = db.prepare('SELECT logo, footer FROM pos_branding WHERE accountId = ?').get(accountId) as Branding | undefined;
  return { logo: row?.logo ?? null, footer: row?.footer ?? null };
}

/** Only a real, modest PNG is kept - it is later handed to strangers' browsers. */
function cleanLogo(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const logo = decodeUpload('logo', value, { claimedMime: 'image/png' });
  if (!logo.ok) throw Object.assign(new Error(logo.message), { status: logo.status });
  return logo.bytes.toString('base64');
}

function cleanFooter(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') throw new Error('The footer must be text.');
  const text = value.replace(/\r\n?/g, '\n').trim().slice(0, FOOTER_MAX);
  return text || null;
}

// ── Footer links ────────────────────────────────────────────────────────────
// Webstore and social links are part of the business profile, the one place they
// are edited. This module keeps only the receipt's own switches (print the
// links, list next events). The table of the first version, which stored the
// links here, stays readable: it is copied into a profile that has none, and
// is the fallback while a profile has never had links set. Footer content
// only: nothing here touches the sale.

const NEXT_EVENTS = 3;

/** The row the first version of the receipt settings wrote, as stored; null when there is none or it is unreadable. */
function legacyRow(db: Database.Database, accountId: string): Record<string, unknown> | null {
  const row = db.prepare('SELECT socials FROM pos_receipt_socials WHERE accountId = ?').get(accountId) as { socials: string } | undefined;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.socials) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Copy links from the old table into profiles that never had any. Never
 * overwrites: a profile whose links were set, even cleared, is left alone.
 * Safe to run on every start.
 */
export function migrateReceiptSocials(db: Database.Database): number {
  const rows = db.prepare('SELECT accountId FROM pos_receipt_socials').all() as { accountId: string }[];
  let moved = 0;
  for (const { accountId } of rows) {
    const account = db.prepare('SELECT profile FROM accounts WHERE id = ?').get(accountId) as { profile: string | null } | undefined;
    if (!account) continue;
    const profile = parseProfile(account.profile);
    const adopt = adoptLegacyLinks(profile.links, legacyRow(db, accountId));
    if (!adopt) continue;
    db.prepare('UPDATE accounts SET profile = ? WHERE id = ?').run(JSON.stringify({ ...profile, links: adopt }), accountId);
    moved++;
  }
  return moved;
}

/** The links the receipt shows: the profile's, or the old table's until the profile has been given any. */
function readLinks(db: Database.Database, accountId: string): ProfileLinks {
  const row = db.prepare('SELECT profile FROM accounts WHERE id = ?').get(accountId) as { profile: string | null } | undefined;
  const fromProfile = parseProfile(row?.profile).links;
  if (fromProfile) return fromProfile;
  try {
    // Re-cleaned on the way out too, so a row can never be more trusted than a request.
    return cleanProfileLinks(legacyRow(db, accountId));
  } catch {
    return { ...EMPTY_PROFILE_LINKS };
  }
}

function readSocials(db: Database.Database, accountId: string): ReceiptSocials {
  return { ...readLinks(db, accountId), ...cleanReceiptToggles(legacyRow(db, accountId)) };
}

/** What the page may show: sanitised link rows, and event fields the public-events page already publishes. */
function footerExtras(db: Database.Database, accountId: string): Pick<PublicReceipt, 'links' | 'nextEvents'> {
  const socials = readSocials(db, accountId);
  const links = receiptFooterLinks(socials);
  const events: PublicEvent[] = socials.showEvents ? nextPublicEvents(db, accountId, NEXT_EVENTS) : [];
  return {
    ...(links.length ? { links } : {}),
    ...(events.length ? { nextEvents: events.map((e) => ({ name: e.name, city: e.city, start: e.start, end: e.end })) } : {}),
  };
}

// ── Lookup ──────────────────────────────────────────────────────────────────

interface Found {
  accountId: string;
  tx: Transaction;
}

function findSale(db: Database.Database, token: string): Found | null {
  // A real sale, or one made in test mode (shown with a TEST mark): each kind
  // has its own op type, and its own index, so both lookups stay quick.
  for (const kind of ['tx.create', 'tx.test.create'] as const) {
    const row = db
      .prepare(
        `SELECT accountId, opId, payload FROM ops
         WHERE type = '${kind}' AND json_extract(payload, '$.receiptToken') = ?
         LIMIT 1`,
      )
      .get(token) as { accountId: string; opId: string; payload: string } | undefined;
    if (!row) continue;
    const created = JSON.parse(row.payload) as Transaction;
    const revertType = kind === 'tx.create' ? 'tx.revert' : 'tx.test.revert';
    // ZollTool wrote reverts as `txId`, Zollify writes `id` - check both.
    const reverts = db
      .prepare(
        `SELECT opId, type, payload FROM ops
         WHERE accountId = ? AND type = ?
           AND (json_extract(payload, '$.id') = ? OR json_extract(payload, '$.txId') = ?)`,
      )
      .all(row.accountId, revertType, created.id, created.id) as { opId: string; type: string; payload: string }[];
    const [tx] = reduceTransactions([
      { opId: row.opId, type: 'tx.create', payload: created },
      ...reverts.map((r) => ({ opId: r.opId, type: 'tx.revert', payload: JSON.parse(r.payload) })),
    ]);
    return tx ? { accountId: row.accountId, tx: kind === 'tx.test.create' ? { ...tx, testRun: tx.testRun ?? 'unknown' } : tx } : null;
  }
  return null;
}

function eventName(db: Database.Database, accountId: string, eventId: string): string {
  if (!eventId) return '';
  const row = db
    .prepare(
      `SELECT payload FROM ops WHERE accountId = ? AND type = 'event.upsert' AND json_extract(payload, '$.id') = ?
       ORDER BY seq DESC LIMIT 1`,
    )
    .get(accountId, eventId) as { payload: string } | undefined;
  if (!row) return '';
  const ev = JSON.parse(row.payload) as SalesEvent;
  return ev.deletedAt ? '' : String(ev.name ?? '');
}

function seller(db: Database.Database, accountId: string, tx: Transaction): PublicReceipt['seller'] {
  const row = db.prepare('SELECT name, profile FROM accounts WHERE id = ?').get(accountId) as
    | { name: string; profile: string | null }
    | undefined;
  const profile = parseProfile(row?.profile);
  const artist = profile.artist;
  // The registration for the country of the sale when there is one (Settings → VAT), else the default.
  const vatId = vatNumberFor(profile, tx.tax?.country) || undefined;
  return {
    // Phone, email and EORI stay off: a receipt needs who sold it and their
    // tax registration, not a way to reach them at home.
    name: artist.companyName.trim() || artist.fullName.trim() || row?.name || '',
    address: [artist.street, artist.street2, artist.postCodeCity, artist.countryOfOrigin].map((s) => s.trim()).filter(Boolean),
    ...(vatId ? { vatId, vatLabel: vatIdLabel(tx.tax?.country || artist.countryOfOrigin) } : {}),
  };
}

// ── What the customer sees ──────────────────────────────────────────────────

export interface PublicReceipt {
  /** `vatLabel`: what the seller's country calls the number - CVR, UID, USt-IdNr. - so the receipt reads as a local one. */
  seller: { name: string; address: string[]; vatId?: string; vatLabel?: string };
  event: string;
  at: number;
  number: string;
  currency: string;
  lines: { title: string; variant?: string; qty: number; amount: number; /** VAT rate letter, when a sale has more than one. */ vat?: string }[];
  discounts: { name: string; amount: number }[];
  total: number;
  /** `charged`: what the card took, when it settled in another currency (cards in the base currency). */
  payments: { label: string; amount: number; charged?: { amount: number; currency: string } }[];
  status: 'paid' | 'voided';
  /** Made in test mode: nothing was paid, and the page says so. */
  test?: boolean;
  brand: { logo?: string; footer: string[] };
  /** Webstore and social links for the footer; absent when the booth set none. */
  links?: ReceiptFooterLink[];
  /** Pages of this server the sale's lines point to (a commission to follow); `path` is always `/p/...`. */
  follow?: { label: string; path: string }[];
  /** The next public events (ISO dates), when the booth switched that on and publishes the events page. */
  nextEvents?: { name: string; city: string; start: string; end: string }[];
  /** VAT included per rate, or the exemption the sale was made under. */
  vat: { rows: { letter?: string; rate: string; net: number; vat: number }[]; exemptNote?: string; exNumber?: string };
}

/** Lines at the till's price, in the currency the customer paid - see receiptBreakdown. */
function chargedLines(tx: Transaction): PublicReceipt['lines'] {
  const amounts = receiptBreakdown(tx).lines;
  const rows = vatBreakdown(tx);
  const letterOf = rows.length > 1 ? new Map(rows.map((r) => [r.rate, r.letter])) : null;
  return tx.items.map((i, n) => ({
    title: String(i.title ?? ''),
    variant: i.variantLabel ? String(i.variantLabel) : undefined,
    qty: Number(i.qty) || 0,
    amount: amounts[n]!,
    ...(letterOf && tx.tax?.rates[n] != null ? { vat: letterOf.get(tx.tax.rates[n]!) } : {}),
  }));
}

const CARD_METHODS = new Set(['card', 'split', 'cash']);

function paymentLabel(tx: Transaction, kind: 'cash' | 'card', cardBrand?: string): string {
  if (kind === 'cash') return 'Cash';
  // A booth's own method name (TWINT, PayPal QR…) is what the customer used.
  if (!CARD_METHODS.has(tx.method)) return String(tx.method).slice(0, 40);
  return cardBrand ? `Card · ${String(cardBrand).slice(0, 30)}` : 'Card';
}

/**
 * Pages the sale's lines point the customer to. Sales no longer hold such a
 * link (it is the customer's secret, and a sale is never erased): `live` is
 * what the modules behind the lines' refs say now. Links older sales stored
 * are still honoured, until a redaction takes them out.
 */
function followLinks(tx: Transaction, live: NonNullable<PublicReceipt['follow']>): NonNullable<PublicReceipt['follow']> {
  const stored = receiptLinksOf(tx.items ?? []);
  return [...stored, ...live.filter((l) => !stored.some((s) => s.path === l.path))];
}

/** The whitelist. Anything not copied here does not leave the server. */
export function publicReceipt(
  tx: Transaction,
  extra: { seller: PublicReceipt['seller']; event: string; branding?: Branding; footer?: Pick<PublicReceipt, 'links' | 'nextEvents'>; follow?: PublicReceipt['follow'] },
): PublicReceipt {
  const rows = vatBreakdown(tx);
  const follow = tx.revertedAt ? [] : followLinks(tx, extra.follow ?? []);
  const exempt = tx.tax?.exempt === true;
  return {
    // An exempt sale shows its exemption, not a VAT number - as on paper.
    seller: exempt ? { name: extra.seller.name, address: extra.seller.address } : extra.seller,
    event: extra.event,
    at: tx.timestamp,
    number: tx.receiptNumber ?? tx.id.slice(-8).toUpperCase(),
    currency: tx.currency,
    lines: chargedLines(tx),
    discounts: receiptBreakdown(tx).discounts.map((d) => ({ name: String(d.name ?? '').slice(0, 80), amount: Number(d.amount) || 0 })),
    total: tx.total,
    // A sale given away took nothing: no legs, one line saying so.
    payments: !tx.payments?.length && tx.method === GIVEN_AWAY ? [{ label: GIVEN_AWAY_LABEL, amount: 0 }] : (tx.payments ?? []).map((p) => ({
      label: paymentLabel(tx, p.kind, p.cardBrand),
      amount: Number(p.amount) || 0,
      ...(p.settled && Number.isFinite(Number(p.settled.amount)) && /^[A-Z]{3}$/.test(String(p.settled.currency))
        ? { charged: { amount: Number(p.settled.amount), currency: String(p.settled.currency) } }
        : {}),
    })),
    status: tx.revertedAt ? 'voided' : 'paid',
    ...(tx.testRun ? { test: true } : {}),
    // Only what receiptLinksOf accepts - a public page of this server - and none on a cancelled sale.
    ...(follow.length ? { follow } : {}),
    brand: {
      // Inline, so the logo needs no URL of its own that could name the account.
      logo: extra.branding?.logo ? `data:image/png;base64,${extra.branding.logo}` : undefined,
      footer: (extra.branding?.footer ?? '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 12),
    },
    ...extra.footer,
    vat: {
      rows: rows.map((r) => ({ ...(rows.length > 1 ? { letter: r.letter } : {}), rate: fmtRate(r.rate), net: r.net, vat: r.vat })),
      ...(exempt && tx.tax?.note ? { exemptNote: String(tx.tax.note).slice(0, 200) } : {}),
      ...(exempt && tx.tax?.exNumber ? { exNumber: String(tx.tax.exNumber).slice(0, 40) } : {}),
    },
  };
}

// ── Abuse control ───────────────────────────────────────────────────────────

const misses = new Map<string, { count: number; since: number; blockedUntil: number }>();
setInterval(() => {
  const now = Date.now();
  for (const [ip, m] of misses) if (m.blockedUntil < now && now - m.since > MISS_WINDOW_MS) misses.delete(ip);
}, 10 * 60_000).unref?.();

function blocked(ip: string): boolean {
  return (misses.get(ip)?.blockedUntil ?? 0) > Date.now();
}

function recordMiss(ip: string): void {
  const now = Date.now();
  const m = misses.get(ip);
  if (!m || now - m.since > MISS_WINDOW_MS) {
    misses.set(ip, { count: 1, since: now, blockedUntil: 0 });
    return;
  }
  m.count++;
  if (m.count >= MISS_LIMIT) m.blockedUntil = now + BLOCK_MS;
}

/** Test hook: forget every IP's history. */
export function resetReceiptAbuseState(): void {
  misses.clear();
}

// ── Page ────────────────────────────────────────────────────────────────────

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<meta name="referrer" content="no-referrer">
<title>Your receipt</title>
<style>
:root { --bg: #f1f4f6; --card: #fff; --ink: #1a2230; --muted: #5a6472; --line: #d6dde4; --accent: #0e7c66; --bad: #c6512f; color-scheme: light dark; }
@media (prefers-color-scheme: dark) { :root { --bg: #11161d; --card: #1a2129; --ink: #e8edf2; --muted: #9aa5b1; --line: #2c3540; --accent: #3fbf9f; --bad: #e57a5a; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 16px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 26rem; margin: 0 auto; padding: 1.25rem 1rem 3rem; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 1.25rem; }
h1 { font-size: 1.25rem; margin: 0 0 .15rem; text-align: center; }
.c { text-align: center; }
.muted { color: var(--muted); font-size: .85rem; margin: 0; }
hr { border: 0; border-top: 1px dashed var(--line); margin: 1rem 0; }
.row { display: flex; justify-content: space-between; gap: 1rem; margin: .3rem 0; }
.row span:last-child { font-variant-numeric: tabular-nums; white-space: nowrap; }
.total { font-size: 1.3rem; font-weight: 700; }
.logo { display: block; margin: 0 auto .75rem; max-width: 70%; max-height: 7rem; object-fit: contain; }
@media (prefers-color-scheme: dark) { .logo { background: #fff; padding: .5rem; border-radius: 10px; } }
.good { color: var(--accent); }
.row.muted { color: var(--muted); font-size: .85rem; margin: .1rem 0; }
.row.net { padding-left: 1rem; }
.foot { white-space: pre-wrap; margin: .15rem 0; }
.linkrow { margin: .3rem 0; overflow-wrap: anywhere; }
.linkrow a { color: var(--accent); }
.follow { display: block; text-align: center; font-weight: 600; color: var(--accent); border: 1px solid var(--accent); border-radius: 8px; padding: .55rem 1rem; margin: .5rem 0; text-decoration: none; }
.void { color: var(--bad); font-weight: 700; text-align: center; border: 2px solid var(--bad); border-radius: 8px; padding: .4rem; margin-bottom: 1rem; }
.status { text-align: center; padding: 2rem 1rem; }
button { font: inherit; border: 1px solid var(--line); background: var(--card); color: var(--ink); border-radius: 8px; padding: .55rem 1rem; cursor: pointer; }
.actions { display: flex; justify-content: center; margin-top: 1rem; }
@media print { body { background: #fff; } .card { border: 0; } .actions { display: none; } }
</style>
</head>
<body>
<main>
  <div id="status" class="card status" role="status"><p>Loading your receipt…</p></div>
  <article id="receipt" class="card" hidden></article>
  <div class="actions"><button id="print" type="button" hidden>Print or save as PDF</button></div>
</main>
<noscript><p class="c">Please enable JavaScript to view your receipt.</p></noscript>
<script src="/p/pos/r/receipt.js"></script>
</body>
</html>
`;

/**
 * The page's script, plain ES5-ish so any phone browser runs it. SHA-256 is
 * synchronous on purpose: WebCrypto's digest is async per call and far too
 * slow for a proof-of-work loop. Mirrors apps/web/src/lib/captcha.ts.
 */
const SCRIPT = String.raw`(function () {
  'use strict';
${POW_SOLVER_JS}
  var statusEl = document.getElementById('status');
  var receiptEl = document.getElementById('receipt');
  var printBtn = document.getElementById('print');
  function say(text) { statusEl.textContent = ''; var p = document.createElement('p'); p.textContent = text; statusEl.appendChild(p); }
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  function row(left, right, cls) { var r = el('div', 'row' + (cls ? ' ' + cls : '')); r.appendChild(el('span', '', left)); r.appendChild(el('span', '', right)); return r; }

  // The token stays in the address: refreshing or bookmarking the page keeps the receipt.
  var token = (location.hash || '').slice(1);
  if (!/^[A-Za-z0-9_-]{22}$/.test(token)) { say('This receipt link is incomplete. Please scan the code again.'); return; }

  function money(n, cur) {
    try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: cur }).format(n); }
    catch (e) { return cur + ' ' + n.toFixed(2); }
  }

  // Webstore, socials and next events. Every string goes in as text; a link only
  // becomes an anchor when it is https, whatever the server said.
  function footer(r) {
    var links = (r.links || []).filter(function (l) { return typeof l.url === 'string' && /^https:\/\//.test(l.url); });
    var events = r.nextEvents || [];
    if (!links.length && !events.length) return;
    var box = el('div', 'links');
    if (links.length) {
      box.appendChild(el('p', 'c foot', 'Thanks for shopping with us - find us online'));
      var list = el('p', 'c linkrow');
      links.forEach(function (l, i) {
        if (i) list.appendChild(document.createTextNode(' · '));
        var a = el('a', '', l.label);
        a.href = l.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        list.appendChild(a);
      });
      box.appendChild(list);
    }
    if (events.length) {
      box.appendChild(el('p', 'muted c', 'Next events'));
      events.forEach(function (e) {
        box.appendChild(el('p', 'c foot', e.name + (e.city ? ' · ' + e.city : '') + ' · ' + dates(e.start, e.end)));
      });
    }
    receiptEl.appendChild(box);
    receiptEl.appendChild(el('hr'));
  }
  // What the sale's lines point to (a commission to follow): only ever a page of
  // this same server, so the anchor is built from the path alone.
  function follow(r) {
    var links = (r.follow || []).filter(function (l) { return typeof l.path === 'string' && /^\/p\/[A-Za-z0-9][A-Za-z0-9\/_.-]*$/.test(l.path); });
    if (!links.length) return;
    links.forEach(function (l) {
      var a = el('a', 'follow', l.label);
      a.href = l.path;
      receiptEl.appendChild(a);
    });
    receiptEl.appendChild(el('hr'));
  }
  function dates(start, end) {
    function f(s) { var d = new Date(s + 'T00:00:00'); return isNaN(d.getTime()) ? s : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }); }
    return end && end !== start ? f(start) + ' - ' + f(end) : f(start);
  }

  function render(r) {
    receiptEl.textContent = '';
    if (r.test) receiptEl.appendChild(el('div', 'void', 'TEST - made in test mode, nothing was paid'));
    if (r.status === 'voided') receiptEl.appendChild(el('div', 'void', 'This sale was cancelled'));
    if (r.brand && r.brand.logo && /^data:image\/png;base64,[A-Za-z0-9+\/=]+$/.test(r.brand.logo)) {
      var img = el('img', 'logo');
      img.alt = '';
      img.src = r.brand.logo;
      receiptEl.appendChild(img);
    }
    if (r.seller.name) receiptEl.appendChild(el('h1', '', r.seller.name));
    r.seller.address.forEach(function (line) { receiptEl.appendChild(el('p', 'muted c', line)); });
    if (r.seller.vatId) receiptEl.appendChild(el('p', 'muted c', (r.seller.vatLabel || 'VAT') + ' ' + r.seller.vatId));
    receiptEl.appendChild(el('hr'));
    if (r.event) receiptEl.appendChild(el('p', 'muted', r.event));
    receiptEl.appendChild(el('p', 'muted', new Date(r.at).toLocaleString()));
    receiptEl.appendChild(el('hr'));
    r.lines.forEach(function (l) {
      receiptEl.appendChild(row(l.qty + ' × ' + l.title + (l.variant ? ' · ' + l.variant : ''), money(l.amount, r.currency) + (l.vat ? ' ' + l.vat : '')));
    });
    if (r.discounts.length) {
      var sub = r.lines.reduce(function (s, l) { return s + Math.round(l.amount * 100); }, 0) / 100;
      receiptEl.appendChild(el('hr'));
      receiptEl.appendChild(row('Subtotal', money(sub, r.currency)));
    }
    r.discounts.forEach(function (d) { receiptEl.appendChild(row(d.name, '−' + money(d.amount, r.currency), 'good')); });
    receiptEl.appendChild(el('hr'));
    receiptEl.appendChild(row('Total', money(r.total, r.currency), 'total'));
    var vat = r.vat || { rows: [] };
    vat.rows.forEach(function (v) {
      receiptEl.appendChild(row((v.letter ? v.letter + ' ' : '') + 'incl. VAT ' + v.rate, money(v.vat, r.currency), 'muted'));
      receiptEl.appendChild(row('net', money(v.net, r.currency), 'muted net'));
    });
    if (vat.exemptNote) receiptEl.appendChild(el('p', 'muted c', vat.exemptNote));
    if (vat.exNumber) receiptEl.appendChild(el('p', 'muted c', 'EX: ' + vat.exNumber));
    r.payments.forEach(function (p) {
      receiptEl.appendChild(row(p.label, money(p.amount, r.currency)));
      if (p.charged) receiptEl.appendChild(row('charged', money(p.charged.amount, p.charged.currency), 'muted net'));
    });
    receiptEl.appendChild(el('hr'));
    follow(r);
    footer(r);
    ((r.brand && r.brand.footer) || []).forEach(function (line) { receiptEl.appendChild(el('p', 'c foot', line)); });
    receiptEl.appendChild(el('p', 'muted c', 'Receipt ' + r.number));
    statusEl.hidden = true;
    receiptEl.hidden = false;
    printBtn.hidden = false;
  }
  printBtn.onclick = function () { window.print(); };

  function fail(res) {
    if (res.status === 429) say('Too many attempts from this network. Please try again later.');
    else if (res.status === 404) say("We couldn't find this receipt. If you just paid, the seller may still be offline - try again in a little while.");
    else say('Something went wrong. Please try again in a moment.');
  }

  fetch('/p/pos/r/challenge', { cache: 'no-store', credentials: 'omit' })
    .then(function (res) { if (!res.ok) { fail(res); throw null; } return res.json(); })
    .then(function (ch) {
      // Let the "Loading…" paint before the CPU-bound solve.
      return new Promise(function (ok) { setTimeout(function () { ok({ ch: ch, solution: solve(ch.nonce, ch.difficulty) }); }, 30); });
    })
    .then(function (s) {
      return fetch('/p/pos/r/lookup', {
        method: 'POST',
        cache: 'no-store',
        credentials: 'omit',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: token, captchaToken: s.ch.token, captchaSolution: s.solution }),
      });
    })
    .then(function (res) { if (!res.ok) { fail(res); throw null; } return res.json(); })
    .then(render)
    .catch(function (err) { if (err !== null) say('Could not reach the server. Check your connection and try again.'); });
})();
`;

// ── The module ──────────────────────────────────────────────────────────────

function ipOf(req: FastifyRequest): string {
  return req.ip;
}

/** The POS module's server half. The secret encrypts each account's Poynt app key at rest. */
export const receiptsServerModule = (jwtSecret: string, box = makeSecretBox(jwtSecret, 'zollify-smartpos-v1')): ServerModule => ({
  id: MODULE_ID,
  migrate: (db) => {
    migrate(db);
    migrateReceiptSocials(db);
    migrateSmartpos(db);
    migrateSumupCloud(db);
  },
  accountData: [
    erased('pos_branding', 'Receipt logo and footer', 'merchant', 'rows'),
    erased('pos_receipt_socials', 'Social links printed on receipts', 'merchant', 'rows'),
    ...SMARTPOS_ACCOUNT_TABLES,
    ...SUMUP_ACCOUNT_TABLES,
  ],

  /** Signed in: the booth's receipt branding, read by every device, set by owners and admins. */
  routes: (ctx: ModuleContext) => async (app) => {
    // Nexi SmartPOS card payments - see smartpos.ts.
    registerSmartpos(app, ctx, smartposApps(ctx.db, box));
    // SumUp Solo over SumUp's Cloud API - see sumup-cloud.ts.
    registerSumupCloud(app, ctx, sumupLinks(ctx.db, box));
    // SumUp's affiliate key names the app, not the merchant (it is no secret), so the
    // server hands out its own and a merchant only signs in. Null = each device enters one.
    app.get('/sumup/config', async () => ({ affiliateKey: process.env.SUMUP_AFFILIATE_KEY?.trim() || null }));
    app.get('/branding', async (req) => readBranding(ctx.db, ctx.identity(req).accountId));

    app.put<{ Body: { logo?: unknown; footer?: unknown } }>('/branding', { bodyLimit: base64BodyLimit(maxBytesFor('logo'), 4096) }, async (req, reply) => {
      const who = ctx.identity(req);
      if (who.role !== 'owner' && who.role !== 'admin') {
        return reply.code(403).send({ error: 'forbidden', message: 'Only owners and admins can change receipt branding.' });
      }
      let logo: string | null | undefined;
      let footer: string | null | undefined;
      try {
        logo = cleanLogo(req.body?.logo);
        footer = cleanFooter(req.body?.footer);
      } catch (err) {
        return reply.code((err as { status?: number }).status ?? 400).send({ error: 'invalid', message: (err as Error).message });
      }
      const current = readBranding(ctx.db, who.accountId);
      const next: Branding = { logo: logo === undefined ? current.logo : logo, footer: footer === undefined ? current.footer : footer };
      ctx.db
        .prepare(
          `INSERT INTO pos_branding (accountId, logo, footer, updatedAt) VALUES (?, ?, ?, ?)
           ON CONFLICT(accountId) DO UPDATE SET logo = excluded.logo, footer = excluded.footer, updatedAt = excluded.updatedAt`,
        )
        .run(who.accountId, next.logo, next.footer, Date.now());
      return next;
    });

    // Links come from the business profile; what is saved here is the receipt's own switches. Every device may read.
    app.get('/receipt-links', async (req) => readSocials(ctx.db, ctx.identity(req).accountId));

    app.put<{ Body: unknown }>('/receipt-links', { bodyLimit: 8 * 1024 }, async (req, reply) => {
      const who = ctx.identity(req);
      if (who.role !== 'owner' && who.role !== 'admin') {
        return reply.code(403).send({ error: 'forbidden', message: 'Only owners and admins can change receipt links.' });
      }
      // Link fields in the body are ignored on purpose: the profile is the one place they are edited.
      const toggles = cleanReceiptToggles(req.body);
      ctx.db
        .prepare(
          `INSERT INTO pos_receipt_socials (accountId, socials, updatedAt) VALUES (?, ?, ?)
           ON CONFLICT(accountId) DO UPDATE SET socials = excluded.socials, updatedAt = excluded.updatedAt`,
        )
        .run(who.accountId, JSON.stringify({ ...legacyRow(ctx.db, who.accountId), ...toggles }), Date.now());
      return readSocials(ctx.db, who.accountId);
    });
  },

  publicRoutes: (ctx: PublicModuleContext) => async (app) => {
    // The merchant coming back from Poynt, and the terminal's payment callbacks.
    registerSmartposPublic(app, ctx, smartposApps(ctx.db, box));
    // The merchant coming back from SumUp after connecting their account.
    registerSumupCloudPublic(app, ctx, box);
    // Undo the /p/ prefix's cross-origin allowances: a receipt is never meant
    // to be embedded or fetched from anywhere but its own page.
    app.addHook('onSend', async (_req, reply) => {
      reply.removeHeader('access-control-allow-origin');
      reply.header('cross-origin-resource-policy', 'same-origin');
      reply.header('cache-control', 'no-store');
      reply.header('x-robots-tag', 'noindex, nofollow, noarchive');
      reply.header('referrer-policy', 'no-referrer');
    });

    app.get('/r', async (_req, reply) => reply.type('text/html; charset=utf-8').send(PAGE));
    app.get('/r/', async (_req, reply) => reply.type('text/html; charset=utf-8').send(PAGE));
    app.get('/r/receipt.js', async (_req, reply) => reply.type('text/javascript; charset=utf-8').send(SCRIPT));

    app.get('/r/challenge', { config: { rateLimit: { max: LOOKUPS_PER_MIN + 10, timeWindow: '1 minute' } } }, async (req, reply) => {
      if (blocked(ipOf(req))) return reply.code(429).send({ error: 'rate_limited' });
      return issueChallenge('receipt', DIFFICULTY);
    });

    app.post<{ Body: { token?: unknown; captchaToken?: unknown; captchaSolution?: unknown } }>(
      '/r/lookup',
      { config: { rateLimit: { max: LOOKUPS_PER_MIN, timeWindow: '1 minute' } }, bodyLimit: 2048 },
      async (req, reply) => {
        const ip = ipOf(req);
        if (blocked(ip)) return reply.code(429).send({ error: 'rate_limited' });
        const body = req.body ?? {};
        const pow = verifyChallenge(String(body.captchaToken ?? ''), String(body.captchaSolution ?? ''), 'receipt');
        if (!pow.ok) return reply.code(403).send({ error: 'challenge_failed' });

        const notFound = () => {
          recordMiss(ip);
          return reply.code(404).send({ error: 'not_found' });
        };
        if (!isReceiptToken(body.token)) return notFound();
        const found = findSale(ctx.db, body.token);
        if (!found || !ctx.isEnabled(found.accountId)) return notFound();
        if (Date.now() - found.tx.timestamp > TTL_DAYS * 86_400_000) return notFound();

        return publicReceipt(found.tx, {
          seller: seller(ctx.db, found.accountId, found.tx),
          event: eventName(ctx.db, found.accountId, found.tx.eventId),
          branding: readBranding(ctx.db, found.accountId),
          footer: footerExtras(ctx.db, found.accountId),
          follow: commissionFollowLinks(ctx.db, found.accountId, found.tx.items ?? []),
        });
      },
    );
  },
});
