import { beforeEach, describe, expect, it } from 'vitest';
import type { SaleEvent } from '@zollify/sdk';
import { forgetLineDetails, lineDetailOf, lineDetails, refreshLineDetails, registerLineDescriber } from '../core/line-details';
import { saleToTransaction } from '../core/transactions';

/**
 * Who a sale line was for is asked of its module, live - never read from the
 * sale, which holds only a `ref`.
 */

const member = { ref: { moduleId: 'loyalty', kind: 'member', id: 'm1' } };
const signup = { ref: { moduleId: 'consignment', kind: 'workshop-signup', id: 's1' } };

beforeEach(() => forgetLineDetails());

describe('line details', () => {
  it('asks each module for its own refs only, once for all of them', async () => {
    const asked: string[][] = [];
    const off = registerLineDescriber('loyalty', async (refs) => {
      asked.push(refs.map((r) => r.id));
      return { m1: { person: 'Annelies' } };
    });
    const details = await lineDetails([member, signup, {}, member]);
    expect(details).toEqual([{ person: 'Annelies' }, null, null, { person: 'Annelies' }]);
    expect(asked).toEqual([['m1']]);
    off();
  });

  it('says nothing once the module no longer knows the person', async () => {
    let known: Record<string, { person: string }> = { m1: { person: 'Annelies' } };
    const off = registerLineDescriber('loyalty', async () => known);
    await refreshLineDetails([member], 1_000);
    expect(lineDetailOf(member)?.person).toBe('Annelies');
    known = {};
    // Asked again once the answer is no longer fresh.
    await refreshLineDetails([member], 1_000 + 6 * 60_000);
    expect(lineDetailOf(member)).toBeNull();
    off();
  });

  it('keeps what it knew when a module cannot be reached', async () => {
    let fail = false;
    const off = registerLineDescriber('loyalty', async () => {
      if (fail) throw new Error('offline');
      return { m1: { person: 'Annelies' } };
    });
    await refreshLineDetails([member], 1_000);
    fail = true;
    await refreshLineDetails([member], 1_000 + 6 * 60_000);
    expect(lineDetailOf(member)?.person).toBe('Annelies');
    off();
  });
});

describe('a recorded sale', () => {
  it('holds the neutral line name and the ref, and nothing a module said only to the seller', () => {
    const sale = {
      saleId: 's1',
      eventId: 'ev',
      at: 1,
      currency: 'EUR',
      total: 0,
      lines: [{ productId: 'module:loyalty:member', sku: null, name: 'Loyalty card - Ink Club', qty: 1, unitPrice: 0, lineTotal: 0, taxRate: null, ref: member.ref, person: 'Annelies Vandenberghe' }],
      payment: { provider: 'manual', approved: true, method: 'cash' },
    } as unknown as SaleEvent;
    const tx = saleToTransaction(sale, 'device-1');
    expect(JSON.stringify(tx)).not.toContain('Annelies');
    expect(tx.items[0]).toMatchObject({ title: 'Loyalty card - Ink Club', ref: member.ref });
  });
});
