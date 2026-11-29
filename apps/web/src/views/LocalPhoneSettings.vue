<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { retentionCountries, retentionYears } from '@zollify/shared';
import {
  createBackupZip,
  currentAccount,
  eraseCustomerName,
  leaveOnPurpose,
  loadAutoBackup,
  previewCustomerName,
  salesCsvNaming,
  saveFile,
  shellConfirm,
  wipeLocalAccount,
} from '@zollify/platform';
import { appLock } from '../lib/app-lock-state';
import { checkPin, confirmWithSystemLock, disableAppLock, enableAppLock, hasPin, pinProblem, saveAppLockSettings, systemLockAvailable } from '../lib/app-lock';

/**
 * Settings → This phone & app lock, for a shop on this phone only: what
 * "Account & security" is for a shop with a sync account. The app lock, a
 * customer's data (an access request, an erasure), and erasing the phone.
 */
const account = currentAccount;
const error = ref<string | null>(null);
const status = ref<string | null>(null);

// ── App lock ────────────────────────────────────────────────────────────────
const systemOk = ref(false);
const pinSet = ref(false);
onMounted(async () => {
  systemOk.value = await systemLockAvailable();
  pinSet.value = await hasPin();
});
const newPin = ref('');
const newPin2 = ref('');
const pinIssue = computed(() => (newPin.value ? (pinProblem(newPin.value) ?? (newPin2.value && newPin.value !== newPin2.value ? 'The two PINs are not the same.' : null)) : null));
const IDLE = [1, 2, 5, 10, 30, 0];

/** The PIN in use, typed to change the lock, turn it off or erase the phone. */
const currentPin = ref('');
const asksPin = computed(() => appLock.settings.enabled && appLock.settings.method === 'pin');

/** The current PIN or screen lock, before the lock is changed or switched off. */
async function confirmOwner(why: string): Promise<boolean> {
  if (!appLock.settings.enabled) return true;
  if (appLock.settings.method === 'system') return confirmWithSystemLock(why);
  if (!currentPin.value) {
    error.value = `${why}: type your current PIN first.`;
    return false;
  }
  const answer = await checkPin(currentPin.value);
  currentPin.value = '';
  if (answer.ok) return true;
  error.value = answer.waitMs ? `Wrong PIN. Try again in ${Math.ceil(answer.waitMs / 1000)} seconds.` : 'Wrong PIN.';
  return false;
}

async function usePin(): Promise<void> {
  error.value = null;
  status.value = null;
  if (pinIssue.value || newPin.value !== newPin2.value) {
    error.value = pinIssue.value ?? 'Type the PIN twice.';
    return;
  }
  if (!(await confirmOwner('Change the app lock'))) return;
  try {
    await enableAppLock('pin', newPin.value);
    pinSet.value = true;
    newPin.value = '';
    newPin2.value = '';
    status.value = 'The app now locks with this PIN.';
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'The PIN could not be saved.';
  }
}

async function useSystem(): Promise<void> {
  error.value = null;
  status.value = null;
  if (!(await confirmOwner('Change the app lock'))) return;
  if (!(await confirmWithSystemLock('Use the screen lock for Zollify'))) return;
  try {
    await enableAppLock('system');
    status.value = "The app now locks with the phone's screen lock.";
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'The screen lock could not be used.';
  }
}

async function turnOff(): Promise<void> {
  error.value = null;
  if (!(await confirmOwner('Turn the app lock off'))) return;
  if (!(await shellConfirm('Anyone who picks up this phone can then open the till, the sales and your customers. Turn the app lock off?', 'Turn the app lock off', { confirm: 'Turn off', cancel: 'Keep it on' }))) return;
  disableAppLock();
  pinSet.value = false;
  status.value = 'The app lock is off.';
}

function setIdle(minutes: number): void {
  saveAppLockSettings({ ...appLock.settings, idleMinutes: minutes });
}

// ── A customer's data ───────────────────────────────────────────────────────
const customer = ref('');
const preview = ref<{ sales: number; lines: number } | null>(null);
async function look(): Promise<void> {
  error.value = null;
  status.value = null;
  preview.value = await previewCustomerName(customer.value);
}
async function exportForCustomer(): Promise<void> {
  error.value = null;
  const { csv, sales } = await salesCsvNaming(customer.value);
  if (!sales) {
    status.value = 'No sale on this phone names them.';
    return;
  }
  await saveFile(`zollify-sales-for-request-${new Date().toISOString().slice(0, 10)}.csv`, csv, 'text/csv;charset=utf-8');
  status.value = `Saved ${sales} sale${sales === 1 ? '' : 's'} that name them. Hand them the file; keep no copy you do not need.`;
}
async function eraseCustomer(): Promise<void> {
  error.value = null;
  const name = customer.value.trim();
  const found = await previewCustomerName(name);
  if (!found.lines) {
    status.value = 'No sale on this phone names them.';
    return;
  }
  const ok = await shellConfirm(
    `"${name}" is taken out of ${found.lines} line${found.lines === 1 ? '' : 's'} in ${found.sales} sale${found.sales === 1 ? '' : 's'}. The sales, their amounts and dates stay. This cannot be undone on this phone - and a backup restored later has the name taken out again.`,
    "Erase a customer's name",
    { confirm: 'Erase the name', cancel: 'Cancel' },
  );
  if (!ok) return;
  let done: { sales: number; lines: number };
  try {
    done = await eraseCustomerName(name);
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'The name could not be erased.';
    return;
  }
  customer.value = '';
  preview.value = null;
  status.value = `Erased from ${done.lines} line${done.lines === 1 ? '' : 's'} in ${done.sales} sale${done.sales === 1 ? '' : 's'}. Backup files made before today still hold the name: delete or replace them if you have to.`;
}

// ── Erase this phone ────────────────────────────────────────────────────────
const years = computed(() => retentionYears(retentionCountries(account.value?.profile)));
const exported = ref(false);
const working = ref<'export' | 'erase' | null>(null);
async function exportAll(): Promise<void> {
  error.value = null;
  working.value = 'export';
  try {
    const { blob, filename } = await createBackupZip();
    await saveFile(filename, blob, 'application/zip');
    exported.value = true;
    void loadAutoBackup().then((m) => m.noteManualBackup()).catch(() => undefined);
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'The backup could not be made.';
  } finally {
    working.value = null;
  }
}
async function erasePhone(): Promise<void> {
  error.value = null;
  if (!exported.value) {
    error.value = 'Export a backup first - after erasing, it is the only copy of your sales.';
    return;
  }
  if (!(await confirmOwner('Erase this phone'))) return;
  const ok = await shellConfirm(
    `Every product, event, sale, cash-up and photo of "${account.value?.accountName ?? 'this shop'}" is deleted from this phone. There is no copy anywhere else except the backup you just saved. This cannot be undone.`,
    'Erase this phone',
    { confirm: 'Erase everything', cancel: 'Cancel' },
  );
  if (!ok) return;
  working.value = 'erase';
  try {
    await wipeLocalAccount();
    leaveOnPurpose();
    window.location.hash = '#/login';
    window.location.reload();
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'The phone could not be erased.';
    working.value = null;
  }
}

</script>

<template>
  <section class="phone">
    <h2>This phone &amp; app lock</h2>
    <p class="hint">This shop runs on this phone only. There is no server: nothing is sent anywhere, and nobody can sign this phone out or erase it from another device if it is lost.</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="status" class="ok" role="status">{{ status }}</p>

    <h3>App lock</h3>
    <p class="hint">
      {{ appLock.settings.enabled ? (appLock.settings.method === 'system' ? "On: the app asks for the phone's screen lock." : 'On: the app asks for your PIN.') : 'Off: anyone holding this phone can open the till and the sales.' }}
      From the third wrong PIN, each try waits longer.
    </p>
    <div v-if="appLock.settings.enabled" class="row">
      <label>
        <span>Lock after</span>
        <select :value="appLock.settings.idleMinutes" @change="setIdle(Number(($event.target as HTMLSelectElement).value))">
          <option v-for="m in IDLE" :key="m" :value="m">{{ m === 0 ? 'only when the app is reopened' : `${m} minute${m === 1 ? '' : 's'} without a touch` }}</option>
        </select>
      </label>
    </div>
    <label v-if="asksPin" class="current">
      <span>Current PIN - to change the lock, turn it off or erase the phone</span>
      <input v-model="currentPin" type="password" inputmode="numeric" autocomplete="current-password" maxlength="12" aria-label="Current PIN" />
    </label>
    <form class="row pin" @submit.prevent="usePin">
      <input v-model="newPin" type="password" inputmode="numeric" autocomplete="new-password" maxlength="12" :placeholder="pinSet ? 'New PIN' : 'Choose a PIN'" aria-label="PIN" />
      <input v-model="newPin2" type="password" inputmode="numeric" autocomplete="new-password" maxlength="12" placeholder="The same PIN again" aria-label="The same PIN again" />
      <button type="submit" class="primary" :disabled="!newPin || !!pinIssue">{{ appLock.settings.enabled && appLock.settings.method === 'pin' ? 'Change PIN' : 'Lock with this PIN' }}</button>
    </form>
    <p v-if="pinIssue" class="warn">{{ pinIssue }}</p>
    <div class="row">
      <button v-if="systemOk && !(appLock.settings.enabled && appLock.settings.method === 'system')" type="button" @click="useSystem">Use the phone's screen lock instead</button>
      <button v-if="appLock.settings.enabled" type="button" class="quiet danger" @click="turnOff">Turn the app lock off</button>
    </div>
    <p class="hint">{{ systemOk ? "A forgotten PIN is reset with the phone's own screen lock: \"Forgot PIN?\" on the lock screen." : 'This phone has no screen lock, so a forgotten PIN cannot be reset: the phone has nobody to ask. Then only erasing the app (Android settings) and restoring a backup gets you back in.' }}</p>

    <h3>A customer's data</h3>
    <p class="hint">On this phone, a customer's name is only ever in the label of a sale line (a workshop for them, say). Type the name to see where it is.</p>
    <form class="row" @submit.prevent="look">
      <input v-model="customer" type="text" autocomplete="off" placeholder="The customer's name" aria-label="The customer's name" @input="preview = null" />
      <button type="submit" :disabled="customer.trim().length < 2">Look</button>
    </form>
    <p v-if="preview" class="hint" role="status">{{ preview.lines ? `In ${preview.lines} line${preview.lines === 1 ? '' : 's'} of ${preview.sales} sale${preview.sales === 1 ? '' : 's'}.` : 'No sale on this phone names them.' }}</p>
    <div v-if="preview?.lines" class="row">
      <button type="button" @click="exportForCustomer">Save their sales as a file (for an access request)</button>
      <button type="button" class="danger" @click="eraseCustomer">Erase the name from these sales</button>
    </div>

    <h3 class="danger-h">Erase this phone</h3>
    <p class="hint">
      Deletes the whole shop from this phone - this is how a phone-only shop ends, instead of signing out. Bookkeeping law makes you keep your sales records,
      for {{ years }} years where you are. So a complete backup comes first, and that file is then the only copy: keep it somewhere safe.
    </p>
    <div class="row">
      <button type="button" :class="exported ? '' : 'primary'" :disabled="working !== null" @click="exportAll">{{ working === 'export' ? 'Exporting…' : exported ? 'Backup saved - export again' : '1. Export a complete backup' }}</button>
      <button type="button" class="danger" :disabled="!exported || working !== null" @click="erasePhone">{{ working === 'erase' ? 'Erasing…' : '2. Erase this phone' }}</button>
    </div>
  </section>
</template>

<style scoped>
.phone { display: flex; flex-direction: column; gap: .6rem; max-width: 40rem; }
h2 { margin: 0; font-size: 1.15rem; }
h3 { margin: .8rem 0 0; font-size: .95rem; }
.danger-h { color: var(--zfy-danger, #c6512f); }
.hint { margin: 0; color: var(--zfy-muted, #5a6472); font-size: .9rem; }
.row { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
.row input { flex: 1 1 10rem; min-width: 0; }
label { display: flex; flex-direction: column; gap: .25rem; font-size: .875rem; }
.error { color: var(--zfy-danger, #c6512f); margin: 0; }
.ok { color: var(--zfy-accent-ink, #0a5a4a); margin: 0; }
.warn { color: #b45309; margin: 0; font-size: .875rem; }
</style>
