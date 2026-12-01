<script setup lang="ts">
import { computed, ref } from 'vue';
import { newPrinter, PRINTER_KINDS, SLICERS, type PrinterConfig, type PrinterKind, type SlicerKind } from '../electron/shared';
import { family } from '../electron/settings';
import { api, currency, guard, save, say, settings, states, stats } from './state';
import type { TestSlice } from './env';
import SettingsEditor from './SettingsEditor.vue';

/**
 * The printers on the network, each with how to reach it, its bed, and the slicer and profiles
 * that make its plates. Passwords and access codes are stored encrypted and never shown again.
 */

const printers = computed(() => settings.value?.printers ?? []);
const openId = ref<string | null>(null);
const open = computed(() => printers.value.find((p) => p.id === openId.value) ?? null);
const secret = ref('');

const SECRET_LABEL: Record<PrinterKind, string> = { bambu: 'Access code', prusalink: 'Password (or API key)', moonraker: 'API key (if Moonraker asks for one)' };
const HOST_HINT: Record<PrinterKind, string> = {
  bambu: 'Its IP address. Switch on LAN mode on the printer: the access code and serial number are on the same screen.',
  prusalink: 'Its IP address. User and password are on the printer: Settings → Network → PrusaLink.',
  moonraker: 'Its address, with the port when not 80 (192.168.1.20:7125).',
};

async function change(p: PrinterConfig, patch: Partial<PrinterConfig>): Promise<void> {
  await save({ printers: printers.value.map((x) => (x.id === p.id ? { ...x, ...patch } : x)) });
}
async function add(): Promise<void> {
  const p = newPrinter(crypto.randomUUID());
  await save({ printers: [...printers.value, p] });
  openId.value = p.id;
}
async function remove(p: PrinterConfig): Promise<void> {
  if (!confirm(`Remove ${p.name}? Plates planned for it have to be planned again.`)) return;
  await api.printers.setSecret(p.id, '');
  await save({ printers: printers.value.filter((x) => x.id !== p.id) });
  openId.value = null;
}
async function setSecret(p: PrinterConfig): Promise<void> {
  const r = await guard('Saving', () => api.printers.setSecret(p.id, secret.value));
  if (!r) return;
  settings.value = r;
  secret.value = '';
  say(`Saved for ${p.name}.`);
}
const kind = (p: PrinterConfig, k: PrinterKind): Promise<void> => change(p, { kind: k, ...(k === 'bambu' ? { slicer: 'bambu-studio' as SlicerKind } : k === 'prusalink' ? { slicer: 'prusaslicer' as SlicerKind, user: 'maker' } : { slicer: 'orca' as SlicerKind }) });
async function pickProfiles(p: PrinterConfig): Promise<void> {
  const files = await api.pick.profiles(true);
  if (files.length) await change(p, { profiles: [...p.profiles, ...files.filter((f) => !p.profiles.includes(f))] });
}
async function pickFilament(p: PrinterConfig): Promise<void> {
  const [file] = await api.pick.profiles(false);
  if (file) await change(p, { filamentProfile: file });
}
const num = (v: string, min = 0): number => Math.max(min, Number(v) || 0);
const base = (f: string): string => f.split(/[\\/]/).pop() ?? f;

// ── Trying a printer ──
const tested = ref<{ id: string; lines: string[]; ok: boolean } | null>(null);
const sliced = ref<{ id: string; result: TestSlice } | null>(null);
async function testConnection(p: PrinterConfig): Promise<void> {
  tested.value = null;
  const lines = await guard(`Testing ${p.name}`, () => api.printers.test(p.id));
  tested.value = lines ? { id: p.id, lines, ok: true } : null;
}
async function testSlice(p: PrinterConfig): Promise<void> {
  sliced.value = null;
  const result = await guard(`Slicing a test cube for ${p.name}`, () => api.printers.testSlice(p.id));
  if (result) sliced.value = { id: p.id, result };
}
const failRate = (id: string): string => {
  const r = stats.value.byPrinter[id];
  if (!r) return '';
  return r.rate === null ? `${r.failed} of ${r.total}` : `${Math.round(r.rate * 100)}%`;
};
</script>

<template>
  <section class="panel">
    <div class="toolbar">
      <h2>Printers</h2>
      <span class="spacer"></span>
      <button type="button" class="primary" @click="add">Add a printer</button>
    </div>
    <p v-if="!printers.length" class="muted">Add your printers: Bambu Lab in LAN mode, Prusa with PrusaLink, or Klipper with Moonraker.</p>
    <table v-else>
      <thead><tr><th>Printer</th><th>Kind</th><th>Address</th><th>Bed</th><th>Slicer</th><th>Loaded</th><th class="num" title="Plates that failed, of those that ended">Failed</th><th>State</th><th></th></tr></thead>
      <tbody>
        <tr v-for="p in printers" :key="p.id" :class="{ off: !p.enabled }">
          <td>{{ p.name }}</td>
          <td>{{ PRINTER_KINDS[p.kind] }}</td>
          <td>{{ p.host || '-' }}</td>
          <td>{{ p.bed.x }} × {{ p.bed.y }} × {{ p.height }} mm</td>
          <td>{{ SLICERS[p.slicer] }}</td>
          <td>{{ p.filament || '-' }}</td>
          <td class="num">{{ failRate(p.id) }}</td>
          <td><span class="badge" :class="states[p.id]?.state ?? 'offline'" :title="states[p.id]?.message">{{ states[p.id]?.state ?? 'offline' }}</span></td>
          <td><button type="button" class="quiet" :aria-expanded="openId === p.id" @click="openId = openId === p.id ? null : p.id">{{ openId === p.id ? 'Close' : 'Set up' }}</button></td>
        </tr>
      </tbody>
    </table>
  </section>

  <section v-if="open" class="panel form">
    <h2>{{ open.name }}</h2>
    <div class="grid">
      <label><span>Name</span><input :value="open.name" @change="change(open, { name: ($event.target as HTMLInputElement).value.trim() || open.name })" /></label>
      <label><span>Kind</span>
        <select :value="open.kind" @change="kind(open, ($event.target as HTMLSelectElement).value as PrinterKind)">
          <option v-for="(label, k) in PRINTER_KINDS" :key="k" :value="k">{{ label }}</option>
        </select>
      </label>
      <label class="wide"><span>Address</span><input :value="open.host" placeholder="192.168.1.20" @change="change(open, { host: ($event.target as HTMLInputElement).value.trim() })" /><small class="muted">{{ HOST_HINT[open.kind] }}</small></label>
      <label v-if="open.kind === 'bambu'"><span>Serial number</span><input :value="open.serial" @change="change(open, { serial: ($event.target as HTMLInputElement).value.trim() })" /></label>
      <label v-if="open.kind === 'bambu'"><span>Filament from</span>
        <select :value="open.amsSlot ?? ''" @change="change(open, { amsSlot: ($event.target as HTMLSelectElement).value === '' ? null : Number(($event.target as HTMLSelectElement).value) })">
          <option value="">External spool</option>
          <option v-for="n in 16" :key="n" :value="n - 1">AMS {{ Math.floor((n - 1) / 4) + 1 }}, slot {{ ((n - 1) % 4) + 1 }}</option>
        </select>
      </label>
      <label v-if="open.kind === 'prusalink'"><span>User</span><input :value="open.user" placeholder="maker" @change="change(open, { user: ($event.target as HTMLInputElement).value.trim() })" /><small class="muted">Empty to use an API key instead.</small></label>
      <label v-if="open.kind === 'prusalink'"><span>Storage</span><input :value="open.storage" placeholder="usb" @change="change(open, { storage: ($event.target as HTMLInputElement).value.trim() || 'usb' })" /></label>
      <form class="wide secret" @submit.prevent="setSecret(open)">
        <label><span>{{ SECRET_LABEL[open.kind] }}</span><input v-model="secret" type="password" autocomplete="off" :placeholder="open.hasSecret ? 'Saved; type to replace' : ''" /></label>
        <button type="submit">Save</button>
      </form>
      <label><span>Bed width (X, mm)</span><input type="number" :value="open.bed.x" @change="change(open, { bed: { ...open.bed, x: num(($event.target as HTMLInputElement).value, 10) } })" /></label>
      <label><span>Bed depth (Y, mm)</span><input type="number" :value="open.bed.y" @change="change(open, { bed: { ...open.bed, y: num(($event.target as HTMLInputElement).value, 10) } })" /></label>
      <label><span>Height (mm)</span><input type="number" :value="open.height" @change="change(open, { height: num(($event.target as HTMLInputElement).value, 1) })" /></label>
      <label><span>Edge kept free (mm)</span><input type="number" :value="open.margin" @change="change(open, { margin: num(($event.target as HTMLInputElement).value) })" /></label>
      <label><span>Loaded filament</span><input :value="open.filament" placeholder="PLA Black" @change="change(open, { filament: ($event.target as HTMLInputElement).value.trim() })" /><small class="muted">Plates go to printers with their filament loaded.</small></label>
      <label><span>Cost an hour ({{ currency }})</span><input type="number" min="0" step="0.01" :value="open.hourlyRate ?? ''" placeholder="e.g. 0.30" @change="change(open, { hourlyRate: ($event.target as HTMLInputElement).value === '' ? undefined : Math.max(0, Number(($event.target as HTMLInputElement).value) || 0) })" /><small class="muted">Power, wear and the machine's price over its life: part of each copy's cost.</small></label>
      <label class="inline"><input type="checkbox" :checked="open.enabled" @change="change(open, { enabled: ($event.target as HTMLInputElement).checked })" /> Use this printer</label>
      <div class="wide tests">
        <button type="button" :disabled="!open.host" @click="testConnection(open)">Test connection</button>
        <button type="button" @click="testSlice(open)">Test slice</button>
        <span class="muted small">The connection end to end (sign-in, storage), and a 20 mm cube sliced with its profiles and settings, not sent.</span>
      </div>
      <ul v-if="tested?.id === open.id" class="wide result ok-list">
        <li v-for="(l, i) in tested.lines" :key="i">{{ l }}</li>
      </ul>
      <div v-if="sliced?.id === open.id" class="wide result">
        <p>
          Sliced in {{ sliced.result.seconds }} s: the cube takes {{ sliced.result.minutes ?? '?' }} min<template v-if="sliced.result.grams"> and {{ sliced.result.grams }} g</template>.
          <template v-if="Object.keys(sliced.result.basics).length"> Used: {{ Object.entries(sliced.result.basics).map(([k, v]) => `${k} ${v}`).join(' · ') }}.</template>
        </p>
        <table v-if="sliced.result.checks.length" class="checks">
          <thead><tr><th>Setting</th><th>Asked</th><th>The slicer used</th><th></th></tr></thead>
          <tbody>
            <tr v-for="c in sliced.result.checks" :key="c.key">
              <td><code>{{ c.key }}</code></td>
              <td>{{ c.asked }}</td>
              <td>{{ c.used ?? '-' }}</td>
              <td :class="c.ok ? 'ok' : c.ok === false ? 'error' : 'muted'">{{ c.ok ? 'Taken' : c.ok === false ? (c.used === null ? 'Not a setting of this slicer?' : 'Not taken') : 'Cannot tell (binary G-code)' }}</td>
            </tr>
          </tbody>
        </table>
        <p class="muted small">The file: <code>{{ sliced.result.file }}</code></p>
      </div>
    </div>

    <h3>Slicing</h3>
    <div class="grid">
      <label><span>Slicer</span>
        <select :value="open.slicer" @change="change(open, { slicer: ($event.target as HTMLSelectElement).value as SlicerKind })">
          <option v-for="(label, k) in SLICERS" :key="k" :value="k">{{ label }}</option>
        </select>
      </label>
      <div class="wide">
        <span class="label">{{ open.slicer === 'prusaslicer' ? 'Config (.ini, exported from PrusaSlicer: File → Export → Export Config)' : 'Printer and process profiles (.json, exported from the slicer)' }}</span>
        <ul class="files">
          <li v-for="f in open.profiles" :key="f"><code :title="f">{{ base(f) }}</code> <button type="button" class="quiet" @click="change(open, { profiles: open.profiles.filter((x) => x !== f) })">Remove</button></li>
        </ul>
        <button type="button" @click="pickProfiles(open)">Add profiles</button>
      </div>
      <div class="wide">
        <span class="label">Filament profile {{ open.slicer === 'prusaslicer' ? '(.ini, optional)' : '(.json)' }}</span>
        <p><code v-if="open.filamentProfile" :title="open.filamentProfile">{{ base(open.filamentProfile) }}</code><span v-else class="muted">None</span>
          <button type="button" @click="pickFilament(open)">Choose</button>
          <button v-if="open.filamentProfile" type="button" class="quiet" @click="change(open, { filamentProfile: '' })">Remove</button></p>
      </div>
      <div class="wide">
        <span class="label">Print settings for this printer</span>
        <SettingsEditor
          :model-value="open.settings"
          :families="[family(open.slicer)]"
          hint="Over its profiles, on every plate it prints: its purge volumes, prime tower, bed type. The slicer's own keys, as in its profile files; a model's settings (Library) and a plate's go over these."
          @update:model-value="change(open, { settings: $event })"
        />
      </div>
      <label class="wide"><span>More slicer arguments</span><input :value="open.extraArgs" placeholder="--key=value" @change="change(open, { extraArgs: ($event.target as HTMLInputElement).value })" /><small class="muted">Added at the end of the slicer's command line, so they can override what Print Farm passes.</small></label>
    </div>
    <p><button type="button" class="quiet danger" @click="remove(open)">Remove this printer</button></p>
  </section>
</template>

<style scoped>
.panel h2 { margin: 0; font-size: 1rem; }
.toolbar { margin-bottom: .6rem; }
.form { display: flex; flex-direction: column; gap: .6rem; }
.form h3 { margin: .6rem 0 0; font-size: .95rem; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(14rem, 1fr)); gap: .6rem 1rem; align-items: start; }
.wide { grid-column: 1 / -1; }
.secret { display: flex; align-items: flex-end; gap: .5rem; }
.label { font-size: .85rem; }
.files { margin: .3rem 0; padding-left: 1.2rem; }
tr.off td { opacity: .55; }
.tests { display: flex; align-items: center; gap: .5rem; flex-wrap: wrap; }
.result { margin: 0; padding: .6rem .8rem; border-radius: 8px; background: var(--zfy-bg); }
.result p { margin: 0 0 .4rem; }
.ok-list { padding-left: 1.6rem; }
.checks { background: transparent; }
.small { font-size: .82rem; }
.num { text-align: right; }
.danger { color: var(--zfy-danger); }
input[type='number'] { width: 100%; }
</style>
