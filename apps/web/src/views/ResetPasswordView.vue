<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { getApiBase } from '@zollify/platform';

/**
 * Forgot password. Three ways in, one screen:
 * - arriving from the mailed link (`?token=` - in the address after the `#`,
 *   so it is never sent to a server on its own; it is posted in a body here),
 * - asking for that mail, where the server can send one,
 * - or typing the one-time code an admin of their store read out, where it cannot.
 *
 * Setting the password signs nobody in: the sign-in screen follows, and
 * still asks for the authenticator code where 2FA is on.
 */

const route = useRoute();
const router = useRouter();
const token = ref(typeof route.query.token === 'string' ? route.query.token : '');
const emailReset = ref(false);
const mode = ref<'mail' | 'code'>('code');
const email = ref('');
const code = ref('');
const password = ref('');
const again = ref('');
const busy = ref(false);
const error = ref<string | null>(null);
const sentTo = ref<string | null>(null);
const done = ref(false);

const mismatch = computed(() => again.value.length > 0 && again.value !== password.value);

onMounted(async () => {
  // The secret has been read: take it out of the address bar and the history.
  if (token.value) void router.replace({ name: 'reset-password' });
  try {
    const res = await fetch(`${getApiBase()}/auth/password/options`);
    emailReset.value = res.ok && ((await res.json()) as { emailReset?: boolean }).emailReset === true;
  } catch {
    emailReset.value = false;
  }
  if (emailReset.value) mode.value = 'mail';
});

async function post(path: string, body: Record<string, unknown>): Promise<void> {
  const res = await fetch(`${getApiBase()}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (res.ok) return;
  const said = (await res.json().catch(() => ({}))) as { error?: string };
  throw new Error(res.status === 429 ? 'Too many tries - wait a few minutes.' : (said.error ?? 'That did not work. Try again.'));
}

/** One action at a time: a second tap while the first is on its way does nothing. */
async function run(action: () => Promise<void>): Promise<void> {
  if (busy.value) return;
  busy.value = true;
  error.value = null;
  try {
    await action();
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not reach the server.';
  } finally {
    busy.value = false;
  }
}

const askForMail = (): Promise<void> =>
  run(async () => {
    // The same small proof-of-work as creating an account, so the form cannot be used to send mail in bulk.
    const challenge = (await (await fetch(`${getApiBase()}/captcha/challenge`)).json()) as { token: string; nonce: string; difficulty: number };
    const { solveChallenge } = await import('../lib/captcha');
    await post('/auth/password/forgot', { email: email.value.trim(), captchaToken: challenge.token, captchaSolution: solveChallenge(challenge.nonce, challenge.difficulty) });
    sentTo.value = email.value.trim();
  });

const setPassword = (): Promise<void> =>
  run(async () => {
    if (password.value !== again.value) throw new Error('The two passwords are not the same.');
    await post('/auth/password/reset', token.value ? { token: token.value, password: password.value } : { email: email.value.trim(), code: code.value.trim(), password: password.value });
    done.value = true;
  });
</script>

<template>
  <main class="reset">
    <h1>Forgot password</h1>

    <template v-if="done">
      <p class="ok" role="status">Your new password is set, and every device was signed out. Sign in with it now - where 2FA is on, your authenticator code is still asked.</p>
      <router-link :to="{ name: 'login' }" class="primary">Go to sign in</router-link>
    </template>

    <form v-else-if="token" @submit.prevent="setPassword">
      <p class="hint">Choose a new password. Every device signed in as you will be signed out.</p>
      <label><span>New password</span><input v-model="password" type="password" autocomplete="new-password" minlength="8" required autofocus /></label>
      <label><span>New password, again</span><input v-model="again" type="password" autocomplete="new-password" minlength="8" required /></label>
      <p v-if="mismatch" class="error">The two passwords are not the same.</p>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button type="submit" class="primary" :disabled="busy || mismatch">{{ busy ? 'Saving…' : 'Set new password' }}</button>
    </form>

    <template v-else>
      <div v-if="emailReset" class="tabs" role="tablist">
        <button type="button" role="tab" :aria-selected="mode === 'mail'" :class="{ on: mode === 'mail' }" @click="mode = 'mail'; error = null">Email me a link</button>
        <button type="button" role="tab" :aria-selected="mode === 'code'" :class="{ on: mode === 'code' }" @click="mode = 'code'; error = null">I have a reset code</button>
      </div>

      <template v-if="mode === 'mail'">
        <p v-if="sentTo" class="ok" role="status">If {{ sentTo }} is a login here, a mail with a link is on its way. The link works once, for 45 minutes.</p>
        <form v-else @submit.prevent="askForMail">
          <p class="hint">Enter the email you sign in with. We send a link to set a new password.</p>
          <label><span>Email</span><input v-model="email" type="email" autocomplete="username" required autofocus /></label>
          <p v-if="error" class="error" role="alert">{{ error }}</p>
          <button type="submit" class="primary" :disabled="busy">{{ busy ? 'Sending…' : 'Send the link' }}</button>
        </form>
      </template>

      <form v-else @submit.prevent="setPassword">
        <p class="hint">
          <template v-if="!emailReset">This server does not send email. </template>
          Ask your store's lead admin or another admin for a reset code (Settings, Team, Reset password). It works once, for 30 minutes.
        </p>
        <label><span>Email</span><input v-model="email" type="email" autocomplete="username" required /></label>
        <label><span>Reset code</span><input v-model="code" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-X" required /></label>
        <label><span>New password</span><input v-model="password" type="password" autocomplete="new-password" minlength="8" required /></label>
        <label><span>New password, again</span><input v-model="again" type="password" autocomplete="new-password" minlength="8" required /></label>
        <p v-if="mismatch" class="error">The two passwords are not the same.</p>
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <button type="submit" class="primary" :disabled="busy || mismatch">{{ busy ? 'Saving…' : 'Set new password' }}</button>
      </form>
    </template>

    <router-link v-if="!done" :to="{ name: 'login' }" class="back">Back to sign in</router-link>
  </main>
</template>

<style scoped>
.reset { max-width: 24rem; margin: 3rem auto; padding: 0 1rem; display: flex; flex-direction: column; gap: .8rem; }
h1 { margin: 0; font-size: 1.25rem; }
form { display: flex; flex-direction: column; gap: .7rem; }
label { display: flex; flex-direction: column; gap: .25rem; font-size: .875rem; }
input { padding: .55rem .65rem; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 8px; font: inherit; background: var(--zfy-surface, #fff); color: inherit; }
.hint { color: var(--zfy-muted, #5a6472); margin: 0; font-size: .85rem; }
.error { color: var(--zfy-danger, #c6512f); margin: 0; font-size: .875rem; }
.ok { color: var(--zfy-accent-ink, #0a5a4a); margin: 0; font-size: .9rem; }
.tabs { display: flex; gap: .3rem; }
.tabs button { flex: 1; padding: .45rem .5rem; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 8px; background: transparent; color: inherit; font: inherit; font-size: .85rem; cursor: pointer; }
.tabs button.on { background: var(--zfy-surface, #fff); font-weight: 600; border-color: var(--zfy-accent, #0f7a64); }
.primary { padding: .6rem .9rem; border-radius: 8px; border: 1px solid var(--zfy-accent, #0f7a64); background: var(--zfy-accent, #0f7a64); color: #fff; font: inherit; font-weight: 600; cursor: pointer; text-align: center; text-decoration: none; }
.primary:disabled { opacity: .6; cursor: default; }
.back { font-size: .85rem; color: var(--zfy-muted, #5a6472); }
</style>
