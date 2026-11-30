import { demandKey, guessMinutes, printsFor, sameFilament, type Model, type Plate, type PlatePart, type PrinterConfig } from './shared.js';

/**
 * Build plates: the copies wanted, as prints of each model, packed onto the beds of the printers
 * that can take them. Pure, so it can be tested and run again whenever the counts change.
 *
 * - One model per plate (or any models of one filament, with "groupBy: filament").
 * - With `fill`, a plate that holds one model and has room left is filled up with more of it:
 *   8 dragons wanted and a plate fits 12 prints 12, rather than leaving the bed part empty
 *   (or sharing it with a part that prints for hours longer). The extra copies go to stock.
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
  groupBy: 'filament' | 'model';
  /** Fill a one-model plate's free space with more of that model. */
  fill?: boolean;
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
  const rank = new Map(input.order.map((k, i) => [k, i]));
  const byKey = (m: Model): number => rank.get(demandKey(m)) ?? Infinity;
  const models = [...input.models].sort((a, b) => byKey(a) - byKey(b) || a.name.localeCompare(b.name));
  const load: Record<string, number> = { ...(input.load ?? {}) };
  const plates: Omit<Plate, 'id'>[] = [];
  const unplaced: PlanResult['unplaced'] = [];
  let n = input.firstN ?? 1;

  // The prints wanted, one entry per print, grouped by what may share a plate.
  const groups = new Map<string, { filament: string; queue: Model[] }>();
  for (const m of models) {
    const prints = printsFor(input.counts[demandKey(m)] ?? 0, m.yield);
    if (!prints) continue;
    const able = printers.filter((p) => fits(m, p, spacing));
    if (!able.length) {
      const reason = !printers.length ? 'No printer is switched on.' : printers.every((p) => m.size.z > p.height) ? 'Taller than every printer can print.' : 'Bigger than every bed.';
      unplaced.push({ modelId: m.id, prints, reason });
      continue;
    }
    const g = input.groupBy === 'model' ? `m:${m.id}` : `f:${m.filament.trim().toLowerCase()}`;
    if (!groups.has(g)) groups.set(g, { filament: m.filament.trim(), queue: [] });
    for (let i = 0; i < prints; i++) groups.get(g)!.queue.push(m);
  }

  for (const { filament, queue } of groups.values()) {
    while (queue.length) {
      const first = queue[0]!;
      // Printers with the filament loaded, when any can take the first part; else every printer that can.
      const able = printers.filter((p) => fits(first, p, spacing));
      const loaded = filament ? able.filter((p) => sameFilament(p.filament, filament)) : able;
      const pool = loaded.length ? loaded : able;
      const printer = [...pool].sort((a, b) => (load[a.id] ?? 0) - (load[b.id] ?? 0) || printers.indexOf(a) - printers.indexOf(b))[0]!;
      const { w, h } = usable(printer, spacing);
      const bin = new Bin(w, h);
      const parts: PlatePart[] = [];
      const left: Model[] = [];
      for (const m of queue) {
        const spot = fits(m, printer, spacing) ? bin.insert(m.size.x + spacing, m.size.y + spacing, m.rotate) : null;
        if (!spot) {
          left.push(m);
          continue;
        }
        parts.push({ modelId: m.id, x: spot.x + printer.margin, y: spot.y + printer.margin, rot: spot.rot, w: spot.w - spacing, h: spot.h - spacing });
      }
      queue.splice(0, queue.length, ...left);
      // The group's last plate, of one model, with room for more: more of the same.
      const only = parts.length && parts.every((p) => p.modelId === parts[0]!.modelId) ? models.find((m) => m.id === parts[0]!.modelId) : undefined;
      const extra: Record<string, number> = {};
      if (input.fill && only && !queue.length) {
        for (let spot = bin.insert(only.size.x + spacing, only.size.y + spacing, only.rotate); spot; spot = bin.insert(only.size.x + spacing, only.size.y + spacing, only.rotate)) {
          parts.push({ modelId: only.id, x: spot.x + printer.margin, y: spot.y + printer.margin, rot: spot.rot, w: spot.w - spacing, h: spot.h - spacing });
          extra[demandKey(only)] = (extra[demandKey(only)] ?? 0) + Math.max(1, only.yield);
        }
      }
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
    }
  }
  return { plates, unplaced };
}

/** A plate's label for lists and notifications: "Plate 3 · PLA Black · 12 parts". */
export const plateLabel = (p: Pick<Plate, 'n' | 'filament' | 'parts'>): string => [`Plate ${p.n}`, p.filament, `${p.parts.length} ${p.parts.length === 1 ? 'part' : 'parts'}`].filter(Boolean).join(' · ');
