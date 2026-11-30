import { settingsKey } from './settings.js';
import { demandKey, guessMinutes, printsFor, sameFilament, type Model, type Plate, type PlateGrouping, type PlatePart, type PrinterConfig } from './shared.js';

/**
 * Build plates: the copies wanted, as prints of each model, packed onto the beds of the printers
 * that can take them. Pure, so it can be tested and run again whenever the counts change.
 *
 * - How models share plates (`groupBy`):
 *   - auto (the default): a model that fills plates gets plates of its own; what is left of it
 *     (less than a plate) shares a plate with the leftovers of other models in the same filament
 *     whose prints take about as long (`mixWithin`), so no plate waits hours on one tall part;
 *   - model: one model per plate, always;
 *   - filament: any models of one filament together, for the fewest plates.
 * - Models with print settings of their own (Library) only share a plate with models with the
 *   same settings, since a plate is sliced with one set.
 * - With `fill`, a last plate with room left is filled up with more of the model it holds most
 *   of: 8 dragons wanted and a plate fits 12 prints 12. The extra copies go to stock.
 * - A plate goes to a printer with that filament loaded; when none has it, to any printer, and
 *   the plate says what to load.
 * - Of the printers that can take a plate, the one with the least work planned gets it, so the
 *   farm finishes together.
 * - Items earlier in `order` go on the first plates.
 * - Parts are packed by footprint (MaxRects, best short side fit), turned 90° when that fits
 *   better and the model allows it, with `spacing` mm between parts and the printer's margin
 *   free along the edges.
 */

export interface PlanInput {
  models: Model[];
  /** Copies wanted per demand key. */
  counts: Record<string, number>;
  printers: PrinterConfig[];
  spacing: number;
  groupBy: PlateGrouping;
  /** Fill a plate's free space with more of the model it holds most of. */
  fill?: boolean;
  /** Auto: models share a plate when their prints take within this many times as long (2: up to twice). */
  mixWithin?: number;
  /** Demand keys, first the ones that matter most. Keys not named come after, by name. */
  order: string[];
  /** Work already planned per printer, minutes (plates not yet printed), so new plates balance with it. */
  load?: Record<string, number>;
  /** The number the first new plate gets. */
  firstN?: number;
}

export interface PlanResult {
  plates: Omit<Plate, 'id'>[];
  /** Prints that fit no printer. */
  unplaced: { modelId: string; prints: number; reason: string }[];
}

/** Minutes a plate takes over its parts: heating, levelling, purge. */
export const PLATE_OVERHEAD_MIN = 6;

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** MaxRects over one bed: free space as overlapping rectangles. */
export class Bin {
  private free: Rect[];
  constructor(readonly w: number, readonly h: number) {
    this.free = w > 0 && h > 0 ? [{ x: 0, y: 0, w, h }] : [];
  }
  /** Where a w×h box goes (turned when `turn` and that fits better); null when it doesn't. */
  insert(w: number, h: number, turn: boolean): (Rect & { rot: boolean }) | null {
    let best: (Rect & { rot: boolean }) | null = null;
    let bestShort = Infinity;
    let bestLong = Infinity;
    const tryAt = (fw: number, fh: number, rot: boolean): void => {
      for (const f of this.free) {
        if (fw > f.w + 1e-9 || fh > f.h + 1e-9) continue;
        const short = Math.min(f.w - fw, f.h - fh);
        const long = Math.max(f.w - fw, f.h - fh);
        // Ties go to the lower, then the more left place, so plates fill from a corner.
        if (short < bestShort || (short === bestShort && (long < bestLong || (long === bestLong && best && (f.y < best.y || (f.y === best.y && f.x < best.x)))))) {
          best = { x: f.x, y: f.y, w: fw, h: fh, rot };
          bestShort = short;
          bestLong = long;
        }
      }
    };
    tryAt(w, h, false);
    if (turn && w !== h) tryAt(h, w, true);
    if (best) this.place(best);
    return best;
  }
  private place(r: Rect): void {
    const next: Rect[] = [];
    for (const f of this.free) {
      if (r.x >= f.x + f.w || r.x + r.w <= f.x || r.y >= f.y + f.h || r.y + r.h <= f.y) {
        next.push(f);
        continue;
      }
      if (r.x > f.x) next.push({ x: f.x, y: f.y, w: r.x - f.x, h: f.h });
      if (r.x + r.w < f.x + f.w) next.push({ x: r.x + r.w, y: f.y, w: f.x + f.w - (r.x + r.w), h: f.h });
      if (r.y > f.y) next.push({ x: f.x, y: f.y, w: f.w, h: r.y - f.y });
      if (r.y + r.h < f.y + f.h) next.push({ x: f.x, y: r.y + r.h, w: f.w, h: f.y + f.h - (r.y + r.h) });
    }
    // Drop free rectangles inside others (of two the same, the first stays).
    const inside = (a: Rect, b: Rect): boolean => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;
    this.free = next.filter((a, i) => !next.some((b, j) => j !== i && inside(a, b) && (!inside(b, a) || j < i)));
  }
}

/** The bed a printer packs into: spacing is added to every part and to the bed, so parts keep it between them but not at the edge. */
const usable = (p: PrinterConfig, spacing: number): { w: number; h: number } => ({ w: p.bed.x - 2 * p.margin + spacing, h: p.bed.y - 2 * p.margin + spacing });

/** Whether one print of `m` fits `p` at all. */
export function fits(m: Model, p: PrinterConfig, spacing: number): boolean {
  if (m.size.z > p.height) return false;
  const { w, h } = usable(p, spacing);
  const a = m.size.x + spacing;
  const b = m.size.y + spacing;
  return (a <= w && b <= h) || (m.rotate && b <= w && a <= h);
}

export function planPlates(input: PlanInput): PlanResult {
  const printers = input.printers.filter((p) => p.enabled);
  const spacing = Math.max(0, input.spacing);
  const ratio = Math.max(1, input.mixWithin ?? 2);
  const rank = new Map(input.order.map((k, i) => [k, i]));
  const byKey = (m: Model): number => rank.get(demandKey(m)) ?? Infinity;
  const models = [...input.models].sort((a, b) => byKey(a) - byKey(b) || a.name.localeCompare(b.name));
  const load: Record<string, number> = { ...(input.load ?? {}) };
  const plates: Omit<Plate, 'id'>[] = [];
  const unplaced: PlanResult['unplaced'] = [];
  let n = input.firstN ?? 1;

  /** The printer for a plate starting with `first`: one with the filament loaded when any can take it, the least busy. */
  const pickPrinter = (first: Model, filament: string): PrinterConfig => {
    const able = printers.filter((p) => fits(first, p, spacing));
    const loaded = filament ? able.filter((p) => sameFilament(p.filament, filament)) : able;
    const pool = loaded.length ? loaded : able;
    return [...pool].sort((a, b) => (load[a.id] ?? 0) - (load[b.id] ?? 0) || printers.indexOf(a) - printers.indexOf(b))[0]!;
  };
  const place = (bin: Bin, m: Model, printer: PrinterConfig): PlatePart | null => {
    if (!fits(m, printer, spacing)) return null;
    const spot = bin.insert(m.size.x + spacing, m.size.y + spacing, m.rotate);
    return spot && { modelId: m.id, x: spot.x + printer.margin, y: spot.y + printer.margin, rot: spot.rot, w: spot.w - spacing, h: spot.h - spacing };
  };
  /** Packs what of `queue` fits one bed, in order; the parts, the prints left over, and the bin (for filling). */
  const pack = (queue: Model[], printer: PrinterConfig): { parts: PlatePart[]; left: Model[]; bin: Bin } => {
    const { w, h } = usable(printer, spacing);
    const bin = new Bin(w, h);
    const parts: PlatePart[] = [];
    const left: Model[] = [];
    for (const m of queue) {
      const part = place(bin, m, printer);
      if (part) parts.push(part);
      else left.push(m);
    }
    return { parts, left, bin };
  };
  /** Fills a plate's free space with more of the model it holds most of; the copies added. */
  const fillUp = (parts: PlatePart[], bin: Bin, printer: PrinterConfig): Record<string, number> => {
    const tally = new Map<string, number>();
    for (const p of parts) tally.set(p.modelId, (tally.get(p.modelId) ?? 0) + 1);
    const most = [...tally].sort((a, b) => b[1] - a[1])[0]?.[0];
    const m = models.find((x) => x.id === most);
    const extra: Record<string, number> = {};
    if (!m) return extra;
    for (let part = place(bin, m, printer); part; part = place(bin, m, printer)) {
      parts.push(part);
      extra[demandKey(m)] = (extra[demandKey(m)] ?? 0) + Math.max(1, m.yield);
    }
    return extra;
  };
  const addPlate = (printer: PrinterConfig, filament: string, parts: PlatePart[], extra: Record<string, number>): void => {
    const items: Record<string, number> = {};
    let minutes = PLATE_OVERHEAD_MIN;
    for (const part of parts) {
      const m = models.find((x) => x.id === part.modelId)!;
      const k = demandKey(m);
      items[k] = (items[k] ?? 0) + Math.max(1, m.yield);
      minutes += guessMinutes(m);
    }
    load[printer.id] = (load[printer.id] ?? 0) + minutes;
    plates.push({ n: n++, printerId: printer.id, filament: filament || printer.filament, parts, items, ...(Object.keys(extra).length ? { extra } : {}), state: 'queued', minutes });
  };
  /** Plates for a queue until it is empty; the last one filled up when asked. */
  const platesFor = (queue: Model[], filament: string): void => {
    while (queue.length) {
      const printer = pickPrinter(queue[0]!, filament);
      const { parts, left, bin } = pack(queue, printer);
      queue.splice(0, queue.length, ...left);
      addPlate(printer, filament, parts, input.fill && !queue.length ? fillUp(parts, bin, printer) : {});
    }
  };

  // The prints wanted, one entry per print, per model.
  const wanted: { m: Model; prints: Model[] }[] = [];
  for (const m of models) {
    const prints = printsFor(input.counts[demandKey(m)] ?? 0, m.yield);
    if (!prints) continue;
    if (!printers.some((p) => fits(m, p, spacing))) {
      const reason = !printers.length ? 'No printer is switched on.' : printers.every((p) => m.size.z > p.height) ? 'Taller than every printer can print.' : 'Bigger than every bed.';
      unplaced.push({ modelId: m.id, prints, reason });
      continue;
    }
    wanted.push({ m, prints: Array.from({ length: prints }, () => m) });
  }
  const filamentOf = (m: Model): string => m.filament.trim();
  const byFilament = (list: Model[]): Map<string, { filament: string; queue: Model[] }> => {
    const out = new Map<string, { filament: string; queue: Model[] }>();
    for (const m of list) {
      // Models with settings of their own only share a plate with models with the same settings.
      const k = `${filamentOf(m).toLowerCase()}|${settingsKey(m.settings)}`;
      if (!out.has(k)) out.set(k, { filament: filamentOf(m), queue: [] });
      out.get(k)!.queue.push(m);
    }
    return out;
  };

  if (input.groupBy === 'model') {
    for (const w of wanted) platesFor(w.prints, filamentOf(w.m));
  } else if (input.groupBy === 'filament') {
    for (const g of byFilament(wanted.flatMap((w) => w.prints)).values()) platesFor(g.queue, g.filament);
  } else {
    // Auto: each model gets plates of its own while it fills them; what is left of each (less
    // than a plate) shares plates with the leftovers of models in the same filament whose prints
    // take about as long, within `mixWithin` times.
    const leftovers: Model[] = [];
    for (const { m, prints } of wanted) {
      while (prints.length) {
        const printer = pickPrinter(m, filamentOf(m));
        const { parts, left, bin } = pack(prints, printer);
        // Full when the prints ran out with no room for one more; less than that is a leftover.
        if (!left.length && place(bin, m, printer)) {
          leftovers.push(...prints);
          break;
        }
        prints.splice(0, prints.length, ...left);
        addPlate(printer, filamentOf(m), parts, {});
      }
    }
    for (const { filament, queue } of byFilament(leftovers).values()) {
      while (queue.length) {
        const anchor = queue[0]!;
        const t = guessMinutes(anchor);
        const close = (m: Model): boolean => Math.max(t, guessMinutes(m)) / Math.max(1, Math.min(t, guessMinutes(m))) <= ratio;
        const printer = pickPrinter(anchor, filament);
        const { parts, bin } = pack(queue.filter(close), printer);
        // Take out of the queue exactly the prints that went on (a model may be in it more than once).
        for (const part of parts) queue.splice(queue.findIndex((m) => m.id === part.modelId), 1);
        addPlate(printer, filament, parts, input.fill ? fillUp(parts, bin, printer) : {});
      }
    }
  }
  return { plates, unplaced };
}

/** A plate's label for lists and notifications: "Plate 3 · PLA Black · 12 parts". */
export const plateLabel = (p: Pick<Plate, 'n' | 'filament' | 'parts'>): string => [`Plate ${p.n}`, p.filament, `${p.parts.length} ${p.parts.length === 1 ? 'part' : 'parts'}`].filter(Boolean).join(' · ');
