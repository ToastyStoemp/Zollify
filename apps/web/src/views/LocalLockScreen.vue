<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { currentAccount } from '@zollify/platform';
import { appLock } from '../lib/app-lock-state';
import { checkPin, confirmWithSystemLock, disableAppLock, hasPin, pinWait, systemLockAvailable, unlockApp } from '../lib/app-lock';

/**
 * The app lock of a shop on this phone only (lib/app-lock.ts): the owner's
 * PIN, or the phone's own screen lock. Covers the whole app until passed.
 */
const pin = ref('');
const error = ref<string | null>(null);
const busy = ref(false);
const waitUntil = ref(0);
const now = ref(Date.now());
const tick = setInterval(() => (now.value = Date.now()), 500);
onUnmounted(() => clearInterval(tick));
const waiting = computed(() => Math.max(0, Math.ceil((waitUntil.value - now.value) / 1000)));
const system = computed(() => appLock.settings.method === 'system');
/** The screen lock cannot be asked (removed in Android settings): the PIN, if there is one, still works. */
const pinFallback = ref(false);

async function askSystem(): Promise<void> {
  error.value = null;
  if (!(await systemLockAvailable())) {
    if (await hasPin()) {
      pinFallback.value = true;
      error.value = 'The phone has no screen lock any more - use your app PIN.';
      return;
    }
    // Removing the screen lock took the phone's own credential: the person is its owner. The app lock goes with it.
    disableAppLock();
    unlockApp();
    return;
  }
  if (await confirmWithSystemLock('Unlock Zollify')) unlockApp();
  else error.value = 'Not unlocked.';
}

onMounted(async () => {
  waitUntil.value = Date.now() + (await pinWait());
  if (system.value) await askSystem();
});

async function submit(): Promise<void> {
  if (busy.value || waiting.value) return;
  busy.value = true;
  error.value = null;
  try {
    const answer = await checkPin(pin.value);
    pin.value = '';
    if (answer.ok) return unlockApp();
    waitUntil.value = Date.now() + answer.waitMs;
    error.value = answer.waitMs ? 'Wrong PIN. Wait before the next try.' : 'Wrong PIN.';
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="lock" role="dialog" aria-modal="true" aria-labelledby="lock-title">
    <form class="card" @submit.prevent="submit">
      <p class="brand"><img src="/favicon.svg" alt="" class="mark" />Zollify<span>.</span></p>
      <h1 id="lock-title">{{ currentAccount?.accountName ?? 'Locked' }}</h1>
      <template v-if="system && !pinFallback">
        <p class="hint">Unlock with the phone's screen lock.</p>
        <button type="button" class="primary" @click="askSystem">Unlock</button>
      </template>
      <template v-else>
        <label>
          <span>PIN</span>
          <input v-model="pin" type="password" inputmode="numeric" autocomplete="current-password" maxlength="12" autofocus :disabled="waiting > 0" aria-label="PIN" />
        </label>
        <button type="submit" class="primary" :disabled="busy || waiting > 0 || pin.length < 4">{{ waiting ? `Wait ${waiting} s` : busy ? 'Checking…' : 'Unlock' }}</button>
      </template>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <p class="hint small">This shop is on this phone only. A forgotten PIN cannot be reset: without it, only erasing the app in Android settings and restoring a backup gets back in.</p>
    </form>
  </div>
</template>

<style scoped>
.lock { position: fixed; inset: 0; z-index: 1000; display: grid; place-items: center; padding: 1rem; background: var(--zfy-bg, #f1f4f6); }
.card { display: flex; flex-direction: column; gap: .75rem; width: 100%; max-width: 20rem; background: var(--zfy-surface, #fff); border: 1px solid var(--zfy-line, #d6dde4); border-radius: 14px; padding: 1.5rem; }
.brand { margin: 0; font-weight: 600; display: flex; align-items: center; gap: .4rem; }
.brand .mark { width: 1.6rem; height: 1.6rem; border-radius: 6px; }
.brand span { color: var(--zfy-accent, #0e7c66); }
h1 { margin: 0; font-size: 1.25rem; }
label { display: flex; flex-direction: column; gap: .25rem; font-size: .875rem; }
input { font-size: 1.4rem; letter-spacing: .3em; text-align: center; }
.hint { margin: 0; color: var(--zfy-muted, #5a6472); font-size: .9rem; }
.small { font-size: .78rem; }
.error { margin: 0; color: var(--zfy-danger, #c6512f); }
</style>
