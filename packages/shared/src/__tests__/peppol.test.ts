import { describe, expect, it } from 'vitest';
import {
  PeppolSettingsSchema,
  isBelgianEnterpriseNumber,
  isIban,
  isStructuredReference,
  PeppolDocumentInputSchema,
  blocking,
  invoiceCii,
  normaliseBelgianVat,
  xrechnungProblems,
  partyFromTradeCustomer,
  peppolSellerFromProfile,
  resolvePeppolSettings,
  peppolTotals,
  peppolUbl,
  structuredReference,
  validatePeppol,
  type PeppolDocument,
} from '../index';

/** A valid enterprise number for any 8-digit base, by the mod-97 rule. */
const kbo = (base8: string): string => `${base8}${String(97 - (Number(base8) % 97)).padStart(2, '0')}`;
const SELLER_KBO = kbo('04031707');
const BUYER_KBO = kbo('08765432');

const seller = PeppolSettingsSchema.parse({
  name: 'Kunsthaus BV',
  vatNumber: `BE${SELLER_KBO}`,
  companyId: SELLER_KBO,
  street: 'Rue Haute 1',
  city: 'Brussels',
  postalCode: '1000',
  country: 'BE',
  peppolScheme: '0208',
  peppolId: SELLER_KBO,
  iban: 'BE68 5390 0754 7034',
});
const doc: PeppolDocument = {
  id: 'd1',
  kind: 'invoice',
  number: 'INV-2026-0001',
  status: 'issued',
  issueDate: '2026-10-06',
  dueDate: '2026-11-05',
  currency: 'EUR',
  buyer: { name: 'Café <Lumière> & Co', vatNumber: `BE${BUYER_KBO}`, companyId: BUYER_KBO, street: 'Meir 2', street2: '', city: 'Antwerp', postalCode: '2000', country: 'BE', email: '', peppolScheme: '0208', peppolId: BUYER_KBO, language: '' },
  buyerReference: 'PO-77',
  orderReference: '',
  lines: [
    { description: 'Fox print A4', quantity: 2, unitCode: 'C62', unitPrice: 100, vatCategory: 'S', vatRate: 21 },
    { description: 'Art book', quantity: 1, unitCode: 'C62', unitPrice: 49.99, vatCategory: 'S', vatRate: 6 },
  ],
  note: '',
  invoiceRef: null,
  saleId: null,
  paymentReference: structuredReference(20260001),
  createdAt: 0,
  updatedAt: 0,
  issuedAt: 0,
};

describe('Belgian numbers', () => {
  it('checks enterprise and VAT numbers by mod 97', () => {
    expect(isBelgianEnterpriseNumber(SELLER_KBO)).toBe(true);
    expect(isBelgianEnterpriseNumber(`${SELLER_KBO.slice(0, 9)}${(Number(SELLER_KBO[9]) + 1) % 10}`)).toBe(false);
    expect(normaliseBelgianVat(`be ${SELLER_KBO.slice(0, 4)}.${SELLER_KBO.slice(4, 7)}.${SELLER_KBO.slice(7)}`)).toBe(`BE${SELLER_KBO}`);
    expect(normaliseBelgianVat('BE0123456789')).toBeNull();
    // Old 9-digit numbers lost their leading 0.
    expect(normaliseBelgianVat(SELLER_KBO.slice(1))).toBe(`BE${SELLER_KBO}`);
  });

  it('makes and checks structured payment references, and IBANs', () => {
    const ref = structuredReference(20260001);
    expect(ref).toMatch(/^\+\+\+\d{3}\/\d{4}\/\d{5}\+\+\+$/);
    expect(isStructuredReference(ref)).toBe(true);
    expect(isStructuredReference(ref.replace(/\d(?=\+\+\+$)/, (d) => String((Number(d) + 1) % 10)))).toBe(false);
    expect(isIban('BE68 5390 0754 7034')).toBe(true);
    expect(isIban('BE68 5390 0754 7035')).toBe(false);
  });
});

describe('totals', () => {
  it('rounds line nets, then VAT per rate on the sums', () => {
    const t = peppolTotals(doc.lines);
    expect(t).toMatchObject({ lineExtension: 249.99, tax: 45, taxInclusive: 294.99, payable: 294.99 });
    expect(t.breakdown).toEqual([
      { category: 'S', rate: 21, taxable: 200, tax: 42 },
      { category: 'S', rate: 6, taxable: 49.99, tax: 3 },
    ]);
  });
});

describe('validation', () => {
  it('passes a complete invoice', () => {
    expect(validatePeppol(doc, seller)).toEqual([]);
  });

  it('catches what Peppol would reject', () => {
    const problems = validatePeppol(
      { ...doc, buyerReference: '', buyer: { ...doc.buyer, peppolId: '' }, lines: [{ ...doc.lines[0]!, vatCategory: 'S', vatRate: 0 }] },
      { ...seller, iban: 'BE00 0000' },
    ).map((p) => p.rule);
    expect(problems).toEqual(expect.arrayContaining(['PEPPOL-EN16931-R003', 'PEPPOL-EN16931-R010', 'BR-S-05', 'BR-50']));
  });

  it('requires the exemption on every line for a small business, and a reference for a credit note', () => {
    const small = { ...seller, smallBusinessExempt: true, vatNumber: '' };
    expect(validatePeppol(doc, small).map((p) => p.rule)).toContain('BE-56BIS');
    const exempt = { ...doc, lines: doc.lines.map((l) => ({ ...l, vatCategory: 'E' as const, vatRate: 0 })) };
    expect(validatePeppol(exempt, small)).toEqual([]);
    expect(validatePeppol({ ...doc, kind: 'credit' }, seller).map((p) => p.rule)).toContain('BR-55');
  });
});

describe('UBL', () => {
  it('writes a BIS 3.0 invoice with escaped text and matching totals', () => {
    const xml = peppolUbl(doc, seller);
    expect(xml).toContain('<cbc:CustomizationID>urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0</cbc:CustomizationID>');
    expect(xml).toContain('<cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>');
    expect(xml).toContain(`<cbc:EndpointID schemeID="0208">${BUYER_KBO}</cbc:EndpointID>`);
    expect(xml).toContain('Café &lt;Lumière&gt; &amp; Co');
    expect(xml).toContain('<cbc:PayableAmount currencyID="EUR">294.99</cbc:PayableAmount>');
    expect(xml).toContain('<cbc:PriceAmount currencyID="EUR">49.99</cbc:PriceAmount>');
    expect(xml).toContain(`<cbc:CompanyID>BE${SELLER_KBO}</cbc:CompanyID>`);
    expect(xml).toContain('<cbc:PaymentID>+++');
  });

  it('writes a credit note referring to its invoice, and the small-business mention', () => {
    const xml = peppolUbl(
      { ...doc, kind: 'credit', number: 'CN-2026-0001', invoiceRef: { number: 'INV-2026-0001', issueDate: '2026-10-06' }, lines: doc.lines.map((l) => ({ ...l, vatCategory: 'E' as const, vatRate: 0 })) },
      { ...seller, smallBusinessExempt: true, vatNumber: '' },
    );
    expect(xml).toContain('<CreditNote xmlns="urn:oasis:names:specification:ubl:schema:xsd:CreditNote-2"');
    expect(xml).toContain('<cbc:CreditNoteTypeCode>381</cbc:CreditNoteTypeCode>');
    expect(xml).toContain('<cbc:CreditedQuantity unitCode="C62">2</cbc:CreditedQuantity>');
    expect(xml).toContain('<cbc:ID>INV-2026-0001</cbc:ID>');
    expect(xml).toContain('art. 56bis');
    // An exempt Belgian seller still states its VAT number (BR-E-02), derived from the enterprise number.
    const supplier = xml.slice(xml.indexOf('<cac:AccountingSupplierParty>'), xml.indexOf('</cac:AccountingSupplierParty>'));
    expect(supplier).toContain(`<cbc:CompanyID>BE${SELLER_KBO}</cbc:CompanyID>`);
    expect(xml.match(/<cbc:Note>/g)).toHaveLength(1);
  });
});

describe('a German seller', () => {
  const german = PeppolSettingsSchema.parse({ name: 'Atelier Fuchs', taxNumber: '12/345/67890', street: 'Torstr. 1', city: 'Berlin', postalCode: '10115', country: 'DE', iban: 'DE89 3704 0044 0532 0130 00', smallBusinessExempt: true });
  const consumer = { name: 'Erika Muster', vatNumber: '', companyId: '', street: '', street2: '', city: '', postalCode: '', country: 'DE', email: 'erika@example.test', peppolScheme: '9930', peppolId: '', language: '' as const };
  const sale: PeppolDocument = { ...doc, buyer: consumer, buyerReference: '', deliveryDate: '2026-10-06', paymentReference: doc.number, lines: [{ description: 'Fox print', quantity: 1, unitCode: 'C62', unitPrice: 40, vatCategory: 'E', vatRate: 0 }] };

  it('invoices a consumer without Peppol, by §14 and §19 UStG', () => {
    expect(validatePeppol(sale, german)).toEqual([]);
    const rules = (d: PeppolDocument, s = german): string[] => validatePeppol(d, s).map((p) => p.rule);
    expect(rules(sale, { ...german, taxNumber: '' })).toContain('DE-14-TAX');
    expect(rules({ ...sale, deliveryDate: undefined })).toContain('DE-14-DELIVERY');
    expect(rules({ ...sale, lines: [{ ...sale.lines[0]!, vatCategory: 'S', vatRate: 19 }] })).toContain('DE-19');
    // Above 250 EUR the buyer's address is needed.
    expect(rules({ ...sale, lines: [{ ...sale.lines[0]!, unitPrice: 300 }] })).toContain('DE-14-BUYER');
    // A buyer with a Peppol address brings the Peppol rules back, as warnings: the invoice can still go as a file.
    const peppolBuyer = validatePeppol({ ...sale, buyer: { ...consumer, peppolId: 'DE123456789' } }, german);
    // (The XRechnung notes for a business buyer have their own test.)
    expect(peppolBuyer.map((p) => p.rule).filter((r) => !r.startsWith('BR-DE-'))).toEqual(['PEPPOL-EN16931-R020', 'PEPPOL-EN16931-R003']);
    expect(blocking(peppolBuyer)).toEqual([]);
    // No bank account is needed; a wrong one is still caught.
    expect(rules(sale, { ...german, iban: '' })).toEqual([]);
    expect(rules(sale, { ...german, iban: 'DE00 0000' })).toContain('BR-50');
  });

  it('writes the Steuernummer, the §19 mention and an email address where there is no Peppol one', () => {
    const xml = peppolUbl(sale, german);
    expect(xml).toContain('<cbc:CompanyID>12/345/67890</cbc:CompanyID>\n        <cac:TaxScheme><cbc:ID>FC</cbc:ID></cac:TaxScheme>');
    expect(xml).toContain('§19 UStG');
    expect(xml).not.toContain('56bis');
    expect(xml).toContain('<cbc:EndpointID schemeID="EM">erika@example.test</cbc:EndpointID>');
    expect(xml).toContain(`<cbc:PaymentID>${doc.number}</cbc:PaymentID>`);
  });

  it('checks where reverse-charge supplies and exports go', () => {
    const vat = { ...german, smallBusinessExempt: false, vatNumber: 'DE123456789' };
    const line = (vatCategory: 'K' | 'G') => [{ ...sale.lines[0]!, vatCategory, vatRate: 0 }];
    const to = (country: string, vatNumber = '') => ({ ...consumer, country, vatNumber, street: 'x', city: 'y', postalCode: 'z' });
    const rules = (d: PeppolDocument): string[] => validatePeppol(d, vat).map((p) => p.rule);
    expect(rules({ ...sale, lines: line('K'), buyer: to('NL', 'NL123456789B01') })).toEqual([]);
    expect(rules({ ...sale, lines: line('K'), buyer: to('CH', 'CHE123') })).toContain('BR-IC-02');
    expect(rules({ ...sale, lines: line('G'), buyer: to('CH') })).toEqual([]);
    expect(rules({ ...sale, lines: line('G'), buyer: to('FR') })).toContain('BR-G-EU');
    const xml = peppolUbl({ ...sale, lines: line('G'), buyer: to('CH') }, vat);
    expect(xml).toContain('Steuerfreie Ausfuhrlieferung');
  });

  it('reads the profile: a tax field that is no USt-IdNr. is the Steuernummer', () => {
    const base = { companyName: 'Atelier Fuchs', countryOfOrigin: 'Germany' };
    expect(resolvePeppolSettings({}, { ...base, vatId: '12/345/67890' })).toMatchObject({ country: 'DE', vatNumber: '', taxNumber: '12/345/67890', peppolScheme: '9930' });
    expect(resolvePeppolSettings({}, { ...base, vatId: 'DE 123456789' })).toMatchObject({ vatNumber: 'DE123456789', taxNumber: '' });
  });
});

describe('a half-filled draft', () => {
  it('saves as it is, and is held back only when issued', () => {
    const half = PeppolDocumentInputSchema.parse({ issueDate: '2026-10-06', dueDate: '', deliveryDate: '', buyer: { name: '', country: '' }, lines: [{ description: '', quantity: 0, unitPrice: 0 }] });
    expect(half).toMatchObject({ dueDate: undefined, deliveryDate: undefined });
    expect(validatePeppol(half, seller).map((p) => p.rule)).toEqual(expect.arrayContaining(['BR-07', 'BR-11', 'BR-25', 'BR-22']));
  });
});

describe('a wholesale customer as a buyer', () => {
  it('takes street, postcode and city from the address text', () => {
    expect(partyFromTradeCustomer({ company: 'Laden GmbH', email: 'a@b.test', vatNumber: 'DE123456789', enterpriseNumber: '', address: 'Hauptstr. 5\n10115 Berlin', country: 'DE' })).toMatchObject({
      name: 'Laden GmbH',
      street: 'Hauptstr. 5',
      postalCode: '10115',
      city: 'Berlin',
      country: 'DE',
      peppolId: '',
    });
    expect(partyFromTradeCustomer({ company: 'Winkel', email: '', vatNumber: '', enterpriseNumber: BUYER_KBO, address: '', country: 'BE' })).toMatchObject({ peppolScheme: '0208', peppolId: BUYER_KBO });
  });

  it('takes the lines between street and city as the building or unit', () => {
    expect(partyFromTradeCustomer({ company: 'Laden', email: '', vatNumber: '', enterpriseNumber: '', address: 'Hauptstr. 5\nGebäude B\n3. OG\n10115 Berlin', country: 'DE' })).toMatchObject({
      street: 'Hauptstr. 5',
      street2: 'Gebäude B, 3. OG',
      postalCode: '10115',
      city: 'Berlin',
    });
  });
});

describe('a second address line', () => {
  it('goes into the UBL and the CII after the street', () => {
    const buyer = { ...doc.buyer, street2: 'Unit 4' };
    expect(peppolUbl({ ...doc, buyer }, seller)).toContain('<cbc:StreetName>Meir 2</cbc:StreetName>\n        <cbc:AdditionalStreetName>Unit 4</cbc:AdditionalStreetName>');
    expect(invoiceCii({ ...doc, buyer }, seller)).toContain('<ram:LineOne>Meir 2</ram:LineOne><ram:LineTwo>Unit 4</ram:LineTwo>');
    expect(peppolUbl(doc, seller)).not.toContain('AdditionalStreetName');
  });

  it('comes from the business profile with the street', () => {
    expect(peppolSellerFromProfile({ street: 'Rue Haute 1', street2: 'Bte 3', postCodeCity: '1000 Brussels', countryOfOrigin: 'Belgium' })).toMatchObject({ street: 'Rue Haute 1', street2: 'Bte 3' });
  });
});

describe('the other formats of the same invoice', () => {
  const german = PeppolSettingsSchema.parse({ name: 'Atelier Fuchs', vatNumber: 'DE123456789', street: 'Torstr. 1', city: 'Berlin', postalCode: '10115', country: 'DE', email: 'hallo@fuchs.test', phone: '+49 30 1234567', iban: 'DE89 3704 0044 0532 0130 00' });
  const shop = { ...doc.buyer, name: 'Laden GmbH', vatNumber: 'DE987654321', companyId: '', street: 'Hauptstr. 5', city: 'Köln', postalCode: '50667', country: 'DE', email: 'rechnung@laden.test', peppolScheme: '9930', peppolId: '' };
  const inv: PeppolDocument = { ...doc, buyer: shop, deliveryDate: '2026-10-06', paymentReference: doc.number, lines: [{ description: 'Fox print <A4>', quantity: 2, unitCode: 'C62', unitPrice: 100, vatCategory: 'S', vatRate: 19 }] };

  it('writes an XRechnung: the same UBL under its own name, with the seller contact', () => {
    expect(xrechnungProblems(inv, german)).toEqual([]);
    expect(xrechnungProblems({ ...inv, buyerReference: '' }, { ...german, phone: '' }).map((p) => p.rule)).toEqual(['BR-DE-15', 'BR-DE-6']);
    const xml = peppolUbl(inv, german, 'xrechnung');
    expect(xml).toContain('<cbc:CustomizationID>urn:cen.eu:en16931:2017#compliant#urn:xeinkauf.de:kosit:xrechnung_3.0</cbc:CustomizationID>');
    expect(xml).toContain('<cac:Contact><cbc:Name>Atelier Fuchs</cbc:Name><cbc:Telephone>+49 30 1234567</cbc:Telephone><cbc:ElectronicMail>hallo@fuchs.test</cbc:ElectronicMail></cac:Contact>');
    expect(xml).toContain('<cbc:EndpointID schemeID="EM">rechnung@laden.test</cbc:EndpointID>');
    // Goods to another EU country: where they went has a city and postcode (BR-DE-10, BR-DE-11).
    const eu = peppolUbl({ ...inv, buyer: { ...shop, country: 'NL', vatNumber: 'NL123456789B01' }, lines: [{ ...inv.lines[0]!, vatCategory: 'K', vatRate: 0 }] }, german, 'xrechnung');
    expect(eu).toMatch(/<cac:DeliveryLocation>\s*<cac:Address>\s*<cbc:CityName>Köln<\/cbc:CityName>\s*<cbc:PostalZone>50667<\/cbc:PostalZone>/);
    // On a draft for a business buyer the gaps show as notes that stop nothing; a consumer's draft stays quiet.
    const notes = validatePeppol({ ...inv, buyerReference: '' }, german);
    expect(notes).toEqual([{ rule: 'BR-DE-15', level: 'warning', message: expect.stringMatching(/^If this buyer wants an XRechnung: the buyer's reference is missing/) }]);
    expect(blocking(notes)).toEqual([]);
    expect(validatePeppol({ ...inv, buyerReference: '', buyer: { ...shop, vatNumber: '' } }, german)).toEqual([]);
    // Without a bank account an XRechnung still names a means of payment (BR-DE-1).
    expect(peppolUbl(inv, { ...german, iban: '' }, 'xrechnung')).toContain('<cbc:PaymentMeansCode>1</cbc:PaymentMeansCode>');
    expect(peppolUbl(inv, { ...german, iban: '' })).not.toContain('PaymentMeans');
  });

  it('writes the CII a Factur-X PDF carries, with the same totals as the UBL', () => {
    const xml = invoiceCii(inv, german);
    expect(xml).toContain('<ram:ID>urn:cen.eu:en16931:2017</ram:ID>');
    expect(xml).toContain('<ram:TypeCode>380</ram:TypeCode>');
    expect(xml).toContain('<udt:DateTimeString format="102">20261006</udt:DateTimeString>');
    expect(xml).toContain('Fox print &lt;A4&gt;');
    expect(xml).toContain('<ram:ID schemeID="VA">DE123456789</ram:ID>');
    expect(xml).toContain('<ram:CalculatedAmount>38.00</ram:CalculatedAmount><ram:TypeCode>VAT</ram:TypeCode><ram:BasisAmount>200.00</ram:BasisAmount><ram:CategoryCode>S</ram:CategoryCode><ram:RateApplicablePercent>19</ram:RateApplicablePercent>');
    expect(xml).toContain('<ram:DuePayableAmount>238.00</ram:DuePayableAmount>');
    expect(xml).toContain('<ram:IBANID>DE89370400440532013000</ram:IBANID>');
    // The parts of the transaction come in the order the schema fixes.
    const order = ['IncludedSupplyChainTradeLineItem', 'ApplicableHeaderTradeAgreement', 'ApplicableHeaderTradeDelivery', 'ApplicableHeaderTradeSettlement'].map((t) => xml.indexOf(`<ram:${t}>`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    const creditNote = invoiceCii({ ...inv, kind: 'credit', invoiceRef: { number: 'INV-2026-0001', issueDate: '2026-10-06' } }, german);
    expect(creditNote).toContain('<ram:TypeCode>381</ram:TypeCode>');
    expect(creditNote).toContain('<ram:IssuerAssignedID>INV-2026-0001</ram:IssuerAssignedID>');
  });
});
