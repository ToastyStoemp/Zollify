/**
 * The cards this till has read, kept on this device only.
 *
 * Stamps are counted by the server from the synced sale - the sale only has
 * to carry which member it was for. So with no connection the till can still
 * put a sale on a card it has read before: all it needs is "this code is
 * that member". That is what is kept here, and nothing more:
 *
 *  - the card code as a SHA-256 hash, never the code itself, so the copy
 *    cannot be read back into a list of working cards;
 *  - the member's id (what the sale line refers to);
 *  - the first name only, for the seller to check they have the right card.
 *
 * No email, no balance: a stale balance could give a reward away twice, so
 * rewards always ask the server. The copy lives in the module's device-local
 * config (never the synced settings), is capped, drops cards not seen for a
 * year, loses a card the moment the server says it no longer exists, and is
 * emptied when the module is unloaded - which signing out does.
 */

/** The device-local store this lives in - `sdk().config`, handed in so it is never mistaken for synced settings. */
export interface DeviceStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface KnownCard {
  /** SHA-256 of the card code, hex. */
  key: string;
  memberId: string;
  /** First name, or '' when the member gave none. */
  firstName: string;
  seenAt: number;
}

export const KNOWN_CARDS_KEY = 'knownCards';
/** A booth's regulars, not the whole member list. */
export const MAX_KNOWN_CARDS = 500;
export const KNOWN_CARD_MAX_AGE_MS = 365 * 86_400_000;

/** The least that tells the seller whose card it is. */
export const firstNameOf = (name: string): string => (name.trim().split(/\s+/)[0] ?? '').slice(0, 24);

async function keyOf(code: string): Promise<string | null> {
  try {
    const bytes = new TextEncoder().encode(`zollify-loyalty-card:${code.trim().toUpperCase()}`);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    // No WebCrypto (an old WebView): cards are simply not remembered.
    return null;
  }
}

async function load(store: DeviceStore): Promise<KnownCard[]> {
  try {
    const rows = await store.get<KnownCard[]>(KNOWN_CARDS_KEY);
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

async function save(store: DeviceStore, cards: KnownCard[]): Promise<void> {
  try {
    if (cards.length) await store.set(KNOWN_CARDS_KEY, cards);
    else await store.remove(KNOWN_CARDS_KEY);
  } catch {
    // Storage full or signed out: the till works without the copy.
  }
}

/** Newest first, the old and the overflow dropped. */
const trimmed = (cards: KnownCard[], now: number): KnownCard[] =>
  cards
    .filter((c) => now - c.seenAt < KNOWN_CARD_MAX_AGE_MS)
    .sort((a, b) => b.seenAt - a.seenAt)
    .slice(0, MAX_KNOWN_CARDS);

/** After the server confirmed a card: keep the little the till needs to know it again. */
export async function rememberCard(store: DeviceStore, code: string, member: { id: string; name: string }, now = Date.now()): Promise<void> {
  const key = await keyOf(code);
  if (!key) return;
  const others = (await load(store)).filter((c) => c.key !== key && c.memberId !== member.id);
  await save(store, trimmed([{ key, memberId: member.id, firstName: firstNameOf(member.name), seenAt: now }, ...others], now));
}

/** The member a card belonged to when this till last read it online; null if it never did. */
export async function recallCard(store: DeviceStore, code: string, now = Date.now()): Promise<KnownCard | null> {
  const key = await keyOf(code);
  if (!key) return null;
  return trimmed(await load(store), now).find((c) => c.key === key) ?? null;
}

/** The server no longer knows this card (the member was erased): neither does the till. */
export async function forgetCard(store: DeviceStore, code: string): Promise<void> {
  const key = await keyOf(code);
  if (!key) return;
  const cards = await load(store);
  if (cards.some((c) => c.key === key)) await save(store, cards.filter((c) => c.key !== key));
}

/**
 * A member was erased: out of this device's copy too. Called when an admin
 * erases here; erasure reaching other devices (the erasure propagation on
 * fix/customer-names-in-sales) should call this with each erased member id.
 */
export async function forgetMember(store: DeviceStore, memberId: string): Promise<void> {
  const cards = await load(store);
  if (cards.some((c) => c.memberId === memberId)) await save(store, cards.filter((c) => c.memberId !== memberId));
}

/** Signing out, or the module switched off: nothing about customers stays behind. */
export async function clearKnownCards(store: DeviceStore): Promise<void> {
  try {
    await store.remove(KNOWN_CARDS_KEY);
  } catch {
    // Already signed out: the account's databases are not reachable, and go with the account.
  }
}
