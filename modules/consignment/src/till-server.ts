import { memberCodeIn } from '@zollify/shared';
import { NoAnswerError, askServer, createServerGate } from './lib/fail-fast';
import { sdk } from './runtime';

/**
 * What the consignment module asks the server while a seller is at the till:
 * whose label was scanned, the workshop places and rent to charge, a walk-in
 * booking. None of it may hold the till on a stalled connection, so each
 * question gets a short budget and, after one goes unanswered, the next ones
 * are answered at once with "no connection" until the back-off has passed or
 * a sync went through.
 *
 * Nothing here is kept on the device: an artist's catalogue is on their own
 * account (the till already finds any item that is shared here), and a
 * stale list of unpaid places or rent owed could be charged twice. The one
 * exception is the workshops themselves, without anyone's booking, so a
 * place sells offline (lib/till-places.ts, till-workshops.ts).
 */

/** A scanned code the catalogue does not know: is it an artist's label? Below the till's 2.5 s for all modules. */
export const SCAN_BUDGET_MS = 2000;
/** Opening the Workshop or Rent sheet: the list to charge from. */
export const SHEET_BUDGET_MS = 2500;
/** Handing the server who places sold here are for - a background step, so a little longer. */
export const BOOKING_BUDGET_MS = 4000;
/** After one unanswered question, how long the next ones do not even ask. */
export const SERVER_BACKOFF_MS = 45_000;

const gate = createServerGate(SERVER_BACKOFF_MS);

/** A sync went through: the server answers again. */
export const serverIsBack = (): void => gate.answered();

/** For tests: as after a fresh start. */
export const resetTillServer = (): void => gate.answered();

/** One till-time question within `budgetMs`; throws NoAnswerError when the server is silent. */
export const askAtTill = <T>(budgetMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> => askServer(gate, budgetMs, run);

export const isNoAnswer = (err: unknown): boolean => err instanceof NoAnswerError;

export const NO_CONNECTION_SCAN = 'No connection - could not check whether that is an artist\'s label. Carry on, and scan it again once connected.';

type ScanHit = { productId: string; variantId: string | null; consignorName: string; autoShared: boolean; priced: boolean };
type ScanAnswer = { productId: string; variantId: string | null; message: string } | { handled: true; message: string } | null;

/**
 * An artist's label scanned at a store: share the item there if the artist
 * has not yet. A loyalty card is not a label - left to the loyalty module,
 * without spending the till's lookup budget on it here.
 */
export async function scanLabel(code: string): Promise<ScanAnswer> {
  if (memberCodeIn(code)) return null;
  let found: ScanHit;
  try {
    found = await askAtTill(SCAN_BUDGET_MS, (signal) => sdk().http.post<ScanHit>('scan', { code }, { signal }));
  } catch (err) {
    // A silent server is not "no such item" - say why, so the seller does not hunt for a product that may exist.
    return isNoAnswer(err) ? { handled: true, message: NO_CONNECTION_SCAN } : null;
  }
  if (!found.priced) {
    sdk().ui.toast(`That is ${found.consignorName}'s item, now shared here - give it a price in your currency first (Stores → Artists' items → Prices).`, { kind: 'warning', timeoutMs: 8000 });
    return null;
  }
  return {
    productId: found.productId,
    variantId: found.variantId,
    message: found.autoShared ? `Shared from ${found.consignorName}'s catalogue and added - they have been told.` : `Added ${found.consignorName}'s item`,
  };
}
