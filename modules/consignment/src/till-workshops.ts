import { workshopPlaceOf, type Signup } from '@zollify/shared';
import type { SaleEvent } from '@zollify/sdk';
import { sendPlaceDetails, tillWorkshops } from './api';
import { walkInTillLine } from './line-people';
import { sdk } from './runtime';
import { BOOKING_BUDGET_MS, SHEET_BUDGET_MS, askAtTill } from './till-server';
import { holdDetail, markSold, placesLeft, readCopy, readPending, sendPending, toCopy, unsyncedPlaces, writeCopy, type CopiedWorkshop } from './lib/till-places';

/**
 * The Workshop sheet's data at the till, with a connection or without.
 *
 * With one, the server's list as today: workshops, places booked, and who
 * booked ahead and still has to pay. It is kept on the device (without the
 * people - lib/till-places.ts) each time. Without one, the kept copy: the
 * seller can still sell a place, sees how many were left when last checked,
 * and is told that may be out of date.
 *
 * Selling a place to someone at the counter is the same either way: the
 * place goes on the sale under a booking id minted here, and the server
 * books it when the sale syncs. Nothing waits on the server.
 */

export type TillWorkshopRow = CopiedWorkshop & { unpaid: Signup[]; left: number };

export interface TillWorkshopsView {
  rows: TillWorkshopRow[];
  /** From the server just now (true), or the copy kept on this device. */
  live: boolean;
  /** When the server gave the list. */
  at: number;
}

const store = () => sdk().config;

/** Places sold on this device that the server's count does not have yet. */
function withLocal(rows: (CopiedWorkshop & { unpaid: Signup[] })[], counted: string[]): TillWorkshopRow[] {
  const sold = unsyncedPlaces(sdk().data.transactions.recent(), counted);
  return rows.map((w) => ({ ...w, booked: w.booked + (sold.get(w.id) ?? 0), left: placesLeft(w, sold.get(w.id) ?? 0) }));
}

/**
 * The list for the store's till: the server's within the sheet's budget,
 * else the copy. Null when there is neither - the server is silent and this
 * device never opened the sheet with a connection. A refusal from the server
 * (it answered) is thrown on.
 */
export async function loadTillWorkshops(storeId: string, now = () => Date.now()): Promise<TillWorkshopsView | null> {
  try {
    const answer = await askAtTill(SHEET_BUDGET_MS, (signal) => tillWorkshops(storeId, signal));
    const at = now();
    const copy = toCopy(answer, at);
    void writeCopy(store(), storeId, copy);
    const unpaid = new Map(answer.workshops.map((w) => [w.id, w.unpaid]));
    return { rows: withLocal(copy.workshops.map((w) => ({ ...w, unpaid: unpaid.get(w.id) ?? [] })), copy.counted), live: true, at };
  } catch (err) {
    if (typeof (err as { status?: unknown } | null)?.status === 'number') throw err;
    const copy = await readCopy(store(), storeId);
    if (!copy) return null;
    // Booked ahead and unpaid is the server's to say: it is never kept here, so nobody is charged twice.
    return { rows: withLocal(copy.workshops.map((w) => ({ ...w, unpaid: [] })), copy.counted), live: false, at: copy.at };
  }
}

/**
 * Puts a place for someone at the counter in the cart. Their name shows in
 * the cart and is kept on this device until the server has the booking; the
 * sale only carries the workshop and the booking's id.
 */
export async function sellPlace(w: Pick<CopiedWorkshop, 'id' | 'title' | 'price' | 'hostConsignorId' | 'hostSharePct'>, who: { name: string; email: string; seats: number }): Promise<boolean> {
  const signupId = crypto.randomUUID();
  await holdDetail(store(), { id: signupId, name: who.name, email: who.email });
  return sdk().till.addLine(walkInTillLine(w, { signupId, name: who.name, seats: who.seats }));
}

/** A sale went through: the places on it are sold, so who they are for is due at the server. */
export function placesSold(sale: Pick<SaleEvent, 'lines'>): Promise<void> {
  const ids = sale.lines.map((l) => workshopPlaceOf(l)?.signupId).filter((id): id is string => !!id);
  return markSold(store(), ids);
}

let sending: Promise<number> | null = null;
/** Hands waiting details to the server, one go at a time; quietly tries again after the next sync when it cannot. */
export function sendDetails(budgetMs = BOOKING_BUDGET_MS): Promise<number> {
  sending ??= sendPending(store(), (details) => askAtTill(budgetMs, (signal) => sendPlaceDetails(details, signal)))
    .catch(() => 0)
    .finally(() => (sending = null));
  return sending;
}

/**
 * Before this device signs out and its data goes: hand the names over if the
 * server takes them within the budget, else say how many would be lost. A
 * place still in an unpaid cart is no loss - it was never sold.
 */
export async function signOutWarning(budgetMs: number): Promise<string | null> {
  if (!(await readPending(store())).some((d) => d.sold)) return null;
  await sendDetails(budgetMs);
  const left = (await readPending(store())).filter((d) => d.sold).length;
  if (!left) return null;
  return `${left} workshop ${left === 1 ? 'name has' : 'names have'} not reached the server yet and will be lost if you sign out now. The ${left === 1 ? 'place stays' : 'places stay'} booked, but nobody will know who ${left === 1 ? 'it is' : 'they are'} for.`;
}
