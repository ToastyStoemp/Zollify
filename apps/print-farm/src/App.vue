<script setup lang="ts">
import { onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import QrCode from '@zollify/ui/QrCode.vue';
import type { Theme } from '../electron/shared';
import { api, busy, error, farmBusy, guard, loadMaterials, notice, preview, rows, save, session, settings, states } from './state';
import PreviewDialog from './PreviewDialog.vue';
import LibraryView from './LibraryView.vue';
import PlatesView from './PlatesView.vue';
import PrintersView from './PrintersView.vue';
import SetupView from './SetupView.vue';
import HistoryView from './HistoryView.vue';

const view = ref<'plates' | 'library' | 'printers' | 'history' | 'setup'>('plates');
const login = reactive({ server: '', email: '', password: '', code: '', needs2fa: false });
const syncedAt = ref<Date | null>(null);
/** How often the stock and the shared settings are read again. */
const RESYNC_MS = 30_000;
let resync: ReturnType<typeof setInterval> | undefined;
let stopUpdates: (() => void) | undefined;

onMounted(async () => {
  settings.value = await api.settings.get();
  login.server = settings.value.server || 'https://';
  stopUpdates = api.farm.onUpdate((u) => {
    settings.value = u.settings;
    for (const k of Object.keys(states)) if (!(k in u.states)) delete states[k];
    Object.assign(states, u.states);
    farmBusy.value = u.busy;
  });
  session.value = await api.zollify.resume();
  if (session.value) await loadAll();
  resync = setInterval(() => void refresh(), RESYNC_MS);
  window.addEventListener('focus', onFocus);
});
onBeforeUnmount(() => {
  clearInterval(resync);
  stopUpdates?.();
  window.removeEventListener('focus', onFocus);
});

const onFocus = (): void => void refresh();

async function loadAll(): Promise<void> {
  await refresh();
  void api.farm.tick();
}
/** The catalogue and stock, and the settings every desk shares. */
async function refresh(): Promise<void> {
  if (!session.value) return;
  await guard('Loading catalogue', async () => {
    rows.value = await api.zollify.catalog();
    syncedAt.value = new Date();
  });
  // The module may be off for the account: Print Farm works on without it.
  settings.value = await api.farm.sync().catch(() => settings.value);
  await loadMaterials();
}

async function signIn(): Promise<void> {
  busy.value = 'Signing in';
  error.value = '';
  try {
    session.value = await api.zollify.login({ server: login.server.trim(), email: login.email.trim(), password: login.password, code: login.code.trim() || undefined });
    login.password = '';
    login.code = '';
    login.needs2fa = false;
    settings.value = await api.settings.get();
    await loadAll();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    login.needs2fa = msg.includes('2FA:');
    error.value = msg.replace(/^.*2FA:/, '').replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  } finally {
    busy.value = '';
  }
}

// ── Sign in by QR: a signed-in phone scans and approves; this app polls for the session ──
const QR_POLL_MS = 2000;
const qr = reactive({ mode: false, value: '', state: 'waiting' as 'waiting' | 'denied' | 'expired' });
let link: { id: string; pollSecret: string } | null = null;
let pollTimer: ReturnType<typeof setTimeout> | undefined;
function stopQr(): void {
  clearTimeout(pollTimer);
  pollTimer = undefined;
  link = null;
}
function serverOk(s: string): boolean {
  try {
    const u = new URL(s.trim());
    return (u.protocol === 'https:' || u.protocol === 'http:') && !!u.hostname;
  } catch {
    return false;
  }
}
async function startQr(): Promise<void> {
  stopQr();
  error.value = '';
  if (!serverOk(login.server)) {
    error.value = 'Enter your Zollify server address first, e.g. https://zollify.example.com';
    return;
  }
  qr.mode = true;
  qr.state = 'waiting';
  qr.value = '';
  try {
    const started = await api.zollify.linkStart(login.server.trim());
    link = { id: started.id, pollSecret: started.pollSecret };
    qr.value = started.qr;
    pollTimer = setTimeout(pollQr, QR_POLL_MS);
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err);
    qr.mode = false;
  }
}
async function pollQr(): Promise<void> {
  const current = link;
  if (!current) return;
  let r: Awaited<ReturnType<typeof api.zollify.linkPoll>>;
  try {
    r = await api.zollify.linkPoll(current.id, current.pollSecret);
  } catch {
    if (link === current) pollTimer = setTimeout(pollQr, QR_POLL_MS);
    return;
  }
  if (link !== current) return;
  if (r.status === 'approved' && r.session) {
    stopQr();
    qr.mode = false;
    session.value = r.session;
    settings.value = await api.settings.get();
    await loadAll();
    return;
  }
  if (r.status === 'pending') {
    if (r.qr) qr.value = r.qr;
    pollTimer = setTimeout(pollQr, QR_POLL_MS);
    return;
  }
  stopQr();
  qr.state = r.status === 'denied' ? 'denied' : 'expired';
}
function closeQr(): void {
  stopQr();
  qr.mode = false;
}
onBeforeUnmount(stopQr);

async function signOut(): Promise<void> {
  await api.zollify.logout();
  session.value = null;
  rows.value = [];
}
const setTheme = (theme: Theme): Promise<void> => save({ theme });
</script>

<template>
  <label class="theme">
    <span class="muted">Theme</span>
    <select :value="settings?.theme ?? 'system'" @change="setTheme(($event.target as HTMLSelectElement).value as Theme)">
      <option value="system">Device</option>
      <option value="light">Light</option>
      <option value="dark">Dark</option>
    </select>
  </label>
  <main v-if="!session" class="login">
    <h1>Zollify Print Farm</h1>
    <section v-if="qr.mode" class="qr-panel" aria-live="polite">
      <template v-if="qr.state === 'waiting'">
        <p class="muted">On a phone or tablet that is already signed in, open <strong>Settings → Account &amp; security → Sign in another device</strong> and scan this code. A phone's camera app works too.</p>
        <QrCode v-if="qr.value" :value="qr.value" :size="220" label="Sign-in QR code" class="qr" />
        <span v-else class="qr qr-wait" aria-hidden="true"></span>
        <p class="muted">{{ busy || 'The code changes every few seconds. Waiting for approval…' }}</p>
      </template>
      <template v-else>
        <p class="error" role="alert">{{ qr.state === 'denied' ? 'The other device declined this sign-in.' : 'This code has expired.' }}</p>
        <button type="button" class="primary" @click="startQr">Show a new code</button>
      </template>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button type="button" class="quiet" @click="closeQr">Sign in with a password instead</button>
    </section>
    <form v-else @submit.prevent="signIn">
      <p class="muted">Sign in with your Zollify account. Models, profiles and printer passwords stay on this computer.</p>
      <label><span>Zollify server</span><input v-model="login.server" type="url" required placeholder="https://zollify.example.com" /></label>
      <label><span>Email</span><input v-model="login.email" type="email" required autocomplete="username" /></label>
      <label><span>Password</span><input v-model="login.password" type="password" required autocomplete="current-password" /></label>
      <label v-if="login.needs2fa"><span>Authenticator code</span><input v-model="login.code" inputmode="numeric" autocomplete="one-time-code" /></label>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button type="submit" class="primary" :disabled="!!busy">{{ busy || 'Sign in' }}</button>
      <button type="button" class="quiet" :disabled="!!busy" @click="startQr">Sign in from another device with a QR code</button>
    </form>
  </main>

  <main v-else class="farm">
    <header>
      <div>
        <strong>{{ session.email }}</strong>
        <button type="button" class="quiet" @click="signOut">Sign out</button>
        <button type="button" class="quiet" :disabled="!!busy" @click="refresh">Reload catalogue</button>
        <span v-if="syncedAt" class="muted synced" :title="`Stock is read from Zollify every ${RESYNC_MS / 1000} s and when this window comes to the front`">Stock synced {{ syncedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) }}</span>
      </div>
      <span v-if="busy || farmBusy" class="muted" role="status">{{ busy || farmBusy }}…</span>
    </header>

    <div class="toasts">
      <p v-if="error" class="toast error" role="alert">{{ error }} <button type="button" class="quiet" aria-label="Dismiss" @click="error = ''">×</button></p>
      <p v-if="notice" class="toast" role="status">{{ notice }} <button type="button" class="quiet" aria-label="Dismiss" @click="notice = ''">×</button></p>
    </div>

    <nav class="views" aria-label="View">
      <button type="button" class="chip" :aria-pressed="view === 'plates'" @click="view = 'plates'">Plates</button>
      <button type="button" class="chip" :aria-pressed="view === 'library'" @click="view = 'library'">Library</button>
      <button type="button" class="chip" :aria-pressed="view === 'printers'" @click="view = 'printers'">Printers</button>
      <button type="button" class="chip" :aria-pressed="view === 'history'" @click="view = 'history'">History</button>
      <button type="button" class="chip" :aria-pressed="view === 'setup'" @click="view = 'setup'">Setup</button>
    </nav>

    <PlatesView v-if="view === 'plates'" @go="view = $event" />
    <LibraryView v-else-if="view === 'library'" />
    <PrintersView v-else-if="view === 'printers'" />
    <HistoryView v-else-if="view === 'history'" />
    <SetupView v-else />
    <PreviewDialog v-if="preview" :key="`${preview.kind}:${preview.id}`" :kind="preview.kind" :id="preview.id" @close="preview = null" />
  </main>
</template>

<style scoped>
.theme { position: fixed; right: 1rem; bottom: 1rem; flex-direction: row; align-items: center; gap: .4rem; z-index: 1; }
.login { max-width: 24rem; margin: 10vh auto; padding: 1.5rem; background: var(--zfy-surface); border-radius: 12px; }
.login form { display: flex; flex-direction: column; gap: .8rem; }
.login h1 { margin: 0 0 .25rem; font-size: 1.3rem; }
.login .muted { margin: 0; }
.qr-panel { display: flex; flex-direction: column; align-items: center; gap: .8rem; text-align: center; }
.qr-wait { display: block; width: 220px; height: 220px; border-radius: 12px; background: #fff; opacity: .5; }
.farm { padding: 1rem 1rem 4rem; display: flex; flex-direction: column; gap: .8rem; }
header { display: flex; justify-content: space-between; align-items: center; gap: 1rem; flex-wrap: wrap; }
.synced { font-size: .8rem; }
.views { display: flex; gap: .4rem; }
.toasts { position: fixed; left: 1rem; bottom: 1rem; z-index: 20; display: flex; flex-direction: column; gap: .5rem; max-width: min(36rem, calc(100vw - 12rem)); pointer-events: none; }
.toast { pointer-events: auto; margin: 0; padding: .6rem .75rem; border-radius: 10px; background: var(--zfy-surface); border: 1px solid var(--zfy-line); box-shadow: 0 8px 24px rgb(0 0 0 / 18%); white-space: pre-line; }
.toast.error { border-color: var(--zfy-danger); }
.toast button { padding: 0 .4rem; }
</style>
