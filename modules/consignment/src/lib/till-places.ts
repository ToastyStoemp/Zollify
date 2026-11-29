import { workshopPlaceOf, type Signup, type Transaction, type Workshop } from '@zollify/shared';

/**
 * What the till keeps on the device so workshop places sell without a
 * connection - and nothing more.
 *
 * The workshops copy: the store's workshops as the server last listed them,
 * with how many places were booked and waiting then. Never who booked: the
 * list of people still to pay stays on the server (a stale one could be
 * charged twice, and names do not belong on a till for longer than a sale).
 * Selling a place needs only the workshop, so a till with no connection
 * sells from the copy, says it may be out of date, and the server books the
 * place when the sale syncs (apps/server consignment-till-places.ts).
 *
 * The details waiting to go: who a place sold here is for (name, optional
 * email), held until the server has the booking and takes them - the sale
 * itself never carries a name. Dropped once the server answers, after a day
 * when the sale never went through, and after 30 days in any case.
 *
 * Both live in the module's device-local config (`sdk().config`), never in
 * synced settings, and go when the module is unloaded.
 */

/** Device-local key/value storage, such as `sdk().config`. */
export interface DeviceStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

/** A workshop as the till sells it, without anyone's booking. */
export type CopiedWorkshop = Pick<
  Workshop,
  'id' | 'storeId' | 'title' | 'date' | 'time' | 'durationMin' | 'capacity' | 'price' | 'currency' | 'hostConsignorId' | 'hostSharePct' | 'cancelledAt'
> & { booked: number; waiting: number };

/** What the server answers for the till: the workshops, who still owes, and which till sales it has counted already. */
export interface TillWorkshopsAnswer {
  workshops: (Workshop & { booked: number; waiting?: number; unpaid: Signup[] })[];
  counted?: string[];
}

export interface WorkshopsCopy {
  /** When the server gave it. */
  at: number;
  workshops: CopiedWorkshop[];
  /** Sales with places the server had booked by then: counted in `booked` already. */
  counted: string[];
}

export const copyKey = (storeId: string): string => `tillWorkshops:${storeId}`;

/** Only what selling a place needs - picked field by field, so a name can never slip into the copy. */
export function toCopy(answer: TillWorkshopsAnswer, at: number): WorkshopsCopy {
  return {
    at,
    workshops: answer.workshops.map((w) => ({
      id: w.id,
      storeId: w.storeId,
      title: w.title,
      date: w.date,
      time: w.time,
      durationMin: w.durationMin,
      capacity: w.capacity,
      price: w.price,
      currency: w.currency,
      hostConsignorId: w.hostConsignorId,
      hostSharePct: w.hostSharePct,
      cancelledAt: w.cancelledAt,
      booked: w.booked,
      waiting: w.waiting ?? 0,
    })),
    counted: answer.counted ?? [],
  };
}

export async function readCopy(store: DeviceStore, storeId: string): Promise<WorkshopsCopy | null> {
  try {
    const kept = await store.get<WorkshopsCopy>(copyKey(storeId));
    return kept && typeof kept.at === 'number' && Array.isArray(kept.workshops) ? { ...kept, counted: Array.isArray(kept.counted) ? kept.counted : [] } : null;
  } catch {
    return null;
  }
}

export async function writeCopy(store: DeviceStore, storeId: string, copy: WorkshopsCopy): Promise<void> {
  try {
    await store.set(copyKey(storeId), copy);
  } catch {
    // Storage full or signed out: the till works online without the copy.
  }
}

/**
 * Places this device sold that the server has not counted yet, per workshop:
 * sales not in `counted` and not refunded. Added to what the copy says is
 * booked, so a till selling all day offline does not sell the same seat twice.
 */
export function unsyncedPlaces(recent: Transaction[], counted: string[]): Map<string, number> {
  const seen = new Set(counted);
  const out = new Map<string, number>();
  for (const tx of recent) {
    if (tx.revertedAt || seen.has(tx.id)) continue;
    for (const item of tx.items) {
      const place = workshopPlaceOf(item);
      if (place) out.set(place.workshopId, (out.get(place.workshopId) ?? 0) + item.qty);
    }
  }
  return out;
}

/** Places left as far as this till knows. Someone on the waitlist comes first, as the server books it. */
export const placesLeft = (w: Pick<CopiedWorkshop, 'capacity' | 'booked' | 'waiting'>, soldHere = 0): number =>
  w.waiting > 0 ? 0 : Math.max(0, w.capacity - w.booked - soldHere);

/** "3 minutes ago", "yesterday at 14:05" - when the copy was taken, in words. */
export function copyAge(at: number, now = Date.now()): string {
  const min = Math.round((now - at) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} minute${min === 1 ? '' : 's'} ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} hour${h === 1 ? '' : 's'} ago`;
  return new Date(at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

// ── Details waiting to go ───────────────────────────────────────────────────

export interface PendingDetail {
  /** The booking id the till minted (the sale line's ref). */
  id: string;
  name: string;
  email: string;
  /** The sale went through; until then the place may never be sold. */
  sold: boolean;
  at: number;
}

export const DETAILS_KEY = 'placeDetails';
const UNSOLD_MAX_MS = 24 * 3600 * 1000;
const PENDING_MAX_MS = 30 * 24 * 3600 * 1000;
/** A booth's day, not a mailing list. */
const MAX_PENDING = 200;

export async function readPending(store: DeviceStore, now = Date.now()): Promise<PendingDetail[]> {
  try {
    const rows = await store.get<PendingDetail[]>(DETAILS_KEY);
    return (Array.isArray(rows) ? rows : []).filter((d) => d && typeof d.id === 'string' && now - d.at < (d.sold ? PENDING_MAX_MS : UNSOLD_MAX_MS));
  } catch {
    return [];
  }
}

async function savePending(store: DeviceStore, rows: PendingDetail[]): Promise<void> {
  try {
    if (rows.length) await store.set(DETAILS_KEY, rows.slice(-MAX_PENDING));
    else await store.remove(DETAILS_KEY);
  } catch {
    // The booking stands without a name; an admin can add it from the sign-up list.
  }
}

/** A place went in the cart for someone: remember who, until the sale is through and the server has it. */
export async function holdDetail(store: DeviceStore, d: { id: string; name: string; email: string }, now = Date.now()): Promise<void> {
  const rows = (await readPending(store, now)).filter((r) => r.id !== d.id);
  await savePending(store, [...rows, { ...d, sold: false, at: now }]);
}

/** The sale went through: these places are sold, their details due. */
export async function markSold(store: DeviceStore, ids: string[], now = Date.now()): Promise<void> {
  if (!ids.length) return;
  const want = new Set(ids);
  const rows = await readPending(store, now);
  if (!rows.some((r) => want.has(r.id))) return;
  await savePending(store, rows.map((r) => (want.has(r.id) ? { ...r, sold: true, at: now } : r)));
}

/**
 * Hands the sold places' details to the server. What it took, or says is
 * gone, is dropped here; what it does not have yet (the sale has not synced)
 * waits for the next try. Returns how many were taken.
 */
export async function sendPending(
  store: DeviceStore,
  post: (details: { id: string; name: string; email: string }[]) => Promise<{ done: string[]; gone: string[] }>,
  now = Date.now(),
): Promise<number> {
  const rows = await readPending(store, now);
  const due = rows.filter((r) => r.sold);
  if (!due.length) {
    if (rows.length) await savePending(store, rows);
    return 0;
  }
  const answer = await post(due.map(({ id, name, email }) => ({ id, name, email })));
  const settled = new Set([...answer.done, ...answer.gone]);
  // Read again: a place may have been sold while the answer was on its way.
  await savePending(store, (await readPending(store, now)).filter((r) => !settled.has(r.id)));
  return answer.done.length;
}
