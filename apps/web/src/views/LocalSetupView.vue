<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from 'vue';
import { useRouter } from 'vue-router';
import { isNative, leaveOnPurpose, loadAutoBackup, localMode, startLocalAccount } from '@zollify/platform';
import { SYNC_ACCOUNT_ADDS } from '../lib/local-gating';
import { setLocalSetupPending } from '../lib/local-setup-state';
import { enableAppLock, pinProblem, systemLockAvailable } from '../lib/app-lock';

/**
 * "Use on this phone only": a shop with no account and no server.
 *
 * First, signed out: what works and what does not, said plainly - and that a
 * lost phone cannot be erased from anywhere else. Then the shop is created
 * and the app restarts in local mode (local-mode.ts); after the restart the
 * two things that protect a phone-only shop are asked for, each on by
 * default and each skippable: the app lock, and the automatic backup folder
 * with a password. The business details follow in the usual first-run setup.
 */
const router = useRouter();
const error = ref<string | null>(null);
const busy = ref(false);
const native = isNative();

const WORKS = [
  'The till: cash, card terminals on this phone (myPOS Glass, Go2 and Carbon, the SumUp app), receipts on a printer',
  'Products, photos, stock and discounts',
  'Events and stores, the cash-up and the sales history',
  'Label printer, customs paperwork, costs, the convention checklist, storage locations, print stories and the SME scheme',
  'Automatic backups to a folder you choose, and backup files by hand',
];

// ── Before the restart: create the shop ─────────────────────────────────────
const shopName = ref('');
const understood = ref(false);
function start(): void {
  error.value = null;
  if (!understood.value) {
    error.value = 'Tick the box to say you read what a phone-only shop cannot do.';
    return;
  }
  try {
    startLocalAccount(shopName.value);
    setLocalSetupPending(true);
    // A clean start in the new mode: nothing of the signed-out page carries over.
    leaveOnPurpose();
    window.location.hash = '#/local-setup';
    window.location.reload();
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'The shop could not be created on this phone.';
  }
}

// ── After the restart: app lock, then backups ───────────────────────────────
const stage = ref<'lock' | 'backup'>('lock');
const systemOk = ref(false);
onMounted(async () => {
  if (localMode.value) systemOk.value = await systemLockAvailable();
});
const pin = ref('');
const pin2 = ref('');
const pinIssue = computed(() => (pin.value ? (pinProblem(pin.value) ?? (pin2.value && pin.value !== pin2.value ? 'The two PINs are not the same.' : null)) : null));

async function lockWith(method: 'pin' | 'system'): Promise<void> {
  error.value = null;
  if (method === 'pin' && (pinIssue.value || !pin.value || pin.value !== pin2.value)) {
    error.value = pinIssue.value ?? 'Type the PIN twice.';
    return;
  }
  busy.value = true;
  try {
    await enableAppLock(method, method === 'pin' ? pin.value : undefined);
    pin.value = '';
    pin2.value = '';
    stage.value = 'backup';
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'The app lock could not be set.';
  } finally {
    busy.value = false;
  }
}
function skipLock(): void {
  error.value = null;
  stage.value = 'backup';
}

type Runner = Awaited<ReturnType<typeof loadAutoBackup>>;
const runner = shallowRef<Runner | null>(null);
const folderOk = ref(false);
onMounted(async () => {
  if (!localMode.value) return;
  try {
    runner.value = await loadAutoBackup();
    folderOk.value = runner.value.folderSupported();
  } catch {
    folderOk.value = false;
  }
});
/** On by default for a phone-only shop: a backup file anyone can open is the shop, for whoever finds it. */
const withPassword = ref(true);
const pw1 = ref('');
const pw2 = ref('');
const pwIssue = computed(() => {
  if (!withPassword.value || !pw1.value) return null;
  if (pw1.value.length < 10) return 'At least 10 characters - a few words are easier to remember than a jumble.';
  if (pw2.value && pw1.value !== pw2.value) return 'The two passwords are not the same.';
  return null;
});
const backupNote = ref<string | null>(null);

async function chooseFolder(): Promise<void> {
  const r = runner.value;
  if (!r) return;
  error.value = null;
  if (withPassword.value && (pwIssue.value || !pw1.value || pw1.value !== pw2.value)) {
    error.value = pwIssue.value ?? 'Type the password twice, or untick "Lock the backup files with a password".';
    return;
  }
  busy.value = true;
  try {
    // The password first, so the very first backup in the folder is already locked.
    if (withPassword.value) await r.setBackupPassword(pw1.value);
    const picked = await r.chooseFolder();
    if (!picked.picked) {
      backupNote.value = 'No folder chosen - pick one, or skip for now.';
      return;
    }
    pw1.value = '';
    pw2.value = '';
    // Asked like a start of the app, not like "Back up now": a new shop has nothing in it to back up yet, and
    // the first backup comes once it has changed (auto-backup schedule.ts decide).
    await r.requestBackup('start');
    finish();
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'The folder could not be used.';
  } finally {
    busy.value = false;
  }
}

function finish(): void {
  setLocalSetupPending(false);
  // The usual first-run setup: what the shop runs, who it is, its first event, the modules.
  void router.replace({ name: 'welcome' });
}
</script>

<template>
  <section class="local-setup">
    <p class="brand"><img src="/favicon.svg" alt="" class="mark" />Zollify<span>.</span></p>

    <!-- ── Before the restart ─────────────────────────────────────────── -->
    <form v-if="!localMode" class="card" @submit.prevent="start">
      <h1>Use on this phone only</h1>
      <p class="lede">No account, no server: the shop lives on this phone and nothing is sent anywhere.</p>

      <h2>What works</h2>
      <ul><li v-for="w in WORKS" :key="w">{{ w }}</li></ul>

      <h2>What needs a sync account</h2>
      <ul><li v-for="a in SYNC_ACCOUNT_ADDS" :key="a">{{ a }}</li></ul>

      <div class="warning" role="note">
        <strong>If this phone is lost, stolen or broken, the shop goes with it.</strong>
        There is no copy anywhere else, and nobody can sign it out or erase it from another device. Next you set an app lock and a backup folder -
        and switch on Android's Find My Device, which can erase a lost phone.
        <template v-if="!native"> In a browser, clearing the site's data erases the shop too.</template>
      </div>
      <p class="hint">Moving to a sync account later, with your sales, comes in a later update.</p>

      <label><span>Shop name</span><input v-model="shopName" type="text" maxlength="80" autocomplete="organization" placeholder="Your business or studio" /></label>
      <label class="inline"><input v-model="understood" type="checkbox" /> <span>I understand that only this phone holds the shop.</span></label>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button type="submit" class="primary">Start on this phone</button>
      <router-link :to="{ name: 'login' }" class="quiet back">Sign in or create a sync account instead</router-link>
    </form>

    <!-- ── After the restart: app lock ───────────────────────────────────── -->
    <form v-else-if="stage === 'lock'" class="card" @submit.prevent="lockWith('pin')">
      <ol class="steps"><li class="current">App lock</li><li>Backups</li><li>Your shop</li></ol>
      <h1>Lock the app</h1>
      <p class="lede">Your sales and customers are on this phone. With a lock, whoever picks it up cannot open them. After a few minutes without a touch, the app locks itself.</p>
      <label><span>Choose a PIN (4 to 12 digits)</span><input v-model="pin" type="password" inputmode="numeric" autocomplete="new-password" maxlength="12" aria-label="PIN" /></label>
      <label><span>The same PIN again</span><input v-model="pin2" type="password" inputmode="numeric" autocomplete="new-password" maxlength="12" aria-label="The same PIN again" /></label>
      <p v-if="pinIssue" class="warn">{{ pinIssue }}</p>
      <p class="hint">{{ systemOk ? "A forgotten PIN is reset with the phone's own screen lock (\"Forgot PIN?\" on the lock screen). Wrong PINs make the next try wait longer." : 'This phone has no screen lock, so a forgotten PIN cannot be reset - there is nobody to ask: only reinstalling the app and restoring a backup gets back in. Wrong PINs make the next try wait longer.' }}</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button type="submit" class="primary" :disabled="busy">Lock with this PIN</button>
      <button v-if="systemOk" type="button" :disabled="busy" @click="lockWith('system')">Use the phone's screen lock instead</button>
      <button type="button" class="quiet" :disabled="busy" @click="skipLock">Skip - no app lock</button>
    </form>

    <!-- ── After the restart: backups ────────────────────────────────────── -->
    <form v-else class="card" @submit.prevent="chooseFolder">
      <ol class="steps"><li class="done">App lock</li><li class="current">Backups</li><li>Your shop</li></ol>
      <h1>Automatic backups</h1>
      <template v-if="folderOk">
        <p class="lede">The app saves a backup of the whole shop into a folder you choose - an SD card, a USB stick, or a cloud app's folder - after each event day and once a day when something changed. It is your only copy outside this phone.</p>
        <label class="inline"><input v-model="withPassword" type="checkbox" /> <span>Lock the backup files with a password</span></label>
        <template v-if="withPassword">
          <label><span>Password (at least 10 characters)</span><input v-model="pw1" type="password" autocomplete="new-password" aria-label="Backup password" /></label>
          <label><span>The same password again</span><input v-model="pw2" type="password" autocomplete="new-password" aria-label="The same backup password again" /></label>
          <p v-if="pwIssue" class="warn">{{ pwIssue }}</p>
          <p class="warning small">If you forget this password, the backups cannot be opened - by anyone, us included. Write it down somewhere safe, away from the phone.</p>
        </template>
        <p v-else class="warning small">Without a password, anyone who gets hold of the folder can read every sale and customer in it.</p>
        <p v-if="backupNote" class="hint" role="status">{{ backupNote }}</p>
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <button type="submit" class="primary" :disabled="busy">{{ busy ? 'Working…' : 'Choose the backup folder' }}</button>
      </template>
      <template v-else>
        <p class="lede">Automatic backups to a folder need the Android app. Here, save a backup file by hand under Settings → Backup &amp; restore - before every event.</p>
      </template>
      <button type="button" class="quiet" :disabled="busy" @click="finish">{{ folderOk ? 'Skip - set it up later under Settings' : 'Continue' }}</button>
    </form>
  </section>
</template>

<style scoped>
.local-setup { display: flex; flex-direction: column; align-items: center; gap: 1rem; padding: 1rem; padding-top: calc(1rem + var(--safe-area-inset-top, env(safe-area-inset-top, 0px))); padding-bottom: calc(1rem + var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px))); min-height: 100vh; min-height: 100dvh; }
.brand { margin: 0; font-size: 1.3rem; font-weight: 600; display: flex; align-items: center; gap: .5rem; }
.brand .mark { width: 1.8rem; height: 1.8rem; border-radius: 7px; }
.brand span { color: var(--zfy-accent, #0e7c66); }
.card { display: flex; flex-direction: column; gap: .7rem; width: 100%; max-width: 30rem; background: var(--zfy-surface, #fff); padding: 1.5rem; border-radius: 14px; border: 1px solid var(--zfy-line, #d6dde4); }
h1 { margin: 0; font-size: 1.35rem; }
h2 { margin: .3rem 0 0; font-size: .95rem; }
ul { margin: 0; padding-left: 1.2rem; display: flex; flex-direction: column; gap: .2rem; font-size: .9rem; }
.lede { margin: 0; }
.hint { margin: 0; color: var(--zfy-muted, #5a6472); font-size: .85rem; }
.warning { margin: 0; border: 1px solid #c2410c; background: rgba(194, 65, 12, .08); border-radius: 10px; padding: .6rem .75rem; font-size: .9rem; }
.warning.small { font-size: .85rem; }
.warn { margin: 0; color: #b45309; font-size: .875rem; }
.error { margin: 0; color: var(--zfy-danger, #c6512f); }
label { display: flex; flex-direction: column; gap: .25rem; font-size: .875rem; }
label.inline { flex-direction: row; align-items: center; gap: .4rem; }
.back { align-self: center; font-size: .85rem; color: var(--zfy-muted, #5a6472); }
.steps { display: flex; gap: .8rem; margin: 0; padding: 0; list-style: none; font-size: .78rem; color: var(--zfy-faint, #8a94a2); }
.steps .current { color: var(--zfy-accent-ink, #0a5a4a); font-weight: 600; }
.steps .done { color: var(--zfy-muted, #5a6472); }
</style>
