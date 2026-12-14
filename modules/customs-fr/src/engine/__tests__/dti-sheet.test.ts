import { describe, expect, it } from 'vitest';
import { buildDtiSheetData, buildDtiSheetHtml } from '../dti-sheet';
import { defaultCustomsFrDeclarant, defaultCustomsFrMeta, type CustomsFrState } from '../model';

const state: CustomsFrState = {
  meta: { ...defaultCustomsFrMeta(), event: 'Zurich Pop Con', destinationCountry: 'CH', eori: 'FR123456789' },
  declarant: { ...defaultCustomsFrDeclarant(), companyName: 'Fox Prints' },
  products: [{ title: 'Art Print', tariffNo: '4911910000', weightG: 100, price: 25, amount: 10, soldQty: 3, soldValue: 75 }],
};

describe('DTI filing sheet', () => {
  it('declares a French temporary export under procedure 2300', () => {
    const boxes = new Map(buildDtiSheetData(state).boxes.map((b) => [b.no, b.lines]));
    expect(boxes.get('15a')).toEqual(['FR']);
    expect(boxes.get('17a')).toEqual(['CH']);
    expect(boxes.get('37')?.[0]).toMatch(/^2300/);
    expect(boxes.get('2')).toContain('EORI: FR123456789');
    expect(buildDtiSheetData({ ...state, meta: { ...state.meta, deco: 'DECO123' } }).boxes[0]).toMatchObject({ no: 'DECO', lines: ['DECO123'], missing: [] });
  });

  it('names the re-import code in the printable copy', () => {
    const html = buildDtiSheetHtml(state);
    expect(html).toContain('DTI filing sheet');
    expect(html).toContain('6123');
    expect(html).not.toMatch(/IAA-Plus|Hauptzollamt/);
  });
});

describe('DTI filing sheet - what is still missing', () => {
  it('names each required part with no value, and leaves optional boxes alone', () => {
    const bare: CustomsFrState = { ...state, declarant: defaultCustomsFrDeclarant(), meta: { ...state.meta, eori: '', destinationCountry: 'Switzerland' } };
    const boxes = new Map(buildDtiSheetData(bare).boxes.map((b) => [b.no, b]));
    expect(boxes.get('2')?.missing).toEqual(['name', 'street', 'postcode and city', 'EORI']);
    expect(boxes.get('17a')?.lines).toEqual(['CH']);
    expect(boxes.get('29')?.missing).toEqual(['office of exit']);
    expect(boxes.get('54')?.missing).toEqual(['place', 'declarant']);
    expect(boxes.get('7')?.missing).toEqual([]);
    expect(boxes.get('DECO')?.missing).toEqual(['DECO number']);
  });
});
