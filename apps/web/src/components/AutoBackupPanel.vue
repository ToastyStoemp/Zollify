<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue';
import { backupNotice, loadAutoBackup, type AutoBackupState, type OwnBackup } from '@zollify/platform';
import type { LoadedBackup } from '@zollify/platform';

/**
 * Settings → Backup & restore → Automatic backups.
 *
 * In the Android app the person picks a folder once (internal storage, an SD
 * card, a USB stick, a cloud app's folder) and the app writes its own backup
 * there by itself - after each event day, and once a day when something
 * changed - keeping the last seven. Nothing goes to Google or to the server.
 * In a browser there is no folder to write to: the manual export below stays,
 * and the reminder says when one is due.
 *
 * Everything that does the work is loaded on demand (auto-backup/runner.ts),
 * when this panel opens.
 */

const emit = defineEmits<{ restore: [payload: { loaded: LoadedBackup; name: string }] }>();

type Runner = Awaited<ReturnType<typeof loadAutoBackup>>;
const runner = shallowRef<Runner | null>(null);
const supported = ref<boolean | null>(null);
const state = ref<AutoBackupState | null>(null);
const files = ref<OwnBackup[]>([]);
const error = ref<string | null>(null);
const status = ref<string | null>(null);
const working = ref<'pick' | 'password' | 'restore' | null>(null);
const notice = backupNotice;

const run = computed(() => runner.value?.autoBackupRun ?? null);
const running = computed(() => run.value?.running === true);

async function refresh(): Promise<void> {
  const r = runner.value;
  if (!r) return;
  state.value = await r.readState();
  files.value = supported.value && state.value.folder ? await r.folderBackups().catch(() => []) : [];
  await r.refreshReminder();
}

onMounted(async () => {
  try {
    runner.value = await loadAutoBackup();
    supported.value = runner.value.folderSupported();
    await refresh();
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Automatic backups could not be loaded.';
  }
});

// The run's outcome changes under the panel: pick it up while it is open.
let poll: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
  let wasRunning = false;
  poll = setInterval(() => {
    if (wasRunning && !running.value) void refresh();
    wasRunning = running.value;
  }, 500);
});
onUnmounted(() => clearInterval(poll));

const fmtBytes = (n: number): string => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} kB`);
const fmtWhen = (at: number): string => new Date(at).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
/** "2026-11-20_18-05-09" → a date people read. */
const fmtStamp = (stamp: string): string => {
  const [d, t] = stamp.split('_');
  const [y, mo, da] = d!.split('-').map(Number);
  const [h, mi] = t!.split('-').map(Number);
  return fmtWhen(new Date(y!, mo! - 1, da!, h!, mi!).getTime());
};

async function pick(): Promise<void> {
  if (!runner.value) return;
  error.value = null;
  status.value = null;
  working.value = 'pick';
  try {
    const r = await runner.value.chooseFolder();
    if (!r.picked) return;
    await refresh();
    // The first backup straight away, so the folder is known to work.
    await backUpNow();
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'The folder could not be used.';
  } finally {
    working.value = null;
  }
}

async function backUpNow(): Promise<void> {
  if (!runner.value) return;
  error.value = null;
  status.value = null;
  const outcome = await runner.value.requestBackup('manual');
  if (outcome.kind === 'done') status.value = `Backed up: ${outcome.name} (${fmtBytes(outcome.size)}).`;
  else if (outcome.kind === 'failed') error.value = outcome.message;
  else if (outcome.kind === 'cancelled') status.value = 'Backup cancelled - nothing was left in the folder.';
  await refresh();
}

function cancel(): void {
  runner.value?.cancelBackup();
}

async function toggle(on: boolean): Promise<void> {
  await runner.value?.setEnabled(on);
  await refresh();
}

// ── Password ──────────────────────────────────────────────────────────────
const lockOpen = ref(false);
const pw1 = ref('');
const pw2 = ref('');
const pwProblem = computed(() => {
  if (!pw1.value) return null;
  if (pw1.value.length < 10) return 'At least 10 characters - a few words are easier to remember than a jumble.';
  if (pw2.value && pw1.value !== pw2.value) return 'The two passwords are not the same.';
  return null;
});
async function savePassword(): Promise<void> {
  if (!runner.value || pwProblem.value || pw1.value !== pw2.value) return;
  working.value = 'password';
  error.value = null;
  try {
    await runner.value.setBackupPassword(pw1.value);
    pw1.value = '';
    pw2.value = '';
    lockOpen.value = false;
    status.value = 'Automatic backups are now locked with your password. Backups already in the folder keep how they were.';
    await refresh();
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'The password could not be set.';
  } finally {
    working.value = null;
  }
}
async function removePassword(): Promise<void> {
  if (!runner.value) return;
  await runner.value.setBackupPassword(null);
  status.value = 'Automatic backups are no longer locked. Locked backups already in the folder still need their password.';
  await refresh();
}

// ── Restore from the folder ───────────────────────────────────────────────
const asking = ref<string | null>(null);
const restorePw = ref('');
async function restoreFrom(file: OwnBackup, password?: string): Promise<void> {
  if (!runner.value) return;
  error.value = null;
  working.value = 'restore';
  try {
    const loaded = await runner.value.loadFolderBackup(file.name, password);
    asking.value = null;
    restorePw.value = '';
    emit('restore', { loaded, name: file.name });
  } catch (err) {
    if (err instanceof runner.value.PasswordNeededError) asking.value = file.name;
    else error.value = err instanceof Error ? err.message : 'That backup could not be read.';
  } finally {
    working.value = null;
  }
}
</script>

<template>
  <section class="auto" aria-labelledby="auto-h">
    <h2 id="auto-h">Automatic backups</h2>
    <p class="hint">
      A backup file holds your customers' names and contact details and every sale. Keep it somewhere private:
      anyone who gets hold of the file can read it, unless it is locked with a password below.
    </p>

    <p v-if="notice" class="notice" role="status">{{ notice.message }}</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="status" class="ok" role="status">{{ status }}</p>

    <template v-if="supported === false">
      <p class="hint">
        Backing up by itself into a folder works in the Android app. In a browser, use "Export a backup" below -
        Home and this page remind you when the last one is more than three days old and things have changed since.
      </p>
    </template>

    <template v-else-if="supported && state">
      <div class="folder">
        <div>
          <span class="label">Folder</span>
          <strong>{{ state.folder ? state.folder.name || 'Chosen folder' : 'None chosen yet' }}</strong>
        </div>
        <button type="button" :disabled="working !== null || running" @click="pick">{{ state.folder ? 'Pick again' : 'Pick a folder' }}</button>
      </div>
      <p v-if="!state.folder" class="hint">
        Pick a folder on this phone, an SD card or a USB stick. The app backs up there after each event day, and once a
        day when something changed, and keeps the last {{ state.keep }}. Nothing goes to Google or to the server.
      </p>

      <template v-if="state.folder">
        <label class="inline switch">
          <input type="checkbox" :checked="state.enabled" @change="toggle(($event.target as HTMLInputElement).checked)" />
          <span>Back up by itself - after each event day, and once a day when something changed, never during a sale</span>
        </label>

        <dl class="facts">
          <div>
            <dt>Last backup</dt>
            <dd v-if="state.last">{{ fmtWhen(state.last.at) }} · {{ fmtBytes(state.last.size) }}{{ state.encrypted ? ' · locked' : '' }}</dd>
            <dd v-else>None yet</dd>
          </div>
          <div>
            <dt>Kept in the folder</dt>
            <dd>{{ files.length }} of up to {{ state.keep }} (and the last of each recent day)</dd>
          </div>
          <div v-if="state.failure">
            <dt>Last problem</dt>
            <dd class="warn">{{ fmtWhen(state.failure.at) }}: {{ state.failure.message }}</dd>
          </div>
        </dl>

        <div class="actions">
          <button v-if="!running" type="button" class="primary" :disabled="working !== null" @click="backUpNow">Back up now</button>
          <template v-else>
            <span class="hint">Backing up{{ run?.reason === 'manual' ? '' : ' by itself' }}…</span>
            <button type="button" @click="cancel">Cancel</button>
          </template>
          <span v-if="run?.waiting" class="hint">Waiting for a quiet moment at the till.</span>
        </div>

        <fieldset class="lock">
          <legend>Password</legend>
          <template v-if="state.encrypted && !lockOpen">
            <p class="hint">Automatic backups are locked with a password. Restoring one asks for it (this device knows it).</p>
            <div class="row">
              <button type="button" @click="lockOpen = true">Change the password</button>
              <button type="button" @click="removePassword">Stop locking</button>
            </div>
          </template>
          <template v-else>
            <label v-if="!lockOpen" class="inline">
              <input type="checkbox" :checked="false" @change="lockOpen = true" />
              <span>Lock automatic backups with a password</span>
            </label>
            <template v-if="lockOpen">
              <p class="warn">
                If you forget this password, backups locked with it cannot be opened - not by you, not by anyone. There is
                no reset. Write it down and keep it somewhere safe, away from the phone.
              </p>
              <input v-model="pw1" type="password" autocomplete="new-password" placeholder="Password" aria-label="Backup password" />
              <input v-model="pw2" type="password" autocomplete="new-password" placeholder="The same again" aria-label="Backup password again" />
              <p v-if="pwProblem" class="hint">{{ pwProblem }}</p>
              <div class="row">
                <button type="button" @click="lockOpen = false; pw1 = ''; pw2 = ''">Cancel</button>
                <button type="button" class="primary" :disabled="!pw1 || pw1 !== pw2 || !!pwProblem || working !== null" @click="savePassword">
                  {{ working === 'password' ? 'Setting…' : 'Lock with this password' }}
                </button>
              </div>
            </template>
          </template>
        </fieldset>

        <div v-if="files.length" class="files">
          <h3>Restore from a file in this folder</h3>
          <ul>
            <li v-for="f in files" :key="f.name">
              <span class="when">{{ fmtStamp(f.stamp) }}</span>
              <span class="size">{{ fmtBytes(f.size) }}{{ f.encrypted ? ' · locked' : '' }}</span>
              <button type="button" :disabled="working !== null || running" @click="restoreFrom(f)">Restore…</button>
              <div v-if="asking === f.name" class="ask">
                <input v-model="restorePw" type="password" autocomplete="off" placeholder="The backup's password" aria-label="The backup's password" @keyup.enter="restoreFrom(f, restorePw)" />
                <button type="button" class="primary" :disabled="!restorePw || working !== null" @click="restoreFrom(f, restorePw)">Open</button>
              </div>
            </li>
          </ul>
        </div>
      </template>
    </template>
  </section>
</template>

<style scoped>
.auto { display: flex; flex-direction: column; gap: .7rem; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 12px; padding: .9rem 1rem 1rem; }
h2 { margin: 0; font-size: 1.05rem; }
h3 { margin: 0; font-size: .9rem; }
.hint { color: var(--zfy-muted, #5a6472); margin: 0; font-size: .875rem; }
.notice { margin: 0; padding: .5rem .7rem; border: 1px solid var(--zfy-warning, #b7791f); border-radius: 10px; color: var(--zfy-warning-ink, #7a4d00); font-size: .875rem; }
.error, .warn { color: var(--zfy-danger, #c6512f); margin: 0; font-size: .875rem; }
.ok { color: var(--zfy-accent-ink, #0a5a4a); margin: 0; font-size: .875rem; }
.folder { display: flex; align-items: center; justify-content: space-between; gap: .75rem; flex-wrap: wrap; }
.folder > div { display: flex; flex-direction: column; }
.label, dt { color: var(--zfy-muted, #5a6472); font-size: .78rem; }
.facts { margin: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); gap: .5rem 1rem; }
dd { margin: 0; font-size: .9rem; font-variant-numeric: tabular-nums; }
label.inline { display: inline-flex; align-items: flex-start; gap: .45rem; font-size: .9rem; }
.actions, .row { display: flex; align-items: center; gap: .6rem; flex-wrap: wrap; }
.lock { border: 1px solid var(--zfy-line, #d6dde4); border-radius: 10px; padding: .6rem .8rem .8rem; margin: 0; display: flex; flex-direction: column; gap: .5rem; }
.lock legend { padding: 0 .3rem; font-size: .8rem; color: var(--zfy-muted, #5a6472); }
.files ul { list-style: none; margin: .4rem 0 0; padding: 0; display: flex; flex-direction: column; gap: .35rem; }
.files li { display: flex; align-items: center; gap: .6rem; flex-wrap: wrap; font-size: .875rem; }
.files .when { min-width: 11rem; }
.files .size { color: var(--zfy-muted, #5a6472); font-variant-numeric: tabular-nums; }
.ask { display: flex; gap: .4rem; width: 100%; }
</style>
