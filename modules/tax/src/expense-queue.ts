import { SENT_KEPT_MS, readWaitingCash, writeWaitingCash, type WaitingCashExpense } from '@zollify/shared';
import type { Expense, PaidFrom } from './api';

/**
 * Quick expenses that wait on this device until the server has them.
 *
 * At an event the connection comes and goes, and paying for parking must not
 * wait for it. Add an expense writes the expense here first - with its receipt
 * - and the screen moves on at once; this queue sends it in the background,
 * again and again until the server answers, and drops it once recorded.
 *
 * Why its own queue and not the op log: an expense is not an op. Ops are
 * copied to every device of the account and kept in the log for good; an
 * expense is a ledger row on the server only (a helper's expense is not for
 * every till, and a receipt is far too big for an op), with its own erase,
 * export and books rules. So the expense goes to its own route, and what makes
 * repeating it safe is the id made here when it was typed in: the server
 * records an id once (POST /ledger/expenses), so a send that timed out, an app
 * killed mid-send, two tabs or a double tap all end as the one expense.
 *
 * Lives in the tax module's own database (`zollify_<account>_tax`, table
 * `outbox`): signing out, or the server removing the device, deletes it with
 * the rest of the account's data - but, like unsent sales, never while
 * something in it waits (device-wipe.ts counts module `outbox` tables).
 */

export interface QueuedExpenseBody {
  eventId: string;
  category: string;
  amount: number;
  currency: string;
  date: string;
  vendor: string;
  note: string;
  paidFrom: PaidFrom | null;
}

export interface QueuedExpense {
  /** The expense's id, made on this device: the server records it under the same one. */
  id: string;
  createdAt: number;
  /** Who typed it in (user id). It is sent as them, so it waits while someone else has the till. */
  createdBy: string;
  body: QueuedExpenseBody;
  /** The receipt, kept here until sent - a PDF, or a receipt photo already shrunk to a JPEG on this phone (receipt-photo.ts); either is what the server's `invoice` upload rule takes. */
  receipt: { name: string; bytes: Uint8Array } | null;
  attempts: number;
  /** Not sent again before this (ms). */
  nextAt: number;
  /** Why the last send did not go through, in plain words; null before the first try. */
  problem: string | null;
  /**
   * Came back from a backup (backup.ts): not sent until someone says so
   * (`release`). The server records an id once, but an expense sent after
   * the backup and deleted from the ledger since would come back unasked.
   */
  held?: boolean;
}

/** What the queue needs of a table; a Dexie table is one. */
export interface QueueStore {
  get(id: string): Promise<QueuedExpense | undefined>;
  put(row: QueuedExpense): Promise<unknown>;
  delete(id: string): Promise<void>;
  toArray(): Promise<QueuedExpense[]>;
}

/** Every receipt waiting here together: three of the largest PDFs the server takes (10 MB each). */
export const RECEIPTS_LIMIT_BYTES = 30 * 1024 * 1024;
/** A day at an event is a handful; this many waiting means something else is wrong. */
export const QUEUE_LIMIT = 200;

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** After a refusal (a 4xx the server explained) it is tried again only now and then, and on every reconnect. */
const REFUSED_RETRY_MS = 15 * MINUTE;
/** No connection or a busy server: soon, then less often, never longer than this. */
const MAX_RETRY_MS = 5 * MINUTE;

export class QueueFullError extends Error {}

export interface QueueDeps {
  store: QueueStore;
  /** Sends one expense; resolves with what the server recorded (also for a repeat it already had). */
  send(row: QueuedExpense): Promise<{ expense: Expense }>;
  /** The person using the app now, or null when signed out. */
  userId(): string | null;
  /** For the cash-up's copy of what waits; null keeps no copy. */
  accountId(): string | null;
  now?: () => number;
  newId?: () => string;
  /** Called after every change: the rows waiting, oldest first. */
  onChange?: (rows: QueuedExpense[]) => void;
  /** Called once per expense the server confirmed. */
  onSent?: (row: QueuedExpense, expense: Expense) => void;
  /** Re-arms the retry timer; tests drive it by hand. */
  schedule?: (ms: number, run: () => void) => () => void;
}

/** What a failed send means, in words for whoever stands at the till, and when to try again. */
export function problemOf(err: unknown, attempts: number): { problem: string; retryInMs: number } {
  const status = (err as { status?: number } | null)?.status;
  const said = err instanceof Error && err.message && !/^Request failed with \d+$/.test(err.message) ? err.message : '';
  const backoff = Math.min(MAX_RETRY_MS, 10 * SECOND * 2 ** Math.max(0, attempts - 1));
  if ((err as { timeout?: boolean } | null)?.timeout) return { problem: 'The connection is too weak to send it right now - trying again by itself.', retryInMs: backoff };
  if (status === undefined || status === 0) return { problem: 'No connection - it is sent by itself when the phone is back online.', retryInMs: backoff };
  if (status === 401) return { problem: 'Not signed in to the server - it is sent once you are signed in again.', retryInMs: backoff };
  if (status === 408 || status === 429 || status >= 500) return { problem: 'The server could not take it just now - trying again in a moment.', retryInMs: backoff };
  if (status === 409) return { problem: 'The server has another expense under this one\'s id. Remove it here and add it again.', retryInMs: REFUSED_RETRY_MS };
  return { problem: `The server did not take it: ${said.replace(/[.\s]+$/, '') || `it answered ${status}`}. It is tried again now and then - or remove it here.`, retryInMs: REFUSED_RETRY_MS };
}

const byAge = (a: QueuedExpense, b: QueuedExpense): number => a.createdAt - b.createdAt || a.id.localeCompare(b.id);
const asCash = (r: QueuedExpense, sentAt?: number): WaitingCashExpense => ({
  id: r.id,
  eventId: r.body.eventId,
  amount: r.body.amount,
  currency: r.body.currency,
  createdBy: r.createdBy,
  vendor: r.body.vendor,
  category: r.body.category,
  ...(sentAt ? { sentAt } : {}),
});

export class ExpenseQueue {
  private readonly now: () => number;
  private readonly newId: () => string;
  private inflight: { id: string; done: Promise<void> } | null = null;
  private draining: Promise<void> | null = null;
  private again = false;
  private cancelTimer: (() => void) | null = null;
  private stopped = false;

  constructor(private readonly deps: QueueDeps) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? (() => crypto.randomUUID());
  }

  async list(): Promise<QueuedExpense[]> {
    return (await this.deps.store.toArray()).sort(byAge);
  }

  /** Tells the screens and the cash-up what waits from an earlier run, before anything is sent. */
  announce(): Promise<void> {
    return this.changed();
  }

  /**
   * Keeps an expense here and starts sending it; resolves as soon as it is stored, connection or not.
   * Refused only when the device cannot keep it (too many waiting, or too many receipts).
   */
  async add(body: QueuedExpenseBody, receipt: { name: string; bytes: Uint8Array } | null = null): Promise<QueuedExpense> {
    const createdBy = this.deps.userId();
    if (!createdBy) throw new Error('Not signed in.');
    const rows = await this.list();
    if (rows.length >= QUEUE_LIMIT) throw new QueueFullError(`${rows.length} expenses are already waiting to be sent from this phone. Get a connection to send them first.`);
    if (receipt) {
      const held = rows.reduce((n, r) => n + (r.receipt?.bytes.byteLength ?? 0), 0);
      if (held + receipt.bytes.byteLength > RECEIPTS_LIMIT_BYTES) {
        throw new QueueFullError(`The receipts waiting to be sent already fill the ${Math.round(RECEIPTS_LIMIT_BYTES / 1024 / 1024)} MB this phone keeps for them. Add this one without the receipt (attach it later in the ledger), or wait until they are sent.`);
      }
    }
    // Plain copies: a screen's reactive object cannot be stored in IndexedDB as it is.
    const row: QueuedExpense = { id: this.newId(), createdAt: this.now(), createdBy, body: { ...body }, receipt: receipt ? { name: receipt.name, bytes: receipt.bytes } : null, attempts: 0, nextAt: 0, problem: null };
    await this.deps.store.put(row);
    await this.changed();
    void this.drain();
    return row;
  }

  /**
   * Takes an expense out before it is sent. One being sent this moment is waited for first:
   * 'sent' when it reached the server meanwhile (it is in the ledger now, for an admin to delete).
   */
  async remove(id: string): Promise<'removed' | 'sent'> {
    if (this.inflight?.id === id) await this.inflight.done;
    if (!(await this.deps.store.get(id))) return 'sent';
    await this.deps.store.delete(id);
    await this.changed();
    return 'removed';
  }

  /** Back online (or the app came back to the front): everything waiting is tried now - except what is held. */
  async retryNow(): Promise<void> {
    for (const r of await this.list()) if (r.nextAt > 0 && !r.held) await this.deps.store.put({ ...r, nextAt: 0 });
    await this.drain();
  }

  /** A held expense (from a backup) checked by a person: it goes now. */
  async release(id: string): Promise<void> {
    const row = await this.deps.store.get(id);
    if (!row?.held) return;
    await this.deps.store.put({ ...row, held: false, nextAt: 0, problem: null });
    await this.changed();
    await this.drain();
  }

  /** Sends what is due, oldest first, one at a time. Overlapping calls share one run. */
  drain(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.draining) {
      this.again = true;
      return this.draining;
    }
    this.draining = (async () => {
      try {
        do {
          this.again = false;
          await this.sendDue();
        } while (this.again && !this.stopped);
      } finally {
        this.draining = null;
        await this.arm();
      }
    })();
    return this.draining;
  }

  stop(): void {
    this.stopped = true;
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  private async sendDue(): Promise<void> {
    const me = this.deps.userId();
    if (!me) return;
    const due = (await this.list()).filter((r) => r.createdBy === me && !r.held && r.nextAt <= this.now());
    for (const candidate of due) {
      if (this.stopped) return;
      let finish!: () => void;
      // Marked before the row is read again: a removal from now on waits for this send.
      this.inflight = { id: candidate.id, done: new Promise<void>((resolve) => (finish = resolve)) };
      try {
        const row = await this.deps.store.get(candidate.id);
        if (!row) continue; // removed meanwhile
        try {
          const { expense } = await this.deps.send(row);
          await this.deps.store.delete(row.id);
          await this.changed(row.body.paidFrom === 'cash' ? row : null);
          this.deps.onSent?.(row, expense);
        } catch (err) {
          const attempts = row.attempts + 1;
          const { problem, retryInMs } = problemOf(err, attempts);
          // Removed while it was out: it stays removed.
          if (await this.deps.store.get(row.id)) await this.deps.store.put({ ...row, attempts, problem, nextAt: this.now() + retryInMs });
          await this.changed();
          // No connection: the rest would fail the same way; they go with the next try.
          if ((err as { status?: number } | null)?.status === undefined) return;
        }
      } finally {
        this.inflight = null;
        finish();
      }
    }
  }

  /** Sets the timer for the next row that is due, if any is this person's to send. */
  private async arm(): Promise<void> {
    this.cancelTimer?.();
    this.cancelTimer = null;
    if (this.stopped) return;
    const me = this.deps.userId();
    const next = (await this.list()).filter((r) => r.createdBy === me && !r.held).reduce((min, r) => Math.min(min, r.nextAt), Infinity);
    if (!Number.isFinite(next)) return;
    const schedule = this.deps.schedule ?? ((ms: number, run: () => void) => {
      const t = setTimeout(run, ms);
      return () => clearTimeout(t);
    });
    this.cancelTimer = schedule(Math.max(1000, next - this.now()), () => void this.drain());
  }

  /** Tells the screen, and rewrites the cash-up's copy: what waits, plus what was sent lately. */
  private async changed(justSent: QueuedExpense | null = null): Promise<void> {
    const rows = await this.list();
    this.deps.onChange?.(rows);
    const accountId = this.deps.accountId();
    if (!accountId) return;
    const now = this.now();
    const waiting = rows.filter((r) => r.body.paidFrom === 'cash').map((r) => asCash(r));
    const ids = new Set(rows.map((r) => r.id));
    const sent = readWaitingCash(accountId).filter((e) => e.sentAt && now - e.sentAt < SENT_KEPT_MS && !ids.has(e.id) && e.id !== justSent?.id);
    writeWaitingCash(accountId, [...waiting, ...sent, ...(justSent ? [asCash(justSent, now)] : [])]);
  }
}
