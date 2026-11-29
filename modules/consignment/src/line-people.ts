import { SIGNUP_REF_KIND, signupLineKey, workshopLineSplit, workshopPlaceLineKey, workshopPlaceLineName, type Signup, type Workshop } from '@zollify/shared';
import type { SaleLineDetail, TillLine } from '@zollify/sdk';
import { sdk } from './runtime';

/**
 * Who a workshop place on a sale was for, for the seller's screen.
 *
 * The sale only refers to the booking by id. The participant's name is read
 * from the server, which has nothing to say once the booking was erased; the
 * places charged this session are remembered so the line reads right offline.
 */

const seen = new Map<string, string>();

/** A place was just put in the cart at this till. */
export function rememberParticipant(s: { id: string; name: string }): void {
  if (s.name) seen.set(s.id, s.name);
}

/**
 * A booked place, as the till sells it. `name` is what the sale keeps for
 * good - the workshop, nobody's name; `person` is for the seller's cart only;
 * `ref` is how the booking is found again while it exists.
 */
export function workshopTillLine(w: Pick<Workshop, 'title' | 'price' | 'hostConsignorId' | 'hostSharePct'>, s: Pick<Signup, 'id' | 'name' | 'seats'>): TillLine {
  rememberParticipant(s);
  return {
    key: signupLineKey(s.id),
    name: workshopPlaceLineName(w.title),
    person: s.name,
    qty: s.seats,
    unitPrice: w.price,
    ...workshopLineSplit(w),
    ref: { kind: SIGNUP_REF_KIND, id: s.id },
  };
}

/**
 * A place for someone with no booking yet, as the till sells it - with a
 * connection or without. `signupId` is minted at the till; the server books
 * the place under it when the sale syncs. As above, the sale keeps the
 * workshop and the booking's id, never the name.
 */
export function walkInTillLine(
  w: Pick<Workshop, 'id' | 'title' | 'price' | 'hostConsignorId' | 'hostSharePct'>,
  p: { signupId: string; name: string; seats: number },
): TillLine {
  rememberParticipant({ id: p.signupId, name: p.name });
  return {
    key: workshopPlaceLineKey(w.id, p.signupId),
    name: workshopPlaceLineName(w.title),
    person: p.name,
    qty: p.seats,
    unitPrice: w.price,
    ...workshopLineSplit(w),
    ref: { kind: SIGNUP_REF_KIND, id: p.signupId },
  };
}

const fromMemory = (ids: string[]): Record<string, string> => Object.fromEntries(ids.flatMap((id) => (seen.has(id) ? [[id, seen.get(id)!]] : [])));

/** The SDK's `describeLines` handler. Only bookings are people; a rental's line names a business partner already. */
export async function describeSignupLines(refs: { kind: string; id: string }[]): Promise<Record<string, SaleLineDetail>> {
  const ids = [...new Set(refs.filter((r) => r.kind === SIGNUP_REF_KIND).map((r) => r.id))];
  if (!ids.length) return {};
  const names = await sdk().http.post<{ names: Record<string, string> }>('signups/names', { ids }).then((r) => r.names, () => fromMemory(ids));
  return Object.fromEntries(Object.entries(names).map(([id, person]) => [id, { person }]));
}
