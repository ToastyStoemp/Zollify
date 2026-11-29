<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { authFetch, changePassword, createShellUi, currentAccount, deviceId, fillSampleCatalogue, getDeviceAccount, leaveOnPurpose, retentionRefusal, setSandbox, shellConfirm, signOut, wipeAccountFromDevice, type RetentionVerdict } from '@zollify/platform';
import { signOutAndReload } from '../boot';
import { Icon } from '@zollify/ui';
import RecordsExport from '../components/RecordsExport.vue';

/**
 * Account & security - ported from ZollTool: two-factor authentication with
 * recovery codes, the login sessions on this account with remote sign-out,
 * and the danger zone (delete my login, or the whole account).
 */

const account = currentAccount;

// ── Test account ────────────────────────────────────────────────────────────
const sandbox = computed(() => account.value?.profile.sandbox === true);
const sandboxBusy = ref(false);
const sandboxError = ref<string | null>(null);
/** A test account starts empty; this gives it a catalogue to try things with. */
const filling = ref(false);
async function fillSamples(): Promise<void> {
  filling.value = true;
  sandboxError.value = null;
  try {
    const n = await fillSampleCatalogue();
    createShellUi('core').toast(`${n} sample products added, with pictures and stock. Adding them again puts them back as they were.`, { kind: 'success' });
  } catch (err) {
    sandboxError.value = err instanceof Error ? err.message : String(err);
  } finally {
    filling.value = false;
  }
}

async function toggleSandbox(): Promise<void> {
  const on = !sandbox.value;
  const ok = await shellConfirm(
    on
      ? 'Everything keeps working, but cards only go to the pretend terminal, emails say TEST, payout files are marked test, and this account can only link with other test accounts. Meant for a throwaway account, not your real one.'
      : 'Real cards, unmarked emails and real payout files again. Only for an account that holds real business.',
    on ? 'Make this a test account?' : 'Make this a real account again?',
    { confirm: on ? 'Make it a test account' : 'Make it real' },
  );
  if (!ok) return;
  sandboxBusy.value = true;
  sandboxError.value = null;
  try {
    await setSandbox(on);
  } catch (err) {
    const body = (err as { body?: { message?: string } } | null)?.body;
    sandboxError.value = body?.message ?? (err instanceof Error ? err.message : String(err));
  } finally {
    sandboxBusy.value = false;
  }
}
const isAdmin = computed(() => account.value?.role === 'owner' || account.value?.role === 'admin');
/**
 * Whether the danger zone deletes the whole store: only its lead admin (its
 * longest-standing admin), or the server owner in their own account, may. Any
 * other admin, and staff, delete their own login there. The server decides.
 */
const deletesStore = computed(() => account.value?.lead === true);
const error = ref<string | null>(null);

// ── Two-factor ──────────────────────────────────────────────────────────────
const twofaEnabled = ref<boolean | null>(null);
const setup = ref<{ secret: string; otpauth: string } | null>(null);
const qr = ref('');
const code = ref('');
const recovery = ref<string[] | null>(null);
const busy = ref(false);

async function loadTwofa(): Promise<void> {
  try {
    twofaEnabled.value = ((await authFetch('/2fa/status')) as { enabled: boolean }).enabled;
  } catch {
    twofaEnabled.value = null;
  }
}
async function startSetup(): Promise<void> {
  busy.value = true;
  error.value = null;
  try {
    setup.value = (await authFetch('/2fa/setup', { method: 'POST' })) as { secret: string; otpauth: string };
    const { toDataURL } = await import('qrcode');
    qr.value = await toDataURL(setup.value.otpauth, { margin: 1, width: 200 });
    code.value = '';
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not start 2FA setup.';
  } finally {
    busy.value = false;
  }
}
async function confirmSetup(): Promise<void> {
  busy.value = true;
  error.value = null;
  try {
    const res = (await authFetch('/2fa/enable', { method: 'POST', body: JSON.stringify({ code: code.value.trim() }) })) as { enabled: boolean; recovery: string[] };
    recovery.value = res.recovery;
    setup.value = null;
    twofaEnabled.value = true;
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'That code was not accepted.';
  } finally {
    busy.value = false;
  }
}
async function disableTwofa(): Promise<void> {
  const c = window.prompt('Enter an authenticator or recovery code to disable 2FA:');
  if (!c) return;
  busy.value = true;
  error.value = null;
  try {
    await authFetch('/2fa/disable', { method: 'POST', body: JSON.stringify({ code: c.trim() }) });
    twofaEnabled.value = false;
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not disable 2FA.';
  } finally {
    busy.value = false;
  }
}

// ── Password ────────────────────────────────────────────────────────────────
const pw = ref({ current: '', next: '', again: '', code: '' });
const pwBusy = ref(false);
const pwError = ref<string | null>(null);
const pwDone = ref<string | null>(null);
const pwMismatch = computed(() => pw.value.again.length > 0 && pw.value.again !== pw.value.next);
async function savePassword(): Promise<void> {
  // One at a time: a second tap while the first is on its way does nothing.
  if (pwBusy.value || pwMismatch.value) return;
  pwBusy.value = true;
  pwError.value = null;
  pwDone.value = null;
  try {
    const ended = await changePassword(pw.value.current, pw.value.next, pw.value.code.trim() || undefined);
    pw.value = { current: '', next: '', again: '', code: '' };
    pwDone.value = `Password changed. ${ended === 0 ? 'No other device was signed in.' : `${ended} other session${ended === 1 ? ' was' : 's were'} signed out.`} This device stays signed in.`;
    await loadSessions();
  } catch (err) {
    pwError.value = err instanceof Error ? err.message : 'Could not change the password.';
  } finally {
    pwBusy.value = false;
  }
}

// ── Sessions ────────────────────────────────────────────────────────────────
interface Session {
  id: string;
  deviceId: string | null;
  deviceName: string | null;
  device: string | null;
  ip: string | null;
  geo: string | null;
  flavor: string | null;
  createdAt: number;
  lastUsedAt: number;
}
const sessions = ref<Session[]>([]);
const geo = ref(false);
const myDevice = ref('');
async function loadSessions(): Promise<void> {
  try {
    const res = (await authFetch('/sessions')) as { geo: boolean; sessions: Session[] };
    sessions.value = res.sessions;
    geo.value = res.geo;
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not load sessions.';
  }
}
const isMine = (s: Session): boolean => !!s.deviceId && s.deviceId === myDevice.value;
const revokingId = ref<string | null>(null);
async function revoke(id: string): Promise<void> {
  revokingId.value = id;
  try {
    await authFetch(`/sessions/${id}`, { method: 'DELETE' });
    await loadSessions();
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not log out that session.';
  } finally {
    revokingId.value = null;
  }
}
const revokingOthers = ref(false);
async function revokeOthers(): Promise<void> {
  if (!(await shellConfirm('Every other device is signed out and must log in again.', 'Log out all other devices?'))) return;
  revokingOthers.value = true;
  try {
    await authFetch('/sessions/revoke-others', { method: 'POST', body: JSON.stringify({ deviceId: myDevice.value }) });
    await loadSessions();
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not log out the other sessions.';
  } finally {
    revokingOthers.value = false;
  }
}
const ago = (ts: number): string => {
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 2) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
};

// ── Danger zone ─────────────────────────────────────────────────────────────
const showDanger = ref(false);
const password = ref('');
const deleteCode = ref('');
const confirmText = ref('');
const deleting = ref(false);
/** What the server says about the account's bookkeeping records; the account cannot go while they need downloading. */
const records = ref<RetentionVerdict | null>(null);
const recordsGuard = ref<InstanceType<typeof RecordsExport> | null>(null);
const recordsNeeded = computed(() => deletesStore.value && !!records.value && !records.value.allowed);
async function confirmDelete(): Promise<void> {
  if (confirmText.value.trim() !== 'DELETE') {
    error.value = 'Type DELETE to confirm.';
    return;
  }
  deleting.value = true;
  error.value = null;
  try {
    await authFetch(deletesStore.value ? '/account/delete' : '/users/me/delete', { method: 'POST', body: JSON.stringify({ password: password.value, code: deleteCode.value.trim() || undefined }) });
    const gone = getDeviceAccount();
    await signOut();
    // The account is gone: its data goes off this device too - unless unsynced sales wait (device-wipe.ts).
    if (gone) await wipeAccountFromDevice(gone.accountId, gone.accountName).catch(() => undefined);
    leaveOnPurpose();
    location.reload();
  } catch (err) {
    // Refused over records not downloaded yet (a sale synced in meanwhile): the notice says what to do.
    if (retentionRefusal(err)) await recordsGuard.value?.ask();
    else error.value = err instanceof Error ? err.message : 'Could not delete.';
  } finally {
    deleting.value = false;
  }
}

/** Everything in memory belongs to the account that just left, so the cleanest teardown is a fresh boot. */
const leave = (): Promise<boolean> => signOutAndReload();

onMounted(async () => {
  myDevice.value = await deviceId();
  await Promise.all([loadTwofa(), loadSessions()]);
});
</script>

<template>
  <section class="security">
    <h2>Account &amp; security</h2>
    <p v-if="error" class="error" role="alert">{{ error }}</p>

    <article class="card">
      <h3>Two-factor authentication</h3>
      <p class="hint">Protect your login with an authenticator app (Google Authenticator, Authy, 1Password…).</p>
      <template v-if="recovery">
        <p class="ok">2FA enabled. Save these recovery codes - each works once if you lose your device; they won't be shown again.</p>
        <div class="codes"><code v-for="c in recovery" :key="c">{{ c }}</code></div>
        <button type="button" @click="recovery = null">Done</button>
      </template>
      <template v-else-if="setup">
        <p class="hint">Scan with your authenticator app, or enter the key by hand:</p>
        <img v-if="qr" :src="qr" alt="2FA QR code" width="200" height="200" class="qr" />
        <code class="secret">{{ setup.secret }}</code>
        <div class="row">
          <input v-model="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="8" placeholder="6-digit code" aria-label="Authenticator code" />
          <button type="button" class="primary" :disabled="busy || code.trim().length < 6" @click="confirmSetup">Verify &amp; enable</button>
          <button type="button" @click="setup = null">Cancel</button>
        </div>
      </template>
      <template v-else-if="twofaEnabled">
        <div class="row"><span class="ok"><Icon name="check" :size="14" /> Enabled</span><button type="button" class="quiet danger" :disabled="busy" @click="disableTwofa">Disable…</button></div>
      </template>
      <button v-else type="button" :disabled="busy || twofaEnabled === null" @click="startSetup">Enable 2FA</button>
    </article>

    <article class="card">
      <h3>Change password</h3>
      <p class="hint">Takes your current password. Every other device signed in as you is signed out; this one stays.</p>
      <form class="pw" @submit.prevent="savePassword">
        <input v-model="pw.current" type="password" autocomplete="current-password" placeholder="Current password" aria-label="Current password" required />
        <input v-model="pw.next" type="password" autocomplete="new-password" minlength="8" placeholder="New password (8 characters or more)" aria-label="New password" required />
        <input v-model="pw.again" type="password" autocomplete="new-password" minlength="8" placeholder="New password, again" aria-label="New password, again" required />
        <input v-if="twofaEnabled" v-model="pw.code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="12" placeholder="Authenticator code" aria-label="Authenticator code" required />
        <p v-if="pwMismatch" class="error">The two new passwords are not the same.</p>
        <p v-if="pwError" class="error" role="alert">{{ pwError }}</p>
        <p v-if="pwDone" class="ok" role="status">{{ pwDone }}</p>
        <button type="submit" class="primary" :disabled="pwBusy || pwMismatch">{{ pwBusy ? 'Changing…' : 'Change password' }}</button>
      </form>
    </article>

    <article class="card">
      <h3>Sign in another device</h3>
      <p class="hint">Sign a phone or tablet in as you without typing your password on it: choose "Sign in with another device" on its sign-in screen, then scan the code it shows.</p>
      <router-link :to="{ name: 'link' }" class="btn"><Icon name="scan" :size="14" /> Scan sign-in code</router-link>
    </article>

    <article class="card">
      <div class="head">
        <h3>Your login sessions</h3>
        <button type="button" class="quiet" @click="loadSessions">Refresh</button>
        <button v-if="sessions.length > 1" type="button" class="quiet danger" :disabled="revokingOthers" @click="revokeOthers">{{ revokingOthers ? 'Logging out…' : 'Log out all others' }}</button>
      </div>
      <p class="hint">Devices currently signed in as you.<template v-if="!geo"> Location is off - showing device and IP.</template></p>
      <button type="button" class="signout" @click="leave">Sign out on this device</button>
      <p v-if="!sessions.length" class="hint">No active sessions.</p>
      <ul v-else class="sessions">
        <li v-for="s in sessions" :key="s.id">
          <span class="main">
            <span>{{ s.deviceName || s.device || 'Session' }}<em v-if="isMine(s)">this device</em><em v-if="s.flavor && s.flavor !== 'web'">{{ s.flavor }}</em></span>
            <small>{{ [s.device, s.ip, s.geo].filter(Boolean).join(' · ') }} · active {{ ago(s.lastUsedAt) }}</small>
          </span>
          <button v-if="!isMine(s)" type="button" class="quiet danger" :disabled="revokingId === s.id" @click="revoke(s.id)">{{ revokingId === s.id ? 'Logging out…' : 'Log out' }}</button>
        </li>
      </ul>
    </article>

    <article v-if="isAdmin" class="card">
      <h3>Test account</h3>
      <p class="hint">
        For trying everything out with a second, throwaway account - a test store and a test artist linked to each other, say. Everything works for real inside it, but cards only go to the pretend terminal, emails say TEST, payout files are marked test, and it only links with other test accounts. An artist who signs up from a test store's invite gets a test account too.
      </p>
      <div class="row">
        <span v-if="sandbox" class="sandbox-on">This is a test account</span>
        <span v-else class="hint">This is a real account</span>
        <button type="button" :disabled="sandboxBusy" @click="toggleSandbox">{{ sandbox ? 'Make it real…' : 'Make it a test account…' }}</button>
      </div>
      <div v-if="sandbox" class="row">
        <span class="hint">Prints in sizes, keychains in 12 variants, stickers, pins, a zine at the reduced VAT rate, a one-off original, a sold-out tote colour and more - each with a picture and stock.</span>
        <button type="button" :disabled="filling" @click="fillSamples">{{ filling ? 'Adding…' : 'Add sample products' }}</button>
      </div>
      <p v-if="sandboxError" class="error">{{ sandboxError }}</p>
    </article>

    <article class="card danger-zone">
      <h3>Danger zone</h3>
      <p class="hint">
        <template v-if="deletesStore">Permanently delete this account and <strong>all</strong> of its data - events, products, sales, images and every user. This cannot be undone.</template>
        <template v-else>Permanently delete your own login. The account's shared data stays for the rest of the team.</template>
      </p>
      <button v-if="!showDanger" type="button" class="danger" @click="showDanger = true">{{ deletesStore ? 'Delete account & all data…' : 'Delete my login…' }}</button>
      <form v-else class="form" @submit.prevent="confirmDelete">
        <!-- The server's copy of the books goes with the account; keeping them is the business's own duty. -->
        <div v-if="deletesStore" class="notice">
          <p><strong>Save your records first.</strong> Deleting removes your sales and bookkeeping records from Zollify for good - we cannot bring them back.</p>
          <p>Most countries have a business keep its sales records for years after the sale (often 7 to 10). That duty stays with you after the account is gone.</p>
          <p>One download holds all of it - sales, invoices you issued, the expense ledger with its receipts. The account can be deleted once you have it.</p>
          <RecordsExport ref="recordsGuard" guard="delete" @verdict="records = $event" />
        </div>
        <p class="hint">Confirm your password and type <code>DELETE</code> to proceed.</p>
        <input v-model="password" type="password" autocomplete="current-password" placeholder="Your password" aria-label="Password" />
        <input v-if="deletesStore && twofaEnabled" v-model="deleteCode" type="text" inputmode="numeric" autocomplete="one-time-code" placeholder="Authenticator code" aria-label="Authenticator code" />
        <input v-model="confirmText" type="text" placeholder="Type DELETE" aria-label="Confirmation" />
        <div class="row">
          <button type="submit" class="danger" :disabled="deleting || !password || recordsNeeded">{{ deleting ? 'Deleting…' : deletesStore ? 'Delete everything' : 'Delete my login' }}</button>
          <button type="button" @click="showDanger = false; password = ''; confirmText = ''">Cancel</button>
        </div>
      </form>
    </article>
  </section>
</template>

<style scoped>
.security { display: flex; flex-direction: column; gap: .8rem; max-width: 40rem; }
h2 { margin: 0; font-size: 1.05rem; }
h3 { margin: 0; font-size: .95rem; }
.card { border: 1px solid var(--zfy-line, #d6dde4); border-radius: 12px; background: var(--zfy-surface, #fff); padding: .8rem 1rem; display: flex; flex-direction: column; gap: .6rem; align-items: flex-start; }
.card.danger-zone { border-color: var(--zfy-danger, #c6512f); }
.sandbox-on { color: var(--zfy-danger, #c6512f); font-weight: 700; }
.head { display: flex; align-items: center; gap: .5rem; width: 100%; }
.head h3 { flex: 1; }
.hint { margin: 0; color: var(--zfy-muted, #5a6472); font-size: .85rem; }
.error { color: var(--zfy-danger, #c6512f); margin: 0; }
.ok { margin: 0; color: var(--zfy-accent-ink, #0a5a4a); display: inline-flex; align-items: center; gap: .3rem; font-weight: 600; }
.codes { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .3rem; width: 100%; max-width: 20rem; }
.codes code, .secret { font-family: ui-monospace, monospace; font-size: .85rem; padding: .3rem .5rem; border-radius: 6px; background: var(--zfy-bg, #f1f4f6); }
.qr { border-radius: 8px; background: #fff; }
.row { display: flex; align-items: center; gap: .5rem; flex-wrap: wrap; }
.sessions { list-style: none; margin: 0; padding: 0; width: 100%; display: flex; flex-direction: column; gap: .3rem; }
.sessions li { display: flex; align-items: center; gap: .5rem; padding: .4rem .6rem; border-radius: 8px; background: var(--zfy-bg, #f1f4f6); font-size: .875rem; }
.main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.main em { font-style: normal; font-weight: 500; font-size: .66rem; margin-left: .35rem; padding: .05rem .35rem; border-radius: 4px; background: var(--zfy-accent-soft, #deeee9); color: var(--zfy-accent-ink, #0a5a4a); vertical-align: middle; }
.main small { color: var(--zfy-muted, #5a6472); font-size: .74rem; }
.form { display: flex; flex-direction: column; gap: .5rem; width: 100%; max-width: 22rem; }
.notice { display: flex; flex-direction: column; gap: .45rem; align-items: flex-start; padding: .7rem .8rem; border-radius: 8px; background: var(--zfy-bg, #f1f4f6); font-size: .85rem; }
.notice p { margin: 0; }
.signout { align-self: flex-start; }
.btn { display: inline-flex; align-items: center; gap: .35rem; min-height: 2.5rem; padding: .45rem .95rem; border-radius: 8px; border: 1px solid var(--zfy-line, #d6dde4); background: var(--zfy-surface, #fff); color: inherit; text-decoration: none; font-weight: 500; font-size: .875rem; }
.btn:hover { background: var(--zfy-surface-2, #e9edf1); }
.pw { display: flex; flex-direction: column; gap: .5rem; max-width: 22rem; align-items: flex-start; }
.pw input { width: 100%; }
</style>
