<script setup lang="ts">
import { computed } from 'vue';
import type { Plate, PrinterConfig } from '../electron/shared';
import { models } from './state';

/** A plate from above: the bed, its margin, and each part's footprint where the planner put it. */
const props = defineProps<{ plate: Plate; printer?: PrinterConfig }>();
const bed = computed(() => props.printer?.bed ?? { x: 256, y: 256 });
const name = (id: string): string => models.value.find((m) => m.id === id)?.name ?? '';
/** Bed y runs up, the picture's down. */
const top = (y: number, h: number): number => bed.value.y - y - h;
</script>

<template>
  <svg class="preview" :viewBox="`0 0 ${bed.x} ${bed.y}`" role="img" :aria-label="`Plate ${plate.n}: ${plate.parts.length} parts`">
    <rect :width="bed.x" :height="bed.y" rx="4" class="bed" />
    <rect v-if="printer" :x="printer.margin" :y="printer.margin" :width="bed.x - 2 * printer.margin" :height="bed.y - 2 * printer.margin" class="margin" />
    <rect v-for="(p, i) in plate.parts" :key="i" :x="p.x" :y="top(p.y, p.h)" :width="p.w" :height="p.h" rx="1.5" class="part">
      <title>{{ name(p.modelId) }}{{ p.rot ? ' (turned)' : '' }}</title>
    </rect>
  </svg>
</template>

<style scoped>
.preview { width: 8.5rem; height: 8.5rem; flex: none; }
.bed { fill: color-mix(in srgb, var(--zfy-ink) 6%, var(--zfy-surface)); stroke: var(--zfy-line); }
.margin { fill: none; stroke: var(--zfy-line); stroke-dasharray: 3 3; }
.part { fill: color-mix(in srgb, var(--zfy-primary) 55%, transparent); stroke: var(--zfy-primary); stroke-width: .8; }
</style>
