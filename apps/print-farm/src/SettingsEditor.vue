<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { COMMON_KEYS, validKey } from '../electron/settings';

/**
 * Slicer settings by the slicer's own keys, as its profile files write them ("prime_volume",
 * "sparse_infill_density"): a key and a value per line. A change is kept when a box is left.
 */
const props = defineProps<{ modelValue: Record<string, string> | undefined; families: ('bambu' | 'prusa')[]; hint?: string; inherited?: Record<string, string> }>();
const emit = defineEmits<{ 'update:modelValue': [value: Record<string, string>] }>();

type Row = { key: string; value: string };
const rows = ref<Row[]>([]);
watch(
  () => props.modelValue,
  (v) => {
    rows.value = Object.entries(v ?? {}).map(([key, value]) => ({ key, value }));
  },
  { immediate: true, deep: true },
);
const listId = `keys-${Math.random().toString(36).slice(2, 8)}`;
const suggestions = computed(() => [...new Set(props.families.flatMap((f) => COMMON_KEYS[f]))].sort());

function commit(): void {
  const out: Record<string, string> = {};
  for (const r of rows.value) if (validKey(r.key.trim()) && r.value.trim()) out[r.key.trim()] = r.value.trim();
  if (JSON.stringify(out) !== JSON.stringify(props.modelValue ?? {})) emit('update:modelValue', out);
}
function remove(i: number): void {
  rows.value.splice(i, 1);
  commit();
}
const bad = (r: Row): boolean => !!r.key.trim() && !validKey(r.key.trim());
</script>

<template>
  <div class="settings">
    <p v-if="hint" class="muted small">{{ hint }}</p>
    <div v-for="(r, i) in rows" :key="i" class="row">
      <input v-model="r.key" :list="listId" placeholder="setting, e.g. prime_volume" aria-label="Setting" :class="{ bad: bad(r) }" @change="commit" />
      <input v-model="r.value" :placeholder="inherited?.[r.key.trim()] ? `now ${inherited[r.key.trim()]}` : 'value'" aria-label="Value" @change="commit" />
      <button type="button" class="quiet" aria-label="Remove setting" @click="remove(i)">×</button>
    </div>
    <button type="button" class="quiet add" @click="rows.push({ key: '', value: '' })">+ Add a setting</button>
    <datalist :id="listId"><option v-for="k in suggestions" :key="k" :value="k" /></datalist>
  </div>
</template>

<style scoped>
.settings { display: flex; flex-direction: column; gap: .35rem; }
.row { display: grid; grid-template-columns: minmax(10rem, 16rem) minmax(6rem, 12rem) max-content; justify-content: start; gap: .4rem; align-items: center; }
.add { align-self: flex-start; padding-left: 0; color: var(--zfy-primary); }
.bad { border-color: var(--zfy-danger); }
.small { font-size: .82rem; margin: 0; }
</style>
