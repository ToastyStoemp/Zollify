<script setup lang="ts">
import { computed, ref } from 'vue';
import { family, SPEED_KEYS } from '../electron/settings';
import { duration, type Plate, type PrinterConfig } from '../electron/shared';
import { api, guard, say, settings } from './state';
import SettingsEditor from './SettingsEditor.vue';

/**
 * This plate, once: settings over the printer's and the model's, for this plate only (gone when it
 * is planned again). The three that trade quality for time have boxes of their own; "Fit in"
 * slices again, a step quicker each time, until it takes no longer than asked.
 */
const props = defineProps<{ plate: Plate; printer?: PrinterConfig }>();

const keys = computed(() => SPEED_KEYS[family(props.printer?.slicer ?? 'orca')]);
const own = computed(() => props.plate.settings ?? {});
/** What the last slice used, with this plate's own settings over it. */
const now = (k: string): string => own.value[k] ?? props.plate.slicedWith?.[k] ?? '';
const quick = computed(() => [
  { key: keys.value.layer, label: 'Layer height (mm)', placeholder: '0.2' },
  { key: keys.value.infill, label: 'Infill', placeholder: '15%' },
  { key: keys.value.walls, label: 'Walls', placeholder: '2' },
]);
/** Settings other than the three, for the list. */
const others = computed(() => Object.fromEntries(Object.entries(own.value).filter(([k]) => !quick.value.some((q) => q.key === k))));

async function setAll(next: Record<string, string>): Promise<void> {
  const r = await guard('Saving', () => api.plates.setSettings(props.plate.id, next));
  if (r) settings.value = r;
}
function setQuick(key: string, value: string): Promise<void> {
  const next = { ...own.value };
  // Back to what the slicer had: no setting of its own.
  if (!value.trim() || value.trim() === props.plate.slicedWith?.[key]) delete next[key];
  else next[key] = value.trim();
  return setAll(next);
}
const setOthers = (o: Record<string, string>): Promise<void> => setAll({ ...Object.fromEntries(Object.entries(own.value).filter(([k]) => quick.value.some((q) => q.key === k))), ...o });

const hours = ref(Math.floor(props.plate.minutes / 60));
const mins = ref(props.plate.minutes % 60);
async function fit(): Promise<void> {
  const target = Math.max(1, hours.value * 60 + mins.value);
  const r = await guard(`Slicing to fit ${duration(target)}`, () => api.plates.fitTime(props.plate.id, target));
  if (!r) return;
  const how = r.steps.length ? ` with ${r.steps.join(', ')}` : '';
  say(r.fits ? `Plate ${props.plate.n} now takes ${duration(r.minutes)}${how}.` : `Plate ${props.plate.n} takes ${duration(r.minutes)} at the quickest${how}: still over ${duration(target)}. Split it, or change more by hand.`);
}
const slice = (): Promise<unknown> => guard('Slicing', () => api.plates.slice(props.plate.id));
const reset = (): Promise<void> => setAll({});
const changed = computed(() => Object.keys(own.value).length > 0);
</script>

<template>
  <div class="adjust">
    <p class="muted small">
      For this plate only, over the printer's and the model's settings; planning again starts it afresh.
      <template v-if="plate.baseMinutes && changed && plate.state === 'sliced'"> Without them: {{ duration(plate.baseMinutes) }}, now {{ duration(plate.minutes) }}.</template>
    </p>
    <div class="quick">
      <label v-for="q in quick" :key="q.key">
        <span>{{ q.label }}</span>
        <input :value="now(q.key)" :placeholder="q.placeholder" :class="{ own: own[q.key] !== undefined }" @change="setQuick(q.key, ($event.target as HTMLInputElement).value)" />
      </label>
    </div>
    <SettingsEditor :model-value="others" :families="[family(printer?.slicer ?? 'orca')]" :inherited="plate.slicedWith" @update:model-value="setOthers" />
    <div class="toolbar">
      <span class="fit">
        Fit in
        <input v-model.number="hours" type="number" min="0" aria-label="Hours" /> h
        <input v-model.number="mins" type="number" min="0" max="59" aria-label="Minutes" /> min
        <button type="button" @click="fit">Fit</button>
      </span>
      <span class="spacer"></span>
      <button type="button" :disabled="plate.state === 'sliced'" @click="slice">Slice with these</button>
      <button type="button" class="quiet" :disabled="!changed" @click="reset">Reset</button>
    </div>
  </div>
</template>

<style scoped>
.adjust { display: flex; flex-direction: column; gap: .5rem; margin-top: .4rem; padding: .6rem; border-radius: 8px; background: var(--zfy-bg); }
.small { font-size: .82rem; margin: 0; }
.quick { display: flex; gap: .6rem; flex-wrap: wrap; }
.quick input { width: 7rem; }
.quick input.own { border-color: var(--zfy-primary); }
.fit { display: inline-flex; align-items: center; gap: .3rem; }
.fit input { width: 3.8rem; }
</style>
