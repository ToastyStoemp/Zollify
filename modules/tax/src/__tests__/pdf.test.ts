import { writeFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { Cluster, Txn } from '../engine/types';

vi.mock('../runtime', () => ({
  sdk: () => ({ account: () => ({ profile: { artist: { companyName: 'Atelier Fuchs', street: 'Torstr. 1', postCodeCity: '10115 Berlin', vatId: 'DE123456789' } } }) }),
}));
vi.mock('../state', () => ({ domesticVat: { value: 19 } }));

const { clusterPdf, voucherLines } = await import('../engine/pdf');

const day = (d: number): number => new Date(2026, 11, d, 14, 30).getTime();
const pay = (id: string, at: number, amount: number): Txn => ({ id, at, type: 'Payment', amount, currency: 'EUR', terminal: 'T1', card: 'VISA', ref: `R${id}`, desc: '', source: 'sumup' });

describe('the voucher block on a report', () => {
  it('states number, date, period, net, VAT and total the German way', () => {
    expect(voucherLines({ income: true, number: 'C12_P', date: day(6), start: day(5), end: day(6), grossByRate: new Map([[19, 1428]]) })).toEqual([
      ['Belegart', 'Einnahme'],
      ['Rechnungsnummer', 'C12_P'],
      ['Rechnungsdatum', '06.12.2026'],
      ['Leistungszeitraum', '05.12.2026 - 06.12.2026'],
      ['Nettobetrag 19 %', '1.200,00 EUR'],
      ['Umsatzsteuer 19 %', '228,00 EUR'],
      ['Gesamtbetrag', '+1.428,00 EUR'],
    ]);
  });

  it('leaves VAT out where none is charged, and names the untaxed part beside a taxed one', () => {
    expect(voucherLines({ income: false, number: 'F', date: day(1), start: day(1), end: day(1), grossByRate: new Map([[0, 12.5]]) }).map(([l]) => l)).toEqual(['Belegart', 'Rechnungsnummer', 'Rechnungsdatum', 'Leistungszeitraum', 'Gesamtbetrag']);
    const mixed = voucherLines({ income: true, number: 'M', date: day(1), start: day(1), end: day(1), grossByRate: new Map([[0, 100], [19, 119]]) });
    expect(mixed).toContainEqual(['Ohne Umsatzsteuer', '100,00 EUR']);
    expect(mixed.at(-1)).toEqual(['Gesamtbetrag', '+219,00 EUR']);
  });

  it('renders a cluster report', async () => {
    const payments = [pay('1', day(5), 1000), pay('2', day(6), 428)];
    const c = { uid: 'u', clusterID: 'C12', device: 'SumUp Solo', txns: payments, customName: 'Dokomi', country: 'Germany', cashAmount: 0, cashNote: '', isOnlineCluster: false, matchedEvent: null, bookedVoucherId: null, payments, fees: [], totalPay: 1428, totalFee: 0, net: 1428, start: day(5), end: day(6) } as Cluster;
    const out = await clusterPdf(c, 'payments');
    expect(out.filename).toBe('C12_P.pdf');
    expect(out.bytes.length).toBeGreaterThan(1000);
    // To look at the result: REPORT_PDF_OUT=some/file.pdf npx vitest run pdf.test
    if (process.env.REPORT_PDF_OUT) writeFileSync(process.env.REPORT_PDF_OUT, out.bytes);
  });
});
