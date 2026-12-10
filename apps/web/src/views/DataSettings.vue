<script setup lang="ts">
import { computed, ref } from 'vue';
import { ZSegmented, type ChoiceOption } from '@zollify/ui';
import { checkPickedFile } from '@zollify/shared';
import {
  RestoreError,
  authFetch,
  createBackupZip,
  inspectBackup,
  readBackupFile,
  restoreBackup,
  saveFile,
  shellConfirm,
  syncNow,
  wipeAccountData,
  accountRetention,
  retentionRefusal,
  currentAccount,
  localMode,
  visibleEvents,
  loadAutoBackup,
  type BackupSummary,
  type LoadedBackup,
  type ModuleRestoreReport,
} from '@zollify/platform';
import RecordsExport from '../components/RecordsExport.vue';
import AutoBackupPanel from '../components/AutoBackupPanel.vue';

const busy = ref<'export' | 'restore' | 'wipe' | null>(null);

/** What to pull into the next export - all on by default, same as before this existed. */
const include = ref({
  products: true,
  events: true,
  inventory: true,
  eventStock: true,
  transactions: true,
  discounts: true,
  images: true,
  settings: true,
  modules: true,
});

/** "all" is the same export this page always produced; "selected" narrows to a few events. */
const eventScope = ref<'all' | 'selected'>('all');
const EVENT_SCOPES: ChoiceOption<'all' | 'selected'>[] = [
  { value: 'all', label: 'All events' },
  { value: 'selected', label: 'Choose events' },
];
const selectedEventIds = ref(new Set<string>());
function toggleEvent(id: string): void {
  if (selectedEventIds.value.has(id)) selectedEventIds.value.delete(id);
  else selectedEventIds.value.add(id);
}
const eventIdsForExport = computed<string[] | undefined>(() =>
  eventScope.value === 'selected' ? [...selectedEventIds.value] : undefined,
);

/** The notice above the erase button: it asks the server what stands in the way, and again after a refusal. */
const wipeGuard = ref<InstanceType<typeof RecordsExport> | null>(null);

/**
 * Whether this person may start the store over: its lead admin, or the server
 * owner in their own account. The server decides (team-rules.ts eraseRefusal);
 * this only hides a button it would refuse.
 */
const mayErase = computed(() => currentAccount.value?.lead === true);
/** The person's own password, asked again in front of the erasure. */
const wipePassword = ref('');

/**
 * Lead admin only: server-side erase plus a local reset; the page reloads into an
 * empty booth. Bookkeeping records inside their retention period go only
 * after everything was downloaded - the server checks that itself, so it is
 * asked first and the confirmation says what it answered.
 */
async function wipe(): Promise<void> {
  error.value = null;
  if (!wipePassword.value) {
    error.value = 'Type your password to erase everything.';
    return;
  }
  try {
    const verdict = await accountRetention('wipe');
    if (!verdict.allowed) {
      await wipeGuard.value?.ask();
      return;
    }
    const kept = verdict.reason === 'exported' ? ' Your download holds the bookkeeping records - keep that file.' : '';
    const ok = await shellConfirm(`Erase every product, event, sale and photo in this account, on the server and on this device?${kept} This cannot be undone.`, 'Erase everything');
    if (!ok) return;
    busy.value = 'wipe';
    await wipeAccountData(wipePassword.value);
  } catch (err) {
    // Refused after all (a sale synced in meanwhile): the notice says why.
    if (retentionRefusal(err)) await wipeGuard.value?.ask();
    else error.value = err instanceof Error ? err.message : 'Could not erase the data.';
    busy.value = null;
  }
}
const error = ref<string | null>(null);
const status = ref<string | null>(null);
const pending = ref<{ summary: BackupSummary; loaded: LoadedBackup; name: string } | null>(null);

/**
 * Writes the backup out as a downloaded file.
 *
 * A file the user keeps is the point - the data lives in this browser's
 * storage, so anything that stays in the browser is lost with it.
 */
async function exportBackup(): Promise<void> {
  busy.value = 'export';
  error.value = null;
  status.value = null;
  try {
    // A zip: the data as JSON, every photo as a file of its own.
    const { blob, backup, filename } = await createBackupZip({ ...include.value, eventIds: eventIdsForExport.value });
    await saveFile(filename, blob, 'application/zip');

    status.value =
      `Exported ${backup.products.length} products (${backup.images?.length ?? 0} photos), ${backup.events.length} events, ` +
      `${backup.transactions.length} sales and ${backup.discounts?.length ?? 0} discounts` +
      (backup.modules && Object.keys(backup.modules).length ? `, with the data of ${Object.keys(backup.modules).length} ${Object.keys(backup.modules).length === 1 ? 'module' : 'modules'}.` : '.') +
      (Object.values(backup.modules ?? {}).some((m) => m.failed) ? ` Left out: ${Object.entries(backup.modules ?? {}).filter(([, m]) => m.failed).map(([id]) => id).join(', ')} (see the restore preview).` : '');
    // The file never passes through the server; this only puts "a backup was saved, by whom" on the audit trail.
    if (!localMode.value) void authFetch('/audit/export', { method: 'POST' }).catch(() => undefined);
    // A whole export counts as a backup for the reminder (Home, and above). One narrowed to some events or categories does not.
    const whole = eventScope.value === 'all' && Object.values(include.value).every(Boolean);
    if (whole) void loadAutoBackup().then((m) => m.noteManualBackup()).catch(() => undefined);
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not create a backup.';
  } finally {
    busy.value = null;
  }
}

async function choose(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;

  error.value = null;
  status.value = null;
  pending.value = null;

  locked.value = null;
  try {
    // A backup locked with a password (an automatic one, see Automatic backups): its password first.
    const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    if (new TextDecoder().decode(head) === 'ZFYENC01') {
      if (file.size > LOCKED_MAX_BYTES) throw new Error('That file is too large to be a backup.');
      locked.value = file;
      return;
    }
    const problem = await checkPickedFile('backupJson', file);
    if (problem) throw new Error(problem);
    const loaded = await readBackupFile(file);
    pending.value = { summary: inspectBackup(loaded.raw), loaded, name: file.name };
  } catch (err) {
    error.value =
      err instanceof RestoreError
        ? err.message
        : err instanceof SyntaxError
          ? "That file isn't valid JSON."
          : err instanceof Error
            ? err.message
            : 'Could not read that file.';
  } finally {
    // Allow re-picking the same file after a failure.
    input.value = '';
  }
}

/** A picked backup that is locked with a password, waiting for it. */
const locked = ref<File | null>(null);
const lockedPassword = ref('');
const LOCKED_MAX_BYTES = 256 * 1024 * 1024;
async function unlockPicked(): Promise<void> {
  const file = locked.value;
  if (!file || !lockedPassword.value) return;
  error.value = null;
  busy.value = 'restore';
  try {
    const runner = await loadAutoBackup();
    const loaded = await readBackupFile(await runner.unlockBackup(file, lockedPassword.value));
    pending.value = { summary: inspectBackup(loaded.raw), loaded, name: file.name };
    locked.value = null;
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'That backup could not be opened.';
  } finally {
    lockedPassword.value = '';
    busy.value = null;
  }
}

/** A backup picked from the automatic-backup folder: the same preview and confirmation as a picked file. */
function fromFolder(payload: { loaded: LoadedBackup; name: string }): void {
  error.value = null;
  status.value = null;
  try {
    pending.value = { summary: inspectBackup(payload.loaded.raw), loaded: payload.loaded, name: payload.name };
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'That backup could not be read.';
  }
}

/** What the modules' parts came to, in a sentence or two; '' when the backup had none. */
function moduleOutcome(reports: ModuleRestoreReport[]): string {
  const words: string[] = [];
  for (const r of reports) {
    if (r.status === 'restored') words.push(`${r.moduleId}: ${r.restored} restored${r.note ? ` - ${r.note}` : ''}`);
    else if (r.status === 'not-loaded') words.push(`${r.moduleId}: not on this device - turn the module on and restore again`);
    else if (r.status === 'newer') words.push(`${r.moduleId}: made by a newer version - update the app and restore again`);
    else if (r.status === 'missing') words.push(`${r.moduleId}: was not in the backup`);
    else words.push(`${r.moduleId}: could not be restored (${r.note ?? 'unknown error'})`);
  }
  return words.length ? ` Modules - ${words.join('; ')}.` : '';
}

async function confirmRestore(): Promise<void> {
  if (!pending.value) return;
  const { summary, loaded } = pending.value;

  const ok = await shellConfirm(
    summary.sameAccount
      ? 'Rows from the backup are merged into this account. Anything newer here is kept.'
      : `This backup came from "${summary.accountName}", not this account. Restore it anyway?`,
    'Restore this backup',
  );
  if (!ok) return;

  busy.value = 'restore';
  error.value = null;
  try {
    const result = await restoreBackup(loaded.raw, loaded.files);
    pending.value = null;
    status.value =
      `Restored ${result.products} products (${result.images} photos), ${result.events} events, ` +
      `${result.transactions} sales and ${result.discounts} discounts.${moduleOutcome(result.modules)}${localMode.value ? '' : ' Syncing to your other devices…'}`;
    if (!localMode.value) void syncNow();
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'The restore did not finish.';
  } finally {
    busy.value = null;
  }
}
</script>

<template>
  <section class="data">
    <h2>Backup &amp; restore</h2>
    <p v-if="localMode" class="hint">
      This shop is on this phone only: a backup file is the only copy anywhere else. Keep automatic backups on, or export before every event.
    </p>
    <p v-else class="hint">
      Your business's data lives on this device. Sync copies it to your other devices, but an exported
      file is the only thing that survives losing them all - export before every convention.
    </p>

    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="status" class="ok" role="status">{{ status }}</p>

    <AutoBackupPanel @restore="fromFolder" />

    <RecordsExport v-if="currentAccount?.role !== 'member' && !localMode" />

    <fieldset class="scope">
      <legend>Events to export</legend>
      <ZSegmented v-model="eventScope" :options="EVENT_SCOPES" label="Events to export" />
      <p v-if="eventScope === 'selected'" class="hint">
        Only the picked events' own event info, stock claims and sales come along - not the rest of your data.
      </p>
      <div v-if="eventScope === 'selected'" class="toggles">
        <label v-for="ev in visibleEvents" :key="ev.id" class="inline">
          <input type="checkbox" :checked="selectedEventIds.has(ev.id)" @change="toggleEvent(ev.id)" />
          <span>{{ ev.name }}</span>
        </label>
        <p v-if="!visibleEvents.length" class="hint">No events yet.</p>
      </div>
    </fieldset>

    <fieldset class="include">
      <legend>Include in export</legend>
      <div class="toggles">
        <label class="inline"><input v-model="include.products" type="checkbox" /> <span>Products</span></label>
        <label class="inline"><input v-model="include.events" type="checkbox" /> <span>Events</span></label>
        <label class="inline"><input v-model="include.inventory" type="checkbox" /> <span>Stock counts</span></label>
        <label class="inline"><input v-model="include.eventStock" type="checkbox" /> <span>Event claims</span></label>
        <label class="inline"><input v-model="include.transactions" type="checkbox" /> <span>Sales</span></label>
        <label class="inline"><input v-model="include.discounts" type="checkbox" /> <span>Discounts</span></label>
        <label class="inline"><input v-model="include.images" type="checkbox" /> <span>Photos</span></label>
        <label class="inline"><input v-model="include.settings" type="checkbox" :disabled="eventScope === 'selected'" /> <span>Settings</span></label>
        <label class="inline"><input v-model="include.modules" type="checkbox" :disabled="eventScope === 'selected'" /> <span>Modules' own data</span></label>
      </div>
      <p class="hint">
        Modules' own data is what they keep on this phone alone - receipt and terminal settings, quick expenses not yet
        sent with their receipts, cost batches. Never passwords or keys: those are entered again.
        <template v-if="eventScope === 'selected'">Settings and modules' data belong to the whole account, so an export of some events leaves them out.</template>
      </p>
    </fieldset>

    <div class="actions">
      <button type="button" class="primary" :disabled="busy !== null" @click="exportBackup">
        {{ busy === 'export' ? 'Exporting…' : 'Export a backup' }}
      </button>

      <label class="picker">
        <span>Restore from a file</span>
        <input type="file" accept="application/zip,.zip,application/json,.json,.enc" :disabled="busy !== null" @change="choose" />
      </label>
    </div>

    <div v-if="locked" class="preview">
      <h3>{{ locked.name }}</h3>
      <p class="meta">This backup is locked with a password.</p>
      <div class="row">
        <input v-model="lockedPassword" type="password" autocomplete="off" placeholder="The backup's password" aria-label="The backup's password" @keyup.enter="unlockPicked" />
        <button type="button" @click="locked = null">Cancel</button>
        <button type="button" class="primary" :disabled="!lockedPassword || busy !== null" @click="unlockPicked">Open</button>
      </div>
    </div>

    <div v-if="pending" class="preview">
      <h3>{{ pending.name }}</h3>
      <p class="meta">
        Exported {{ new Date(pending.summary.exportedAt).toLocaleString() }} from
        <strong>{{ pending.summary.accountName }}</strong>
      </p>
      <p v-if="!pending.summary.sameAccount" class="warn">
        This backup is from a different account. Restoring merges its rows into this one.
      </p>
      <ul class="counts">
        <li><strong>{{ pending.summary.products }}</strong> products</li>
        <li><strong>{{ pending.summary.events }}</strong> events</li>
        <li><strong>{{ pending.summary.inventory }}</strong> stock counts</li>
        <li><strong>{{ pending.summary.eventStock }}</strong> event claims</li>
        <li><strong>{{ pending.summary.transactions }}</strong> sales</li>
        <li><strong>{{ pending.summary.discounts }}</strong> discounts</li>
        <li><strong>{{ pending.summary.images }}</strong> photos</li>
        <li v-if="pending.summary.settings"><strong>{{ pending.summary.settings }}</strong> settings</li>
      </ul>
      <ul v-if="pending.summary.modules.length" class="modules">
        <li v-for="m in pending.summary.modules" :key="m.moduleId">
          <strong>{{ m.moduleId }}</strong>: {{ m.label }}
          <template v-if="m.failed"> - not in this backup ({{ m.failed }})</template>
          <template v-else> - {{ m.rows }} {{ m.rows === 1 ? 'entry' : 'entries' }}<template v-if="m.files">, {{ m.files }} {{ m.files === 1 ? 'file' : 'files' }}</template></template>
        </li>
      </ul>
      <p v-if="!pending.summary.sameAccount && pending.summary.modules.length" class="hint">
        What waits to be sent to the server (quick expenses, names for workshop places) stays out: it belongs to the other account.
      </p>
      <div class="row">
        <button type="button" @click="pending = null">Cancel</button>
        <button type="button" class="primary" :disabled="busy !== null" @click="confirmRestore">
          {{ busy === 'restore' ? 'Restoring…' : 'Restore' }}
        </button>
      </div>
    </div>

    <p v-if="localMode" class="hint">
      A customer's sales for an access request, erasing a customer's name, and erasing the whole phone are under
      <router-link :to="{ name: 'settings', query: { panel: 'core.phone' } }">This phone &amp; app lock</router-link>.
    </p>
    <template v-if="mayErase && !localMode">
      <h2 class="danger-h">Start from scratch</h2>
      <p class="hint">
        Erases every product, event, sale and photo in this account - on the server and on this device.
        Invoices you issued stay, with their numbers. Bookkeeping records you still have to keep are erased only after you downloaded everything.
        Other devices empty themselves at their next sync. Users, invites and the business profile stay.
      </p>
      <RecordsExport ref="wipeGuard" guard="wipe" />
      <div class="actions">
        <input v-model="wipePassword" type="password" autocomplete="current-password" placeholder="Your password" aria-label="Your password, to erase everything" />
        <button type="button" class="danger" :disabled="busy !== null || !wipePassword" @click="wipe">
          {{ busy === 'wipe' ? 'Erasing…' : 'Erase everything' }}
        </button>
      </div>
    </template>
    <p v-else-if="currentAccount?.role === 'admin'" class="hint">Only the store's lead admin - its longest-standing admin - can erase all of its data.</p>
  </section>
</template>

<style scoped>
.data { display: flex; flex-direction: column; gap: .85rem; max-width: 38rem; }
h2 { margin: 0; font-size: 1.05rem; }
h3 { margin: 0; font-size: .95rem; }
.hint, .meta { color: var(--zfy-muted, #5a6472); margin: 0; font-size: .875rem; }
.error { color: var(--zfy-danger, #c6512f); margin: 0; }
.ok { color: var(--zfy-accent-ink, #0a5a4a); margin: 0; }
.warn { color: var(--zfy-danger, #c6512f); margin: 0; font-size: .875rem; }
.include, .scope { border: 1px solid var(--zfy-line, #d6dde4); border-radius: 12px; padding: .75rem 1rem 1rem; margin: 0; display: flex; flex-direction: column; gap: .6rem; }
.include legend, .scope legend { padding: 0 .3rem; font-size: .8rem; color: var(--zfy-muted, #5a6472); }
.toggles { display: flex; gap: .75rem 1.25rem; flex-wrap: wrap; }
label.inline { display: inline-flex; flex-direction: row; align-items: center; gap: .4rem; font-size: .9rem; }
.actions { display: flex; align-items: center; gap: 1.25rem; flex-wrap: wrap; }
.picker { display: flex; flex-direction: column; gap: .25rem; font-size: .85rem; }
.preview { border: 1px solid var(--zfy-line, #d6dde4); border-radius: 12px; padding: 1rem; background: var(--zfy-surface, #fff); display: flex; flex-direction: column; gap: .6rem; }
.counts { list-style: none; margin: 0; padding: 0; display: flex; gap: 1.25rem; flex-wrap: wrap; font-size: .875rem; }
.counts strong { font-variant-numeric: tabular-nums; }
.modules { margin: .5rem 0 0; padding-left: 1.1rem; font-size: .85rem; }
.row { display: flex; gap: .5rem; justify-content: flex-end; }
.danger-h { margin-top: 1rem; color: var(--zfy-danger, #c6512f); }
button.danger { border-color: var(--zfy-danger, #c6512f); color: var(--zfy-danger, #c6512f); }
</style>
