import { describe, expect, it } from 'vitest';
import { copyCost, filamentKey, gramsOf, gramsPerUnitOf, money, plateGrams, pricePerGram, wastedGrams, type Material } from './cost';
import { statusReport } from './farm';
import { newPrinter, type Plate } from './shared';

const pla = (unitCost?: number, unit = 'g'): Material => ({ id: 'mat-pla', name: 'PLA Black', type: 'filament', unit, onHand: 2500, onOrder: 0, ...(unitCost !== undefined ? { unitCost } : {}) });

describe('filament cost', () => {
  it('reads grams per unit from the material unit, a spool as a kilo', () => {
    expect(gramsPerUnitOf('g')).toBe(1);
    expect(gramsPerUnitOf('Grams')).toBe(1);
    expect(gramsPerUnitOf('kg')).toBe(1000);
    expect(gramsPerUnitOf('spool')).toBe(1000);
  });
  it('prices a gram by the filament name, any case, through its material', () => {
    const links = { [filamentKey(' PLA Black ')]: { material: 'mat-pla', gramsPerUnit: 1000 } };
    expect(pricePerGram('pla black', links, [pla(24, 'spool')])).toBe(0.024);
    expect(pricePerGram('PLA Red', links, [pla(24, 'spool')])).toBeNull();
    // A server that sends no price yet, or a material with nothing bought: no price.
    expect(pricePerGram('PLA Black', links, [pla()])).toBeNull();
    expect(pricePerGram('PLA Black', links, [pla(0)])).toBeNull();
  });
  it("takes the slicer's grams, else guesses from the volume", () => {
    expect(gramsOf({ grams: 12.3, volume: 99_999 })).toBe(12.3);
    // 10 cm³ of PLA at 40% filled: about 5 g.
    expect(gramsOf({ volume: 10_000 })).toBe(5);
    const plate = { parts: [{ modelId: 'a' }, { modelId: 'a' }, { modelId: 'b' }] } as Pick<Plate, 'grams' | 'parts'>;
    expect(plateGrams(plate, [{ id: 'a', grams: 4, volume: 0 }, { id: 'b', volume: 10_000 }])).toBe(13);
    expect(plateGrams({ ...plate, grams: 40 }, [])).toBe(40);
  });
  it('counts a failed plate as far as it got, nothing when it never started', () => {
    expect(wastedGrams(120, 25)).toBe(30);
    expect(wastedGrams(120, undefined)).toBe(0);
    expect(wastedGrams(120, 140)).toBe(120);
  });
  it('splits a print over the copies it makes', () => {
    expect(copyCost({ grams: 8, volume: 0, yield: 4 }, 0.025)).toBe(0.05);
  });
  it('writes money in the account currency', () => {
    expect(money(3.1, 'CHF')).toMatch(/CHF.*3\.10|3\.10.*CHF/);
  });
  it('reports what plates cost, and the currency, to Zollify', () => {
    const plate: Plate = { id: 'p', n: 1, printerId: 'x', filament: 'PLA', parts: [], items: {}, state: 'queued', minutes: 30, grams: 100 };
    const r = statusReport([{ ...newPrinter('x') }], {}, [plate], {}, [], { currency: 'EUR', price: () => ({ grams: 100.04, cost: 2.4567 }) });
    expect(r.currency).toBe('EUR');
    expect(r.plates[0]).toMatchObject({ grams: 100, cost: 2.46 });
    expect(statusReport([], {}, [plate], {}, [], { currency: 'euro', price: () => ({ cost: NaN }) }).plates[0]).not.toHaveProperty('cost');
  });
});
