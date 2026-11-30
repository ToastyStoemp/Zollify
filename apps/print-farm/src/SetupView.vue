<script setup lang="ts">
import { computed } from 'vue';
import { filamentKey, gramsPerUnitOf, money } from '../electron/cost';
import { SLICERS, type PlateGrouping, type SlicerKind } from '../electron/shared';
import { access, api, currency, links, loadMaterials, models, perGram, save, saveForAccount, settings } from './state';

/** Where the slicers are, and how plates are made. */
const slicers = computed(() => settings.value?.slicers ?? { orca: '', 'bambu-studio': '', prusaslicer: '' });
async function browse(kind: SlicerKind): Promise<void> {
  const file = await api.pick.exe(kind);
  if (file) await save({ slicers: { ...slicers.value, [kind]: file } });
}
// ── Filament and cost ──
/** Every filament named by a model or a printer, once (by its key), as first written. */
const filaments = computed(() => {
  const seen = new Map<string, string>();
  for (const name of [...models.value.map((m) => m.filament), ...(settings.value?.printers ?? []).map((p) => p.filament)]) if (name.trim() && !seen.has(filamentKey(name))) seen.set(filamentKey(name), name.trim());
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
});
const materials = computed(() => access.value?.materials ?? []);
function link(filament: string, materialId: string): Promise<void> {
  const next = { ...links.value };
  const m = materials.value.find((x) => x.id === materialId);
  if (!m) delete next[filamentKey(filament)];
  else next[filamentKey(filament)] = { material: m.id, gramsPerUnit: next[filamentKey(filament)]?.material === m.id ? next[filamentKey(filament)]!.gramsPerUnit : gramsPerUnitOf(m.unit) };
  return saveForAccount('filamentMaterials', next);
}
function gramsPerUnit(filament: string, v: string): Promise<void> {
  const cur = links.value[filamentKey(filament)];
  if (!cur) return Promise.resolve();
  return saveForAccount('filamentMaterials', { ...links.value, [filamentKey(filament)]: { ...cur, gramsPerUnit: Math.max(0.001, Number(v) || 1) } });
}
const materialOf = (filament: string) => materials.value.find((m) => m.id === links.value[filamentKey(filament)]?.material);
/** "CHF 24.00 a kg", what the filament costs now. */
const perKg = (filament: string): string => {
  const g = perGram(filament);
  return g === null ? '' : `${money(g * 1000, currency.value)} a kg`;
};
/** Filament left, in grams and spools of 1 kg: what the material has on hand. */
const left = (filament: string): string => {
  const m = materialOf(filament);
  const l = links.value[filamentKey(filament)];
  if (!m || !l) return '';
  const g = m.onHand * l.gramsPerUnit;
  return g >= 1000 ? `${Math.round(g / 100) / 10} kg left` : `${Math.round(g)} g left`;
};

const num = (v: string, min = 0, max = 9999): number => Math.min(max, Math.max(min, Math.floor(Number(v) || 0)));
</script>

<template>
  <section class="panel">
    <h2>Slicers</h2>
    <p class="muted">Each printer slices with the slicer chosen for it under Printers. Only the ones you use need to be here.</p>
    <table>
      <tbody>
        <tr v-for="(label, k) in SLICERS" :key="k">
          <td>{{ label }}</td>
          <td><code v-if="slicers[k]">{{ slicers[k] }}</code><span v-else class="muted">Not found</span></td>
          <td class="row-actions">
            <button type="button" @click="browse(k)">Browse</button>
            <button v-if="slicers[k]" type="button" class="quiet" @click="save({ slicers: { ...slicers, [k]: '' } })">Clear</button>
          </td>
        </tr>
      </tbody>
    </table>
  </section>

  <section v-if="settings" class="panel">
    <div class="toolbar">
      <h2>Filament and cost</h2>
      <span class="spacer"></span>
      <button type="button" class="quiet" @click="loadMaterials">Read again</button>
    </div>
    <p class="muted">Link each filament to its material in Zollify (Sourcing → Materials). Each finished plate takes its grams off it, a failed one as far as it got (as waste), and every plate and copy shows what its filament costs, at the price of the batch now in use. Easiest: a material counted in g, bought in spools of 1000.</p>
    <p v-if="access?.note" class="warn">{{ access.note }}</p>
    <p v-if="!filaments.length" class="muted">Name the filaments of your models (Library) and printers first.</p>
    <table v-else>
      <thead><tr><th>Filament</th><th>Sourcing material</th><th class="num" title="Grams in one unit of the material: 1 for a material counted in g, 1000 for one counted in kg or spools of 1 kg">Grams per unit</th><th class="num">Price</th><th class="num">On hand</th></tr></thead>
      <tbody>
        <tr v-for="f in filaments" :key="f">
          <td>{{ f }}</td>
          <td>
            <select :value="links[filamentKey(f)]?.material ?? ''" :disabled="!materials.length" @change="link(f, ($event.target as HTMLSelectElement).value)">
              <option value="">Not tracked</option>
              <option v-for="m in materials" :key="m.id" :value="m.id">{{ m.name }} ({{ m.unit }})</option>
            </select>
          </td>
          <td class="num"><input v-if="links[filamentKey(f)]" type="number" min="0.001" step="any" :value="links[filamentKey(f)]!.gramsPerUnit" @change="gramsPerUnit(f, ($event.target as HTMLInputElement).value)" /></td>
          <td class="num">{{ perKg(f) || (materialOf(f) && materialOf(f)!.unitCost === undefined ? 'Server too old' : materialOf(f) ? 'Nothing bought yet' : '') }}</td>
          <td class="num" :class="{ warn: materialOf(f) && materialOf(f)!.lowAt !== undefined && materialOf(f)!.onHand <= materialOf(f)!.lowAt! }">{{ left(f) }}</td>
        </tr>
      </tbody>
    </table>
  </section>

  <section v-if="settings" class="panel">
    <h2>Plates</h2>
    <div class="grid">
      <label><span>Space between parts (mm)</span><input type="number" min="0" max="50" :value="settings.spacing" @change="save({ spacing: num(($event.target as HTMLInputElement).value, 0, 50) })" /></label>
      <label><span>A plate holds</span>
        <select :value="settings.groupBy" @change="save({ groupBy: ($event.target as HTMLSelectElement).value as PlateGrouping })">
          <option value="auto">Auto: one model while it fills plates, leftovers of similar models together</option>
          <option value="model">Always one model (a failed plate loses only that one)</option>
          <option value="filament">Any models in one filament (fewest plates, mixed sizes)</option>
        </select>
      </label>
      <label v-if="settings.groupBy === 'auto'"><span>Models share a plate when their prints take</span>
        <select :value="settings.mixWithin" @change="save({ mixWithin: Number(($event.target as HTMLSelectElement).value) })">
          <option :value="1.25">within 25% of each other</option>
          <option :value="1.5">up to 1.5× as long</option>
          <option :value="2">up to twice as long</option>
          <option :value="3">up to 3× as long</option>
          <option :value="1000">any time (filament alone decides)</option>
        </select>
      </label>
      <label class="inline" title="8 wanted and a plate fits 12: prints 12, the extra 4 go to stock"><input type="checkbox" :checked="settings.fillPlates" @change="save({ fillPlates: ($event.target as HTMLInputElement).checked })" /> Fill a last plate's free space with more of the model it holds most of</label>
      <label><span>Main target</span><input type="number" min="0" :value="settings.target" @change="save({ target: num(($event.target as HTMLInputElement).value, 0, 999) })" /><small class="muted">Stock to print up to, for items without a target of their own.</small></label>
      <label class="inline"><input type="checkbox" :checked="settings.addToStock" @change="save({ addToStock: ($event.target as HTMLInputElement).checked })" /> Add printed copies to Zollify stock</label>
      <label class="inline"><input type="checkbox" :checked="settings.allowRemote" @change="save({ allowRemote: ($event.target as HTMLInputElement).checked })" /> Start plates when asked from Zollify</label>
    </div>
  </section>
</template>

<style scoped>
.panel { display: flex; flex-direction: column; gap: .5rem; }
.panel h2 { margin: 0; font-size: 1rem; }
.panel p { margin: 0; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(16rem, 1fr)); gap: .8rem 1rem; align-items: start; }
input[type='number'] { width: 100%; }
</style>
