/**
 * Cash paid out of an event's box for expenses, for the cash-up.
 *
 * It lives on the server (the tax module's ledger). At the end of a day in a
 * hall the connection is often stalled, and a silent 0 here would make the
 * box look short by exactly what was spent - so the cash-up is told which of
 * four things it has: a fresh figure, the last one this device saw (with its
 * time), nothing at all, or "the ledger is off" (truly nothing to take off).
 * The last figure is kept on this device per account and event; it is the
 * business's own expenses, no customer data.
 *
 * Beside the server's figure sits what this device paid out and has not sent
 * yet: a quick expense typed in at the booth without a connection waits on
 * the phone (the tax module's queue) and counts here exactly as it will once
 * sent - see `cashOutItems`.
 */
import { round2, type WaitingCashExpense } from '@zollify/shared';

export interface SpentExpense {
  id: string;
  amount: number;
  currency: string;
  createdBy: string | null;
  vendor: string;
  category: string;
}

export type CashSpent =
  /** Just read from the server. */
  | { kind: 'live'; expenses: SpentExpense[]; at: number }
  /** No answer: what this device last read, at `at` - the total built on it is provisional. */
  | { kind: 'stale'; expenses: SpentExpense[]; at: number }
  /** No answer and never read here: not known, not zero. */
  | { kind: 'unknown' }
  /** The server answered that there is no ledger (tax module off): nothing to take off. */
  | { kind: 'off' };

/** A cash-up is not a scan, but it must not sit for the shell's 30 s (+ 20 s token renewal) either. */
export const CASH_SPENT_BUDGET_MS = 4000;

type Fetch = (path: string, init: { timeoutMs: number }) => Promise<unknown>;

const keyOf = (accountId: string, eventId: string): string => `zollify.cashup.spent.${accountId}.${eventId}`;

function remembered(accountId: string, eventId: string): { expenses: SpentExpense[]; at: number } | null {
  try {
    const raw = localStorage.getItem(keyOf(accountId, eventId));
    const parsed = raw ? (JSON.parse(raw) as { expenses?: unknown; at?: unknown }) : null;
    return parsed && Array.isArray(parsed.expenses) && typeof parsed.at === 'number' ? { expenses: parsed.expenses as SpentExpense[], at: parsed.at } : null;
  } catch {
    return null;
  }
}

function remember(accountId: string, eventId: string, expenses: SpentExpense[], at: number): void {
  try {
    localStorage.setItem(keyOf(accountId, eventId), JSON.stringify({ expenses, at }));
  } catch {
    // No storage: the next offline cash-up says "unknown" instead of an old figure.
  }
}

/** Fails after `ms` whatever the request still waits on - a token renewal does not honour the request's own limit. */
function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('No answer from the server.')), ms)));
  work.catch(() => undefined);
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/** 404/403 is the server saying there is no ledger for us - an answer, unlike a request that never came back. */
const ledgerOff = (err: unknown): boolean => [403, 404].includes((err as { status?: number } | null)?.status ?? 0);

export async function loadCashSpent(fetch: Fetch, accountId: string, eventId: string, now: () => number = Date.now): Promise<CashSpent> {
  const path = `/m/tax/ledger/cash-spent?eventId=${encodeURIComponent(eventId)}`;
  // When it was asked: an expense the server recorded before this has to be in its answer.
  const at = now();
  try {
    const { expenses } = (await within(CASH_SPENT_BUDGET_MS, fetch(path, { timeoutMs: CASH_SPENT_BUDGET_MS }))) as { expenses: SpentExpense[] };
    remember(accountId, eventId, expenses, at);
    return { kind: 'live', expenses, at };
  } catch (err) {
    if (ledgerOff(err)) return { kind: 'off' };
    const last = remembered(accountId, eventId);
    return last ? { kind: 'stale', ...last } : { kind: 'unknown' };
  }
}

/** The expenses a figure can be built from - none when unknown or off. */
export const expensesOf = (spent: CashSpent): SpentExpense[] => (spent.kind === 'live' || spent.kind === 'stale' ? spent.expenses : []);

/** Whether the expected amount in the box rests on an old or missing figure. */
export const isProvisional = (spent: CashSpent): boolean => spent.kind === 'stale' || spent.kind === 'unknown';

/** One expense the cash-up takes off the box; `waiting` while it has not reached the server. */
export type CashOutItem = SpentExpense & { waiting: boolean };

/**
 * What was paid out of this event's box: the server's figure (or the last
 * one read here) and what this device holds of its own. Each expense counts
 * once, whether it is still waiting, just sent, or both lists name it - the
 * expected cash is the same before and after an expense is sent.
 *
 * A just-sent one stays counted from the device's copy until a server answer
 * asked for after the send (`at` later than `sentAt`) can be trusted to hold
 * it; from then on the server is the authority, so an expense an admin
 * deleted there is not kept alive by this device.
 */
export function cashOutItems(spent: CashSpent, local: readonly WaitingCashExpense[], eventId: string): CashOutItem[] {
  const server = expensesOf(spent);
  const seen = new Set(server.map((e) => e.id));
  const items: CashOutItem[] = server.map((e) => ({ ...e, waiting: false }));
  const liveSince = spent.kind === 'live' ? spent.at : null;
  for (const e of local) {
    if (e.eventId !== eventId || seen.has(e.id)) continue;
    const waiting = !e.sentAt;
    if (!waiting && liveSince !== null && liveSince > e.sentAt!) continue;
    seen.add(e.id);
    items.push({ id: e.id, amount: e.amount, currency: e.currency, createdBy: e.createdBy, vendor: e.vendor, category: e.category, waiting });
  }
  return items;
}

/** The cash spent for one drawer (`seller`, '' for everyone) in the box's currency; another currency is counted apart, never added. */
export function cashSpentFor(items: readonly CashOutItem[], seller: string, currency: string): { total: number; items: CashOutItem[]; otherCurrency: number; waiting: number } {
  const mine = items.filter((e) => !seller || e.createdBy === seller);
  const same = mine.filter((e) => e.currency === currency);
  return { total: round2(same.reduce((n, e) => n + e.amount, 0)), items: same, otherCurrency: mine.length - same.length, waiting: same.filter((e) => e.waiting).length };
}

/** What should be in the box: the float, plus the cash taken, less the cash paid out for expenses. */
export const expectedInBox = (float: number, cashTaken: number, spentTotal: number): number => round2(float + cashTaken - spentTotal);
