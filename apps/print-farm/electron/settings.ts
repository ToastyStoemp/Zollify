import type { SlicerKind } from './shared.js';

// No Node modules here: the window loads this file too.

/**
 * Slicer settings set on top of a printer's profiles, in layers, each over the one before:
 *
 *   the printer's profiles  <  the printer's own settings  <  the model's  <  this plate's, once
 *
 * A setting is the slicer's own key, as its profile files write it ("prime_volume",
 * "sparse_infill_density", "fill_density"), with a value as typed ("45", "10%"). They reach the
 * slicer in its profiles, not as command-line flags whose spelling differs between slicers:
 *
 * - OrcaSlicer and Bambu Studio: copies of the printer's JSON profiles with the keys changed
 *   where a profile has them; keys none has go into the process profile.
 * - PrusaSlicer: one more .ini, loaded after the others, so its keys win.
 */

export type Overrides = Record<string, string>;

/** Later layers win; an empty value takes a key out (back to what the layer below says). */
export function layered(...layers: (Overrides | undefined)[]): Overrides {
  const out: Overrides = {};
  for (const l of layers) {
    for (const [k, v] of Object.entries(l ?? {})) {
      const key = k.trim();
      if (!key) continue;
      if (v.trim() === '') delete out[key];
      else out[key] = v.trim();
    }
  }
  return out;
}

/** Same settings, whatever the order: two models with this may share a plate. */
export const settingsKey = (o: Overrides | undefined): string =>
  JSON.stringify(
    Object.entries(o ?? {})
      .filter(([k, v]) => k.trim() && v.trim())
      .sort(([a], [b]) => a.localeCompare(b)),
  );

/** Only letters, digits and _ - .: a key that is not one is not passed on. */
export const validKey = (k: string): boolean => /^[A-Za-z0-9_.-]{1,80}$/.test(k);

/**
 * A JSON profile with the overrides it has keys for set; the keys it had. A value kept as a list
 * (one per extruder or filament) gets the new value in every place.
 */
export function patchJson(profile: Record<string, unknown>, o: Overrides): { profile: Record<string, unknown>; used: string[] } {
  const out = { ...profile };
  const used: string[] = [];
  for (const [k, v] of Object.entries(o)) {
    if (!(k in profile)) continue;
    const was = profile[k];
    out[k] = Array.isArray(was) ? was.map(() => v) : v;
    used.push(k);
  }
  return { profile: out, used };
}

/** The overrides as an .ini PrusaSlicer loads last. Line breaks in a value are dropped. */
export const iniOf = (o: Overrides): string =>
  `# Print Farm: this plate's settings, over the printer's profiles\n${Object.entries(o)
    .filter(([k]) => validKey(k))
    .map(([k, v]) => `${k} = ${v.replace(/[\r\n]+/g, ' ')}`)
    .join('\n')}\n`;

/** The settings plain G-code was made with: PrusaSlicer writes "; key = value" lines at its end. */
export function settingsOfGcode(tail: string): Overrides {
  const out: Overrides = {};
  for (const m of tail.matchAll(/^; ([a-z0-9_]+) = (.*)$/gm)) out[m[1]!] = m[2]!.trim();
  return out;
}

// ── Making a plate quicker, one step at a time ──

/** The keys for the three things that trade quality for time, as each slicer names them. */
export const SPEED_KEYS: Record<'bambu' | 'prusa', { layer: string; infill: string; walls: string }> = {
  bambu: { layer: 'layer_height', infill: 'sparse_infill_density', walls: 'wall_loops' },
  prusa: { layer: 'layer_height', infill: 'fill_density', walls: 'perimeters' },
};
export const family = (s: SlicerKind): 'bambu' | 'prusa' => (s === 'prusaslicer' ? 'prusa' : 'bambu');

/** Keys a printer's or model's settings often need, for the boxes' suggestions. */
export const COMMON_KEYS: Record<'bambu' | 'prusa', string[]> = {
  bambu: ['prime_volume', 'flush_multiplier', 'enable_prime_tower', 'prime_tower_width', 'layer_height', 'sparse_infill_density', 'sparse_infill_pattern', 'wall_loops', 'top_shell_layers', 'bottom_shell_layers', 'enable_support', 'support_type', 'brim_type', 'brim_width', 'outer_wall_speed', 'inner_wall_speed', 'sparse_infill_speed', 'nozzle_temperature', 'hot_plate_temp', 'curr_bed_type', 'seam_position', 'ironing_type'],
  prusa: ['wipe_tower', 'wipe_tower_width', 'purging_volumes', 'layer_height', 'fill_density', 'fill_pattern', 'perimeters', 'top_solid_layers', 'bottom_solid_layers', 'support_material', 'brim_width', 'perimeter_speed', 'infill_speed', 'temperature', 'bed_temperature', 'seam_position', 'ironing'],
};

const num = (v: string | undefined, fallback: number): number => {
  const n = parseFloat(String(v ?? '').replace('%', ''));
  return Number.isFinite(n) ? n : fallback;
};
const fmt = (n: number): string => String(Math.round(n * 100) / 100);

/**
 * Ways to make a plate quicker, least visible first, each on top of the one before: less infill,
 * thicker layers, one wall fewer, thicker layers still. `now`: what the plate was sliced with.
 * Steps that would change nothing (already at the floor) are left out.
 */
export function speedUpSteps(slicer: SlicerKind, now: Overrides, nozzle = 0.4): { label: string; settings: Overrides }[] {
  const k = SPEED_KEYS[family(slicer)];
  const infill = num(now[k.infill], 15);
  const layer = num(now[k.layer], 0.2);
  const walls = num(now[k.walls], 2);
  const maxLayer = Math.round(nozzle * 0.7 * 100) / 100;
  const steps: { label: string; settings: Overrides }[] = [];
  let acc: Overrides = {};
  const push = (label: string, add: Overrides): void => {
    acc = { ...acc, ...add };
    steps.push({ label, settings: { ...acc } });
  };
  const lessInfill = Math.max(8, Math.round(infill * 0.66));
  if (lessInfill < infill) push(`infill ${lessInfill}%`, { [k.infill]: `${lessInfill}%` });
  const thicker = Math.min(maxLayer, Math.round((layer + 0.04) * 100) / 100);
  if (thicker > layer) push(`layers ${fmt(thicker)} mm`, { [k.layer]: fmt(thicker) });
  if (walls > 2) push(`${walls - 1} walls`, { [k.walls]: String(walls - 1) });
  const thickest = Math.min(maxLayer, Math.round((layer + 0.08) * 100) / 100);
  if (thickest > thicker) push(`layers ${fmt(thickest)} mm`, { [k.layer]: fmt(thickest) });
  return steps;
}
