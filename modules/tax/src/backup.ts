import type { BackupReader, ModuleBackup } from '@zollify/sdk';
import { localDb, type ClusterRow } from './local-db';
import type { QueuedExpense } from './expense-queue';
import { expenseQueue } from './outbox';
import { loaded, loadWork } from './state';

/**
 * The books' part of a backup: what exists on this device alone.
 *
 *   - `outbox`: quick expenses typed in and not sent yet, each with its
 *     receipt as a file of its own in the zip. They come back held - shown as
 *     waiting, sent only once someone taps Send (ExpenseQueue.release): the
 *     server records an id once, but an expense that went out after the
 *     backup and was deleted from the ledger since would otherwise come back
 *     by itself. One already waiting here is left as it is.
 *   - `work`: the card payments being reconciled (state.ts), which a week of
 *     matching may have gone into and which the server does not keep.
 *
 * From another account's backup neither comes back: its expenses would be
 * sent into this account's ledger, and its reconciliation booked into this
 * account's books. Credentials are the server's (Settings → Bookkeeping
 * connections) and never on the device.
 */

/** A queued expense in the backup: everything but the receipt's bytes, which are a file beside it. */
type OutboxRow = Omit<QueuedExpense, 'receipt' | 'held'> & { receipt: { name: string; file: string } | null };

const CHUNK = 25;
export const HELD_PROBLEM = 'Restored from a backup: check it is not in the event\'s profit already, then send it.';

function asQueued(row: OutboxRow, input: BackupReader): QueuedExpense | null {
  if (!row || typeof row.id !== 'string' || !row.body || typeof row.createdBy !== 'string') return null;
  const bytes = row.receipt ? input.file(row.receipt.file) : null;
  return {
    id: row.id,
    createdAt: Number(row.createdAt) || 0,
    createdBy: row.createdBy,
    body: { ...row.body },
    // A receipt missing from the zip: the expense still comes back, without it.
    receipt: row.receipt && bytes ? { name: row.receipt.name, bytes } : null,
    attempts: Number(row.attempts) || 0,
    nextAt: 0,
    problem: HELD_PROBLEM,
    held: true,
  };
}

const taxBackup: ModuleBackup = {
  version: 1,
  async export(out) {
    const db = localDb();
    // One expense at a time: a receipt is up to 10 MB, and all of them together up to 30.
    const ids = (await db.outbox.toCollection().primaryKeys()) as string[];
    let chunk: OutboxRow[] = [];
    for (const id of ids) {
      const row = await db.outbox.get(id);
      if (!row) continue;
      const receipt = row.receipt ? { name: row.receipt.name, file: await out.file(`${row.id}-${row.receipt.name}`, row.receipt.bytes) } : null;
      const { receipt: _bytes, held: _held, ...rest } = row;
      chunk.push({ ...rest, receipt });
      if (chunk.length >= CHUNK) {
        await out.rows('outbox', chunk);
        chunk = [];
      }
    }
    await out.rows('outbox', chunk);
    await out.checkpoint();
    await out.rows('work', await db.work.toArray());
  },
  async restore(input, ctx) {
    const outbox = input.rows<OutboxRow>('outbox');
    const work = input.rows<ClusterRow>('work');
    if (!ctx.sameAccount) {
      const skipped = outbox.length + work.length;
      return skipped ? { restored: 0, skipped, note: 'Expenses waiting to be sent and payments being reconciled belong to the account the backup came from, so they were left out.' } : { restored: 0 };
    }
    const db = localDb();
    let restored = 0;
    let skipped = 0;
    let held = 0;
    for (const raw of outbox) {
      const row = asQueued(raw, input);
      if (!row) continue;
      if (await db.outbox.get(row.id)) {
        skipped++;
        continue;
      }
      await db.outbox.put(row);
      held++;
    }
    restored += held;
    for (const row of work) {
      if (!row || typeof row.key !== 'string' || !Array.isArray(row.clusters)) continue;
      const here = await db.work.get(row.key);
      if (here && (here.updatedAt ?? 0) >= (Number(row.updatedAt) || 0)) continue;
      await db.work.put({ key: row.key, clusters: row.clusters, tidNames: row.tidNames ?? {}, updatedAt: Number(row.updatedAt) || 0 });
      restored++;
    }
    // The screens learn what waits now; nothing of it is sent until someone says so.
    await expenseQueue().announce();
    if (loaded.value) await loadWork();
    return {
      restored,
      skipped,
      ...(held > 0 ? { note: `${held} quick ${held === 1 ? 'expense waits' : 'expenses wait'} under Add an expense - check and send ${held === 1 ? 'it' : 'them'}.` } : {}),
    };
  },
};

export default taxBackup;
