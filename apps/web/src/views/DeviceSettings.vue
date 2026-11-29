<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { DEVICE_NOTIFICATION_KINDS, type DeviceSummary } from '@zollify/shared';
import {
  authFetch,
  getApiBase,
  isNative,
  checkForUpdate,
  checkShellUpdate,
  currentAppVersion,
  shellUpdaterStatus,
  downloadUpdate,
  installDownloadedUpdate,
  queueShellUpdate,
  shellUpdateQueued,
  reloadShellNow,
  selfUpdates,
  updateDownload,
  type ShellUpdateCheck,
  type UpdateCheck,
  afterSalePrefs,
  currentAccount,
  deviceFlavor,
  loadAfterSalePrefs,
  setAfterSalePrefs,
  deviceId,
  deviceName,
  lastSyncAt,
  lastSyncError,
  notifyKinds,
  pendingCount,
  setNotifyKinds,
  systemNotificationState,
  testNotification,
  sendDiagnosticLog,
  diagnosticLogText,
  copyText,
  saveFile,
  setDeviceName,
  shellConfirm,
  setTheme,
  syncNow,
  syncState,
  theme,
  type Theme,
  localMode,
  localUpdateChecks,
  setLocalUpdateChecks,
  DEFAULT_PUBLIC_HOST,
} from '@zollify/platform';
import { NEEDS_SYNC_ACCOUNT } from '../lib/local-gating';

const account = currentAccount;
const name = ref('');

const THEMES: { value: Theme; label: string; hint: string }[] = [
  { value: 'system', label: 'Match device', hint: 'Follows the OS setting' },
  { value: 'light', label: 'Light', hint: 'For a bright hall' },
  { value: 'dark', label: 'Dark', hint: 'For a dim one, or the evening' },
];
const id = ref('');
const saved = ref(false);
const error = ref<string | null>(null);
const devices = ref<DeviceSummary[]>([]);
const build = typeof __ZOLLIFY_VERSION__ === 'string' ? __ZOLLIFY_VERSION__ : 'dev';

/** On this phone only: may the app ask the public server for updates? Off, it asks nobody anything. */
const updatesOn = ref(localUpdateChecks());
function setUpdatesOn(on: boolean): void {
  setLocalUpdateChecks(on);
  updatesOn.value = on;
}

onMounted(async () => {
  void loadAfterSalePrefs().catch(() => {});
  try {
    id.value = await deviceId();
    name.value = (await deviceName()) ?? '';
    // On this phone only there is no list of the account's devices: this is the only one.
    if (!localMode.value) devices.value = (await authFetch('/devices')) as DeviceSummary[];
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not read this device.';
  }
});

// ── Diagnostics: send this device's log to the server for support ──────────
const sending = ref(false);
const sent = ref(false);
// ── App updates (Android, not Carbon) ───────────────────────────────────────
const canSelfUpdate = ref(false);
const update = ref<UpdateCheck | null>(null);
const checking = ref(false);
const updateError = ref<string | null>(null);
// The package this install actually is, independent of whether it can
// self-update from here (Carbon can't, but "what am I running" is still
// worth answering) - shown unconditionally, not only after a check.
const appVersion = ref<{ versionCode: number; versionName: string; flavor: string } | null>(null);
const shellVersion = ref<string | null>(null);
/** Why content updates do not work here, when they do not - shown so it can be reported. */
const shellReason = ref<string | null>(null);
onMounted(async () => {
  canSelfUpdate.value = await selfUpdates().catch(() => false);
  appVersion.value = await currentAppVersion().catch(() => null);
  const status = await shellUpdaterStatus().catch((err: unknown) => ({ reason: err instanceof Error ? err.message : String(err) }));
  shellVersion.value = 'version' in status ? status.version : null;
  shellReason.value = 'reason' in status ? status.reason : null;
});

// ── Content updates (every flavour, including Carbon) ───────────────────────
const shellCheck = ref<ShellUpdateCheck | null>(null);
// Distinguishes "haven't checked yet" from "checked, and there's genuinely
// nothing to report" (checkShellUpdate() returns null without throwing when
// the plugin isn't in this build, or the server has never published) -
// without this, both looked identical: no status line at all.
const shellChecked = ref(false);
const shellQueuing = ref(false);
const shellQueued = ref(false);
const shellError = ref<string | null>(null);

/** One button drives both checks: the native APK path (withheld on Carbon) and the content path (works everywhere). Either half can fail without blocking the other. */
async function checkUpdate(): Promise<void> {
  checking.value = true;
  updateError.value = null;
  shellError.value = null;
  shellQueued.value = false;
  try {
    update.value = await checkForUpdate();
    if (update.value?.available) await downloadUpdate(update.value);
  } catch (err) {
    updateError.value = err instanceof Error ? err.message : 'Could not check for updates.';
  }
  try {
    shellCheck.value = await checkShellUpdate();
    shellChecked.value = true;
    if (shellCheck.value?.available) {
      // Already downloaded and waiting for a restart: say so, don't fetch it again.
      if (!(await shellUpdateQueued(shellCheck.value.latestVersion))) {
        shellQueuing.value = true;
        await queueShellUpdate(shellCheck.value);
      }
      shellQueued.value = true;
    }
  } catch (err) {
    shellError.value = err instanceof Error ? err.message : 'Could not check for content updates.';
  } finally {
    checking.value = false;
    shellQueuing.value = false;
  }
}
async function reloadNow(): Promise<void> {
  shellError.value = null;
  try {
    await reloadShellNow();
  } catch (err) {
    shellQueued.value = false;
    shellError.value = err instanceof Error ? err.message : 'Could not reload.';
  }
}
const progressPct = (): number => (updateDownload.totalBytes > 0 ? Math.round((updateDownload.bytesWritten / updateDownload.totalBytes) * 100) : 0);

/** The log as it stands, to paste into a message or keep as a file. */
const logNote = ref<string | null>(null);
function logFileName(): string {
  const who = (name.value || 'device').replace(/[^A-Za-z0-9_-]+/g, '-').toLowerCase();
  return `zollify-log-${who}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.txt`;
}
async function copyLog(): Promise<void> {
  logNote.value = (await copyText(diagnosticLogText() || '(no diagnostic entries recorded)')) ? 'Log copied.' : 'Could not copy - download it instead.';
  setTimeout(() => (logNote.value = null), 4000);
}
async function downloadLog(): Promise<void> {
  try {
    await saveFile(logFileName(), diagnosticLogText() || '(no diagnostic entries recorded)', 'text/plain');
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not save the log.';
  }
}

async function sendLog(): Promise<void> {
  sending.value = true;
  error.value = null;
  try {
    await sendDiagnosticLog('manual');
    sent.value = true;
    setTimeout(() => (sent.value = false), 4000);
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not send the log.';
  } finally {
    sending.value = false;
  }
}

async function save(): Promise<void> {
  error.value = null;
  try {
    await setDeviceName(name.value);
    saved.value = true;
    setTimeout(() => (saved.value = false), 2500);
    // Pushed straight away so the name reaches other devices, which use it to
    // pick a register to target for a remote payment.
    void syncNow();
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not save that name.';
  }
}

function when(ts: number): string {
  return ts ? new Date(ts).toLocaleString() : 'never';
}

// ── Devices on the account ──────────────────────────────────────────────────
const isAdmin = (): boolean => account.value?.role === 'owner' || account.value?.role === 'admin';
/** Admins may remove any device; a member only one they signed in themselves. Never the one in hand. */
const canRemove = (d: DeviceSummary): boolean => d.id !== id.value && (isAdmin() || d.userId === account.value?.userId);
const describe = (d: DeviceSummary): string => [d.device ?? (d.flavor && d.flavor !== 'web' ? `${d.flavor} app` : 'web'), d.userEmail].filter(Boolean).join(' · ');
const removing = ref<string | null>(null);
async function removeDevice(d: DeviceSummary): Promise<void> {
  const label = d.name || d.device || 'this device';
  const live = d.sessions ? ` It is signed out at once${d.sessions > 1 ? ` (${d.sessions} sessions)` : ''}.` : '';
  if (!(await shellConfirm(`${label} is removed from the account.${live} Signing in again from it adds it back.`, 'Remove device?'))) return;
  removing.value = d.id;
  error.value = null;
  try {
    await authFetch(`/devices/${encodeURIComponent(d.id)}`, { method: 'DELETE' });
    devices.value = (await authFetch('/devices')) as DeviceSummary[];
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not remove the device.';
  } finally {
    removing.value = null;
  }
}
import SharedTillSettings from './SharedTillSettings.vue';
import DisplayVideosSettings from '../components/DisplayVideosSettings.vue';

// ── Notifications on this device ────────────────────────────────────────────
const notifyError = ref<string | null>(null);
const systemState = ref(systemNotificationState());
async function toggleKind(kind: string, on: boolean): Promise<void> {
  notifyError.value = null;
  const kinds = on ? [...new Set([...notifyKinds.value, kind])] : notifyKinds.value.filter((k) => k !== kind);
  try {
    await setNotifyKinds(kinds);
  } catch (err) {
    notifyError.value = err instanceof Error ? err.message : 'Could not save that.';
  } finally {
    systemState.value = systemNotificationState();
  }
}
/** Seconds until the test notification shows; 0 while none is on its way. */
const testIn = ref(0);
const TEST_DELAY_S = 10;
/** How the last test went out: as a push through Firebase, or shown by the app itself. */
const testVia = ref<'push' | 'app' | null>(null);
async function sendTest(): Promise<void> {
  testIn.value = TEST_DELAY_S;
  testVia.value = null;
  const tick = setInterval(() => (testIn.value = Math.max(0, testIn.value - 1)), 1000);
  try {
    testVia.value = await testNotification(TEST_DELAY_S * 1000);
  } finally {
    clearInterval(tick);
    testIn.value = 0;
    systemState.value = systemNotificationState();
  }
}
</script>

<template>
  <section class="device">
    <h2>This device</h2>

    <p v-if="error" class="error" role="alert">{{ error }}</p>

    <form class="form" @submit.prevent="save">
      <label>
        <span>Device name</span>
        <input v-model="name" type="text" placeholder="Front counter iPad" />
      </label>
      <p class="hint">
        Shown on your other devices - it's how you pick which register to send a remote payment to.
      </p>
      <button type="submit">Save</button>
      <p v-if="saved" class="ok" role="status">Saved.</p>
    </form>

    <template v-if="!localMode">
    <h3>Customer display</h3>
    <p class="hint">Turn this device into a second screen that mirrors another register's cart live - a tablet facing the customer. Sales still happen on the register.</p>
    <router-link :to="{ name: 'display' }" class="btn">Open customer display</router-link>
    <h3>Videos on the customer display</h3>
    <DisplayVideosSettings />
    </template>

    <h3>After a sale</h3>
    <p class="hint">What this screen shows once a payment goes through - on a register and on a customer display alike. Set on each device on its own, so the till and the screen facing the customer can differ.</p>
    <div class="toggles">
      <label>
        <input type="checkbox" :checked="afterSalePrefs.thankYou" @change="setAfterSalePrefs({ thankYou: ($event.target as HTMLInputElement).checked })" />
        <span class="body"><span class="label">Thank-you screen</span><span class="sub">"Thank you!" and the amount paid.</span></span>
      </label>
      <label>
        <input type="checkbox" :checked="afterSalePrefs.receiptQr && !localMode" :disabled="localMode" @change="setAfterSalePrefs({ receiptQr: ($event.target as HTMLInputElement).checked })" />
        <span class="body"><span class="label">Receipt QR code</span><span class="sub">{{ localMode ? `${NEEDS_SYNC_ACCOUNT}: an online receipt lives on a server.` : 'The customer scans it for their receipt online. Shows the receipt only - never other sales or your stock.' }}</span></span>
      </label>
    </div>

    <template v-if="!localMode">
    <h3>Notifications on this device</h3>
    <p class="hint">What this screen pops up as it happens - the same categories a webhook can post. Sales and summaries land in the bell as quiet notes, so other devices are not interrupted. Reminders go out once the account's first device asks for them.</p>
    <p v-if="notifyError" class="error" role="alert">{{ notifyError }}</p>
    <p v-else-if="notifyKinds.length && systemState === 'denied'" class="warn">The browser blocks system notifications for this site - you still get them inside the app.</p>
    <div class="toggles">
      <label v-for="k in DEVICE_NOTIFICATION_KINDS" :key="k.id">
        <input type="checkbox" :checked="notifyKinds.includes(k.id)" @change="toggleKind(k.id, ($event.target as HTMLInputElement).checked)" />
        <span class="body"><span class="label">{{ k.label }}</span><span class="sub">{{ k.hint }}</span></span>
      </label>
    </div>
    <div class="row">
      <button type="button" :disabled="testIn > 0" @click="sendTest">{{ testIn ? `Test notification in ${testIn} s…` : 'Send a test notification' }}</button>
    </div>
    <p class="hint">Shows in {{ TEST_DELAY_S }} seconds, on this device only: time to lock the screen or switch apps, to see that it still arrives.</p>
    <p v-if="testVia" class="hint" role="status">{{ testVia === 'push' ? 'Sent as a push through Firebase: it arrives with the app in the background or closed.' : 'Shown by the app itself: push is not set up for this device, so in the background it waits until you open the app.' }}</p>

    <SharedTillSettings />
    </template>

    <h3>Appearance</h3>
    <div class="themes" role="radiogroup" aria-label="Theme">
      <label v-for="opt in THEMES" :key="opt.value" :class="{ active: theme === opt.value }">
        <input type="radio" name="theme" :value="opt.value" :checked="theme === opt.value" @change="setTheme(opt.value)" />
        <span class="body">
          <span class="label">{{ opt.label }}</span>
          <span class="sub">{{ opt.hint }}</span>
        </span>
      </label>
    </div>

    <template v-if="!localMode">
    <h3>Sync</h3>
    <dl class="facts">
      <dt>Status</dt>
      <dd>{{ syncState }}</dd>

      <dt>Last sync</dt>
      <dd>{{ when(lastSyncAt) }}</dd>

      <dt>Queued changes</dt>
      <!-- Non-zero here is normal offline; it only matters if it never drains. -->
      <dd>{{ pendingCount }}</dd>

      <dt v-if="lastSyncError">Last error</dt>
      <dd v-if="lastSyncError" class="error">{{ lastSyncError }}</dd>
    </dl>

    <button type="button" :disabled="syncState === 'syncing'" @click="syncNow()">
      {{ syncState === 'syncing' ? 'Syncing…' : 'Sync now' }}
    </button>
    </template>

    <h3>Identity</h3>
    <dl class="facts">
      <dt>Account</dt>
      <dd>{{ account?.accountName }}</dd>

      <dt>Signed in as</dt>
      <dd>{{ localMode ? 'On this phone only' : account?.email }} · {{ account?.role }}</dd>

      <dt>Platform</dt>
      <dd>{{ deviceFlavor() }}</dd>

      <dt>Device id</dt>
      <dd class="mono">{{ id }}</dd>

      <dt>Build</dt>
      <dd class="mono">{{ build }}</dd>
    </dl>

    <template v-if="!localMode">
    <h3>Devices on this account</h3>
    <p class="hint">Every register and display that has signed in. Names are set on each device. One that reinstalled the app or cleared its browser data comes back as a new entry - remove the old one, which also signs it out.</p>
    <ul class="devices">
      <li v-for="d in devices" :key="d.id" :class="{ me: d.id === id }">
        <span class="main">
          <span>{{ d.name || 'Unnamed device' }}<em v-if="d.id === id">this device</em><em v-if="!d.sessions" class="off">signed out</em></span>
          <small>{{ describe(d) }}</small>
          <small>seen {{ when(d.lastSeenAt) }}</small>
        </span>
        <button v-if="canRemove(d)" type="button" class="quiet danger" :disabled="removing === d.id" @click="removeDevice(d)">{{ removing === d.id ? 'Removing…' : 'Remove' }}</button>
      </li>
    </ul>

    </template>

    <template v-if="localMode">
      <h3>Updates from {{ DEFAULT_PUBLIC_HOST.replace('https://', '') }}</h3>
      <label class="inline-check">
        <input type="checkbox" :checked="updatesOn" @change="setUpdatesOn(($event.target as HTMLInputElement).checked)" />
        <span>Check for app updates</span>
      </label>
      <p class="hint">
        {{ updatesOn ? `The app asks ${DEFAULT_PUBLIC_HOST.replace('https://', '')} which version is the newest - a plain question with nothing about you or your shop in it - and downloads an update only from there.` : 'Off: the app contacts nobody at all, not even for updates. Turn it on now and then so the app does not fall behind.' }}
        <template v-if="!isNative()"> Updates are for the Android app; a browser loads its own.</template>
      </p>
    </template>

    <template v-if="!canSelfUpdate && !isNative() && !localMode">
      <h3>Android app</h3>
      <p class="hint">Install once from here; the app then updates itself from this server. Carbon terminals get their build through myPOS instead.</p>
      <div class="row">
        <a class="btn" :href="`${getApiBase()}/updates/download/full`" download>Full (phones, tablets)</a>
        <a class="btn" :href="`${getApiBase()}/updates/download/compat`" download>Compat (Android 7)</a>
      </div>
    </template>

    <template v-if="isNative()">
      <h3>App updates</h3>
      <dl class="facts">
        <dt>Package</dt>
        <dd class="mono">{{ appVersion ? `${appVersion.flavor} · v${appVersion.versionName} (${appVersion.versionCode})` : '…' }}</dd>
        <dt>Content build</dt>
        <dd class="mono">{{ shellVersion ?? build }}<span v-if="!shellVersion" class="warn"> (content updates unavailable on this install)</span></dd>
        <template v-if="shellReason">
          <dt>Why</dt>
          <dd class="warn">{{ shellReason }}</dd>
        </template>
      </dl>
      <p class="hint">
        "Check for updates" covers both halves: the app itself (not on Carbon terminals - they take their APK through myPOS instead) and the content it runs, which updates on every flavour without a new install.
      </p>

      <p v-if="updateError" class="error" role="alert">{{ updateError }}</p>
      <p v-else-if="canSelfUpdate && update && !update.available" class="ok" role="status">App up to date ({{ update.currentVersionName }}).</p>
      <p v-else-if="canSelfUpdate && update?.available && updateDownload.active" class="hint">Downloading app {{ update.versionName }}… {{ progressPct() }}%</p>
      <p v-else-if="canSelfUpdate && update?.available && updateDownload.error" class="error" role="alert">App download failed: {{ updateDownload.error }}</p>

      <p v-if="shellError" class="error" role="alert">{{ shellError }}</p>
      <p v-else-if="shellQueuing" class="hint">Downloading content update…</p>
      <p v-else-if="shellQueued" class="ok" role="status">Content {{ shellCheck?.latestVersion }} downloaded - ready next time the app opens.</p>
      <p v-else-if="shellCheck && !shellCheck.available" class="ok" role="status">Content up to date ({{ shellCheck.currentVersion }}).</p>
      <p v-else-if="shellChecked && !shellCheck" class="warn" role="status">Content updates aren't available here - either this install predates them (reinstall the app) or the server has nothing published (check Server admin).</p>

      <div class="row">
        <button type="button" :disabled="checking || updateDownload.active || (localMode && !updatesOn)" @click="checkUpdate">{{ checking ? 'Checking…' : 'Check for updates' }}</button>
        <button v-if="shellQueued" type="button" class="primary" @click="reloadNow">Reload now</button>
        <button v-if="canSelfUpdate && updateDownload.ready" type="button" class="primary" @click="installDownloadedUpdate">Install {{ updateDownload.versionName }}</button>
      </div>
    </template>

    <h3>Diagnostics</h3>
    <p class="hint">This device's recent warnings, errors, sync problems and payment breadcrumbs. {{ localMode ? 'Copy or download it to pass it on yourself' : 'Send it to the server so support can look at it, or copy or download it yourself' }}. No sale amounts or card data are included.</p>
    <div class="log-actions">
      <button v-if="!localMode" type="button" :disabled="sending" @click="sendLog">{{ sending ? 'Sending…' : sent ? 'Log sent' : 'Send diagnostic log' }}</button>
      <button type="button" @click="copyLog">Copy log</button>
      <button type="button" @click="downloadLog">Download log</button>
    </div>
    <p v-if="logNote" class="ok" role="status">{{ logNote }}</p>
  </section>
</template>

<style scoped>
.device { display: flex; flex-direction: column; gap: .75rem; max-width: 36rem; align-items: flex-start; }
h2 { margin: 0; font-size: 1.05rem; }
h3 { margin: .75rem 0 0; font-size: .95rem; }
.inline-check { display: flex; align-items: center; gap: .4rem; }
.devices { list-style: none; margin: 0; padding: 0; width: 100%; display: flex; flex-direction: column; gap: .3rem; }
.devices li { display: flex; align-items: center; gap: .5rem; padding: .4rem .6rem; border-radius: 8px; background: var(--zfy-bg, #f1f4f6); font-size: .875rem; }
.devices .main { display: flex; flex-direction: column; flex: 1; min-width: 0; }
.devices .off { background: var(--zfy-surface-2, #e9edf1); color: var(--zfy-muted, #5a6472); }
.devices .quiet { min-height: 2rem; padding: .3rem .7rem; font-size: .8rem; border-radius: 6px; border: 1px solid var(--zfy-line, #d6dde4); background: transparent; color: inherit; }
.devices .quiet.danger { color: var(--zfy-danger, #c6512f); border-color: color-mix(in srgb, var(--zfy-danger, #c6512f) 40%, transparent); }
.devices em { font-style: normal; font-weight: 500; font-size: .66rem; margin-left: .35rem; padding: .05rem .35rem; border-radius: 4px; background: var(--zfy-accent-soft, #deeee9); color: var(--zfy-accent-ink, #0a5a4a); vertical-align: middle; }
.devices small { color: var(--zfy-muted, #5a6472); font-size: .74rem; }
.hint { color: var(--zfy-muted, #5a6472); margin: 0; font-size: .8rem; }
.error { color: var(--zfy-danger, #c6512f); margin: 0; }
.warn { color: var(--zfy-warning-ink, #8a5a1e); margin: 0; }
.ok { color: var(--zfy-accent-ink, #0a5a4a); margin: 0; font-size: .875rem; }
.form { display: flex; flex-direction: column; gap: .5rem; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 12px; padding: 1rem; background: var(--zfy-surface, #fff); align-items: flex-start; width: 100%; }
.form label { display: flex; flex-direction: column; gap: .25rem; font-size: .875rem; width: 100%; }
.facts { display: grid; grid-template-columns: 10rem 1fr; gap: .3rem 1rem; margin: 0; font-size: .875rem; width: 100%; }
.facts dt { color: var(--zfy-muted, #5a6472); }
.facts dd { margin: 0; }
.mono { font-family: ui-monospace, monospace; font-size: .78rem; word-break: break-all; }
.themes { display: grid; grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr)); gap: .5rem; width: 100%; }
.themes label { display: flex; align-items: center; gap: .6rem; padding: .6rem .75rem; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 10px; background: var(--zfy-surface, #fff); cursor: pointer; }
.themes label.active { border-color: var(--zfy-accent, #0e7c66); background: var(--zfy-accent-soft, #deeee9); }
.themes .body { display: flex; flex-direction: column; }
.themes .label { font-size: .875rem; font-weight: 600; }
.themes .sub { font-size: .75rem; color: var(--zfy-muted, #5a6472); }
.toggles { display: flex; flex-direction: column; gap: .5rem; width: 100%; }
.log-actions { display: flex; flex-wrap: wrap; gap: .5rem; }
.toggles label { display: flex; align-items: flex-start; gap: .6rem; padding: .6rem .75rem; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 10px; background: var(--zfy-surface, #fff); cursor: pointer; }
.toggles input { margin-top: .2rem; }
.toggles .body { display: flex; flex-direction: column; }
.toggles .label { font-size: .875rem; font-weight: 600; }
.toggles .sub { font-size: .75rem; color: var(--zfy-muted, #5a6472); }
.row { display: flex; gap: .5rem; flex-wrap: wrap; }
.btn { display: inline-flex; align-items: center; min-height: 2.5rem; padding: .45rem .95rem; border-radius: 8px; border: 1px solid var(--zfy-line, #d6dde4); background: var(--zfy-surface, #fff); color: inherit; text-decoration: none; font-weight: 500; font-size: .875rem; }
.btn:hover { background: var(--zfy-surface-2, #e9edf1); }
</style>
