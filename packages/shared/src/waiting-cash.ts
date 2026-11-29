/**
 * Cash paid out of the till's box for an expense that has not reached the
 * server yet.
 *
 * The tax module queues a quick expense typed in without a connection and
 * sends it later; the cash-up (in the shell) must take that cash off what the
 * box should hold all the same - the money left the box when it was paid, not
 * when the phone found a signal. The module keeps this list next to its queue
 * and the cash-up reads it, so the shell needs nothing of the module but this
 * shape. The queue itself stays the record; this is a copy for reading.
 *
 * Kept per account under `zollify.cashup.waiting.<accountId>`: signing out or
 * a removed device clears it with the rest of the account's keys
 * (device-wipe.ts).
 */

export interface WaitingCashExpense {
  /** The expense's own id - the same one the server records it under once sent. */
  id: string;
  eventId: string;
  amount: number;
  currency: string;
  /** Who paid it (user id): the cash-up of one person's drawer counts theirs. */
  createdBy: string | null;
  vendor: string;
  category: string;
  /**
   * When it reached the server; absent while it waits. A sent one stays in the list for a while
   * (`SENT_KEPT_MS`), so a cash-up that has not heard from the server since still counts it.
   */
  sentAt?: number;
}

/** How long a sent expense stays in the list: a cash-up a day later has long read it from the server. */
export const SENT_KEPT_MS = 2 * 24 * 3600 * 1000;

/** Fired on `window` when the list changes in this tab; other tabs hear the `storage` event. */
export const WAITING_CASH_EVENT = 'zollify:waiting-cash';

export const waitingCashKey = (accountId: string): string => `zollify.cashup.waiting.${accountId}`;

const isEntry = (v: unknown): v is WaitingCashExpense => {
  const e = v as Partial<WaitingCashExpense> | null;
  return !!e && typeof e.id === 'string' && typeof e.eventId === 'string' && typeof e.amount === 'number' && Number.isFinite(e.amount) && typeof e.currency === 'string';
};

export function readWaitingCash(accountId: string): WaitingCashExpense[] {
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(waitingCashKey(accountId));
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter(isEntry) : [];
  } catch {
    return [];
  }
}

export function writeWaitingCash(accountId: string, list: readonly WaitingCashExpense[]): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (list.length) localStorage.setItem(waitingCashKey(accountId), JSON.stringify(list));
    else localStorage.removeItem(waitingCashKey(accountId));
  } catch {
    // No storage: the cash-up cannot see what waits and says the figure is provisional anyway when offline.
  }
  try {
    // `window` in a browser; shared code is also compiled for the server, which has none.
    const target = globalThis as unknown as { dispatchEvent?: (e: Event) => boolean };
    if (typeof target.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') target.dispatchEvent(new CustomEvent(WAITING_CASH_EVENT, { detail: { accountId } }));
  } catch {
    /* no window */
  }
}
