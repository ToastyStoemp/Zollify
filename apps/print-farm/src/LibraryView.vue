<script setup lang="ts">
import { computed, ref } from 'vue';
import { duration, guessMinutes, type Model } from '../electron/shared';
import { copyCost, gramsOf, money } from '../electron/cost';
import { family } from '../electron/settings';
import SettingsEditor from './SettingsEditor.vue';
import { api, busy, currency, error, guard, models, perGram, preview, rows, saveForAccount, say, settings } from './state';

/**
 * The library: model files on this computer (STL, OBJ, 3MF), each linked to the Zollify product or
 * variant its prints add to, with the filament it prints in and how many copies one print makes.
 */

const filter = ref('');
/** The model whose settings are open. */
const openSettings = ref<string | null>(null);
/** The slicers the printers use, for the settings' suggestions. */
const families = computed(() => [...new Set((settings.value?.printers ?? []).map((p) => family(p.slicer)))]);
const shown = computed(() => {
  const q = filter.value.trim().toLowerCase();
  return models.value.filter((m) => !q || `${m.name} ${m.filament} ${itemLabel(m.item)}`.toLowerCase().includes(q));
});
const itemLabel = (key: string | null): string => {
  if (!key) return '';
  const r = rows.value.find((x) => x.key === key);
  return r ? [r.title, r.variant].filter(Boolean).join(' · ') : 'An item no longer in Zollify';
};
/** Items another model already prints: one model per item. */
const taken = computed(() => new Map(models.value.filter((m) => m.item).map((m) => [m.item!, m.id])));
/** The filaments named anywhere, for the box's suggestions. */
const filaments = computed(() => [...new Set([...models.value.map((m) => m.filament), ...(settings.value?.printers ?? []).map((p) => p.filament)].filter(Boolean))].sort());

async function add(files: string[]): Promise<void> {
  if (!files.length) return;
  const r = await guard(`Reading ${files.length} ${files.length === 1 ? 'model' : 'models'}`, () => api.library.add(files));
  if (!r) return;
  settings.value = r.settings;
  if (r.errors.length) error.value = r.errors.join('\n');
  else say(`${files.length} ${files.length === 1 ? 'model' : 'models'} in the library.`);
}
const pick = async (): Promise<void> => add(await api.pick.models());
const dropping = ref(false);
function drop(e: DragEvent): void {
  dropping.value = false;
  const files = [...(e.dataTransfer?.files ?? [])].map((f) => api.pathOf(f)).filter((p) => /\.(stl|obj|3mf)$/i.test(p));
  void add(files);
}

const change = (m: Model, patch: Partial<Model>): Promise<void> => saveForAccount('models', models.value.map((x) => (x.id === m.id ? { ...x, ...patch } : x)));
function remove(m: Model): Promise<void> {
  if (!confirm(`Take ${m.name} out of the library? The file stays where it is.`)) return Promise.resolve();
  return saveForAccount('models', models.value.filter((x) => x.id !== m.id));
}
const size = (m: Model): string => `${Math.round(m.size.x)} × ${Math.round(m.size.y)} × ${Math.round(m.size.z)} mm`;
</script>

<template>
  <section class="panel" :class="{ dropping }" @dragover.prevent="dropping = true" @dragleave="dropping = false" @drop.prevent="drop">
    <div class="toolbar">
      <h2>Library <span class="muted">({{ models.length }})</span></h2>
      <input v-model="filter" type="search" placeholder="Search" aria-label="Search the library" />
      <span class="spacer"></span>
      <span class="muted small">Drop STL, OBJ or 3MF files here, or</span>
      <button type="button" class="primary" :disabled="!!busy" @click="pick">Add models</button>
    </div>
    <p v-if="!models.length" class="muted">No models yet. A model is a file on this computer; link it to the Zollify item its prints add to.</p>
    <table v-else>
      <thead>
        <tr><th>Model</th><th>Zollify item</th><th>Filament</th><th class="num" title="Copies one print of the file makes">Copies per print</th><th>Size</th><th class="num">One print</th><th class="num" title="Filament per copy, at its Sourcing material's price now (Setup → Filament and cost)">Filament a copy</th><th></th></tr>
      </thead>
      <tbody>
        <template v-for="m in shown" :key="m.id">
        <tr>
          <td>
            <input class="name" :value="m.name" aria-label="Name" @change="change(m, { name: ($event.target as HTMLInputElement).value.trim() || m.name })" />
            <div class="muted small file" :title="m.file">{{ m.file }}</div>
          </td>
          <td>
            <select :value="m.item ?? ''" aria-label="Zollify item" @change="change(m, { item: ($event.target as HTMLSelectElement).value || null })">
              <option value="">Not linked (not counted into stock)</option>
              <option v-if="m.item && !rows.some((r) => r.key === m.item)" :value="m.item">{{ itemLabel(m.item) }}</option>
              <option v-for="r in rows" :key="r.key" :value="r.key" :disabled="taken.has(r.key) && taken.get(r.key) !== m.id">{{ [r.title, r.variant].filter(Boolean).join(' · ') }}{{ r.sku ? ` (${r.sku})` : '' }}</option>
            </select>
          </td>
          <td><input :value="m.filament" list="filaments" placeholder="Any" aria-label="Filament" @change="change(m, { filament: ($event.target as HTMLInputElement).value.trim() })" /></td>
          <td class="num"><input type="number" min="1" :value="m.yield" aria-label="Copies per print" @change="change(m, { yield: Math.max(1, Math.floor(Number(($event.target as HTMLInputElement).value) || 1)) })" /></td>
          <td>
            {{ size(m) }}
            <label class="inline small"><input type="checkbox" :checked="m.rotate" @change="change(m, { rotate: ($event.target as HTMLInputElement).checked })" /> may turn</label>
          </td>
          <td class="num" :title="m.minutes ? 'From the slicer' : 'A guess from its volume, until a plate with it is sliced'">{{ m.minutes ? '' : '~' }}{{ duration(guessMinutes(m)) }}<br /><span class="muted small">{{ m.grams ? '' : '~' }}{{ gramsOf(m) }} g</span></td>
          <td class="num"><template v-if="perGram(m.filament) !== null">{{ m.grams ? '' : '~' }}{{ money(copyCost(m, perGram(m.filament)!), currency) }}</template><span v-else class="muted small" :title="m.filament ? 'Link this filament to a Sourcing material under Setup' : 'Name its filament first'">-</span></td>
          <td class="row-actions">
            <button type="button" class="quiet" :title="`See ${m.name} in 3D`" @click="preview = { kind: 'model', id: m.id }">3D</button>
            <button type="button" class="quiet" title="Read the file again" @click="add([m.file])">Reload</button>
            <button type="button" class="quiet" :aria-expanded="openSettings === m.id" :title="'Slicer settings for this model, over the printer\'s'" @click="openSettings = openSettings === m.id ? null : m.id">Settings{{ Object.keys(m.settings ?? {}).length ? ` (${Object.keys(m.settings ?? {}).length})` : '' }}</button>
            <button type="button" class="quiet" @click="remove(m)">Remove</button>
          </td>
        </tr>
        <tr v-if="openSettings === m.id" class="settings-row">
          <td colspan="8">
            <SettingsEditor
              :model-value="m.settings"
              :families="families"
              hint="Over the printer's settings, whenever this model prints: more walls, supports, another infill. It shares plates only with models with the same settings."
              @update:model-value="change(m, { settings: Object.keys($event).length ? $event : undefined })"
            />
          </td>
        </tr>
        </template>
      </tbody>
    </table>
    <datalist id="filaments"><option v-for="f in filaments" :key="f" :value="f" /></datalist>
  </section>
</template>

<style scoped>
.panel h2 { margin: 0; font-size: 1rem; }
.toolbar { margin-bottom: .6rem; }
.dropping { outline: 2px dashed var(--zfy-primary); outline-offset: -4px; }
.name { width: 100%; min-width: 12rem; }
.file { max-width: 22rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
td select { max-width: 20rem; }
.small { font-size: .8rem; }
.settings-row td { background: var(--zfy-bg); }
</style>
