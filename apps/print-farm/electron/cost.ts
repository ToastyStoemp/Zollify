import { guessMinutes, type Model, type Plate } from './shared.js';

/**
 * What printing costs, through the filament: each filament (by the name models and printers use)
 * is linked to a material in Zollify's Sourcing, which knows what it paid batch by batch. A
 * finished plate takes its grams off that material; a failed one, what it got through, as waste.
 */

/** A material as Sourcing's printing calls list it. `unitCost`: the next unit's price (the batch now used); missing on older servers. */
export interface Material {
  id: string;
  name: string;
  type: string;
  unit: string;
  onHand: number;
  onOrder: number;
  lowAt?: number;
  unitCost?: number;
}

/** How Print Farm reaches the materials: through the sign-in, or not (`note` says why). */
export interface MaterialAccess {
  materials: Material[];
  /** The account's currency ("CHF"). */
  currency: string;
  note: string;
}

/** A filament's material, and how many grams one unit of it is (1 for a material counted in g, 1000 in kg or spools). */
export interface FilamentLink {
  material: string;
  gramsPerUnit: number;
}

/** The key a filament goes by: its name in lower case, spaces at the ends trimmed. */
export const filamentKey = (name: string): string => name.trim().toLowerCase();

/** Grams in one unit, from the unit's name: g → 1, kg → 1000; anything else (a spool, a roll) taken as 1 kg. */
export function gramsPerUnitOf(unit: string): number {
  const u = unit.trim().toLowerCase();
  if (/^(g|gr|gram|grams|gramme|grammes)$/.test(u)) return 1;
  if (/^(kg|kgs|kilo|kilos|kilogram|kilograms)$/.test(u)) return 1000;
  return 1000;
}

/** What a gram of a filament costs now; null when it has no material, or the material no price. */
export function pricePerGram(filament: string, links: Record<string, FilamentLink>, materials: Material[]): number | null {
  const link = links[filamentKey(filament)];
  const m = link && materials.find((x) => x.id === link.material);
  if (!m || !m.unitCost || !(link.gramsPerUnit > 0)) return null;
  return m.unitCost / link.gramsPerUnit;
}

/** PLA's density, g/cm³: a model never sliced is guessed at it. */
const DENSITY = 1.24;
/** Of a model's volume, how much a print fills: walls and the usual 15% infill. */
const FILL = 0.4;
/** Grams one print of a model takes: learned from the slicer, else guessed from its volume. */
export const gramsOf = (m: Pick<Model, 'grams' | 'volume'>): number => m.grams ?? Math.round(((m.volume / 1000) * DENSITY * FILL) * 10) / 10;

/** Grams a plate takes: the slicer's figure, else the sum of its parts' grams. */
export function plateGrams(plate: Pick<Plate, 'grams' | 'parts'>, models: Pick<Model, 'id' | 'grams' | 'volume'>[]): number {
  if (plate.grams) return plate.grams;
  return Math.round(plate.parts.reduce((g, p) => g + gramsOf(models.find((m) => m.id === p.modelId) ?? { volume: 0 }), 0) * 10) / 10;
}

/** What a failed plate used: as far as it got (its last progress), none when it never started. */
export const wastedGrams = (grams: number, progress: number | undefined): number => Math.round(grams * Math.max(0, Math.min(100, progress ?? 0))) / 100;

/** A copy's filament cost: one print's grams over the copies it makes, at the price per gram. */
export const copyCost = (m: Pick<Model, 'grams' | 'volume' | 'yield'>, perGram: number): number => (gramsOf(m) * perGram) / Math.max(1, m.yield);

/** Money as the account writes it: "CHF 3.10". */
export function money(n: number, currency: string): string {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);
  } catch {
    return `${currency} ${n.toFixed(2)}`;
  }
}

/** What one copy of a model costs, in parts: its filament, the printer's time, and its share of failed prints. */
export interface CopyCost {
  filament: number | null;
  machine: number | null;
  /** What failed prints add, at the model's failure rate. */
  failure: number;
  /** All of it per copy; null when neither the filament nor the printer time has a price. */
  total: number | null;
}

/** A rate above this is a model to fix, not to price in. */
const MAX_FAIL_RATE = 0.5;

/**
 * One copy's cost: a print's filament and printer time (minutes at `hourly`), over the copies it
 * makes. A model that fails one print in ten costs a ninth more: what failed prints wasted is
 * spread over the ones that came out.
 */
export function fullCopyCost(m: Pick<Model, 'grams' | 'volume' | 'yield' | 'minutes'>, perGram: number | null, hourly: number | null, failRate: number | null): CopyCost {
  const per = Math.max(1, m.yield);
  const filament = perGram !== null ? (gramsOf(m) * perGram) / per : null;
  const machine = hourly !== null ? ((guessMinutes(m) / 60) * hourly) / per : null;
  if (filament === null && machine === null) return { filament, machine, failure: 0, total: null };
  const base = (filament ?? 0) + (machine ?? 0);
  const rate = Math.min(MAX_FAIL_RATE, Math.max(0, failRate ?? 0));
  const failure = base / (1 - rate) - base;
  const round = (n: number): number => Math.round(n * 10000) / 10000;
  return { filament: filament === null ? null : round(filament), machine: machine === null ? null : round(machine), failure: round(failure), total: round(base + failure) };
}

/** The farm's printer time per hour: the average of the printers in use that have a rate; null when none has. */
export function farmHourly(printers: { enabled: boolean; hourlyRate?: number }[]): number | null {
  const rates = printers.filter((p) => p.enabled && typeof p.hourlyRate === 'number' && p.hourlyRate >= 0).map((p) => p.hourlyRate!);
  return rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : null;
}
