import { LOYALTY_MEMBER_LINE_KEY, LOYALTY_MEMBER_REF_KIND, loyaltyUnit } from '@zollify/shared';
import { api, type Lookup } from './api';
import { NoAnswerError, askServer, createServerGate, serverAnswered } from './lib/fail-fast';
import { forgetCard, recallCard, rememberCard, type KnownCard } from './lib/known-cards';
import { sdk } from './runtime';

/**
 * Reading a customer's card at the till - from the search box (a scan) or the
 * Loyalty card sheet. The till must never wait on it: the server gets a short
 * budget, and when it does not answer the till carries on with what it has.
 *
 * What still works without the server: putting the sale on a card this till
 * has read before (see lib/known-cards) - the stamps are counted from the
 * synced sale, so nothing has to be queued. What does not: the balance and
 * rewards, which need the server's live count.
 */

/** How long a card read may hold the till, token renewal included. */
export const CARD_LOOKUP_BUDGET_MS = 2000;
/** After one unanswered read, how long the next ones do not even ask. */
export const SERVER_BACKOFF_MS = 45_000;

export type CardRead =
  /** The server answered: balance and rewards are live. */
  | { kind: 'live'; found: Lookup }
  /** No answer, but this till has read the card before: the sale can go on it. */
  | { kind: 'remembered'; card: KnownCard }
  /** No answer and the card is new to this till. */
  | { kind: 'no-connection' }
  /** The server knows no such card. */
  | { kind: 'no-card'; message: string }
  /** A newer read took over; this one's answer is not wanted any more. */
  | { kind: 'superseded' };

const gate = createServerGate(SERVER_BACKOFF_MS);
/** The read in flight: a new one cancels it, so a second scan never waits behind a hung first. */
let current: { run: number; cancel: () => void } = { run: 0, cancel: () => undefined };

/** The connection is back (a sync went through): ask the server again from the next read on. */
export const serverIsBack = (): void => gate.answered();

/** For tests: as after a fresh start. */
export function resetCardReads(): void {
  gate.answered();
  current = { run: 0, cancel: () => undefined };
}

/** Resolves when `signal` aborts - a newer read wins the race against the one it replaced. */
const whenCancelled = (signal: AbortSignal): Promise<'cancelled'> => new Promise((resolve) => signal.addEventListener('abort', () => resolve('cancelled'), { once: true }));

async function askForCard(code: string): Promise<CardRead> {
  try {
    const found = await askServer(gate, CARD_LOOKUP_BUDGET_MS, (signal) => api.lookup(code, signal));
    void rememberCard(sdk().config, code, found.member);
    return { kind: 'live', found };
  } catch (err) {
    if (err instanceof NoAnswerError) {
      const card = await recallCard(sdk().config, code);
      return card ? { kind: 'remembered', card } : { kind: 'no-connection' };
    }
    // The server answered and refused: the card is gone (erased) or was never one.
    if ((err as { status?: number }).status === 404) void forgetCard(sdk().config, code);
    return { kind: 'no-card', message: serverAnswered(err) && err instanceof Error && err.message ? err.message : 'No card with that code.' };
  }
}

/** Reads a card. Always answers within the budget; a newer read makes this one `superseded`. */
export async function readCard(code: string): Promise<CardRead> {
  current.cancel();
  const stop = new AbortController();
  const run = current.run + 1;
  current = { run, cancel: () => stop.abort() };
  const first = await Promise.race([askForCard(code), whenCancelled(stop.signal)]);
  return first === 'cancelled' || run !== current.run ? { kind: 'superseded' } : first;
}

/** The zero-price line that says whose sale this is - what the server counts stamps from. */
export function putOnSale(programme: string, member: { id: string; label: string }): boolean {
  return sdk().till.addLine({
    key: LOYALTY_MEMBER_LINE_KEY,
    name: `${programme || 'Loyalty card'} · ${member.label}`,
    qty: 1,
    unitPrice: 0,
    ref: { kind: LOYALTY_MEMBER_REF_KIND, id: member.id },
  });
}

const NO_TILL = 'Open the till with an active event first.';

function liveMessage(found: Lookup): string {
  const st = found.member.standing;
  const note = st.rewards > 0 ? ` - ${st.rewards} reward${st.rewards === 1 ? '' : 's'} to use (Loyalty card)` : ` - ${st.balance} ${loyaltyUnit(found.settings, st.balance)}`;
  return `${found.member.name || 'Card'} on this sale${note}`;
}

/**
 * A card scanned into the till's search: attach the member right there and
 * say so in one line. Null only when a newer scan took over - the till then
 * shows that one's answer.
 */
export async function scanCard(code: string): Promise<{ handled: true; message: string } | null> {
  const read = await readCard(code);
  if (read.kind === 'superseded') return null;
  if (read.kind === 'no-card') return { handled: true, message: read.message };
  if (read.kind === 'no-connection') return { handled: true, message: 'No connection - card not read, nothing on it. Carry on selling.' };
  if (read.kind === 'remembered') {
    const added = putOnSale('', { id: read.card.memberId, label: read.card.firstName || code.slice(-4) });
    return { handled: true, message: added ? `${read.card.firstName || 'Card'} on this sale - no connection: stamps count when the till syncs, rewards need a connection.` : NO_TILL };
  }
  const { member, settings } = read.found;
  const added = putOnSale(settings.programme, { id: member.id, label: member.name || member.code.slice(-4) });
  return { handled: true, message: added ? liveMessage(read.found) : NO_TILL };
}
