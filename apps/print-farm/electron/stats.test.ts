import { describe, expect, it } from 'vitest';
import { farmHourly, fullCopyCost } from './cost';
import { costUpsert, itemPictures, type PulledOp } from './reduce';
import { failureStats, historyEntry, HISTORY_MAX, recordOutcome, type HistoryEntry } from './stats';
import type { Plate } from './shared';

const plate = (id: string, models: string[], extra: Partial<Plate> = {}): Plate => ({
  id,
  n: 1,
  printerId: 'x1c',
  filament: 'PLA',
  parts: models.map((modelId) => ({ modelId, x: 0, y: 0, rot: false, w: 10, h: 10 })),
  items: {},
  state: 'done',
  minutes: 60,
  ...extra,
});

describe('history', () => {
  it('keeps what a plate made, and why it failed', () => {
    expect(historyEntry(plate('p1', ['dragon', 'dragon', 'frog'], { usedGrams: 30, cost: 0.9, message: 'Cancelled' }), false, 1000)).toEqual({
      at: 1000, plateId: 'p1', printerId: 'x1c', ok: false, prints: { dragon: 2, frog: 1 }, minutes: 60, grams: 30, cost: 0.9, reason: 'Cancelled',
    });
  });
  it('lets a plate that ends again replace its last outcome, and keeps no more than its limit', () => {
    const a = historyEntry(plate('p1', ['dragon']), false, 1000);
    const b = historyEntry(plate('p1', ['dragon']), true, 2000);
    expect(recordOutcome(recordOutcome([], a), b)).toEqual([b]);
    const many = Array.from({ length: HISTORY_MAX }, (_, i) => historyEntry(plate(`p${i}`, ['x']), true, i));
    expect(recordOutcome(many, b)).toHaveLength(HISTORY_MAX);
  });
});

describe('failure rates', () => {
  const h = (ok: boolean, prints: Record<string, number>, at = 5000, extra: Partial<HistoryEntry> = {}): HistoryEntry => ({ at, plateId: `${Math.random()}`, printerId: 'x1c', ok, prints, minutes: 60, ...extra });
  it('counts prints per model and plates per printer, with a rate once there are enough', () => {
    const history = [h(true, { dragon: 4 }), h(false, { dragon: 2, frog: 1 }, 5000, { cost: 1.2, grams: 40, reason: 'Spaghetti' }), h(true, { frog: 1 })];
    const s = failureStats(history);
    expect(s.byModel.dragon).toEqual({ total: 6, failed: 2, rate: 2 / 6 });
    expect(s.byModel.frog).toEqual({ total: 2, failed: 1, rate: null });
    expect(s.byPrinter.x1c).toEqual({ total: 3, failed: 1, rate: null });
    expect(s.wasted).toEqual({ cost: 1.2, grams: 40, plates: 1 });
    expect(s.reasons).toEqual([{ reason: 'Spaghetti', count: 1 }]);
  });
  it('leaves out what ended before `since`', () => {
    expect(failureStats([h(false, { dragon: 1 }, 100), h(true, { dragon: 1 }, 5000)], 1000).byModel.dragon).toEqual({ total: 1, failed: 0, rate: null });
  });
});

describe('cost per copy', () => {
  const m = { grams: 20, volume: 0, yield: 2, minutes: 90 };
  it('adds filament and printer time, over the copies a print makes', () => {
    // 20 g at 0.02 = 0.40, 1.5 h at 0.30 = 0.45; over 2 copies.
    expect(fullCopyCost(m, 0.02, 0.3, null)).toEqual({ filament: 0.2, machine: 0.225, failure: 0, total: 0.425 });
  });
  it('spreads failed prints over the good ones, and stops at half failing', () => {
    expect(fullCopyCost(m, 0.02, 0.3, 0.2).total).toBeCloseTo(0.425 / 0.8, 4);
    expect(fullCopyCost(m, 0.02, 0.3, 0.9).total).toBeCloseTo(0.425 * 2, 4);
  });
  it('prices what it can, and says so when it can price nothing', () => {
    expect(fullCopyCost(m, null, 0.3, null)).toMatchObject({ filament: null, total: 0.225 });
    expect(fullCopyCost(m, null, null, 0.1)).toEqual({ filament: null, machine: null, failure: 0, total: null });
  });
  it('takes the farm hour from the printers in use that have one', () => {
    expect(farmHourly([{ enabled: true, hourlyRate: 0.2 }, { enabled: true, hourlyRate: 0.4 }, { enabled: false, hourlyRate: 9 }, { enabled: true }])).toBeCloseTo(0.3);
    expect(farmHourly([{ enabled: true }])).toBeNull();
  });
});

describe('product pictures and costs', () => {
  const ops: PulledOp[] = [
    { type: 'product.upsert', payload: { id: 'p1', title: 'Dragon', imageId: 'img-p', cost: 1, variants: [{ id: 'red', name: 'Red', imageId: 'img-red', cost: 2 }, { id: 'blue', name: 'Blue' }], updatedAt: 1 } },
    { type: 'product.upsert', payload: { id: 'p2', title: 'Frog', cost: 0.8, variants: [], updatedAt: 1 } },
    { type: 'image.meta', payload: { imageId: 'img-red', updatedAt: 1, thumbB64: 'old' } },
    { type: 'image.meta', payload: { imageId: 'img-red', updatedAt: 2, thumbB64: 'new' } },
  ];
  it("gives each item its variant's picture, else its product's, and its cost", () => {
    const { images, items } = itemPictures(ops);
    expect(images.get('img-red')).toBe('new');
    expect(items.get('p1:red')).toEqual({ imageId: 'img-red', cost: 2 });
    expect(items.get('p1:blue')).toEqual({ imageId: 'img-p', cost: undefined });
    expect(items.get('p2:')).toEqual({ imageId: undefined, cost: 0.8 });
  });
  it('sets the cost on the variant, or on a product without variants, rounded to the cent; nothing when it is already that', () => {
    const v = costUpsert(ops, 'p1:blue', 1.234, 99)!;
    expect(v.variants.find((x) => x.id === 'blue')?.cost).toBe(1.23);
    expect(v.variants.find((x) => x.id === 'red')?.cost).toBe(2);
    expect(v.updatedAt).toBe(99);
    expect(costUpsert(ops, 'p2:', 0.5, 99)).toMatchObject({ id: 'p2', cost: 0.5 });
    expect(costUpsert(ops, 'p2:', 0.801, 99)).toBeNull();
    expect(costUpsert(ops, 'gone:', 1, 99)).toBeNull();
  });
});
