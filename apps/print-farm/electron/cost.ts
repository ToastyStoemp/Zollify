import type { Model, Plate } from './shared.js';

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
