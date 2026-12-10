import { beforeEach, describe, expect, it } from 'vitest';
import type { Sdk, SaleEvent } from '@zollify/sdk';
import { setSdk } from '../runtime';
import { addModuleLine, cart, checkout, clear } from '../cart';

/**
 * A module's line may say who it is for (`person`) - a loyalty member, a
 * workshop participant. The cart shows that to the seller; the sale, which is
 * kept for years and never erased, must not hold it.
 */

const emitted: SaleEvent[] = [];
const empty = (): unknown => new Proxy(() => [], { get: (_t, k) => (k === 'then' ? undefined : empty()), apply: () => [] });
const fake = new Proxy(
  {
    events: { emit: (_name: string, sale: SaleEvent) => emitted.push(sale), on: () => () => {} },
    data: new Proxy({ events: { sellLock: () => null, get: () => undefined, list: () => [] } } as Record<string, unknown>, { get: (t, k: string) => (k in t ? t[k] : empty()) }),
    fx: { latest: async () => null },
    config: { get: async () => undefined, set: async () => {} },
  } as Record<string, unknown>,
  { get: (t, k: string) => (k in t ? t[k] : empty()) },
) as unknown as Sdk;

beforeEach(() => {
  setSdk(fake);
  clear();
  emitted.length = 0;
  Object.assign(cart, { eventId: 'ev', baseCurrency: 'EUR', currency: 'EUR', exchangeRate: null, roundingIncrement: 0, priceOverrides: {}, tierOverrides: {} });
});

describe('who a module line is for', () => {
  const line = { key: 'signup:su-91', name: 'Workshop place - Linocut', person: 'Bartholomew Quist', qty: 2, unitPrice: 35, ref: { moduleId: 'consignment', kind: 'workshop-signup', id: 'su-91' } };

  it('is on the cart line, for the seller', () => {
    addModuleLine(line);
    expect(cart.lines[0]).toMatchObject({ name: 'Workshop place - Linocut', person: 'Bartholomew Quist' });
  });

  it('is nowhere in the sale that is recorded', async () => {
    addModuleLine(line);
    const outcome = await checkout('s1', { method: 'cash', legs: [{ kind: 'cash', amount: 70, provider: 'manual' }] });
    expect(outcome.approved).toBe(true);
    const sale = JSON.stringify(emitted[0]);
    expect(sale).not.toContain('Bartholomew');
    expect(sale).not.toContain('person');
    expect(emitted[0]!.lines[0]).toMatchObject({ name: 'Workshop place - Linocut', qty: 2, lineTotal: 70, ref: line.ref });
  });
});
