import { ref } from 'vue';
import { api, type Expense } from './api';
import { ExpenseQueue, type QueuedExpense } from './expense-queue';
import { localDb } from './local-db';
import { sdk } from './runtime';

/**
 * The quick-expense queue as the app runs it: one per signed-in account,
 * started with the module and sending in the background - on start, after
 * each new expense, when the phone is back online or the app back in front,
 * and on its own retry timer. Nothing here waits on the screen.
 */

/** What waits on this device, oldest first; the screens show these with "waiting to sync". */
export const waiting = ref<QueuedExpense[]>([]);
/** Expenses this device sent since the app started, newest first, by queued id. */
export const sentHere = ref<Expense[]>([]);

let queue: ExpenseQueue | null = null;
const listeners: (() => void)[] = [];

export function expenseQueue(): ExpenseQueue {
  if (queue) return queue;
  queue = new ExpenseQueue({
    store: localDb().outbox,
    send: (row) => api.sendQueuedExpense(row),
    userId: () => sdk().account()?.userId ?? null,
    accountId: () => sdk().account()?.accountId ?? null,
    // The screens need the receipt's name, not its bytes: those stay in the database.
    onChange: (rows) => (waiting.value = rows.map((r) => ({ ...r, receipt: r.receipt ? { name: r.receipt.name, bytes: new Uint8Array(0) } : null }))),
    onSent: (_row, expense) => (sentHere.value = [expense, ...sentHere.value.filter((e) => e.id !== expense.id)]),
  });
  return queue;
}

/** Called from setup(): reads what waits from an earlier run and starts sending it. */
export function startOutbox(): void {
  const q = expenseQueue();
  void q.announce().catch(() => undefined);
  // A fresh start is a good moment to try, whatever the retry timer of the last run said.
  void q.retryNow().catch(() => undefined);
  if (typeof window === 'undefined') return;
  const online = (): void => void q.retryNow().catch(() => undefined);
  const visible = (): void => {
    if (document.visibilityState === 'visible') online();
  };
  window.addEventListener('online', online);
  document.addEventListener('visibilitychange', visible);
  listeners.push(() => window.removeEventListener('online', online), () => document.removeEventListener('visibilitychange', visible));
  // A colleague handing a shared till back: their waiting expenses go out under them.
  listeners.push(sdk().onAccountChange(() => online()));
}

export function stopOutbox(): void {
  queue?.stop();
  queue = null;
  for (const off of listeners.splice(0)) off();
  waiting.value = [];
  sentHere.value = [];
}
