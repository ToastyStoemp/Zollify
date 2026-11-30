import { LOYALTY_MEMBER_LINE_KEY, LOYALTY_MEMBER_REF_KIND, loyaltyMemberLineName } from '@zollify/shared';
import type { SaleLineDetail, TillLine } from '@zollify/sdk';
import { api } from './api';

/**
 * Whose card a sale line stands for, for the seller's screen.
 *
 * The sale itself only holds the member's id. Their name is kept here in
 * memory for the cards read this session, so the line just rung up still
 * reads right offline, and is asked of the server otherwise - which knows
 * nobody once the member was erased.
 */

const seen = new Map<string, string>();

/** How a member shows on the seller's screen: their name, or the end of the card's code. */
export const memberLabel = (m: { name: string; code: string }): string => m.name || m.code.slice(-4);

/** A card was just read at this till. */
export function rememberMember(m: { id: string; name: string; code: string }): void {
  seen.set(m.id, memberLabel(m));
}

/**
 * The zero-price line that puts a member on the sale. `name` is what the sale
 * keeps for good - the programme, nobody's name; `person` is for the seller's
 * cart only; `ref` is how the member is found again while they exist.
 */
export function memberTillLine(programme: string, m: { id: string; name: string; code: string }): TillLine {
  rememberMember(m);
  return { key: LOYALTY_MEMBER_LINE_KEY, name: loyaltyMemberLineName(programme), person: memberLabel(m), qty: 1, unitPrice: 0, ref: { kind: LOYALTY_MEMBER_REF_KIND, id: m.id } };
}

/** Erased on this device: forget them here too, at once. */
export function forgetMember(id: string): void {
  seen.delete(id);
}

/** The SDK's `describeLines` handler: names from the server, or from this session when it cannot be reached. */
export async function describeMemberLines(refs: { kind: string; id: string }[]): Promise<Record<string, SaleLineDetail>> {
  const ids = [...new Set(refs.map((r) => r.id))];
  const names = await api.names(ids).then((r) => r.names, () => Object.fromEntries(ids.flatMap((id) => (seen.has(id) ? [[id, seen.get(id)!]] : []))));
  return Object.fromEntries(Object.entries(names).map(([id, person]) => [id, { person }]));
}
