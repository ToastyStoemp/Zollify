import { COMMISSION_REF_KIND, commissionLineKey, commissionLineName, fmtPrice, round2 } from '@zollify/shared';
import type { TillLine } from '@zollify/sdk';

/**
 * A commission payment, as the till sells it. The line says what is paid and
 * refers to the commission by id. It holds no customer and no link: the
 * tracking page's address is the customer's secret, and a sale - copied to
 * every device, never erased - is no place for it (see line-links.ts).
 */
export function commissionTillLine(c: { id: string; title: string }, kind: string, amount: number): TillLine {
  return { key: commissionLineKey(c.id), name: commissionLineName(kind, c.title), qty: 1, unitPrice: amount, ref: { kind: COMMISSION_REF_KIND, id: c.id } };
}

/**
 * What to do when the seller taps "Add to the sale" for a commission. Pure, so
 * the rules are tested without a till: the cart holds one line per commission,
 * and a line that is already there is offered for replacement, not refused.
 */

export interface ChargeInput {
  amount: number;
  commissionCurrency: string;
  tillCurrency: string;
  /** The amount of this commission's line already in the cart, when there is one. */
  inCart: number | null;
}

export type ChargeDecision =
  | { kind: 'invalid'; message: string }
  /** The till works in another currency; nothing can be added. */
  | { kind: 'blocked'; message: string }
  | { kind: 'add' }
  /** The cart already holds this amount. */
  | { kind: 'unchanged'; message: string }
  /** A different amount is in the cart: ask, then swap it. */
  | { kind: 'replace'; title: string; message: string; confirm: string };

export function decideCharge(input: ChargeInput): ChargeDecision {
  const { amount, commissionCurrency, tillCurrency, inCart } = input;
  if (!(amount > 0)) return { kind: 'invalid', message: 'Enter an amount to charge.' };
  if (commissionCurrency !== tillCurrency) {
    return {
      kind: 'blocked',
      message: `This commission is in ${commissionCurrency}, but the till is working in ${tillCurrency}, so it cannot be added to this sale. Open the till for an event or store in ${commissionCurrency}.`,
    };
  }
  if (inCart === null) return { kind: 'add' };
  if (round2(inCart) === round2(amount)) return { kind: 'unchanged', message: `The sale already has ${fmtPrice(amount, commissionCurrency)} for this commission.` };
  return {
    kind: 'replace',
    title: 'Change the amount?',
    message: `The sale already has ${fmtPrice(inCart, commissionCurrency)} for this commission. Replace it with ${fmtPrice(amount, commissionCurrency)}?`,
    confirm: 'Replace',
  };
}
