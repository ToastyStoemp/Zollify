import type { ServerOp, Transaction, TxRedactPayload } from '@zollify/shared';
import type { CoreDb } from './db';

/**
 * An erased customer taken out of the sales this device holds.
 *
 * When a module erases a person (a loyalty member, a workshop booking), the
 * server rewrites the label of their lines in the sales it stores and writes
 * one `tx.redact` op per sale. This applies that op here: the same lines, by
 * position, lose their link and get the label the op gives (an op that only
 * takes a link off gives none, and the label stays) - in the local copy of
 * the sale, and in the copy still waiting in the outbox if it was never
 * pushed. Nothing else about the sale is touched; a sale's money is not this
 * file's to change.
 */

const SALE_OPS = ['tx.create', 'tx.test.create'];
/** Set once this build has fetched the redactions made before it could apply them. */
const CAUGHT_UP_KEY = 'core.redactionsCaughtUp';

const isRedaction = (p: unknown): p is TxRedactPayload =>
  !!p && typeof p === 'object' && typeof (p as TxRedactPayload).id === 'string' && Array.isArray((p as TxRedactPayload).lines);

/** The sale with the named lines' links removed, and relabelled where the op says so; null when it already reads that way. */
function redacted<T extends Pick<Transaction, 'items'>>(sale: T, lines: TxRedactPayload['lines']): T | null {
  if (!Array.isArray(sale.items)) return null;
  let changed = false;
  const items = sale.items.map((item, index) => {
    const line = lines.find((l) => l.index === index);
    if (!line) return item;
    // A named line always loses its link; its label changes only when the op gives one.
    const title = typeof line.title === 'string' ? line.title : item.title;
    if (item.title === title && item.link === undefined) return item;
    changed = true;
    const { link: _link, ...rest } = item;
    return { ...rest, title };
  });
  return changed ? { ...sale, items } : null;
}

/** A sale line's ref: which module record the line was for. */
export type SaleLineRef = NonNullable<Transaction['items'][number]['ref']>;
type LinesRedacted = (refs: SaleLineRef[]) => void;
const redactedListeners = new Set<LinesRedacted>();

/** Told the refs of the lines a redaction took out on this device - the modules hear it as `sale:lines-redacted`. */
export function onLinesRedacted(listener: LinesRedacted): () => void {
  redactedListeners.add(listener);
  return () => void redactedListeners.delete(listener);
}

/**
 * Announced on a timer, outside the sync's database transaction: a listener
 * writes to its own module's storage, which that transaction does not cover.
 */
function announceRedacted(refs: SaleLineRef[]): void {
  if (!refs.length || !redactedListeners.size) return;
  setTimeout(() => {
    for (const listener of [...redactedListeners]) {
      try {
        listener(refs);
      } catch {
        // A module failing to forget is its own trouble; the sale is rewritten.
      }
    }
  }, 0);
}

/** The refs of the lines a redaction names, as this device's copy of the sale has them. */
function refsOf(sale: Pick<Transaction, 'items'> | undefined, lines: TxRedactPayload['lines']): SaleLineRef[] {
  if (!sale || !Array.isArray(sale.items)) return [];
  return lines.flatMap((l) => {
    const ref = sale.items[l.index]?.ref;
    return ref && typeof ref.moduleId === 'string' && typeof ref.id === 'string' ? [ref] : [];
  });
}

/** The sale as this device recorded it. */
async function redactLocalSale(db: CoreDb, p: TxRedactPayload): Promise<number> {
  const sale = await db.transactions.get(p.id);
  const next = sale ? redacted(sale, p.lines) : null;
  if (!next) return 0;
  await db.transactions.put(next);
  return 1;
}

/** The same sale still in the outbox: what would be pushed must not carry the name either. */
async function redactQueuedSale(db: CoreDb, p: TxRedactPayload): Promise<void> {
  const queued = await db.ops.filter((op) => SALE_OPS.includes(op.type) && (op.payload as { id?: unknown } | null)?.id === p.id).toArray();
  for (const op of queued) {
    const next = redacted(op.payload as Transaction, p.lines);
    if (next && typeof op.seq === 'number') await db.ops.update(op.seq, { payload: next });
  }
}

/**
 * Applies one `tx.redact` op. Returns 1 when the local sale changed. Safe to
 * apply twice, and a redaction for a sale this device does not hold (a helper
 * limited to other events, a sale not pulled yet - which then arrives already
 * rewritten) changes nothing.
 */
export async function applyRedaction(db: CoreDb, payload: unknown): Promise<number> {
  if (!isRedaction(payload)) return 0;
  // A redaction keeps every line's ref, so the refs can be read before or after; read first, once.
  announceRedacted(refsOf(await db.transactions.get(payload.id), payload.lines));
  await redactQueuedSale(db, payload);
  return redactLocalSale(db, payload);
}

/**
 * Redactions made while this device ran a build that did not know them: it
 * skipped the ops and moved its cursor past them, so the names are still in
 * its sales. The first sync after updating asks the server for all of them,
 * once. A device syncing for the first time needs none of this - the sales it
 * pulls are already rewritten.
 */
export async function catchUpRedactions(db: CoreDb, firstSync: boolean, fetchAll: () => Promise<{ ops?: ServerOp[] }>): Promise<number> {
  if ((await db.settings.get(CAUGHT_UP_KEY))?.value === true) return 0;
  let applied = 0;
  if (!firstSync) {
    const { ops } = await fetchAll();
    await db.transaction('rw', [db.transactions, db.ops], async () => {
      for (const op of ops ?? []) applied += await applyRedaction(db, op.payload);
    });
  }
  await db.settings.put({ key: CAUGHT_UP_KEY, value: true });
  return applied;
}
