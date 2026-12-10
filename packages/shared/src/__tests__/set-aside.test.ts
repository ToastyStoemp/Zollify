import { describe, expect, it } from 'vitest';
import { DEFAULT_SET_ASIDE_RATE, SetAsideSettingsSchema, setAside } from '../set-aside';

describe('what to put aside for taxes', () => {
  it('is the VAT collected plus the rate of the profit', () => {
    expect(setAside({ vat: 190, profit: 1000 }, 30)).toEqual({ vat: 190, income: 300, total: 490 });
  });

  it('keeps nothing back for income tax on a loss, but still the VAT', () => {
    expect(setAside({ vat: 57.5, profit: -200 }, 30)).toEqual({ vat: 57.5, income: 0, total: 57.5 });
  });

  it('rounds to the cent and keeps the rate between 0 and 90', () => {
    expect(setAside({ vat: 0, profit: 333.33 }, 25).income).toBe(83.33);
    expect(setAside({ vat: 0, profit: 100 }, 150).income).toBe(90);
    expect(setAside({ vat: 0, profit: 100 }, -5).income).toBe(0);
    expect(setAside({ vat: 0, profit: 100 }, Number.NaN).income).toBe(DEFAULT_SET_ASIDE_RATE);
  });

  it('starts at the default rate and refuses one out of range', () => {
    expect(SetAsideSettingsSchema.parse({})).toEqual({ incomeRate: DEFAULT_SET_ASIDE_RATE });
    expect(SetAsideSettingsSchema.safeParse({ incomeRate: 91 }).success).toBe(false);
    expect(SetAsideSettingsSchema.safeParse({ incomeRate: '30' }).success).toBe(false);
  });
});
