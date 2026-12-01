<script setup lang="ts">
import { computed, ref } from 'vue';
import { money } from '../electron/cost';
import { failureStats, MIN_SAMPLE, type Rate } from '../electron/stats';
import { account, currency, models, settings } from './state';

/**
 * What became of the plates: how often they fail, per printer and per model, what the failures
 * wasted, and why. Over the last 30 or 90 days, or every plate kept.
 */
const span = ref<30 | 90 | 0>(90);
const history = computed(() => settings.value?.history[account.value] ?? []);
const since = computed(() => (span.value ? Date.now() - span.value * 86_400_000 : 0));
const s = computed(() => failureStats(history.value, since.value));
const ended = computed(() => history.value.filter((h) => h.at >= since.value));
const failedPlates = computed(() => ended.value.filter((h) => !h.ok).length);

const pct = (r: Rate): string => (r.rate === null ? `${r.failed} of ${r.total}` : `${Math.round(r.rate * 100)}%`);
const printerName = (id: string): string => settings.value?.printers.find((p) => p.id === id)?.name ?? 'Printer gone';
const modelName = (id: string): string => models.value.find((m) => m.id === id)?.name ?? 'Model gone';
/** Worst first: by rate where there are enough, then by failures. */
const byRate = (o: Record<string, Rate>): [string, Rate][] => Object.entries(o).sort(([, a], [, b]) => (b.rate ?? -1) - (a.rate ?? -1) || b.failed - a.failed);
const recent = computed(() => [...ended.value].sort((a, b) => b.at - a.at).slice(0, 15));
const when = (at: number): string => new Date(at).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const partsOf = (prints: Record<string, number>): string => Object.entries(prints).map(([id, n]) => `${n}× ${modelName(id)}`).join(', ');
</script>

<template>
  <section class="panel">
    <div class="toolbar">
      <h2>History</h2>
      <span class="spacer"></span>
      <span class="spans">
        <button type="button" class="chip" :aria-pressed="span === 30" @click="span = 30">30 days</button>
        <button type="button" class="chip" :aria-pressed="span === 90" @click="span = 90">90 days</button>
        <button type="button" class="chip" :aria-pressed="span === 0" @click="span = 0">All</button>
      </span>
    </div>
    <p v-if="!ended.length" class="muted">No plate has ended in this time yet. Each plate that finishes or fails shows here, and makes the failure rates.</p>
    <template v-else>
      <p class="summary">
        <strong>{{ ended.length }}</strong> {{ ended.length === 1 ? 'plate' : 'plates' }} ended, <strong :class="{ error: failedPlates }">{{ failedPlates }}</strong> failed ({{ Math.round((failedPlates / ended.length) * 100) }}%).
        <template v-if="s.wasted.plates"> Failed plates wasted {{ s.wasted.grams }} g of filament<template v-if="s.wasted.cost">, {{ money(s.wasted.cost, currency) }}</template>.</template>
      </p>
      <p class="muted small">A rate shows once {{ MIN_SAMPLE }} or more have ended; before that, the count. A model's rate is in its cost per copy (Library), so what fails is paid for by what doesn't.</p>
      <div class="grid">
        <div>
          <h3>Printers</h3>
          <table>
            <thead><tr><th>Printer</th><th class="num">Plates</th><th class="num">Failed</th></tr></thead>
            <tbody>
              <tr v-for="[id, r] in byRate(s.byPrinter)" :key="id"><td>{{ printerName(id) }}</td><td class="num">{{ r.total }}</td><td class="num" :class="{ error: (r.rate ?? 0) >= 0.15 }">{{ pct(r) }}</td></tr>
            </tbody>
          </table>
        </div>
        <div>
          <h3>Models</h3>
          <table>
            <thead><tr><th>Model</th><th class="num">Prints</th><th class="num">Failed</th></tr></thead>
            <tbody>
              <tr v-for="[id, r] in byRate(s.byModel).slice(0, 25)" :key="id"><td>{{ modelName(id) }}</td><td class="num">{{ r.total }}</td><td class="num" :class="{ error: (r.rate ?? 0) >= 0.15 }">{{ pct(r) }}</td></tr>
            </tbody>
          </table>
        </div>
      </div>
      <template v-if="s.reasons.length">
        <h3>Why plates failed</h3>
        <ul class="reasons">
          <li v-for="r in s.reasons" :key="r.reason"><strong>{{ r.count }}×</strong> {{ r.reason }}</li>
        </ul>
      </template>
      <h3>Lately</h3>
      <table>
        <thead><tr><th>When</th><th>Printer</th><th>Parts</th><th></th></tr></thead>
        <tbody>
          <tr v-for="h in recent" :key="h.plateId + h.at">
            <td>{{ when(h.at) }}</td>
            <td>{{ printerName(h.printerId) }}</td>
            <td class="small">{{ partsOf(h.prints) }}</td>
            <td><span class="badge" :class="h.ok ? 'done' : 'failed'" :title="h.reason">{{ h.ok ? 'Printed' : 'Failed' }}</span></td>
          </tr>
        </tbody>
      </table>
    </template>
  </section>
</template>

<style scoped>
.panel { display: flex; flex-direction: column; gap: .6rem; }
.panel h2 { margin: 0; font-size: 1rem; }
h3 { margin: .4rem 0 .3rem; font-size: .92rem; }
.spans { display: flex; gap: .3rem; }
.summary { margin: 0; }
.small { font-size: .82rem; margin: 0; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(20rem, 1fr)); gap: 1rem; }
.reasons { margin: 0; padding-left: 1.2rem; }
</style>
