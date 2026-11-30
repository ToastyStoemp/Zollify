import { z } from 'zod';
import { round2 } from './money';

/**
 * What to put aside for taxes: a rule of thumb, not a tax bill. Two parts:
 * the VAT the till collected, which was never the business's money and goes
 * to the tax office (the return takes off the VAT on costs, so the real bill
 * is usually lower - erring high is the safe side here), and a share of the
 * profit for income tax, at a rate the business picks. The rate is one
 * number for the whole profit because the real one depends on everything
 * else the owner earns, which the app does not know.
 *
 * Not tax advice - a tax advisor can say what rate fits.
 */

/** Percent of the profit kept back for income tax when nobody has picked one: a common rule of thumb for the self-employed. */
export const DEFAULT_SET_ASIDE_RATE = 30;

export const SetAsideSettingsSchema = z.object({
  /** Percent of the profit to keep back for income tax (and, in Germany, trade tax and the solidarity surcharge). */
  incomeRate: z.number().finite().min(0).max(90).default(DEFAULT_SET_ASIDE_RATE),
});
export type SetAsideSettings = z.infer<typeof SetAsideSettingsSchema>;

export interface SetAside {
  /** VAT collected on sales, owed to the tax office. */
  vat: number;
  /** The rate's share of the profit; nothing on a loss. */
  income: number;
  total: number;
}

/** What to keep back from a period's figures: its VAT collected and the rate's share of its profit. */
export function setAside(figures: { vat: number; profit: number }, incomeRate: number): SetAside {
  const rate = Math.min(90, Math.max(0, Number.isFinite(incomeRate) ? incomeRate : DEFAULT_SET_ASIDE_RATE));
  const vat = round2(Math.max(0, figures.vat));
  const income = round2(Math.max(0, figures.profit) * (rate / 100));
  return { vat, income, total: round2(vat + income) };
}
