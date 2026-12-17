import { z } from 'zod';
import { EU_COUNTRIES } from './vat';
import type { TradeCustomer } from './wholesale';

/**
 * Invoices as EN 16931 documents: Peppol BIS Billing 3.0 (UBL 2.1), the
 * format Belgian B2B invoices must use from 2026, with the Belgian and German
 * rules for what an invoice must say. The seller's country picks the rules.
 *
 * Everything here is pure - checking numbers, computing totals by
 * the EN 16931 rules, validating a document against the rules that most
 * often reject one, and writing the UBL XML - so it is tested on its own and
 * the server only stores and numbers documents.
 */

export const PEPPOL_CUSTOMIZATION_ID = 'urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0';
export const PEPPOL_PROFILE_ID = 'urn:fdc:peppol.eu:2017:poacc:billing:01:1.0';
/** XRechnung 3.0, the German CIUS of EN 16931: the same UBL under its own name, with a few fields made mandatory. */
export const XRECHNUNG_CUSTOMIZATION_ID = 'urn:cen.eu:en16931:2017#compliant#urn:xeinkauf.de:kosit:xrechnung_3.0';
/** The EN 16931 profile of Factur-X / ZUGFeRD: the invoice as UN/CEFACT CII, carried inside the PDF. */
export const FACTURX_GUIDELINE_ID = 'urn:cen.eu:en16931:2017';
export type UblProfile = 'peppol' | 'xrechnung';

// ── Belgian numbers ─────────────────────────────────────────────────────────

const digits = (s: string): string => s.replace(/\D/g, '');

/** A Belgian enterprise number (KBO/BCE): 10 digits, the last two a mod-97 check on the first eight. */
/** Old 9-digit enterprise numbers are the same number without the leading 0. */
const enterpriseDigits = (raw: string): string => {
  const d = digits(raw);
  return d.length === 9 ? `0${d}` : d;
};

export function isBelgianEnterpriseNumber(raw: string): boolean {
  const d = enterpriseDigits(raw);
  if (d.length !== 10 || !/^[01]/.test(d)) return false;
  return 97 - (Number(d.slice(0, 8)) % 97) === Number(d.slice(8));
}

/** "BE0123.456.789" or "0123456789" → "BE0123456789", or null when it is not a valid Belgian VAT number. */
export function normaliseBelgianVat(raw: string): string | null {
  const d = enterpriseDigits(raw.replace(/^\s*BE/i, ''));
  return isBelgianEnterpriseNumber(d) ? `BE${d}` : null;
}

/** "0123.456.789" for display. */
export const formatEnterpriseNumber = (raw: string): string => {
  const d = digits(raw);
  return d.length === 10 ? `${d.slice(0, 4)}.${d.slice(4, 7)}.${d.slice(7)}` : raw;
};

/**
 * The Belgian structured payment reference ("gestructureerde mededeling",
 * +++123/4567/89002+++): ten digits and a mod-97 check (97 when the
 * remainder is 0). Banks match the payment to the invoice by it.
 */
export function structuredReference(base: number | string): string {
  const ten = digits(String(base)).slice(-10).padStart(10, '0');
  const check = Number(BigInt(ten) % 97n) || 97;
  const all = ten + String(check).padStart(2, '0');
  return `+++${all.slice(0, 3)}/${all.slice(3, 7)}/${all.slice(7)}+++`;
}
export function isStructuredReference(raw: string): boolean {
  const d = digits(raw);
  if (d.length !== 12) return false;
  return (Number(BigInt(d.slice(0, 10)) % 97n) || 97) === Number(d.slice(10));
}

/** IBAN checksum (ISO 13616, mod 97). */
export function isIban(raw: string): boolean {
  const s = raw.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(s)) return false;
  const moved = s.slice(4) + s.slice(0, 4);
  const numeric = moved.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rem = 0;
  for (const ch of numeric) rem = (rem * 10 + Number(ch)) % 97;
  return rem === 1;
}

// ── The model ───────────────────────────────────────────────────────────────

/** Peppol participant identifier schemes most used here: Belgian enterprise number, Belgian VAT, Dutch KVK, GLN. */
export const PEPPOL_SCHEMES = ['0208', '9925', '0106', '0088', '9944', '0007', '0184', '9930'] as const;

// Blank is allowed so a half-filled draft saves; issuing asks for it (BR-11).
const Country = z.string().trim().toUpperCase().regex(/^([A-Z]{2})?$/);
export const PeppolPartySchema = z.object({
  /** Required to issue (BR-06/BR-07), not to save a draft. */
  name: z.string().trim().max(200).default(''),
  /** VAT number with country prefix, e.g. BE0123456789; empty when not VAT-registered. */
  vatNumber: z.string().trim().max(30).default(''),
  /** Company registration number - for Belgium the enterprise number (KBO/BCE). */
  companyId: z.string().trim().max(30).default(''),
  street: z.string().trim().max(200).default(''),
  /** Building, unit, apartment: UBL AdditionalStreetName, CII LineTwo. */
  street2: z.string().trim().max(200).default(''),
  city: z.string().trim().max(100).default(''),
  postalCode: z.string().trim().max(20).default(''),
  country: Country.default('BE'),
  email: z.string().trim().max(200).default(''),
  /** Where the party receives Peppol documents: scheme and identifier, e.g. 0208 + 0123456789. */
  peppolScheme: z.string().trim().regex(/^\d{4}$/).default('0208'),
  peppolId: z.string().trim().max(60).default(''),
  /** The language their invoice PDF is written in; blank follows the seller's country. */
  language: z.enum(['', 'de', 'en', 'nl', 'fr']).default(''),
});
export type InvoiceLanguage = Exclude<PeppolParty['language'], ''>;
export type PeppolParty = z.infer<typeof PeppolPartySchema>;

/**
 * A wholesale trade customer as an invoice party. Its address is one free
 * text: the first line is taken as the street, the last line like
 * "10115 Berlin" as postcode and city, and any lines between (building,
 * unit) as the second address line - anything else is left to correct by hand.
 */
export function partyFromTradeCustomer(c: Pick<TradeCustomer, 'company' | 'email' | 'vatNumber' | 'enterpriseNumber' | 'address' | 'country'>): PeppolParty {
  const [street = '', ...rest] = c.address.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const second = rest.pop() ?? '';
  const place = /^(\S+)\s+(.+)$/.exec(second);
  const country = /^[A-Z]{2}$/.test(c.country) ? c.country : 'BE';
  const kbo = country === 'BE' && isBelgianEnterpriseNumber(c.enterpriseNumber) ? enterpriseDigits(c.enterpriseNumber) : '';
  return PeppolPartySchema.parse({
    name: c.company,
    vatNumber: c.vatNumber.slice(0, 30),
    companyId: c.enterpriseNumber.slice(0, 30),
    street: street.slice(0, 200),
    street2: rest.join(', ').slice(0, 200),
    postalCode: (place?.[1] ?? '').slice(0, 20),
    city: (place?.[2] ?? '').slice(0, 100),
    country,
    email: c.email,
    ...(kbo ? { peppolScheme: '0208', peppolId: kbo } : {}),
  });
}

export const PeppolSettingsSchema = PeppolPartySchema.extend({
  /** German Steuernummer, for a seller without a USt-IdNr (§14 UStG asks for one of the two). */
  taxNumber: z.string().trim().max(30).default(''),
  /** A number the buyer can call about an invoice - XRechnung asks for one. */
  phone: z.string().trim().max(40).default(''),
  iban: z.string().trim().max(40).default(''),
  bic: z.string().trim().max(15).default(''),
  invoicePrefix: z.string().trim().max(12).regex(/^[\w-]*$/).default('INV'),
  creditPrefix: z.string().trim().max(12).regex(/^[\w-]*$/).default('CN'),
  paymentDays: z.number().int().min(0).max(365).default(30),
  /** Small-business VAT exemption (Belgium art. 56bis, Germany §19 UStG): every line exempt, with the legal mention. */
  smallBusinessExempt: z.boolean().default(false),
  /** A note printed on every invoice, e.g. terms. */
  defaultNote: z.string().max(1000).default(''),
});
export type PeppolSettings = z.infer<typeof PeppolSettingsSchema>;
/** Settings before the business has filled anything in (the name is required to save, not to start). */
export const emptyPeppolSettings = (): PeppolSettings => PeppolSettingsSchema.parse({});

/**
 * VAT categories (UNCL5305 as Peppol uses them): S standard, Z zero rated,
 * E exempt, AE reverse charge, K intra-EU supply, G export, O not subject.
 */
export const VAT_CATEGORIES = ['S', 'Z', 'E', 'AE', 'K', 'G', 'O'] as const;
export type VatCategory = (typeof VAT_CATEGORIES)[number];
export const VAT_CATEGORY_LABELS: Record<VatCategory, string> = {
  S: 'Standard rate',
  Z: 'Zero rated',
  E: 'Exempt',
  AE: 'Reverse charge (co-contractor)',
  K: 'Intra-EU supply',
  G: 'Export outside the EU',
  O: 'Not subject to VAT',
};
/**
 * The seller country's own VAT rates, offered first. Any rate can be typed:
 * a sale to a consumer in another EU country under the One-Stop-Shop carries
 * that country's rate.
 */
export const vatRatesFor = (country: string): number[] => (country === 'DE' ? [19, 7] : country === 'BE' ? [21, 12, 6] : []);

/**
 * The VAT a line starts with for this buyer, before anyone looks at it: none
 * for a small business, an intra-EU supply for a business in another EU
 * country, an export outside the EU, otherwise the seller's standard rate.
 * A starting point - the seller checks the draft.
 */
export function defaultLineVat(seller: Pick<PeppolSettings, 'country' | 'smallBusinessExempt'>, buyer: Pick<PeppolParty, 'country' | 'vatNumber'>): { vatCategory: VatCategory; vatRate: number } {
  if (seller.smallBusinessExempt) return { vatCategory: 'E', vatRate: 0 };
  if (buyer.country && buyer.country !== seller.country) {
    if (!EU_COUNTRIES.includes(buyer.country)) return { vatCategory: 'G', vatRate: 0 };
    if (buyer.vatNumber) return { vatCategory: 'K', vatRate: 0 };
  }
  const rate = vatRatesFor(seller.country)[0] ?? 0;
  return rate ? { vatCategory: 'S', vatRate: rate } : { vatCategory: 'Z', vatRate: 0 };
}

type Reason = { code: string; text: string };
/** Why a line carries no VAT, as the invoice must say - in the words of the seller's country. */
const REASONS: Record<'BE' | 'DE', Partial<Record<VatCategory, Reason>>> = {
  BE: {
    AE: { code: 'VATEX-EU-AE', text: 'Verlegging van heffing - autoliquidation (art. 51 §2 WBTW/Code TVA)' },
    K: { code: 'VATEX-EU-IC', text: 'Intracommunautaire levering - livraison intracommunautaire (art. 39bis WBTW/Code TVA)' },
    G: { code: 'VATEX-EU-G', text: 'Export outside the EU (art. 39 WBTW/Code TVA)' },
    O: { code: 'VATEX-EU-O', text: 'Not subject to VAT' },
  },
  DE: {
    AE: { code: 'VATEX-EU-AE', text: 'Steuerschuldnerschaft des Leistungsempfängers - Reverse charge (§13b UStG)' },
    K: { code: 'VATEX-EU-IC', text: 'Steuerfreie innergemeinschaftliche Lieferung - Tax-free intra-community supply (§4 Nr. 1b, §6a UStG)' },
    G: { code: 'VATEX-EU-G', text: 'Steuerfreie Ausfuhrlieferung - Tax-free export (§4 Nr. 1a, §6 UStG)' },
    O: { code: 'VATEX-EU-O', text: 'Nicht steuerbar - Not subject to VAT' },
  },
};
const SMALL_BUSINESS: Record<'BE' | 'DE', string> = {
  BE: 'Bijzondere vrijstellingsregeling kleine ondernemingen - Régime particulier de franchise des petites entreprises (art. 56bis WBTW/Code TVA)',
  DE: 'Gemäß §19 UStG wird keine Umsatzsteuer berechnet (Kleinunternehmer).',
};
/** The country whose wording applies: Germany's for a German seller, Belgium's otherwise (as before Germany was added). */
const rulesOf = (country: string): 'BE' | 'DE' => (country === 'DE' ? 'DE' : 'BE');
export const smallBusinessMention = (country: string): string => SMALL_BUSINESS[rulesOf(country)];
export const isGermanVat = (raw: string): boolean => /^DE\d{9}$/.test(raw.replace(/\s+/g, '').toUpperCase());

export const PeppolLineSchema = z.object({
  // A draft saves with an empty description or a zero quantity; issuing does not (BR-25, BR-22).
  description: z.string().trim().max(300).default(''),
  quantity: z.number().min(-1_000_000).max(1_000_000),
  /** UN/ECE Rec 20: C62 one/unit, H87 piece, HUR hour, DAY day, KGM kilogram, MTR metre, LS lump sum. */
  unitCode: z.string().trim().regex(/^[A-Z0-9]{1,3}$/).default('C62'),
  /** Net unit price, excluding VAT. */
  unitPrice: z.number().min(0).max(100_000_000),
  vatCategory: z.enum(VAT_CATEGORIES).default('S'),
  vatRate: z.number().min(0).max(100).default(21),
});
export type PeppolLine = z.infer<typeof PeppolLineSchema>;

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** A date field that was emptied in the form arrives as '' - that is "no date", not a bad one. */
const OptionalDate = z.preprocess((v) => (v === '' || v === null ? undefined : v), IsoDate.optional());
export const PeppolDocumentInputSchema = z.object({
  kind: z.enum(['invoice', 'credit']).default('invoice'),
  issueDate: IsoDate,
  dueDate: OptionalDate,
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).default('EUR'),
  buyer: PeppolPartySchema,
  /** The buyer's reference (BT-10) - Peppol needs it or an order reference. */
  buyerReference: z.string().trim().max(200).default(''),
  orderReference: z.string().trim().max(200).default(''),
  lines: z.array(PeppolLineSchema).min(1).max(500),
  note: z.string().max(1000).default(''),
  /** When the goods or services were delivered, if not the invoice date (needed for intra-EU supplies). */
  deliveryDate: OptionalDate,
  /** For a credit note: the invoice it corrects. */
  invoiceRef: z.object({ number: z.string().max(60), issueDate: IsoDate }).nullable().default(null),
  /** The till sale it was made from, if any. */
  saleId: z.string().max(100).nullable().default(null),
});
export type PeppolDocumentInput = z.infer<typeof PeppolDocumentInputSchema>;

export type PeppolStatus = 'draft' | 'issued' | 'sent' | 'paid';
export interface PeppolDocument extends PeppolDocumentInput {
  id: string;
  /** Assigned when issued, never before: drafts have no number, so the sequence has no gaps. */
  number: string | null;
  status: PeppolStatus;
  /** Structured payment reference, set when issued. */
  paymentReference: string | null;
  createdAt: number;
  updatedAt: number;
  issuedAt: number | null;
  /**
   * The seller as it was when issued, so every later rendering of the invoice
   * says what the issued one said. Absent on drafts and on invoices issued
   * before this was kept.
   */
  seller?: PeppolSettings;
  /** The wholesale order or commission this invoice was made from, so it is not invoiced twice by accident. A till sale is `saleId`. */
  source?: { kind: 'order' | 'commission'; id: string };
  /** Set once sent over Peppol: through which access point, when, and its reference. */
  sentVia?: { provider: string; at: number; reference: string | null };
}

// ── Totals (EN 16931 calculation rules) ─────────────────────────────────────

const r2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

export interface VatBreakdown {
  category: VatCategory;
  rate: number;
  taxable: number;
  tax: number;
}
export interface PeppolTotals {
  lines: number[];
  /** Sum of line net amounts (BT-106). */
  lineExtension: number;
  taxExclusive: number;
  tax: number;
  taxInclusive: number;
  payable: number;
  breakdown: VatBreakdown[];
}

/** Line nets rounded to cents, VAT per category and rate on the summed nets (BR-CO-10, BR-CO-14, BR-S-08…). */
export function peppolTotals(lines: Pick<PeppolLine, 'quantity' | 'unitPrice' | 'vatCategory' | 'vatRate'>[]): PeppolTotals {
  const nets = lines.map((l) => r2(l.quantity * l.unitPrice));
  const groups = new Map<string, VatBreakdown>();
  lines.forEach((l, i) => {
    const rate = l.vatCategory === 'S' ? l.vatRate : 0;
    const key = `${l.vatCategory}|${rate}`;
    const g = groups.get(key) ?? { category: l.vatCategory, rate, taxable: 0, tax: 0 };
    g.taxable = r2(g.taxable + nets[i]!);
    groups.set(key, g);
  });
  const breakdown = [...groups.values()].map((g) => ({ ...g, tax: r2((g.taxable * g.rate) / 100) }));
  const lineExtension = r2(nets.reduce((s, n) => s + n, 0));
  const tax = r2(breakdown.reduce((s, g) => s + g.tax, 0));
  return { lines: nets, lineExtension, taxExclusive: lineExtension, tax, taxInclusive: r2(lineExtension + tax), payable: r2(lineExtension + tax), breakdown };
}

// ── Validation ──────────────────────────────────────────────────────────────

export interface PeppolProblem {
  /** The rule it breaks: a Peppol/EN 16931 rule id where there is one. */
  rule: string;
  message: string;
  /** A warning does not stop issuing: the invoice is valid, but could not go over Peppol as it is. */
  level?: 'warning';
}

/**
 * What would get the document rejected, checked before it is issued: the
 * Peppol and EN 16931 rules that most often fail, and the seller country's
 * own checks. Not a full Schematron run - the receiving access point does
 * that - but it catches what a person can fix in the form.
 *
 * A Belgian invoice always goes over Peppol, so the Peppol rules stop it.
 * A German one may go as a file: for it they are warnings, and only raised
 * when the buyer has a Peppol address at all.
 */
export function validatePeppol(doc: PeppolDocumentInput, seller: PeppolSettings): PeppolProblem[] {
  const out: PeppolProblem[] = [];
  const add = (rule: string, message: string): void => void out.push({ rule, message });
  const warn = (rule: string, message: string): void => void out.push({ rule, message, level: 'warning' });

  if (!seller.name) add('BR-06', 'Your business name is missing (Settings).');
  if (!seller.street || !seller.city || !seller.postalCode) add('BR-08', 'Your address is incomplete (Settings).');
  const be = seller.country === 'BE';
  const de = seller.country === 'DE';
  if (de && doc.buyer.peppolId) {
    if (!seller.peppolId) warn('PEPPOL-EN16931-R020', 'To send this over Peppol you need a Peppol address of your own (Settings). As a PDF or XML file it is fine without.');
    if (!doc.buyerReference && !doc.orderReference) warn('PEPPOL-EN16931-R003', "To send this over Peppol, add the buyer's reference or an order number first - it cannot be added once issued.");
  }
  if (!de && !seller.peppolId) add('PEPPOL-EN16931-R020', 'Your Peppol identifier is missing (Settings) - for Belgium usually your enterprise number.');
  if (de) {
    if (seller.vatNumber && !isGermanVat(seller.vatNumber)) add('BR-CO-09', 'Your USt-IdNr. is not valid (DE and 9 digits).');
    if (!seller.vatNumber && !seller.taxNumber) add('DE-14-TAX', 'Add your Steuernummer or USt-IdNr. (Settings) - §14 UStG asks for one of them.');
  }
  if (be) {
    if (!isBelgianEnterpriseNumber(seller.companyId)) add('BE-KBO', 'Your enterprise number (KBO/BCE) is not valid.');
    // Small businesses under the franchise still have a VAT number (BE + enterprise number), and must state it.
    if (!sellerVat(seller)) add('BR-CO-09', 'Your Belgian VAT number is not valid.');
  }
  if (seller.peppolScheme === '0208' && seller.peppolId && !isBelgianEnterpriseNumber(seller.peppolId)) add('PEPPOL-COMMON-R043', 'Your Peppol identifier (scheme 0208) must be a valid enterprise number.');
  if (seller.iban && !isIban(seller.iban)) add('BR-50', 'Your IBAN is not valid.');
  // A German invoice need not name a bank account: many are paid at the till or online.
  if (!seller.iban && !de) add('BR-50', 'Add your IBAN (Settings) so the buyer can pay by transfer.');

  const b = doc.buyer;
  if (!b.name) add('BR-07', "The buyer's name is missing.");
  if (!b.country) add('BR-11', "The buyer's country is missing.");
  if (!de && !b.peppolId) add('PEPPOL-EN16931-R010', "The buyer's Peppol identifier is missing - for a Belgian company, its enterprise number.");
  if (b.peppolScheme === '0208' && b.peppolId && !isBelgianEnterpriseNumber(b.peppolId)) add('PEPPOL-COMMON-R043', "The buyer's Peppol identifier (scheme 0208) must be a valid enterprise number.");
  if (b.country === 'BE' && b.vatNumber && !normaliseBelgianVat(b.vatNumber)) add('BR-CO-09', "The buyer's Belgian VAT number is not valid.");
  if (!de && !doc.buyerReference && !doc.orderReference) add('PEPPOL-EN16931-R003', "Add the buyer's reference or an order number - Peppol needs one of them (if the buyer gave none, their name or your customer number will do).");

  if (doc.dueDate && doc.dueDate < doc.issueDate) add('BR-CO-25', 'The due date is before the invoice date.');
  if (doc.kind === 'credit' && !doc.invoiceRef) add('BR-55', 'A credit note must name the invoice it corrects.');
  if (be && doc.currency !== 'EUR') add('BE-CUR', 'Belgian invoices are normally in EUR; VAT must then also be stated in EUR, which this module does not do.');

  const totals = peppolTotals(doc.lines);
  if (de) {
    if (!doc.deliveryDate) add('DE-14-DELIVERY', 'Add the delivery date ("Delivered on") - §14 UStG asks for it, also when it is the invoice date.');
    // Up to 250 EUR an invoice may leave the buyer out (Kleinbetragsrechnung, §33 UStDV).
    if (totals.taxInclusive > 250 && (!b.street || !b.city || !b.postalCode)) add('DE-14-BUYER', "The buyer's address is incomplete - needed on invoices above 250 EUR.");
  }

  doc.lines.forEach((l, i) => {
    const n = i + 1;
    if (!l.description) add('BR-25', `Line ${n}: add a description.`);
    if (!l.quantity) add('BR-22', `Line ${n}: the quantity cannot be zero.`);
    if (seller.smallBusinessExempt && l.vatCategory !== 'E') add(de ? 'DE-19' : 'BE-56BIS', `Line ${n}: under the small-business exemption every line is exempt (E).`);
    if (l.vatCategory === 'S' && !(l.vatRate > 0)) add('BR-S-05', `Line ${n}: standard-rated lines need a VAT rate above 0.`);
    if (l.vatCategory !== 'S' && l.vatRate !== 0) add('BR-Z-05', `Line ${n}: only standard-rated lines carry a VAT rate.`);
    if (l.vatCategory === 'AE' && (!b.vatNumber || !seller.vatNumber)) add('BR-AE-02', `Line ${n}: reverse charge needs both your and the buyer's VAT numbers.`);
    if (l.vatCategory === 'K' && (!b.vatNumber || b.country === seller.country || !EU_COUNTRIES.includes(b.country))) add('BR-IC-02', `Line ${n}: an intra-EU supply needs a buyer in another EU country with a VAT number.`);
    if (l.vatCategory === 'G' && EU_COUNTRIES.includes(b.country)) add('BR-G-EU', `Line ${n}: an export needs a buyer outside the EU.`);
    if (be && doc.kind === 'invoice' && l.quantity < 0 && l.unitPrice > 0 && !seller.smallBusinessExempt) {
      // Allowed in UBL, but a negative invoice is a credit note in Belgian practice.
      add('BE-NEG', `Line ${n}: use a credit note to take something back.`);
    }
  });
  if (doc.kind === 'invoice' && totals.payable < 0) add('BR-CO-16', 'The invoice total is negative - make a credit note instead.');
  // A German business buyer may ask for an XRechnung - a German format, so only a buyer in Germany. What it would lack is said now, as a note: once issued, nothing can be added.
  // A consumer never asks for one, so a buyer without any company number is left in peace.
  if (de && b.country === 'DE' && (b.vatNumber || b.companyId || b.peppolId)) for (const p of xrechnungProblems(doc, seller)) warn(p.rule, `If this buyer wants an XRechnung: ${p.message[0]!.toLowerCase()}${p.message.slice(1)}`);
  return out;
}
/** The problems that stop issuing; the rest are warnings. */
export const blocking = (problems: PeppolProblem[]): PeppolProblem[] => problems.filter((p) => p.level !== 'warning');

/** The seller's VAT number as stated: for a Belgian seller, BE + the enterprise number when none was entered. */
export function sellerVat(seller: Pick<PeppolSettings, 'country' | 'vatNumber' | 'companyId'>): string | null {
  if (seller.country !== 'BE') return seller.vatNumber || null;
  return normaliseBelgianVat(seller.vatNumber) ?? (seller.vatNumber ? null : normaliseBelgianVat(seller.companyId));
}

// ── UBL ─────────────────────────────────────────────────────────────────────

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
const amt = (n: number): string => r2(n).toFixed(2);
const qty = (n: number): string => String(Math.round(n * 10000) / 10000);

function party(p: PeppolParty, role: 'supplier' | 'customer', vatOverride?: string | null, taxNumber = '', phone = ''): string {
  const vat = vatOverride ?? (p.country === 'BE' ? (normaliseBelgianVat(p.vatNumber) ?? p.vatNumber) : p.vatNumber);
  const companyId = p.companyId ? (p.country === 'BE' ? enterpriseDigits(p.companyId) : p.companyId) : '';
  const tag = role === 'supplier' ? 'cac:AccountingSupplierParty' : 'cac:AccountingCustomerParty';
  // Without a Peppol address the email is the electronic address (scheme EM), as XRechnung accepts.
  const endpoint = p.peppolId
    ? `      <cbc:EndpointID schemeID="${esc(p.peppolScheme)}">${esc(p.peppolScheme === '0208' ? enterpriseDigits(p.peppolId) : p.peppolId)}</cbc:EndpointID>\n`
    : p.email
      ? `      <cbc:EndpointID schemeID="EM">${esc(p.email)}</cbc:EndpointID>\n`
      : '';
  return `  <${tag}>
    <cac:Party>
${endpoint}${!vat && !companyId && taxNumber ? `      <cac:PartyIdentification><cbc:ID>${esc(taxNumber)}</cbc:ID></cac:PartyIdentification>\n` : ''}      <cac:PostalAddress>
${p.street ? `        <cbc:StreetName>${esc(p.street)}</cbc:StreetName>\n` : ''}${p.street2 ? `        <cbc:AdditionalStreetName>${esc(p.street2)}</cbc:AdditionalStreetName>\n` : ''}${p.city ? `        <cbc:CityName>${esc(p.city)}</cbc:CityName>\n` : ''}${p.postalCode ? `        <cbc:PostalZone>${esc(p.postalCode)}</cbc:PostalZone>\n` : ''}        <cac:Country><cbc:IdentificationCode>${esc(p.country)}</cbc:IdentificationCode></cac:Country>
      </cac:PostalAddress>
${vat ? `      <cac:PartyTaxScheme>\n        <cbc:CompanyID>${esc(vat)}</cbc:CompanyID>\n        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>\n      </cac:PartyTaxScheme>\n` : ''}${taxNumber ? `      <cac:PartyTaxScheme>\n        <cbc:CompanyID>${esc(taxNumber)}</cbc:CompanyID>\n        <cac:TaxScheme><cbc:ID>FC</cbc:ID></cac:TaxScheme>\n      </cac:PartyTaxScheme>\n` : ''}      <cac:PartyLegalEntity>
        <cbc:RegistrationName>${esc(p.name)}</cbc:RegistrationName>
${companyId ? `        <cbc:CompanyID${p.country === 'BE' ? ' schemeID="0208"' : ''}>${esc(companyId)}</cbc:CompanyID>\n` : ''}      </cac:PartyLegalEntity>
${p.email || phone ? `      <cac:Contact>${role === 'supplier' ? `<cbc:Name>${esc(p.name)}</cbc:Name>` : ''}${phone ? `<cbc:Telephone>${esc(phone)}</cbc:Telephone>` : ''}${p.email ? `<cbc:ElectronicMail>${esc(p.email)}</cbc:ElectronicMail>` : ''}</cac:Contact>\n` : ''}    </cac:Party>
  </${tag}>
`;
}

function taxCategory(tag: string, category: VatCategory, rate: number, withReason: boolean, smallBusiness: boolean, country: string): string {
  const reason = category === 'E' ? { code: '', text: smallBusiness ? smallBusinessMention(country) : 'Exempt from VAT' } : REASONS[rulesOf(country)][category];
  return `<${tag}>
          <cbc:ID>${category}</cbc:ID>
${category === 'O' ? '' : `          <cbc:Percent>${qty(rate)}</cbc:Percent>\n`}${withReason && reason ? `${reason.code ? `          <cbc:TaxExemptionReasonCode>${reason.code}</cbc:TaxExemptionReasonCode>\n` : ''}          <cbc:TaxExemptionReason>${esc(reason.text)}</cbc:TaxExemptionReason>\n` : ''}          <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>
        </${tag}>`;
}

/**
 * What keeps an invoice from being an XRechnung, beyond what issuing already
 * checked: the fields the German CIUS makes mandatory (BR-DE rules).
 */
export function xrechnungProblems(doc: PeppolDocumentInput, seller: PeppolSettings): PeppolProblem[] {
  const out: PeppolProblem[] = [];
  const add = (rule: string, message: string): void => void out.push({ rule, message });
  const b = doc.buyer;
  if (!doc.buyerReference) add('BR-DE-15', "The buyer's reference is missing - for a public authority its Leitweg-ID, otherwise the reference the buyer gave.");
  if (!seller.phone || seller.phone.replace(/\D/g, '').length < 3) add('BR-DE-6', 'Your telephone number is missing (Settings).');
  if (!seller.email) add('BR-DE-7', 'Your email address is missing (Settings).');
  if (!seller.city || !seller.postalCode) add('BR-DE-3', 'Your postcode and city are missing (Settings).');
  if (!b.city || !b.postalCode) add('BR-DE-8', "The buyer's postcode and city are missing.");
  if (!b.peppolId && !b.email) add('BR-DE-31', "The buyer's email or Peppol address is missing - an XRechnung must say where the buyer receives it.");
  return out;
}

/**
 * The document as EN 16931 UBL: an Invoice (380) or a CreditNote (381), as
 * Peppol BIS Billing 3.0 or - the same invoice under another name - XRechnung.
 */
export function peppolUbl(doc: PeppolDocument, seller: PeppolSettings, profile: UblProfile = 'peppol'): string {
  const credit = doc.kind === 'credit';
  const root = credit ? 'CreditNote' : 'Invoice';
  const totals = peppolTotals(doc.lines);
  const small = seller.smallBusinessExempt;
  // Peppol allows one document note (PEPPOL-EN16931-R002): everything goes in it.
  const note = [doc.note, seller.defaultNote, small ? smallBusinessMention(seller.country) : ''].filter(Boolean).join('\n');
  const intraEu = doc.lines.some((l) => l.vatCategory === 'K');
  const deliveryDate = doc.deliveryDate ?? (intraEu ? doc.issueDate : undefined);
  const cur = esc(doc.currency);
  const lineTag = credit ? 'cac:CreditNoteLine' : 'cac:InvoiceLine';
  const qtyTag = credit ? 'cbc:CreditedQuantity' : 'cbc:InvoicedQuantity';

  const lines = doc.lines
    .map(
      (l, i) => `  <${lineTag}>
    <cbc:ID>${i + 1}</cbc:ID>
    <${qtyTag} unitCode="${esc(l.unitCode)}">${qty(l.quantity)}</${qtyTag}>
    <cbc:LineExtensionAmount currencyID="${cur}">${amt(totals.lines[i]!)}</cbc:LineExtensionAmount>
    <cac:Item>
      <cbc:Name>${esc(l.description.slice(0, 200))}</cbc:Name>
      ${taxCategory('cac:ClassifiedTaxCategory', l.vatCategory, l.vatCategory === 'S' ? l.vatRate : 0, false, small, seller.country)}
    </cac:Item>
    <cac:Price>
      <cbc:PriceAmount currencyID="${cur}">${l.unitPrice.toFixed(Math.max(2, (String(l.unitPrice).split('.')[1] ?? '').length))}</cbc:PriceAmount>
    </cac:Price>
  </${lineTag}>
`,
    )
    .join('');

  const subtotals = totals.breakdown
    .map(
      (g) => `    <cac:TaxSubtotal>
      <cbc:TaxableAmount currencyID="${cur}">${amt(g.taxable)}</cbc:TaxableAmount>
      <cbc:TaxAmount currencyID="${cur}">${amt(g.tax)}</cbc:TaxAmount>
      ${taxCategory('cac:TaxCategory', g.category, g.rate, g.category !== 'S' && g.category !== 'Z', small, seller.country)}
    </cac:TaxSubtotal>
`,
    )
    .join('');

  return `<?xml version="1.0" encoding="UTF-8"?>
<${root} xmlns="urn:oasis:names:specification:ubl:schema:xsd:${root}-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">
  <cbc:CustomizationID>${profile === 'xrechnung' ? XRECHNUNG_CUSTOMIZATION_ID : PEPPOL_CUSTOMIZATION_ID}</cbc:CustomizationID>
  <cbc:ProfileID>${PEPPOL_PROFILE_ID}</cbc:ProfileID>
  <cbc:ID>${esc(doc.number ?? 'DRAFT')}</cbc:ID>
  <cbc:IssueDate>${doc.issueDate}</cbc:IssueDate>
${!credit && doc.dueDate ? `  <cbc:DueDate>${doc.dueDate}</cbc:DueDate>\n` : ''}  <cbc:${root}TypeCode>${credit ? '381' : '380'}</cbc:${root}TypeCode>
${note ? `  <cbc:Note>${esc(note)}</cbc:Note>\n` : ''}  <cbc:DocumentCurrencyCode>${cur}</cbc:DocumentCurrencyCode>
${doc.buyerReference ? `  <cbc:BuyerReference>${esc(doc.buyerReference)}</cbc:BuyerReference>\n` : ''}${doc.orderReference ? `  <cac:OrderReference><cbc:ID>${esc(doc.orderReference)}</cbc:ID></cac:OrderReference>\n` : ''}${credit && doc.invoiceRef ? `  <cac:BillingReference>\n    <cac:InvoiceDocumentReference>\n      <cbc:ID>${esc(doc.invoiceRef.number)}</cbc:ID>\n      <cbc:IssueDate>${doc.invoiceRef.issueDate}</cbc:IssueDate>\n    </cac:InvoiceDocumentReference>\n  </cac:BillingReference>\n` : ''}${party(seller, 'supplier', sellerVat(seller), seller.taxNumber, seller.phone)}${party(doc.buyer, 'customer')}${
    deliveryDate
      ? `  <cac:Delivery>\n    <cbc:ActualDeliveryDate>${deliveryDate}</cbc:ActualDeliveryDate>\n${intraEu ? `    <cac:DeliveryLocation>\n      <cac:Address>\n${doc.buyer.city ? `        <cbc:CityName>${esc(doc.buyer.city)}</cbc:CityName>\n` : ''}${doc.buyer.postalCode ? `        <cbc:PostalZone>${esc(doc.buyer.postalCode)}</cbc:PostalZone>\n` : ''}        <cac:Country><cbc:IdentificationCode>${esc(doc.buyer.country)}</cbc:IdentificationCode></cac:Country>\n      </cac:Address>\n    </cac:DeliveryLocation>\n` : ''}  </cac:Delivery>\n`
      : ''
  }${!seller.iban && profile === 'xrechnung' ? `  <cac:PaymentMeans><cbc:PaymentMeansCode>1</cbc:PaymentMeansCode>${doc.paymentReference ? `<cbc:PaymentID>${esc(doc.paymentReference)}</cbc:PaymentID>` : ''}</cac:PaymentMeans>\n` : ''}${seller.iban ? `  <cac:PaymentMeans>
    <cbc:PaymentMeansCode name="Credit transfer">30</cbc:PaymentMeansCode>
${doc.paymentReference ? `    <cbc:PaymentID>${esc(doc.paymentReference)}</cbc:PaymentID>\n` : ''}    <cac:PayeeFinancialAccount>
      <cbc:ID>${esc(seller.iban.replace(/\s+/g, '').toUpperCase())}</cbc:ID>
      <cbc:Name>${esc(seller.name)}</cbc:Name>
${seller.bic ? `      <cac:FinancialInstitutionBranch><cbc:ID>${esc(seller.bic)}</cbc:ID></cac:FinancialInstitutionBranch>\n` : ''}    </cac:PayeeFinancialAccount>
  </cac:PaymentMeans>
` : ''}${!credit && doc.dueDate ? `  <cac:PaymentTerms><cbc:Note>Payable by ${doc.dueDate}</cbc:Note></cac:PaymentTerms>\n` : ''}  <cac:TaxTotal>
    <cbc:TaxAmount currencyID="${cur}">${amt(totals.tax)}</cbc:TaxAmount>
${subtotals}  </cac:TaxTotal>
  <cac:LegalMonetaryTotal>
    <cbc:LineExtensionAmount currencyID="${cur}">${amt(totals.lineExtension)}</cbc:LineExtensionAmount>
    <cbc:TaxExclusiveAmount currencyID="${cur}">${amt(totals.taxExclusive)}</cbc:TaxExclusiveAmount>
    <cbc:TaxInclusiveAmount currencyID="${cur}">${amt(totals.taxInclusive)}</cbc:TaxInclusiveAmount>
    <cbc:PayableAmount currencyID="${cur}">${amt(totals.payable)}</cbc:PayableAmount>
  </cac:LegalMonetaryTotal>
${lines}</${root}>
`;
}

// ── CII (Factur-X / ZUGFeRD) ────────────────────────────────────────────────

const d102 = (iso: string): string => `<udt:DateTimeString format="102">${iso.replace(/-/g, '')}</udt:DateTimeString>`;

function ciiParty(tag: string, p: PeppolParty, vat: string | null, taxNumber = '', phone = ''): string {
  const companyId = p.companyId ? (p.country === 'BE' ? enterpriseDigits(p.companyId) : p.companyId) : '';
  const supplier = tag === 'ram:SellerTradeParty';
  const uri = p.peppolId ? { scheme: p.peppolScheme, id: p.peppolScheme === '0208' ? enterpriseDigits(p.peppolId) : p.peppolId } : p.email ? { scheme: 'EM', id: p.email } : null;
  return `      <${tag}>
${supplier && !vat && !companyId && taxNumber ? `        <ram:ID>${esc(taxNumber)}</ram:ID>\n` : ''}        <ram:Name>${esc(p.name)}</ram:Name>
${companyId ? `        <ram:SpecifiedLegalOrganization><ram:ID${p.country === 'BE' ? ' schemeID="0208"' : ''}>${esc(companyId)}</ram:ID></ram:SpecifiedLegalOrganization>\n` : ''}${
    supplier && (phone || p.email)
      ? `        <ram:DefinedTradeContact><ram:PersonName>${esc(p.name)}</ram:PersonName>${phone ? `<ram:TelephoneUniversalCommunication><ram:CompleteNumber>${esc(phone)}</ram:CompleteNumber></ram:TelephoneUniversalCommunication>` : ''}${p.email ? `<ram:EmailURIUniversalCommunication><ram:URIID>${esc(p.email)}</ram:URIID></ram:EmailURIUniversalCommunication>` : ''}</ram:DefinedTradeContact>\n`
      : ''
  }        <ram:PostalTradeAddress>${p.postalCode ? `<ram:PostcodeCode>${esc(p.postalCode)}</ram:PostcodeCode>` : ''}${p.street ? `<ram:LineOne>${esc(p.street)}</ram:LineOne>` : ''}${p.street2 ? `<ram:LineTwo>${esc(p.street2)}</ram:LineTwo>` : ''}${p.city ? `<ram:CityName>${esc(p.city)}</ram:CityName>` : ''}<ram:CountryID>${esc(p.country)}</ram:CountryID></ram:PostalTradeAddress>
${uri ? `        <ram:URIUniversalCommunication><ram:URIID schemeID="${esc(uri.scheme)}">${esc(uri.id)}</ram:URIID></ram:URIUniversalCommunication>\n` : ''}${vat ? `        <ram:SpecifiedTaxRegistration><ram:ID schemeID="VA">${esc(vat)}</ram:ID></ram:SpecifiedTaxRegistration>\n` : ''}${taxNumber ? `        <ram:SpecifiedTaxRegistration><ram:ID schemeID="FC">${esc(taxNumber)}</ram:ID></ram:SpecifiedTaxRegistration>\n` : ''}      </${tag}>
`;
}

/**
 * The document as UN/CEFACT Cross Industry Invoice in the EN 16931 profile -
 * the XML a Factur-X / ZUGFeRD PDF carries. The same figures as the UBL, in
 * the other syntax the standard allows.
 */
export function invoiceCii(doc: PeppolDocument, seller: PeppolSettings): string {
  const credit = doc.kind === 'credit';
  const totals = peppolTotals(doc.lines);
  const small = seller.smallBusinessExempt;
  const notes = [doc.note, seller.defaultNote, small ? smallBusinessMention(seller.country) : ''].filter(Boolean);
  const intraEu = doc.lines.some((l) => l.vatCategory === 'K');
  const deliveryDate = doc.deliveryDate ?? (intraEu ? doc.issueDate : undefined);
  const buyerVat = doc.buyer.country === 'BE' ? (normaliseBelgianVat(doc.buyer.vatNumber) ?? doc.buyer.vatNumber) : doc.buyer.vatNumber;
  const reasonOf = (category: VatCategory): Reason | undefined => (category === 'E' ? { code: '', text: small ? smallBusinessMention(seller.country) : 'Exempt from VAT' } : REASONS[rulesOf(seller.country)][category]);

  const lines = doc.lines
    .map(
      (l, i) => `    <ram:IncludedSupplyChainTradeLineItem>
      <ram:AssociatedDocumentLineDocument><ram:LineID>${i + 1}</ram:LineID></ram:AssociatedDocumentLineDocument>
      <ram:SpecifiedTradeProduct><ram:Name>${esc(l.description.slice(0, 200))}</ram:Name></ram:SpecifiedTradeProduct>
      <ram:SpecifiedLineTradeAgreement><ram:NetPriceProductTradePrice><ram:ChargeAmount>${l.unitPrice.toFixed(Math.max(2, (String(l.unitPrice).split('.')[1] ?? '').length))}</ram:ChargeAmount></ram:NetPriceProductTradePrice></ram:SpecifiedLineTradeAgreement>
      <ram:SpecifiedLineTradeDelivery><ram:BilledQuantity unitCode="${esc(l.unitCode)}">${qty(l.quantity)}</ram:BilledQuantity></ram:SpecifiedLineTradeDelivery>
      <ram:SpecifiedLineTradeSettlement>
        <ram:ApplicableTradeTax><ram:TypeCode>VAT</ram:TypeCode><ram:CategoryCode>${l.vatCategory}</ram:CategoryCode>${l.vatCategory === 'O' ? '' : `<ram:RateApplicablePercent>${qty(l.vatCategory === 'S' ? l.vatRate : 0)}</ram:RateApplicablePercent>`}</ram:ApplicableTradeTax>
        <ram:SpecifiedTradeSettlementLineMonetarySummation><ram:LineTotalAmount>${amt(totals.lines[i]!)}</ram:LineTotalAmount></ram:SpecifiedTradeSettlementLineMonetarySummation>
      </ram:SpecifiedLineTradeSettlement>
    </ram:IncludedSupplyChainTradeLineItem>
`,
    )
    .join('');

  const taxes = totals.breakdown
    .map((g) => {
      const reason = g.category !== 'S' && g.category !== 'Z' ? reasonOf(g.category) : undefined;
      return `      <ram:ApplicableTradeTax><ram:CalculatedAmount>${amt(g.tax)}</ram:CalculatedAmount><ram:TypeCode>VAT</ram:TypeCode>${reason ? `<ram:ExemptionReason>${esc(reason.text)}</ram:ExemptionReason>` : ''}<ram:BasisAmount>${amt(g.taxable)}</ram:BasisAmount><ram:CategoryCode>${g.category}</ram:CategoryCode>${reason?.code ? `<ram:ExemptionReasonCode>${reason.code}</ram:ExemptionReasonCode>` : ''}${g.category === 'O' ? '' : `<ram:RateApplicablePercent>${qty(g.rate)}</ram:RateApplicablePercent>`}</ram:ApplicableTradeTax>
`;
    })
    .join('');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rsm:CrossIndustryInvoice xmlns:rsm="urn:un:unece:uncefact:data:standard:CrossIndustryInvoice:100" xmlns:ram="urn:un:unece:uncefact:data:standard:ReusableAggregateBusinessInformationEntity:100" xmlns:udt="urn:un:unece:uncefact:data:standard:UnqualifiedDataType:100" xmlns:qdt="urn:un:unece:uncefact:data:standard:QualifiedDataType:100">
  <rsm:ExchangedDocumentContext>
    <ram:GuidelineSpecifiedDocumentContextParameter><ram:ID>${FACTURX_GUIDELINE_ID}</ram:ID></ram:GuidelineSpecifiedDocumentContextParameter>
  </rsm:ExchangedDocumentContext>
  <rsm:ExchangedDocument>
    <ram:ID>${esc(doc.number ?? 'DRAFT')}</ram:ID>
    <ram:TypeCode>${credit ? '381' : '380'}</ram:TypeCode>
    <ram:IssueDateTime>${d102(doc.issueDate)}</ram:IssueDateTime>
${notes.map((n) => `    <ram:IncludedNote><ram:Content>${esc(n)}</ram:Content></ram:IncludedNote>\n`).join('')}  </rsm:ExchangedDocument>
  <rsm:SupplyChainTradeTransaction>
${lines}    <ram:ApplicableHeaderTradeAgreement>
${doc.buyerReference ? `      <ram:BuyerReference>${esc(doc.buyerReference)}</ram:BuyerReference>\n` : ''}${ciiParty('ram:SellerTradeParty', seller, sellerVat(seller), seller.taxNumber, seller.phone)}${ciiParty('ram:BuyerTradeParty', doc.buyer, buyerVat || null)}${doc.orderReference ? `      <ram:BuyerOrderReferencedDocument><ram:IssuerAssignedID>${esc(doc.orderReference)}</ram:IssuerAssignedID></ram:BuyerOrderReferencedDocument>\n` : ''}    </ram:ApplicableHeaderTradeAgreement>
    <ram:ApplicableHeaderTradeDelivery>
${intraEu ? `      <ram:ShipToTradeParty><ram:PostalTradeAddress>${doc.buyer.postalCode ? `<ram:PostcodeCode>${esc(doc.buyer.postalCode)}</ram:PostcodeCode>` : ''}${doc.buyer.city ? `<ram:CityName>${esc(doc.buyer.city)}</ram:CityName>` : ''}<ram:CountryID>${esc(doc.buyer.country)}</ram:CountryID></ram:PostalTradeAddress></ram:ShipToTradeParty>\n` : ''}${deliveryDate ? `      <ram:ActualDeliverySupplyChainEvent><ram:OccurrenceDateTime>${d102(deliveryDate)}</ram:OccurrenceDateTime></ram:ActualDeliverySupplyChainEvent>\n` : ''}    </ram:ApplicableHeaderTradeDelivery>
    <ram:ApplicableHeaderTradeSettlement>
${doc.paymentReference ? `      <ram:PaymentReference>${esc(doc.paymentReference)}</ram:PaymentReference>\n` : ''}      <ram:InvoiceCurrencyCode>${esc(doc.currency)}</ram:InvoiceCurrencyCode>
${seller.iban ? `      <ram:SpecifiedTradeSettlementPaymentMeans><ram:TypeCode>58</ram:TypeCode><ram:PayeePartyCreditorFinancialAccount><ram:IBANID>${esc(seller.iban.replace(/\s+/g, '').toUpperCase())}</ram:IBANID><ram:AccountName>${esc(seller.name)}</ram:AccountName></ram:PayeePartyCreditorFinancialAccount>${seller.bic ? `<ram:PayeeSpecifiedCreditorFinancialInstitution><ram:BICID>${esc(seller.bic)}</ram:BICID></ram:PayeeSpecifiedCreditorFinancialInstitution>` : ''}</ram:SpecifiedTradeSettlementPaymentMeans>\n` : ''}${taxes}${!credit && doc.dueDate ? `      <ram:SpecifiedTradePaymentTerms><ram:Description>Payable by ${doc.dueDate}</ram:Description><ram:DueDateDateTime>${d102(doc.dueDate)}</ram:DueDateDateTime></ram:SpecifiedTradePaymentTerms>\n` : ''}      <ram:SpecifiedTradeSettlementHeaderMonetarySummation>
        <ram:LineTotalAmount>${amt(totals.lineExtension)}</ram:LineTotalAmount>
        <ram:TaxBasisTotalAmount>${amt(totals.taxExclusive)}</ram:TaxBasisTotalAmount>
        <ram:TaxTotalAmount currencyID="${esc(doc.currency)}">${amt(totals.tax)}</ram:TaxTotalAmount>
        <ram:GrandTotalAmount>${amt(totals.taxInclusive)}</ram:GrandTotalAmount>
        <ram:DuePayableAmount>${amt(totals.payable)}</ram:DuePayableAmount>
      </ram:SpecifiedTradeSettlementHeaderMonetarySummation>
${credit && doc.invoiceRef ? `      <ram:InvoiceReferencedDocument><ram:IssuerAssignedID>${esc(doc.invoiceRef.number)}</ram:IssuerAssignedID><ram:FormattedIssueDateTime><qdt:DateTimeString format="102">${doc.invoiceRef.issueDate.replace(/-/g, '')}</qdt:DateTimeString></ram:FormattedIssueDateTime></ram:InvoiceReferencedDocument>\n` : ''}    </ram:ApplicableHeaderTradeSettlement>
  </rsm:SupplyChainTradeTransaction>
</rsm:CrossIndustryInvoice>
`;
}

/** Why a VAT category carries no VAT on this seller's invoices, for the printed invoice. */
export const exemptionText = (category: VatCategory, seller: Pick<PeppolSettings, 'country' | 'smallBusinessExempt'>): string =>
  category === 'E' ? (seller.smallBusinessExempt ? smallBusinessMention(seller.country) : '') : (REASONS[rulesOf(seller.country)][category]?.text ?? '');
