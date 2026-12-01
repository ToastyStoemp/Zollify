<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { roleAtLeast } from '@zollify/sdk';
import { Icon } from '@zollify/ui';
import { fmtPrice } from '@zollify/shared';
import { getConfig, getDesks, getRequests, FILL_LABELS, minutes, patchConfig, sendRequest, targetOf, type Desk, type FarmRequest, type FillHow, type Plate, type PrinterState, type PrintFarmConfig } from '../api';
import { sdk } from '../runtime';

/**
 * Print Farm from any device. Each farm desk (the desktop app that runs the 3D printers) reports
 * what it is doing every few seconds; this page shows its printers and plates, the targets every
 * desk shares, and lets an owner or admin send the copies wanted, have the desk fill them or plan
 * plates, and start the next plate - which only happens on a desk that allows it.
 */

const POLL_MS = 5000;
const config = ref<PrintFarmConfig>({});
const desks = ref<Desk[]>([]);
const requests = ref<FarmRequest[]>([]);
const deskId = ref<string | null>(null);
const counts = ref<Record<string, number>>({});
/** Counts changed here that the desk has not taken yet: its reports don't overwrite them meanwhile. */
const edited = ref(false);
/** The counts (or fill) request on its way to the desk, until it has taken it. */
const sentId = ref<string | null>(null);
/** When the desk took it: its reports from before still have the old counts. */
let takenAt = 0;
/** Show the items hidden (made elsewhere), to bring one back. */
const showHidden = ref(false);
/** A fill or plan asked of the desk, until it is done: its result is then told. */
const askedId = ref<string | null>(null);
const error = ref('');
const notice = ref('');
const busy = ref(false);
const loaded = ref(false);

const canControl = computed(() => {
  const role = sdk().account()?.role;
  return !!role && roleAtLeast(role, 'admin');
});

async function refresh(withConfig = false): Promise<void> {
  try {
    const [d, r, c] = await Promise.all([getDesks(), getRequests(), withConfig ? getConfig() : Promise.resolve(null)]);
    desks.value = d.desks;
    requests.value = r.requests;
    // Zollify answered again; what a desk refused stays until the next news.
    if (error.value.startsWith('Could not reach')) error.value = '';
    // The desk took the counts sent from here: its reports count again, from the first one after.
    const sent = sentId.value ? r.requests.find((x) => x.id === sentId.value) : undefined;
    if (sent && sent.status !== 'pending' && sent.status !== 'taken') {
      sentId.value = null;
      takenAt = sent.status === 'done' ? sent.updatedAt : 0;
      if (sent.status !== 'done') {
        error.value = `${desk.value?.name ?? 'The desk'} did not take the copies wanted: ${sent.result || sent.status}`;
        if (!sendTimer) edited.value = false;
      }
    }
    const asked = askedId.value ? r.requests.find((x) => x.id === askedId.value) : undefined;
    if (asked && asked.status !== 'pending' && asked.status !== 'taken') {
      askedId.value = null;
      if (asked.status === 'done') notice.value = asked.result;
      else error.value = `${desk.value?.name ?? 'The desk'} could not ${asked.kind === 'fill' ? 'fill' : 'plan the plates'}: ${asked.result || asked.status}`;
    }
    if (takenAt && !sentId.value && !sendTimer && desk.value && desk.value.updatedAt > takenAt) {
      takenAt = 0;
      edited.value = false;
      counts.value = { ...desk.value.counts };
    }
    if (c) config.value = c.config;
  } catch (err) {
    error.value = `Could not reach Zollify: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    loaded.value = true;
  }
}
let timer: ReturnType<typeof setInterval> | undefined;
let ticks = 0;
onMounted(async () => {
  await refresh(true);
  // Status and requests every few seconds; the shared settings now and then.
  timer = setInterval(() => void refresh(++ticks % 6 === 0), POLL_MS);
});
onBeforeUnmount(() => clearInterval(timer));

/** The desk this page works with: the one picked, else the online desk that reported last. */
const desk = computed(() => desks.value.find((d) => d.deviceId === deskId.value) ?? desks.value.find((d) => d.online) ?? desks.value[0] ?? null);
watch(
  () => [desk.value?.deviceId, desk.value?.counts] as const,
  () => {
    if (!edited.value) counts.value = { ...(desk.value?.counts ?? {}) };
  },
  { immediate: true },
);

/** Every item in the catalogue by its key, named as the catalogue names it. */
const catalogue = computed(() => {
  const all = new Map<string, { title: string; variant: string }>();
  for (const p of sdk().data.products.list()) {
    const variants = p.variants ?? [];
    if (variants.length) for (const v of variants) all.set(`${p.id}:${v.id}`, { title: p.title, variant: v.name ?? '' });
    else all.set(`${p.id}:`, { title: p.title, variant: '' });
  }
  return all;
});
const nameOf = (key: string): string => {
  const i = catalogue.value.get(key);
  return i ? (i.variant ? `${i.title} ${i.variant}` : i.title) : key;
};
const inStock = (key: string): number => {
  const [pid = '', vid = ''] = key.split(':');
  return sdk().data.inventory.inStock(pid, vid || null);
};

interface Item {
  key: string;
  title: string;
  variant: string;
  inStock: number;
}
/** The items with a model at the desk (and any it wants copies of), in the shared order; hidden ones left out. */
const items = computed<Item[]>(() => {
  const keys = [...new Set([...(desk.value?.linked ?? []), ...Object.keys(counts.value)])];
  const hidden = showHidden.value ? new Set<string>() : new Set(config.value.hidden ?? []);
  const at = new Map((config.value.order ?? []).map((k, i) => [k, i]));
  return keys
    .filter((k) => !hidden.has(k))
    .map((k, n) => ({ k, n }))
    .sort((a, b) => (at.get(a.k) ?? 1e6 + a.n) - (at.get(b.k) ?? 1e6 + b.n))
    .map(({ k }) => {
      const c = catalogue.value.get(k);
      return { key: k, title: c?.title ?? k, variant: c?.variant ?? '', inStock: inStock(k) };
    });
});
const totalCopies = computed(() => Object.values(counts.value).reduce((n, c) => n + (c || 0), 0));

const ago = (t: number): string => {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  return s < 60 ? `${s} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : new Date(t).toLocaleString();
};
const STATE: Record<PrinterState, string> = { offline: 'Offline', idle: 'Idle', busy: 'Busy', printing: 'Printing', paused: 'Paused', finished: 'Done - clear the bed', failed: 'Failed' };
const PLATE: Record<Plate['state'], string> = { queued: 'queued', slicing: 'slicing', sliced: 'sliced', sending: 'sending', printing: 'printing', done: 'done', failed: 'failed' };
const printerName = (id: string | null): string => (id ? (desk.value?.printers.find((p) => p.id === id)?.name ?? id) : 'any printer');
const plateItems = (p: Plate): string =>
  Object.entries(p.items)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${n} × ${nameOf(k)}`)
    .join(', ');
/** The plates still to print; the done ones are only counted. */
const queue = computed(() => desk.value?.plates.filter((p) => p.state !== 'done') ?? []);
const platesDone = computed(() => (desk.value?.plates.length ?? 0) - queue.value.length);
const queueMinutes = computed(() => queue.value.reduce((n, p) => n + (p.minutes ?? 0), 0));
/** Filament cost of the plates still to print, when every one of them has a price. */
const queueCost = computed(() => (queue.value.length && queue.value.every((p) => p.cost !== undefined) ? queue.value.reduce((n, p) => n + (p.cost ?? 0), 0) : null));
const money = (n: number): string => fmtPrice(Math.round(n * 100) / 100, desk.value?.currency ?? 'CHF');
/** Printers that take a next plate, as the desk decides it: idle, or done with the last plate (its bed cleared by whoever presses Start). */
const isFree = (state: string): boolean => state === 'idle' || state === 'finished' || state === 'failed';
const idlePrinters = computed(() => desk.value?.printers.filter((p) => isFree(p.state)) ?? []);
const hasQueued = computed(() => queue.value.some((p) => p.state === 'queued' || p.state === 'sliced'));

function setCount(key: string, value: number): void {
  counts.value = { ...counts.value, [key]: Math.max(0, Math.min(999, Math.floor(value) || 0)) };
  queueSend();
}
/** Copies wanted go to the desk by themselves, a moment after the last change. */
const SEND_AFTER_MS = 800;
let sendTimer: ReturnType<typeof setTimeout> | undefined;
function queueSend(): void {
  edited.value = true;
  clearTimeout(sendTimer);
  sendTimer = setTimeout(() => void sendCounts(), SEND_AFTER_MS);
}
/** Sends the copies wanted as they are here; the desk sets them within a few seconds. */
async function sendCounts(): Promise<void> {
  clearTimeout(sendTimer);
  sendTimer = undefined;
  if (!desk.value || !canControl.value) return;
  try {
    const clean = Object.fromEntries(Object.entries(counts.value).filter(([, n]) => n > 0));
    sentId.value = (await sendRequest({ kind: 'counts', deviceId: desk.value.deviceId, counts: clean })).request.id;
  } catch (err) {
    error.value = `Could not send the copies wanted: ${err instanceof Error ? err.message : String(err)}`;
  }
}
onBeforeUnmount(() => {
  // Leaving the page with a change not sent yet: send it now rather than lose it.
  if (sendTimer) void sendCounts();
});

async function saveTarget(patch: PrintFarmConfig): Promise<void> {
  try {
    config.value = (await patchConfig(patch)).config;
  } catch (err) {
    error.value = `Could not save the target: ${err instanceof Error ? err.message : String(err)}`;
  }
}
/** An item's own target; an empty box clears it, so the main target applies. */
function setItemTarget(key: string, value: number): void {
  const next = { ...(config.value.itemTargets ?? {}) };
  if (Number.isNaN(value)) delete next[key];
  else next[key] = Math.max(0, Math.min(999, Math.floor(value)));
  void saveTarget({ itemTargets: next });
}

/** Asks the desk to fill the copies wanted up to target, or to plan plates from them. */
async function ask(kind: 'fill' | 'plan', how: FillHow = 'target'): Promise<void> {
  const d = desk.value;
  if (!d) return;
  busy.value = true;
  try {
    // A change still waiting goes first: the desk takes requests in order.
    if (sendTimer) await sendCounts();
    const r = await sendRequest(kind === 'fill' ? { kind, deviceId: d.deviceId, how } : { kind, deviceId: d.deviceId });
    askedId.value = r.request.id;
    if (kind === 'fill') {
      // The fill changes the counts: the desk's next reports have them.
      sentId.value = r.request.id;
      edited.value = true;
    }
    notice.value = kind === 'fill' ? `Asked ${d.name} to ${FILL_LABELS[how].toLowerCase()}: it does within a few seconds.` : `Asked ${d.name} to plan the plates.`;
  } catch (err) {
    error.value = `Could not send the request: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    busy.value = false;
  }
}
/** Starts the next queued plate on one printer, or on every idle printer. */
async function start(printerId?: string): Promise<void> {
  const d = desk.value;
  if (!d) return;
  const where = printerId ? printerName(printerId) : `every free printer (${idlePrinters.value.length})`;
  if (!(await sdk().ui.confirm(`${d.name} starts the next plate on ${where} as soon as it takes the request. Make sure the bed is clear.`, 'Start printing?', { confirm: 'Start' }))) return;
  busy.value = true;
  try {
    if (sendTimer) await sendCounts();
    await sendRequest({ kind: 'start', deviceId: d.deviceId, ...(printerId ? { printerId } : {}) });
    notice.value = `Asked ${d.name} to start the next plate on ${where}.`;
    await refresh();
  } catch (err) {
    error.value = `Could not send the request: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    busy.value = false;
  }
}

const hiddenCount = computed(() => (config.value.hidden ?? []).length);
const isHidden = (key: string): boolean => (config.value.hidden ?? []).includes(key);
/** Hides an item (made elsewhere), or brings it back; every desk shares it. */
async function setHidden(key: string, hide: boolean): Promise<void> {
  const next = new Set(config.value.hidden ?? []);
  if (hide) next.add(key);
  else next.delete(key);
  if (hide && counts.value[key]) setCount(key, 0);
  await saveTarget({ hidden: [...next] });
}

/** Starts, fills and plans, and copies wanted that did not get through; the ones that did are no news. */
const shownRequests = computed(() => requests.value.filter((r) => r.kind !== 'counts' || r.status !== 'done').slice(0, 8));
const requestLine = (r: FarmRequest): string => {
  if (r.kind === 'counts') return `Set copies wanted: ${Object.values(r.payload.counts ?? {}).reduce((n, c) => n + c, 0)}`;
  if (r.kind === 'fill') return FILL_LABELS[r.payload.how ?? 'target'];
  if (r.kind === 'plan') return 'Plan plates';
  return `Start next plate on ${r.payload.printerId ? printerName(r.payload.printerId) : 'every idle printer'}`;
};
const STATUS: Record<FarmRequest['status'], string> = { pending: 'waiting for the desk', taken: 'being done', done: 'done', failed: 'failed', refused: 'refused', expired: 'expired' };
</script>

<template>
  <section class="print-farm">
    <header>
      <h1>Print Farm</h1>
      <p class="hint">The desktop app that runs your 3D printers, from here: what each printer prints, the plates queued, and the targets every desk shares.</p>
    </header>
    <p v-if="error" class="error" role="alert">{{ error }} <button type="button" class="link" @click="error = ''">Dismiss</button></p>
    <p v-if="notice" class="note" role="status">{{ notice }} <button type="button" class="link" @click="notice = ''">Dismiss</button></p>

    <article v-if="loaded && !desks.length" class="card">
      <p>No Print Farm has reported yet. Start Print Farm on the computer next to your printers and sign in with this account: it shows up here within a few seconds.</p>
    </article>

    <template v-if="desk">
      <div v-if="desks.length > 1" class="desk-pick" role="group" aria-label="Desk">
        <button v-for="d in desks" :key="d.deviceId" type="button" class="chip" :aria-pressed="d.deviceId === desk.deviceId" @click="deskId = d.deviceId">
          <span :class="['dot', d.online ? 'on' : 'off']" aria-hidden="true"></span>{{ d.name }}
        </button>
      </div>

      <article class="card desk">
        <div class="desk-head">
          <h2><span :class="['dot', desk.online ? 'on' : 'off']" aria-hidden="true"></span>{{ desk.name }}</h2>
          <span class="hint">{{ desk.online ? 'Online' : 'Offline' }} · reported {{ ago(desk.updatedAt) }}<template v-if="desk.version"> · version {{ desk.version }}</template></span>
        </div>
        <p class="hint">
          {{ desk.printers.length }} {{ desk.printers.length === 1 ? 'printer' : 'printers' }}<template v-if="desk.email"> · signed in as {{ desk.email }}</template> ·
          starting prints on request is <strong>{{ desk.allowRemote ? 'allowed' : 'off' }}</strong><template v-if="!desk.allowRemote"> (switch it on in Print Farm under Setup)</template>
        </p>
        <p v-if="desk.busy" class="note"><Icon name="clock" :size="14" /> {{ desk.busy }}</p>
        <p v-if="desk.error" class="error">{{ desk.error }}</p>

        <ul class="printers">
          <li v-for="p in desk.printers" :key="p.id" :class="['printer', `is-${p.state}`]">
            <div class="desk-head">
              <strong>{{ p.name }}</strong>
              <span :class="['status', p.state]">{{ STATE[p.state] }}</span>
            </div>
            <template v-if="p.state === 'printing' || p.state === 'paused'">
              <progress max="100" :value="p.progress ?? 0"></progress>
              <span class="hint">{{ Math.round(p.progress ?? 0) }}%<template v-if="p.remainingMin !== undefined"> · {{ minutes(p.remainingMin) }} left</template></span>
            </template>
            <span v-if="p.job" class="job">{{ p.job }}</span>
            <span v-if="p.message && !p.errors?.length" :class="p.state === 'failed' ? 'error' : 'warn'">{{ p.message }}</span>
            <span v-for="(e, i) in p.errors ?? []" :key="i" :class="e.level === 'fatal' || e.level === 'serious' ? 'error' : 'warn'">{{ e.text }}<template v-if="e.url"> · <a :href="e.url" target="_blank" rel="noopener">look it up</a></template></span>
            <span class="hint">
              {{ p.filament || 'No filament named' }}<template v-if="p.nozzle !== undefined"> · nozzle {{ Math.round(p.nozzle) }} °C</template><template v-if="p.bed !== undefined"> · bed {{ Math.round(p.bed) }} °C</template>
            </span>
            <button v-if="canControl && isFree(p.state)" type="button" class="secondary" :disabled="busy || !desk.online || !desk.allowRemote || !hasQueued" @click="start(p.id)">Start next plate</button>
          </li>
        </ul>
        <p v-if="!desk.printers.length" class="hint">No printers set up in Print Farm yet.</p>
      </article>

      <article class="card">
        <div class="desk-head">
          <h2>Plates</h2>
          <span class="hint">{{ queue.length }} to print<template v-if="queueMinutes"> · about {{ minutes(queueMinutes) }}</template><template v-if="queueCost !== null"> · {{ money(queueCost) }} of filament</template><template v-if="platesDone"> · {{ platesDone }} done</template></span>
        </div>
        <div v-if="canControl" class="actions">
          <button type="button" class="secondary" :disabled="busy || !desk.online || !!askedId || !totalCopies" @click="ask('plan')">Plan plates</button>
          <span class="spacer"></span>
          <button type="button" class="primary" :disabled="busy || !desk.online || !desk.allowRemote || !idlePrinters.length || !hasQueued" @click="start()">
            <Icon name="layers" :size="14" /> Start all idle
          </button>
        </div>
        <p v-if="canControl && !desk.allowRemote" class="hint">
          Start is off: {{ desk.name }} only starts a print when asked from Zollify once <strong>Start plates when asked from Zollify</strong> is switched on in Print Farm, under Setup.
        </p>
        <p v-else-if="canControl && !desk.online" class="hint">Start waits for {{ desk.name }} to be online.</p>
        <ul v-if="queue.length" class="list">
          <li v-for="p in queue" :key="p.id">
            <span class="name">
              {{ p.label }}
              <span class="hint plate-items">{{ plateItems(p) }}</span>
            </span>
            <span class="hint">{{ printerName(p.printerId) }}<template v-if="p.minutes"> · {{ minutes(p.minutes) }}</template><template v-if="p.grams"> · {{ p.grams }} g</template><template v-if="p.cost !== undefined"> · {{ money(p.cost) }}</template></span>
            <span :class="['status', p.state]">{{ PLATE[p.state] }}</span>
            <span v-if="p.message" :class="p.state === 'failed' ? 'error' : 'hint'">{{ p.message }}</span>
          </li>
        </ul>
        <p v-else class="hint">No plates queued. Set the copies wanted below, then plan the plates.</p>
      </article>

      <article class="card">
        <div class="desk-head">
          <h2>Copies wanted</h2>
          <span class="hint">{{ totalCopies }} copies{{ edited ? ` · sending to ${desk.name}…` : ` · as ${desk.name} has them` }}</span>
        </div>
        <div v-if="canControl" class="actions">
          <button v-for="(label, how) in FILL_LABELS" :key="how" type="button" class="secondary" :disabled="busy || !desk.online || !!askedId" @click="ask('fill', how)">{{ label }}</button>
        </div>
        <p class="hint">Targets save as you type and every desk shares them. Copies wanted go to {{ desk.name }} by themselves. Only items with a model in {{ desk.name }}'s library are listed.</p>
        <label v-if="hiddenCount" class="hint show-hidden"><input v-model="showHidden" type="checkbox" /> Show hidden ({{ hiddenCount }}): made elsewhere, out of the fills and the plates</label>
        <table v-if="items.length">
          <thead>
            <tr><th>Item</th><th>In stock</th><th>Target</th><th>Wanted</th></tr>
          </thead>
          <tbody>
            <tr v-for="i in items" :key="i.key" :class="{ hidden: isHidden(i.key) }">
              <td>
                {{ i.title }}<span v-if="i.variant" class="hint variant">{{ i.variant }}</span>
                <button v-if="canControl" type="button" class="link hide" :aria-label="`${isHidden(i.key) ? 'Show' : 'Hide'} ${nameOf(i.key)}`" @click="setHidden(i.key, !isHidden(i.key))">{{ isHidden(i.key) ? 'Show' : 'Hide' }}</button>
              </td>
              <td>{{ i.inStock }}</td>
              <td>
                <input
                  type="number"
                  min="0"
                  max="999"
                  :disabled="!canControl"
                  :aria-label="`Target for ${nameOf(i.key)}`"
                  :value="config.itemTargets?.[i.key] ?? ''"
                  :placeholder="String(targetOf({ ...config, itemTargets: {} }, i.key))"
                  @change="setItemTarget(i.key, ($event.target as HTMLInputElement).valueAsNumber)"
                />
              </td>
              <td>
                <input type="number" min="0" max="999" :disabled="!canControl" :aria-label="`Copies of ${nameOf(i.key)} wanted`" :value="counts[i.key] || ''" @input="setCount(i.key, ($event.target as HTMLInputElement).valueAsNumber)" />
              </td>
            </tr>
          </tbody>
        </table>
        <p v-else class="hint">No items have a model yet: link models to products in Print Farm's library.</p>
        <div v-if="canControl" class="target-row">
          <label>Main target <input type="number" min="0" max="999" :value="config.target ?? 0" @change="saveTarget({ target: Math.max(0, Math.floor(($event.target as HTMLInputElement).valueAsNumber) || 0) })" /></label>
          <span class="hint">An item's own target (in the table) goes before it.</span>
        </div>
      </article>

      <article v-if="shownRequests.length" class="card">
        <h2>Requests</h2>
        <ul class="list">
          <li v-for="r in shownRequests" :key="r.id">
            <span class="name">{{ requestLine(r) }}</span>
            <span :class="['status', r.status]">{{ STATUS[r.status] }}</span>
            <span class="hint">{{ r.result || ago(r.createdAt) }}</span>
          </li>
        </ul>
      </article>
    </template>
  </section>
</template>

<style scoped>
.print-farm { display: flex; flex-direction: column; gap: 1rem; max-width: 56rem; }
header h1 { margin: 0; font-size: 1.35rem; }
h2 { margin: 0; font-size: 1rem; display: flex; align-items: center; gap: .5rem; }
.hint { margin: 0; color: var(--zfy-muted, #5a6472); font-size: .82rem; }
.error { margin: 0; color: var(--zfy-danger, #c6512f); }
.warn { color: var(--zfy-warning-ink, #8a5a1e); }
.note { margin: 0; display: flex; gap: .4rem; align-items: center; font-size: .85rem; }
.link { border: 0; background: none; padding: 0; text-decoration: underline; cursor: pointer; color: inherit; font-size: .8rem; }
.card { border: 1px solid var(--zfy-line, #d6dde4); border-radius: 12px; background: var(--zfy-surface, #fff); padding: .8rem 1rem; display: flex; flex-direction: column; gap: .6rem; }
.desk-head { display: flex; align-items: baseline; justify-content: space-between; gap: .6rem; flex-wrap: wrap; }
.dot { width: .6rem; height: .6rem; border-radius: 50%; display: inline-block; flex: none; }
.dot.on { background: var(--zfy-accent, #0e7c66); }
.dot.off { background: var(--zfy-muted, #5a6472); opacity: .6; }
.desk-pick, .actions { display: flex; align-items: center; gap: .5rem; flex-wrap: wrap; margin: 0; }
.actions .spacer { flex: 1; }
.chip { display: inline-flex; align-items: center; gap: .4rem; padding: .25rem .65rem; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 999px; background: none; color: inherit; font-size: .82rem; }
.chip[aria-pressed='true'] { border-color: var(--zfy-accent, #0e7c66); box-shadow: inset 0 0 0 1px var(--zfy-accent, #0e7c66); }
.printers { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(14rem, 1fr)); gap: .6rem; }
.printer { border: 1px solid var(--zfy-line, #d6dde4); border-radius: 10px; padding: .6rem .7rem; display: flex; flex-direction: column; gap: .35rem; font-size: .85rem; }
.printer.is-finished { border-color: var(--zfy-warning-ink, #8a5a1e); }
.printer.is-failed { border-color: var(--zfy-danger, #c6512f); }
.printer.is-offline { opacity: .65; }
.printer progress { width: 100%; accent-color: var(--zfy-accent, #0e7c66); }
.printer .job { font-weight: 600; }
.list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.list li { display: flex; flex-wrap: wrap; align-items: center; gap: .3rem .8rem; padding: .35rem 0; border-top: 1px solid var(--zfy-line, #d6dde4); }
.list .name { flex: 1 1 12rem; display: flex; flex-direction: column; }
.list li:first-child { border-top: 0; }
.status { font-size: .78rem; padding: .1rem .5rem; border-radius: 999px; border: 1px solid var(--zfy-line, #d6dde4); white-space: nowrap; }
.status.done, .status.printing { color: var(--zfy-accent-ink, #0a5a4a); }
.status.finished, .status.paused { color: var(--zfy-warning-ink, #8a5a1e); }
.status.failed, .status.refused { color: var(--zfy-danger, #c6512f); }
.status.expired, .status.offline { opacity: .7; }
table { width: 100%; border-collapse: collapse; }
th, td { text-align: left; padding: .35rem .4rem; border-bottom: 1px solid var(--zfy-line, #d6dde4); vertical-align: middle; }
th { font-size: .78rem; color: var(--zfy-muted, #5a6472); font-weight: 600; }
tbody tr:nth-child(even) td { background: color-mix(in srgb, var(--zfy-ink, #1c232b) 4%, transparent); }
td input { width: 4.5rem; }
tr.hidden td { opacity: .55; }
.link.hide { margin-left: .5rem; font-size: .75rem; }
.show-hidden { display: flex; align-items: center; gap: .4rem; }
.variant { margin-left: .35rem; }
.primary, .secondary { display: inline-flex; align-items: center; gap: .35rem; border-radius: 8px; padding: .45rem .9rem; font-weight: 600; font-size: .85rem; min-height: 2.4rem; cursor: pointer; }
.primary { background: var(--zfy-accent, #0e7c66); color: var(--zfy-on-accent, #fff); border: 0; }
.primary:disabled, .secondary:disabled { opacity: .5; cursor: default; }
.secondary { border: 1px solid var(--zfy-line, #d6dde4); background: none; color: inherit; }
.printer .secondary { align-self: flex-start; }
.target-row { display: flex; gap: 1rem; flex-wrap: wrap; align-items: center; }
.target-row label { display: inline-flex; align-items: center; gap: .4rem; font-size: .85rem; }
.target-row input { width: 4.5rem; }
</style>
