<script setup lang="ts">
import { computed, ref } from 'vue';
import { plateLabel } from '../electron/plan';
import { demandKey, duration, isStockKey, type FillHow, type Plate, type PlateState } from '../electron/shared';
import { money, plateGrams } from '../electron/cost';
import { account, api, busy, counts, currency, guard, itemName, models, perGram, plates, preview, rowByKey, save, saveForAccount, say, settings, states } from './state';
import Menu from './Menu.vue';
import PlateAdjust from './PlateAdjust.vue';
import PlatePreview from './PlatePreview.vue';

/**
 * The run: what each printer is doing, the copies wanted per item, and the plates planned for
 * them, from queued to printed.
 */
defineEmits<{ go: [view: 'library' | 'printers' | 'setup'] }>();

const printers = computed(() => settings.value?.printers ?? []);
const printerName = (id: string): string => printers.value.find((p) => p.id === id)?.name ?? 'Printer gone';

// ── Copies wanted ──
const hidden = computed(() => new Set(settings.value?.hidden[account.value] ?? []));
const order = computed(() => settings.value?.order[account.value] ?? []);
/** Each demand key of the library once (a model linked to an item, or a model on its own), in print order. */
const keys = computed(() => {
  const all = [...new Set(models.value.map(demandKey))];
  const rank = new Map(order.value.map((k, i) => [k, i]));
  return all.sort((a, b) => (rank.get(a) ?? Infinity) - (rank.get(b) ?? Infinity) || itemName(a).localeCompare(itemName(b)));
});
const targets = computed(() => settings.value?.itemTargets[account.value] ?? {});
const targetOf = (k: string): number => targets.value[k] ?? settings.value?.target ?? 0;
/** Copies on plates not done yet. */
const planned = computed(() => {
  const out: Record<string, number> = {};
  for (const p of plates.value) if (p.state !== 'done' && p.state !== 'failed') for (const [k, n] of Object.entries(p.items)) out[k] = (out[k] ?? 0) + n;
  return out;
});
const wanted = computed(() => keys.value.filter((k) => !hidden.value.has(k)).reduce((n, k) => n + (counts.value[k] ?? 0), 0));

const setCount = (k: string, v: string): Promise<void> => saveForAccount('counts', { ...counts.value, [k]: Math.max(0, Math.floor(Number(v) || 0)) });
function setTarget(k: string, v: string): Promise<void> {
  const next = { ...targets.value };
  if (v.trim() === '') delete next[k];
  else next[k] = Math.max(0, Math.floor(Number(v) || 0));
  return saveForAccount('itemTargets', next);
}
const toggleHidden = (k: string): Promise<void> => saveForAccount('hidden', hidden.value.has(k) ? [...hidden.value].filter((x) => x !== k) : [...hidden.value, k]);
/** Moves an item up or down the print order: the first ones go on the first plates. */
function move(k: string, by: number): Promise<void> {
  const list = [...keys.value];
  const i = list.indexOf(k);
  const j = i + by;
  if (j < 0 || j >= list.length) return Promise.resolve();
  [list[i], list[j]] = [list[j]!, list[i]!];
  return saveForAccount('order', list);
}

async function fill(how: FillHow): Promise<void> {
  const r = await guard('Filling', () => api.counts.fill(how));
  if (r) say(r.total ? `${r.total} copies to print, from ${r.from}.` : `Nothing to print, from ${r.from}.`);
}
async function plan(): Promise<void> {
  const r = await guard('Planning plates', () => api.plates.plan());
  if (!r) return;
  say([`${r.plates} ${r.plates === 1 ? 'plate' : 'plates'} planned.`, ...r.unplaced.map((u) => `Not placed: ${u}`)].join('\n'));
}

// ── Plates ──
const STATE: Record<PlateState, string> = { queued: 'Queued', slicing: 'Slicing', sliced: 'Sliced', sending: 'Sending', printing: 'Printing', check: 'Did it finish?', done: 'Done', failed: 'Failed' };
const showDone = computed(() => !!settings.value && plates.value.some((p) => p.state === 'done'));
const doneShown = ref(false);
/** The plate whose one-time settings are open. */
const adjusting = ref<string | null>(null);
const shownPlates = computed(() => plates.value.filter((p) => doneShown.value || p.state !== 'done').slice().sort((a, b) => a.n - b.n));
const left = computed(() => plates.value.filter((p) => p.state !== 'done' && p.state !== 'failed').reduce((n, p) => n + p.minutes, 0));
const run = (what: string, fn: () => Promise<unknown>): Promise<unknown> => guard(what, fn);
async function startNext(printerId?: string): Promise<void> {
  const r = await guard('Starting', () => api.plates.startNext(printerId));
  if (!r) return;
  say([r.started ? `${r.started} ${r.started === 1 ? 'plate' : 'plates'} started.` : 'No plate started: no free printer has one queued.', ...r.errors].join('\n'));
}
const canStart = (p: Plate): boolean => p.state === 'queued' || p.state === 'sliced';
/** As the desk decides it: idle, finished or failed, and no plate of ours on it. */
const free = (printerId: string): boolean =>
  ['idle', 'finished', 'failed'].includes(states[printerId]?.state ?? 'offline') && !plates.value.some((x) => x.printerId === printerId && ['sending', 'printing', 'check'].includes(x.state));
const toggleRemote = (on: boolean): Promise<void> => save({ allowRemote: on });
const itemsOf = (p: Plate): string =>
  Object.entries(p.items)
    .map(([k, n]) => `${n}× ${itemName(k)}${p.extra?.[k] ? ` (${p.extra[k]} extra to fill the plate)` : ''}`)
    .join(', ');
/** "120 g · CHF 3.10": what it takes, or what it took once logged ("used", or "wasted" for a failed plate). */
function costLine(p: Plate): string {
  if (p.usage === 'logged' && p.usedGrams !== undefined) {
    return `${p.usedGrams} g ${p.state === 'failed' ? 'wasted' : 'used'}${p.cost !== undefined ? ` · ${money(p.cost, currency.value)}` : ''}`;
  }
  const g = plateGrams(p, models.value);
  const price = perGram(p.filament);
  return `${p.grams ? '' : '~'}${g} g${price !== null ? ` · ${money(g * price, currency.value)}` : ''}`;
}
/** Filament cost of the plates still to print. */
const costLeft = computed(() => {
  let sum = 0;
  for (const p of plates.value) {
    if (p.state === 'done' || p.state === 'failed') continue;
    const price = perGram(p.filament);
    if (price === null) return null;
    sum += plateGrams(p, models.value) * price;
  }
  return sum;
});
const onHand = (k: string): string => (isStockKey(k) ? String(rowByKey.value.get(k)?.onHand ?? 0) : '');
</script>

<template>
  <section class="panel">
    <h2>Printers</h2>
    <p v-if="!printers.length" class="muted">No printers yet. <button type="button" class="quiet" @click="$emit('go', 'printers')">Add one under Printers</button></p>
    <div class="cards">
      <article v-for="p in printers" :key="p.id" class="card" :class="{ off: !p.enabled }">
        <header>
          <strong>{{ p.name }}</strong>
          <span class="badge" :class="states[p.id]?.state ?? 'offline'">{{ states[p.id]?.state ?? 'offline' }}</span>
        </header>
        <p class="muted small">{{ p.filament || 'No filament named' }}<template v-if="states[p.id]?.nozzle !== undefined"> · {{ states[p.id]?.nozzle }}° / {{ states[p.id]?.bed }}°</template></p>
        <template v-if="states[p.id]?.progress !== undefined && states[p.id]?.state === 'printing'">
          <progress :value="states[p.id]?.progress" max="100"></progress>
          <span class="small">{{ Math.round(states[p.id]?.progress ?? 0) }}%<template v-if="states[p.id]?.remainingMin !== undefined"> · {{ duration(states[p.id]!.remainingMin!) }} left</template></span>
        </template>
        <p v-if="states[p.id]?.job" class="small">{{ states[p.id]?.job }}</p>
        <p v-if="states[p.id]?.message && !states[p.id]?.errors?.length" class="small warn">{{ states[p.id]?.message }}</p>
        <p v-for="(e, i) in states[p.id]?.errors ?? []" :key="i" class="small" :class="e.level === 'fatal' || e.level === 'serious' ? 'error' : 'warn'">
          {{ e.text }}<template v-if="e.url"> · <a :href="e.url" target="_blank" rel="noopener">look it up</a></template>
        </p>
        <button type="button" :disabled="!!busy || !free(p.id) || !plates.some((x) => x.printerId === p.id && canStart(x))" :title="free(p.id) ? '' : 'Only a printer that is idle, or done with its last plate, takes the next one'" @click="startNext(p.id)">Start next plate</button>
      </article>
    </div>
  </section>

  <section class="panel">
    <div class="toolbar">
      <h2>Copies wanted <span class="muted">({{ wanted }})</span></h2>
      <span class="spacer"></span>
      <Menu label="Fill" align="right" :disabled="!!busy" title="Set the copies wanted of every linked item">
        <button type="button" role="menuitem" @click="fill('target')">To target<small>What it takes to reach each item's target from its stock</small></button>
        <button type="button" role="menuitem" @click="fill('last-event')">From last event<small>What the last closed event sold of each item</small></button>
        <button type="button" role="menuitem" @click="fill('forecast')">From forecast<small>What the next event should sell (sales per event day over the last year), less what is on hand</small></button>
      </Menu>
      <button type="button" class="primary" :disabled="!!busy || !wanted" @click="plan">Plan plates</button>
    </div>
    <p v-if="!models.length" class="muted">The library is empty. <button type="button" class="quiet" @click="$emit('go', 'library')">Add models</button></p>
    <table v-else>
      <thead>
        <tr><th></th><th>Item</th><th class="num">On hand</th><th class="num" title="Empty: the main target (Setup)">Target</th><th class="num">To print</th><th class="num">On plates</th><th></th></tr>
      </thead>
      <tbody>
        <tr v-for="(k, i) in keys" :key="k" :class="{ hidden: hidden.has(k) }">
          <td class="order">
            <button type="button" class="quiet" :disabled="i === 0" aria-label="Earlier" @click="move(k, -1)">↑</button>
            <button type="button" class="quiet" :disabled="i === keys.length - 1" aria-label="Later" @click="move(k, 1)">↓</button>
          </td>
          <td>{{ itemName(k) }}<span v-if="!isStockKey(k)" class="muted small"> (not linked to an item)</span></td>
          <td class="num">{{ onHand(k) }}</td>
          <td class="num"><input v-if="isStockKey(k)" type="number" min="0" :value="targets[k] ?? ''" :placeholder="String(targetOf(k))" @change="setTarget(k, ($event.target as HTMLInputElement).value)" /></td>
          <td class="num"><input type="number" min="0" :value="counts[k] ?? 0" :disabled="hidden.has(k)" @change="setCount(k, ($event.target as HTMLInputElement).value)" /></td>
          <td class="num">{{ planned[k] ?? '' }}</td>
          <td><button type="button" class="quiet" :title="hidden.has(k) ? 'Plan it again' : 'Printed elsewhere: out of the fills and plans'" @click="toggleHidden(k)">{{ hidden.has(k) ? 'Unhide' : 'Hide' }}</button></td>
        </tr>
      </tbody>
    </table>
  </section>

  <section class="panel">
    <div class="toolbar">
      <h2>Plates <span v-if="left" class="muted">· {{ duration(left) }} of printing left<template v-if="costLeft"> · {{ money(costLeft, currency) }} of filament</template></span></h2>
      <span class="spacer"></span>
      <label v-if="showDone" class="inline"><input v-model="doneShown" type="checkbox" /> Show done</label>
      <label class="inline" title="Lets Zollify start plates on this desk"><input type="checkbox" :checked="settings?.allowRemote" @change="toggleRemote(($event.target as HTMLInputElement).checked)" /> Start plates when asked from Zollify</label>
      <button type="button" class="primary" :disabled="!!busy || !plates.some(canStart)" @click="startNext()">Start all free printers</button>
    </div>
    <p v-if="!shownPlates.length" class="muted">No plates. Set the copies to print, then Plan plates.</p>
    <div class="plates">
      <article v-for="p in shownPlates" :key="p.id" class="plate">
        <button type="button" class="thumb" :title="`See ${plateLabel(p)} in 3D`" @click="preview = { kind: 'plate', id: p.id }">
          <PlatePreview :plate="p" :printer="printers.find((x) => x.id === p.printerId)" />
          <span class="thumb-label">3D</span>
        </button>
        <div class="plate-body">
          <header>
            <strong>{{ plateLabel(p) }}</strong>
            <span class="badge" :class="p.state">{{ STATE[p.state] }}</span>
          </header>
          <p class="small">{{ printerName(p.printerId) }} · {{ duration(p.minutes) }} · {{ costLine(p) }}</p>
          <p class="small muted">{{ itemsOf(p) }}</p>
          <p v-if="p.message" class="small" :class="p.state === 'failed' ? 'error' : 'warn'">{{ p.message }}</p>
          <div class="row-actions">
            <button v-if="canStart(p)" type="button" class="primary" :disabled="!!busy" @click="run('Starting', () => api.plates.start(p.id))">Start</button>
            <button v-if="p.state === 'queued'" type="button" :disabled="!!busy" @click="run('Slicing', () => api.plates.slice(p.id))">Slice</button>
            <template v-if="p.state === 'check' || p.state === 'printing' || p.state === 'sending'">
              <button type="button" @click="run('Saving', () => api.plates.mark(p.id, true))">It printed</button>
              <button type="button" @click="run('Saving', () => api.plates.mark(p.id, false))">It failed</button>
            </template>
            <button v-if="p.state === 'failed' || p.state === 'done'" type="button" @click="run('Saving', () => api.plates.again(p.id))">Print again</button>
            <button v-if="['queued', 'sliced', 'failed'].includes(p.state)" type="button" class="quiet" :aria-expanded="adjusting === p.id" @click="adjusting = adjusting === p.id ? null : p.id">Adjust{{ p.settings ? ` (${Object.keys(p.settings).length})` : '' }}</button>
            <button v-if="p.file" type="button" class="quiet" @click="api.plates.open(p.id)">Show file</button>
            <button v-if="!['sending', 'printing'].includes(p.state)" type="button" class="quiet" @click="run('Removing', () => api.plates.remove(p.id))">Remove</button>
          </div>
          <PlateAdjust v-if="adjusting === p.id && ['queued', 'sliced', 'failed'].includes(p.state)" :plate="p" :printer="printers.find((x) => x.id === p.printerId)" />
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.panel h2 { margin: 0; font-size: 1rem; }
.panel > h2 { margin-bottom: .6rem; }
.toolbar { margin-bottom: .6rem; }
.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr)); gap: .6rem; }
.card { display: flex; flex-direction: column; gap: .3rem; padding: .7rem; border: 1px solid var(--zfy-line); border-radius: 10px; }
.card.off { opacity: .55; }
.card header, .plate header { display: flex; justify-content: space-between; align-items: center; gap: .5rem; }
.card p, .plate p { margin: 0; }
.small { font-size: .82rem; }
.order { width: 1%; white-space: nowrap; }
.order button { padding: 0 .3rem; }
tr.hidden td { opacity: .55; }
.plates { display: grid; grid-template-columns: repeat(auto-fill, minmax(26rem, 1fr)); gap: .6rem; }
.plate { display: flex; gap: .8rem; padding: .7rem; border: 1px solid var(--zfy-line); border-radius: 10px; }
.thumb { position: relative; padding: 0; border: 0; background: none; border-radius: 6px; flex: none; align-self: flex-start; }
.thumb:hover, .thumb:focus-visible { outline: 2px solid var(--zfy-primary); outline-offset: 2px; }
.thumb-label { position: absolute; right: .3rem; bottom: .3rem; padding: 0 .35rem; border-radius: 4px; font-size: .72rem; background: var(--zfy-surface); border: 1px solid var(--zfy-line); }
.plate-body { display: flex; flex-direction: column; gap: .3rem; flex: 1; min-width: 0; }
</style>
