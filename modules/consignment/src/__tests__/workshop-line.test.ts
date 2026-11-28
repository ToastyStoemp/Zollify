import { describe, expect, it } from 'vitest';
import type { Sdk, TillLine } from '@zollify/sdk';
import { setSdk } from '../runtime';
import { describeSignupLines, workshopTillLine } from '../line-people';

/**
 * A workshop place sold at the till. The sale is kept for years and never
 * erased, so its line says which workshop and refers to the booking - the
 * participant's name is for the seller's screen only.
 */

const WORKSHOP = { title: 'Linocut for beginners', price: 35, hostConsignorId: 'c1', hostSharePct: 60 };
const SIGNUP = { id: 'su-91', name: 'Bartholomew Quist', seats: 2 };

/** What the till writes into the sale: everything but the seller-only `person`. */
const stored = ({ person: _person, ...line }: TillLine): string => JSON.stringify(line);

describe('the workshop place on a sale', () => {
  const line = workshopTillLine(WORKSHOP, SIGNUP);

  it('names the workshop, never the participant', () => {
    expect(line.name).toBe('Workshop place - Linocut for beginners');
    expect(stored(line)).not.toContain('Bartholomew');
    expect(stored(line)).not.toContain('Quist');
  });

  it('keeps what the books need: the quantity, the price, the split and the booking it settles', () => {
    expect(line).toMatchObject({ key: 'signup:su-91', qty: 2, unitPrice: 35, consignorId: 'c1', ref: { kind: 'workshop-signup', id: 'su-91' } });
  });

  it('still shows the seller who the place is for', () => {
    expect(line.person).toBe('Bartholomew Quist');
  });

  it('resolves the name for History from the server, and nothing for an erased booking', async () => {
    let known: Record<string, string> = { 'su-91': 'Bartholomew Quist' };
    setSdk({ http: { post: async () => ({ names: known }) } } as unknown as Sdk);
    expect(await describeSignupLines([{ kind: 'workshop-signup', id: 'su-91' }, { kind: 'space-rent', id: 'r1' }])).toEqual({ 'su-91': { person: 'Bartholomew Quist' } });
    known = {};
    expect(await describeSignupLines([{ kind: 'workshop-signup', id: 'su-91' }])).toEqual({});
  });
});
