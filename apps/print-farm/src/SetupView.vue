<script setup lang="ts">
import { computed } from 'vue';
import { SLICERS, type SlicerKind } from '../electron/shared';
import { api, save, settings } from './state';

/** Where the slicers are, and how plates are made. */
const slicers = computed(() => settings.value?.slicers ?? { orca: '', 'bambu-studio': '', prusaslicer: '' });
async function browse(kind: SlicerKind): Promise<void> {
  const file = await api.pick.exe(kind);
  if (file) await save({ slicers: { ...slicers.value, [kind]: file } });
}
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
    <h2>Plates</h2>
    <div class="grid">
      <label><span>Space between parts (mm)</span><input type="number" min="0" max="50" :value="settings.spacing" @change="save({ spacing: num(($event.target as HTMLInputElement).value, 0, 50) })" /></label>
      <label><span>A plate holds</span>
        <select :value="settings.groupBy" @change="save({ groupBy: ($event.target as HTMLSelectElement).value as 'filament' | 'model' })">
          <option value="model">One model (same print time, a failed plate loses only that one)</option>
          <option value="filament">Any models in one filament (fewer plates, mixed sizes)</option>
        </select>
      </label>
      <label class="inline" title="8 wanted and a plate fits 12: prints 12, the extra 4 go to stock"><input type="checkbox" :checked="settings.fillPlates" @change="save({ fillPlates: ($event.target as HTMLInputElement).checked })" /> Fill a plate's free space with more of the same model</label>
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
