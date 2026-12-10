import { beforeEach, describe, expect, it } from 'vitest';
import type { Sdk, SaleLineDetail } from '@zollify/sdk';
import type { Transaction } from '@zollify/shared';
import { setSdk } from '../runtime';
import { liveSaleLineLinks } from '../lib/after-sale';

/**
 * A sale holds no customer's link. What the receipt shows and prints as a QR
 * (a commission's tracking page) is asked of the line's module by its ref,
 * when the receipt is made - so it still works for a sale whose stored link
 * was cleaned out, and stops when the module has nothing to say.
 */

const PATH = '/p/commissions/k3Jx9QmZ7tYwB2nL5vRc8HdPfGs4AaUe';
const ref = { moduleId: 'commissions', kind: 'commission', id: 'cm-42' };
const sale = (item: Record<string, unknown>, revertedAt?: number) =>
  ({ items: [{ pid: 'p1', vid: null, title: 'Fox print', qty: 1, unitPrice: 5, lineTotal: 5 }, { pid: 'module:commission:cm-42', vid: null, title: 'Commission deposit - Dog portrait', qty: 1, unitPrice: 20, lineTotal: 20, ...item }], ...(revertedAt ? { revertedAt } : {}) }) as unknown as Transaction;

let details: (SaleLineDetail | null)[] | Error = [];
beforeEach(() => {
  details = [null, { link: { label: 'Follow your commission', path: PATH } }];
  setSdk({
    display: { publicUrl: (path: string) => `https://shop.example${path}` },
    till: {
      lineDetails: async () => {
        if (details instanceof Error) throw details;
        return details;
      },
    },
  } as unknown as Sdk);
});

describe('the pages a receipt points to', () => {
  it('come from the line\'s module when the sale holds no link', async () => {
    expect(await liveSaleLineLinks(sale({ ref }))).toEqual([{ label: 'Follow your commission', url: `https://shop.example${PATH}` }]);
  });

  it('are none once the module has nothing to say (the customer was erased), or cannot be asked', async () => {
    details = [null, null];
    expect(await liveSaleLineLinks(sale({ ref }))).toEqual([]);
    details = new Error('offline');
    expect(await liveSaleLineLinks(sale({ ref }))).toEqual([]);
  });

  it('are none on a cancelled sale', async () => {
    expect(await liveSaleLineLinks(sale({ ref }, 5))).toEqual([]);
  });

  it('still honour a link an older sale stored, until it is cleaned out', async () => {
    details = [null, null];
    expect(await liveSaleLineLinks(sale({ link: { label: 'Follow your commission', path: PATH } }))).toHaveLength(1);
  });
});
