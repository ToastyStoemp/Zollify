import { describe, expect, it } from 'vitest';
import type { Sdk } from '@zollify/sdk';
import { setSdk } from '../runtime';
import { commissionTillLine } from '../till-line';
import { describeCommissionLines, rememberTrackingPage } from '../line-links';

/**
 * A commission payment on a sale. The tracking page's address holds a token
 * that opens the customer's page to whoever has it; a sale reaches every
 * device of the account and is never erased, so the token must not be in it.
 */

const TOKEN = 'k3Jx9QmZ7tYwB2nL5vRc8HdPfGs4AaUe';
const COMMISSION = { id: 'cm-42', title: 'Dog portrait', customerName: 'Mirela Castellanos', publicPath: `/p/commissions/${TOKEN}` };

describe('the commission line on a sale', () => {
  const line = commissionTillLine(COMMISSION, 'Deposit', 15);
  const stored = JSON.stringify(line);

  it('says what is paid and refers to the commission by id', () => {
    expect(line).toEqual({ key: 'commission:cm-42', name: 'Commission deposit - Dog portrait', qty: 1, unitPrice: 15, ref: { kind: 'commission', id: 'cm-42' } });
  });

  it('carries no tracking token, no link and no customer', () => {
    expect(stored).not.toContain(TOKEN);
    expect(stored).not.toContain('/p/commissions/');
    expect(stored).not.toContain('Mirela');
    expect(line).not.toHaveProperty('link');
  });

  it('gives the receipt its tracking page through the signed-in route instead', async () => {
    setSdk({ http: { get: async () => ({ commissions: [COMMISSION], settings: {}, emailEnabled: false }) } } as unknown as Sdk);
    expect(await describeCommissionLines([{ kind: 'commission', id: 'cm-42' }])).toEqual({
      'cm-42': { link: { label: 'Follow your commission', path: COMMISSION.publicPath } },
    });
  });

  it('offline, knows only the commissions charged at this till this session', async () => {
    setSdk({ http: { get: async () => Promise.reject(new Error('offline')) } } as unknown as Sdk);
    rememberTrackingPage(COMMISSION);
    expect(Object.keys(await describeCommissionLines([{ kind: 'commission', id: 'cm-42' }, { kind: 'commission', id: 'other' }]))).toEqual(['cm-42']);
  });
});
