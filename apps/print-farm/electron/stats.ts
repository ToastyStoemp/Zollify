import type { Plate } from './shared.js';

/**
 * What became of each plate, kept apart from the plates (which go when planned again), for the
 * failure rates: per model and per printer, and what failed plates wasted.
 */
export interface HistoryEntry {
  at: number;
  plateId: string;
  printerId: string;
  ok: boolean;
  /** Prints per model on the plate. */
  prints: Record<string, number>;
  minutes: number;
  /** Filament it took, or wasted when it failed (as far as it got). */
  grams?: number;
  /** What that filament cost. */
  cost?: number;
  /** Why it failed, as the printer or someone said. */
  reason?: string;
}

/** The plates kept: enough for a year of a busy farm, not the store file's whole life. */
export const HISTORY_MAX = 3000;

export function historyEntry(p: Plate, ok: boolean, at: number): HistoryEntry {
  const prints: Record<string, number> = {};
  for (const part of p.parts) prints[part.modelId] = (prints[part.modelId] ?? 0) + 1;
  return {
    at,
    plateId: p.id,
    printerId: p.printerId,
    ok,
    prints,
    minutes: p.minutes,
    ...(p.usedGrams !== undefined ? { grams: p.usedGrams } : {}),
    ...(p.cost !== undefined ? { cost: p.cost } : {}),
    ...(!ok && p.message ? { reason: p.message.slice(0, 200) } : {}),
  };
}

/** A plate's outcome again (it ended once, was put back, ends again): the newest stands. */
export function recordOutcome(history: HistoryEntry[], e: HistoryEntry): HistoryEntry[] {
  return [...history.filter((h) => h.plateId !== e.plateId || h.at > e.at), e].slice(-HISTORY_MAX);
}

export interface Rate {
  /** Prints (or plates, for a printer) that ended. */
  total: number;
  failed: number;
  /** failed / total; null until there are enough to say (`MIN_SAMPLE`). */
  rate: number | null;
}
/** Fewer than this many and a rate says more about luck than the model. */
export const MIN_SAMPLE = 5;
const rateOf = (total: number, failed: number): Rate => ({ total, failed, rate: total >= MIN_SAMPLE ? failed / total : null });

export interface FailureStats {
  byModel: Record<string, Rate>;
  byPrinter: Record<string, Rate>;
  /** Filament cost of failed plates, and their grams. */
  wasted: { cost: number; grams: number; plates: number };
  /** The commonest reasons plates failed, most first. */
  reasons: { reason: string; count: number }[];
}

/** Failure rates over the plates that ended since `since` (ms; 0 for all kept). */
export function failureStats(history: HistoryEntry[], since = 0): FailureStats {
  const models: Record<string, { total: number; failed: number }> = {};
  const printers: Record<string, { total: number; failed: number }> = {};
  const wasted = { cost: 0, grams: 0, plates: 0 };
  const reasons = new Map<string, number>();
  for (const h of history) {
    if (h.at < since) continue;
    const pr = (printers[h.printerId] ??= { total: 0, failed: 0 });
    pr.total++;
    for (const [id, n] of Object.entries(h.prints)) {
      const m = (models[id] ??= { total: 0, failed: 0 });
      m.total += n;
      if (!h.ok) m.failed += n;
    }
    if (h.ok) continue;
    pr.failed++;
    wasted.plates++;
    wasted.cost += h.cost ?? 0;
    wasted.grams += h.grams ?? 0;
    // "Printer error 0300400C: …" and the like group by their text.
    const why = (h.reason ?? 'No reason given').replace(/\s+/g, ' ').trim();
    reasons.set(why, (reasons.get(why) ?? 0) + 1);
  }
  const map = (o: Record<string, { total: number; failed: number }>): Record<string, Rate> => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, rateOf(v.total, v.failed)]));
  return {
    byModel: map(models),
    byPrinter: map(printers),
    wasted: { cost: Math.round(wasted.cost * 100) / 100, grams: Math.round(wasted.grams), plates: wasted.plates },
    reasons: [...reasons].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count).slice(0, 8),
  };
}
