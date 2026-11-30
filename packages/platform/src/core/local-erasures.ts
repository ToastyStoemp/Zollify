import type { Transaction, TxRedactPayload } from '@zollify/shared';
import type { CoreDb } from './db';
import { applyRedaction } from './redactions';

/**
 * Erasing a customer's name from the sales of a phone-only shop (no server
 * to do it, see platform local-mode.ts).
 *
 * A phone-only shop holds a customer's name in one place only: the label of
 * a sale line (a workshop booked "for Anna Example", say). Erasing it takes
 * the same path a server's erasure takes on a device - `tx.redact`, applied
 * by applyRedaction(): the sale here and its copy in the outbox lose the
 * name; the money, the date and everything else stay.
 *
 * Each erasure is also written to a log on this device, `core.localErasures`,
 * so it can be applied again to a backup restored from before it. The log
 * holds the rule only - which line of which sale reads what now - never the
 * name that was taken out.
 */

/** Device-local (core.*): never synced, kept with the data it applies to. */
export const LOCAL_ERASURES_KEY = 'core.localErasures';
/** What an erased name reads as. */
export const ERASED_LABEL = '(name erased)';

interface ErasureLog {
  redactions: TxRedactPayload[];
}

async function readLog(db: CoreDb): Promise<TxRedactPayload[]> {
  const row = await db.settings.get(LOCAL_ERASURES_KEY);
  const list = (row?.value as Partial<ErasureLog> | undefined)?.redactions;
  return Array.isArray(list) ? list : [];
}

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The sales naming this person, and which of their lines: the preview before erasing. */
export function salesNaming(sales: Transaction[], name: string): { sale: Transaction; lines: number[] }[] {
  const wanted = name.trim();
  if (wanted.length < 2) return [];
  const re = new RegExp(escapeRe(wanted), 'i');
  return sales.flatMap((sale) => {
    const lines = (sale.items ?? []).flatMap((item, index) => (typeof item.title === 'string' && re.test(item.title) ? [index] : []));
    return lines.length ? [{ sale, lines }] : [];
  });
}

/**
 * Takes a name out of every sale line that carries it, and logs the rule.
 * Returns how many sales and lines changed.
 */
export async function eraseNameFromSales(db: CoreDb, name: string, now = Date.now()): Promise<{ sales: number; lines: number }> {
  const wanted = name.trim();
  if (wanted.length < 2) throw new Error('Type at least two letters of the name.');
  const re = new RegExp(escapeRe(wanted), 'gi');
  const found = salesNaming(await db.transactions.toArray(), wanted);
  const made: TxRedactPayload[] = found.map(({ sale, lines }) => ({
    id: sale.id,
    eventId: sale.eventId,
    redactionId: crypto.randomUUID(),
    at: now,
    lines: lines.map((index) => ({ index, title: sale.items[index]!.title.replace(re, ERASED_LABEL) })),
  }));
  let sales = 0;
  for (const payload of made) sales += await applyRedaction(db, payload);
  if (made.length) await db.settings.put({ key: LOCAL_ERASURES_KEY, value: { redactions: [...(await readLog(db)), ...made] } satisfies ErasureLog });
  return { sales, lines: made.reduce((n, p) => n + p.lines.length, 0) };
}

/**
 * Applies every logged erasure again - after a backup from before one was
 * restored, which brought the name back. Returns how many sales changed.
 */
export async function reapplyLocalErasures(db: CoreDb): Promise<number> {
  let changed = 0;
  for (const payload of await readLog(db)) changed += await applyRedaction(db, payload);
  return changed;
}
