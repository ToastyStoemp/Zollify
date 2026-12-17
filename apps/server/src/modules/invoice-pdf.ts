import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import fontkit from '@pdf-lib/fontkit';
import { AFRelationship, PDFDocument, PDFHexString, PDFName, PDFString, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { VAT_CATEGORY_LABELS, exemptionText, invoiceCii, peppolTotals, smallBusinessMention, type InvoiceLanguage, type PeppolDocument, type PeppolSettings } from '@zollify/shared';

/**
 * The invoice as a PDF a person reads and a program can read too: Factur-X /
 * ZUGFeRD, a PDF/A-3 with the invoice as CII XML inside it (EN 16931 profile).
 * There is one PDF, always in this form - nobody has to choose.
 *
 * PDF/A-3 is why this is drawn here with an embedded font, an output intent
 * and XMP metadata, and not with the jsPDF the reports use: its built-in
 * fonts are not embedded, which PDF/A forbids.
 *
 * The same document and seller always give the same bytes: dates come from
 * the document, never from the clock.
 */

// ── Words ───────────────────────────────────────────────────────────────────

const WORDS = {
  de: {
    invoice: 'Rechnung', credit: 'Rechnungskorrektur', draft: 'ENTWURF', number: 'Rechnungsnummer', date: 'Rechnungsdatum', delivered: 'Leistungsdatum', due: 'Fällig am',
    yourRef: 'Ihre Referenz', order: 'Bestellnummer', corrects: 'Korrektur zu Rechnung', of: 'vom', pos: 'Pos.', description: 'Beschreibung', qty: 'Menge', price: 'Einzelpreis',
    vat: 'USt', net: 'Netto', netTotal: 'Nettobetrag', vatAt: 'Umsatzsteuer', total: 'Gesamtbetrag', credited: 'Gutschriftsbetrag', payBy: 'Bitte überweisen Sie den Betrag bis zum',
    payTo: 'Bitte überweisen Sie den Betrag an', reference: 'Verwendungszweck', vatId: 'USt-IdNr.', taxNo: 'Steuernummer', page: 'Seite', locale: 'de-DE',
  },
  en: {
    invoice: 'Invoice', credit: 'Credit note', draft: 'DRAFT', number: 'Invoice number', date: 'Invoice date', delivered: 'Delivery date', due: 'Due',
    yourRef: 'Your reference', order: 'Order number', corrects: 'Corrects invoice', of: 'of', pos: 'No.', description: 'Description', qty: 'Qty', price: 'Unit price',
    vat: 'VAT', net: 'Net', netTotal: 'Net amount', vatAt: 'VAT', total: 'Total', credited: 'Credited', payBy: 'Please transfer the amount by',
    payTo: 'Please transfer the amount to', reference: 'Reference', vatId: 'VAT no.', taxNo: 'Tax no.', page: 'Page', locale: 'en-GB',
  },
  nl: {
    invoice: 'Factuur', credit: 'Creditnota', draft: 'CONCEPT', number: 'Factuurnummer', date: 'Factuurdatum', delivered: 'Leveringsdatum', due: 'Vervaldatum',
    yourRef: 'Uw referentie', order: 'Bestelnummer', corrects: 'Correctie op factuur', of: 'van', pos: 'Nr.', description: 'Omschrijving', qty: 'Aantal', price: 'Eenheidsprijs',
    vat: 'btw', net: 'Netto', netTotal: 'Totaal excl. btw', vatAt: 'Btw', total: 'Totaal', credited: 'Gecrediteerd', payBy: 'Gelieve het bedrag over te schrijven vóór',
    payTo: 'Gelieve het bedrag over te schrijven naar', reference: 'Mededeling', vatId: 'Btw-nr.', taxNo: 'Fiscaal nr.', page: 'Pagina', locale: 'nl-BE',
  },
  fr: {
    invoice: 'Facture', credit: 'Note de crédit', draft: 'BROUILLON', number: 'Numéro de facture', date: 'Date de facture', delivered: 'Date de livraison', due: 'Échéance',
    yourRef: 'Votre référence', order: 'Numéro de commande', corrects: 'Corrige la facture', of: 'du', pos: 'N°', description: 'Description', qty: 'Qté', price: 'Prix unitaire',
    vat: 'TVA', net: 'Net', netTotal: 'Total hors TVA', vatAt: 'TVA', total: 'Total', credited: 'Crédité', payBy: 'Veuillez virer le montant avant le',
    payTo: 'Veuillez virer le montant sur', reference: 'Communication', vatId: 'N° TVA', taxNo: 'N° fiscal', page: 'Page', locale: 'fr-BE',
  },
} satisfies Record<InvoiceLanguage, Record<string, string>>;

/** The buyer's language, or the seller country's: German for a German seller, English otherwise. */
export const invoiceLanguage = (doc: PeppolDocument, seller: PeppolSettings): InvoiceLanguage => doc.buyer.language || (seller.country === 'DE' ? 'de' : 'en');

// ── PDF/A parts ─────────────────────────────────────────────────────────────

const require = createRequire(import.meta.url);
let fontBytes: { regular: Uint8Array; bold: Uint8Array } | null = null;
/** DejaVu Sans, read once: a free font with the letters of every language served here, embedded in each PDF as PDF/A asks. */
function fonts(): { regular: Uint8Array; bold: Uint8Array } {
  fontBytes ??= { regular: readFileSync(require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf')), bold: readFileSync(require.resolve('dejavu-fonts-ttf/ttf/DejaVuSans-Bold.ttf')) };
  return fontBytes;
}

/**
 * A small sRGB colour profile (ICC v2, matrix and gamma), built here so no
 * profile file has to be shipped. PDF/A wants the colours it uses defined;
 * this says "the RGB values are sRGB".
 */
function srgbProfile(): Uint8Array {
  const text = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
  const u32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const fixed = (v: number): number[] => u32(Math.round(v * 65536));
  const xyz = (x: number, y: number, z: number): number[] => [...text('XYZ '), 0, 0, 0, 0, ...fixed(x), ...fixed(y), ...fixed(z)];
  const name = 'sRGB';
  const tags: [string, number[]][] = [
    ['desc', [...text('desc'), 0, 0, 0, 0, ...u32(name.length + 1), ...text(name), 0, ...new Array<number>(4 + 4 + 2 + 1 + 67).fill(0)]],
    ['cprt', [...text('text'), 0, 0, 0, 0, ...text('No copyright, use freely'), 0]],
    ['wtpt', xyz(0.9505, 1, 1.089)],
    ['rXYZ', xyz(0.4361, 0.2225, 0.0139)],
    ['gXYZ', xyz(0.3851, 0.7169, 0.0971)],
    ['bXYZ', xyz(0.1431, 0.0606, 0.7141)],
    // One gamma 2.2 curve (u8Fixed8 0x0233), shared by the three channels below.
    ['rTRC', [...text('curv'), 0, 0, 0, 0, ...u32(1), 0x02, 0x33]],
  ];
  const shared: [string, string][] = [['gTRC', 'rTRC'], ['bTRC', 'rTRC']];
  const count = tags.length + shared.length;
  let at = 128 + 4 + count * 12;
  const table: number[] = [];
  const data: number[] = [];
  const where = new Map<string, [number, number]>();
  for (const [sig, bytes] of tags) {
    where.set(sig, [at, bytes.length]);
    table.push(...text(sig), ...u32(at), ...u32(bytes.length));
    const padded = [...bytes, ...new Array<number>((4 - (bytes.length % 4)) % 4).fill(0)];
    data.push(...padded);
    at += padded.length;
  }
  for (const [sig, same] of shared) table.push(...text(sig), ...u32(where.get(same)![0]), ...u32(where.get(same)![1]));
  const header = [
    ...u32(at), 0, 0, 0, 0, 0x02, 0x10, 0, 0, ...text('mntr'), ...text('RGB '), ...text('XYZ '),
    0x07, 0xe8, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, // 2024-01-01
    ...text('acsp'), ...new Array<number>(28).fill(0),
    ...fixed(0.9642), ...fixed(1), ...fixed(0.8249), // D50, the profile connection illuminant
    ...new Array<number>(48).fill(0),
  ];
  return Uint8Array.from([...header, ...u32(count), ...table, ...data]);
}

const xmlEsc = (s: string): string => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);

/** XMP metadata: that this is PDF/A-3b, and the Factur-X entries naming the XML inside and its profile. */
function xmp(title: string, author: string, iso: string): string {
  const prop = (name: string, description: string): string =>
    `<rdf:li rdf:parseType="Resource"><pdfaProperty:name>${name}</pdfaProperty:name><pdfaProperty:valueType>Text</pdfaProperty:valueType><pdfaProperty:category>external</pdfaProperty:category><pdfaProperty:description>${description}</pdfaProperty:description></rdf:li>`;
  return `<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/"><pdfaid:part>3</pdfaid:part><pdfaid:conformance>B</pdfaid:conformance></rdf:Description>
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title><rdf:Alt><rdf:li xml:lang="x-default">${xmlEsc(title)}</rdf:li></rdf:Alt></dc:title><dc:creator><rdf:Seq><rdf:li>${xmlEsc(author)}</rdf:li></rdf:Seq></dc:creator></rdf:Description>
<rdf:Description rdf:about="" xmlns:pdf="http://ns.adobe.com/pdf/1.3/"><pdf:Producer>Zollify</pdf:Producer></rdf:Description>
<rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/"><xmp:CreatorTool>Zollify</xmp:CreatorTool><xmp:CreateDate>${iso}</xmp:CreateDate><xmp:ModifyDate>${iso}</xmp:ModifyDate></rdf:Description>
<rdf:Description rdf:about="" xmlns:pdfaExtension="http://www.aiim.org/pdfa/ns/extension/" xmlns:pdfaSchema="http://www.aiim.org/pdfa/ns/schema#" xmlns:pdfaProperty="http://www.aiim.org/pdfa/ns/property#">
<pdfaExtension:schemas><rdf:Bag><rdf:li rdf:parseType="Resource">
<pdfaSchema:schema>Factur-X PDFA Extension Schema</pdfaSchema:schema>
<pdfaSchema:namespaceURI>urn:factur-x:pdfa:CrossIndustryDocument:invoice:1p0#</pdfaSchema:namespaceURI>
<pdfaSchema:prefix>fx</pdfaSchema:prefix>
<pdfaSchema:property><rdf:Seq>${prop('DocumentFileName', 'The name of the embedded XML document')}${prop('DocumentType', 'The type of the hybrid document in capital letters, e.g. INVOICE or ORDER')}${prop('Version', 'The actual version of the standard applying to the embedded XML document')}${prop('ConformanceLevel', 'The conformance level of the embedded XML document')}</rdf:Seq></pdfaSchema:property>
</rdf:li></rdf:Bag></pdfaExtension:schemas>
</rdf:Description>
<rdf:Description rdf:about="" xmlns:fx="urn:factur-x:pdfa:CrossIndustryDocument:invoice:1p0#"><fx:DocumentType>INVOICE</fx:DocumentType><fx:DocumentFileName>factur-x.xml</fx:DocumentFileName><fx:Version>1.0</fx:Version><fx:ConformanceLevel>EN 16931</fx:ConformanceLevel></rdf:Description>
</rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;
}

// ── Drawing ─────────────────────────────────────────────────────────────────

const W = 595.28;
const H = 841.89;
const M = 50;
const INK = rgb(0.1, 0.1, 0.12);
const MUTED = rgb(0.4, 0.42, 0.46);
const RULE = rgb(0.82, 0.84, 0.87);

/**
 * The invoice as Factur-X PDF bytes. A draft is marked as one and carries the number DRAFT.
 * `logo` is a PNG drawn above the seller's name; one that cannot be read is left out, never a reason to fail.
 */
export async function invoicePdf(doc: PeppolDocument, seller: PeppolSettings, logo?: Uint8Array | null): Promise<Uint8Array> {
  const t = WORDS[invoiceLanguage(doc, seller)];
  const credit = doc.kind === 'credit';
  const draft = doc.status === 'draft';
  const totals = peppolTotals(doc.lines);
  const when = new Date(doc.issuedAt ?? doc.createdAt);
  const title = `${credit ? t.credit : t.invoice} ${doc.number ?? t.draft}`;

  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  const regular = await pdf.embedFont(fonts().regular, { subset: true });
  const bold = await pdf.embedFont(fonts().bold, { subset: true });
  const known = new Set(regular.getCharacterSet());
  // A character the font lacks (an emoji in a product name) would be drawn as the "missing" glyph, which PDF/A forbids.
  const clean = (s: string): string => [...s.replace(/[\u00a0\u202f]/g, ' ').replace(/\s+/g, ' ')].map((c) => (known.has(c.codePointAt(0)!) ? c : '?')).join('');
  const money = (n: number): string => clean(new Intl.NumberFormat(t.locale, { style: 'currency', currency: doc.currency }).format(n));
  const num = (n: number): string => clean(new Intl.NumberFormat(t.locale, { maximumFractionDigits: 4 }).format(n));
  const day = (iso: string): string => clean(new Intl.DateTimeFormat(t.locale, { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${iso}T12:00:00Z`)));

  const pages: PDFPage[] = [];
  let page!: PDFPage;
  let y = 0;
  const newPage = (): void => {
    page = pdf.addPage([W, H]);
    pages.push(page);
    y = H - M;
  };
  const text = (s: string, x: number, at: number, o: { font?: PDFFont; size?: number; color?: ReturnType<typeof rgb>; right?: boolean } = {}): void => {
    const font = o.font ?? regular;
    const size = o.size ?? 9;
    const str = clean(s);
    page.drawText(str, { x: o.right ? x - font.widthOfTextAtSize(str, size) : x, y: at, size, font, color: o.color ?? INK });
  };
  const wrap = (s: string, width: number, font = regular, size = 9): string[] => {
    const out: string[] = [];
    for (const para of s.split(/\r?\n/)) {
      let line = '';
      for (const word of clean(para).split(' ')) {
        const next = line ? `${line} ${word}` : word;
        if (line && font.widthOfTextAtSize(next, size) > width) {
          out.push(line);
          line = word;
        } else line = next;
      }
      out.push(line);
    }
    return out;
  };
  const rule = (at: number): void => void page.drawLine({ start: { x: M, y: at }, end: { x: W - M, y: at }, thickness: 0.6, color: RULE });
  /** Room for `need` points, or a new page. */
  const room = (need: number): void => {
    if (y - need < M + 40) newPage();
  };

  newPage();

  // Seller, and what this document is. The logo, if any, sits above the name, no taller than 48 pt nor wider than 180 pt.
  text(credit ? t.credit : t.invoice, W - M, y - 6, { font: bold, size: 18, right: true });
  if (draft) text(t.draft, W - M, y - 24, { font: bold, size: 11, color: rgb(0.75, 0.3, 0.15), right: true });
  const image = logo?.length ? await pdf.embedPng(logo).catch(() => null) : null;
  if (image) {
    const { width, height } = image.scaleToFit(180, 48);
    page.drawImage(image, { x: M, y: y - height, width, height });
    y -= height + 14;
  }
  text(seller.name, M, y - 4, { font: bold, size: 14 });
  [seller.street, seller.street2, `${seller.postalCode} ${seller.city}`.trim(), seller.country !== doc.buyer.country ? seller.country : ''].filter(Boolean).forEach((l, i) => text(l, M, y - 20 - i * 12, { color: MUTED }));
  y -= 80;

  // Buyer on the left, the invoice's own details on the right.
  const b = doc.buyer;
  const buyerLines = [b.name, b.street, b.street2, `${b.postalCode} ${b.city}`.trim(), b.country !== seller.country ? b.country : '', b.vatNumber ? `${t.vatId} ${b.vatNumber}` : ''].filter(Boolean);
  buyerLines.forEach((l, i) => text(l, M, y - i * 13, { font: i === 0 ? bold : regular, size: 10 }));
  const meta: [string, string][] = [
    [t.number, doc.number ?? t.draft],
    [t.date, day(doc.issueDate)],
    ...(doc.deliveryDate ? ([[t.delivered, day(doc.deliveryDate)]] as [string, string][]) : []),
    ...(!credit && doc.dueDate ? ([[t.due, day(doc.dueDate)]] as [string, string][]) : []),
    ...(doc.buyerReference ? ([[t.yourRef, doc.buyerReference]] as [string, string][]) : []),
    ...(doc.orderReference ? ([[t.order, doc.orderReference]] as [string, string][]) : []),
    ...(credit && doc.invoiceRef ? ([[t.corrects, `${doc.invoiceRef.number} ${t.of} ${day(doc.invoiceRef.issueDate)}`]] as [string, string][]) : []),
  ];
  meta.forEach(([label, value], i) => {
    text(label, 340, y - i * 13, { color: MUTED });
    text(value, W - M, y - i * 13, { right: true });
  });
  y -= Math.max(buyerLines.length, meta.length) * 13 + 28;

  // Lines.
  const col = { pos: M, desc: M + 28, qty: 345, price: 420, vat: 465, net: W - M };
  const head = (): void => {
    text(t.pos, col.pos, y, { font: bold, size: 8, color: MUTED });
    text(t.description, col.desc, y, { font: bold, size: 8, color: MUTED });
    text(t.qty, col.qty, y, { font: bold, size: 8, color: MUTED, right: true });
    text(t.price, col.price, y, { font: bold, size: 8, color: MUTED, right: true });
    text(t.vat, col.vat, y, { font: bold, size: 8, color: MUTED, right: true });
    text(t.net, col.net, y, { font: bold, size: 8, color: MUTED, right: true });
    rule(y - 5);
    y -= 18;
  };
  head();
  doc.lines.forEach((l, i) => {
    const desc = wrap(l.description, col.qty - 50 - col.desc);
    if (y - desc.length * 12 < M + 40) {
      newPage();
      head();
    }
    text(String(i + 1), col.pos, y);
    desc.forEach((d, n) => text(d, col.desc, y - n * 12));
    text(num(l.quantity), col.qty, y, { right: true });
    text(money(l.unitPrice), col.price, y, { right: true });
    text(l.vatCategory === 'S' ? `${num(l.vatRate)} %` : '-', col.vat, y, { right: true });
    text(money(totals.lines[i]!), col.net, y, { right: true });
    y -= desc.length * 12 + 6;
  });
  rule(y + 4);
  y -= 12;

  // Totals.
  room(30 + totals.breakdown.length * 13);
  const sum = (label: string, value: string, strong = false): void => {
    text(label, 340, y, { font: strong ? bold : regular, size: strong ? 11 : 9, color: strong ? INK : MUTED });
    text(value, W - M, y, { font: strong ? bold : regular, size: strong ? 11 : 9, right: true });
    y -= strong ? 18 : 13;
  };
  sum(t.netTotal, money(totals.taxExclusive));
  for (const g of totals.breakdown) if (g.category === 'S') sum(`${t.vatAt} ${num(g.rate)} %`, money(g.tax));
  y -= 3;
  sum(credit ? t.credited : t.total, money(totals.payable), true);

  // Why there is no VAT, where there is none; then the notes.
  const reasons = [...new Set(totals.breakdown.filter((g) => g.category !== 'S').map((g) => exemptionText(g.category, seller) || VAT_CATEGORY_LABELS[g.category]))];
  const mention = seller.smallBusinessExempt ? smallBusinessMention(seller.country) : '';
  const notes = [...new Set([...reasons, mention, doc.note, seller.defaultNote].filter(Boolean))];
  y -= 8;
  for (const n of notes) {
    const ls = wrap(n, W - 2 * M);
    room(ls.length * 12 + 6);
    ls.forEach((l, k) => text(l, M, y - k * 12));
    y -= ls.length * 12 + 6;
  }

  // How to pay.
  if (!credit && seller.iban) {
    room(44);
    y -= 6;
    text(doc.dueDate ? `${t.payBy} ${day(doc.dueDate)}:` : `${t.payTo}:`, M, y);
    text(`IBAN ${seller.iban.replace(/\s+/g, '').replace(/(.{4})/g, '$1 ').trim()}${seller.bic ? `  ·  BIC ${seller.bic}` : ''}`, M, y - 13, { font: bold });
    if (doc.paymentReference) text(`${t.reference}: ${doc.paymentReference}`, M, y - 26);
  }

  // Footer on every page: who issued it and how to reach them.
  const foot = [seller.name, [seller.street, seller.street2, `${seller.postalCode} ${seller.city}`.trim()].filter(Boolean).join(', '), seller.vatNumber ? `${t.vatId} ${seller.vatNumber}` : '', seller.taxNumber ? `${t.taxNo} ${seller.taxNumber}` : '', seller.email, seller.phone]
    .filter(Boolean)
    .join('  ·  ');
  pages.forEach((p, i) => {
    page = p;
    rule(M + 22);
    wrap(foot, W - 2 * M - 60, regular, 7).slice(0, 2).forEach((l, k) => text(l, M, M + 12 - k * 9, { size: 7, color: MUTED }));
    text(`${t.page} ${i + 1} / ${pages.length}`, W - M, M + 12, { size: 7, color: MUTED, right: true });
  });

  // ── What makes it Factur-X ────────────────────────────────────────────────
  const cii = new TextEncoder().encode(invoiceCii(doc, seller));
  await pdf.attach(cii, 'factur-x.xml', { mimeType: 'text/xml', description: 'Factur-X invoice', creationDate: when, modificationDate: when, afRelationship: AFRelationship.Alternative });

  pdf.setTitle(title);
  pdf.setAuthor(seller.name);
  pdf.setProducer('Zollify');
  pdf.setCreator('Zollify');
  pdf.setCreationDate(when);
  pdf.setModificationDate(when);
  const ctx = pdf.context;
  const meta8 = new TextEncoder().encode(xmp(title, seller.name, when.toISOString().replace(/\.\d{3}Z$/, 'Z')));
  pdf.catalog.set(PDFName.of('Metadata'), ctx.register(ctx.stream(meta8, { Type: 'Metadata', Subtype: 'XML' })));
  const profile = ctx.register(ctx.flateStream(srgbProfile(), { N: 3 }));
  const intent = ctx.register(ctx.obj({ Type: 'OutputIntent', S: 'GTS_PDFA1', OutputConditionIdentifier: PDFString.of('sRGB'), Info: PDFString.of('sRGB'), DestOutputProfile: profile }));
  pdf.catalog.set(PDFName.of('OutputIntents'), ctx.obj([intent]));
  const id = PDFHexString.of(createHash('md5').update(cii).digest('hex'));
  ctx.trailerInfo.ID = ctx.obj([id, id]);

  return pdf.save({ useObjectStreams: false });
}
