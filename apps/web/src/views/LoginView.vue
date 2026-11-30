<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  applyLogin,
  cleartextPermitted,
  configureApiBase,
  normaliseServerUrl,
  deviceFlavor,
  getServerUrl,
  isNative,
  nativeHeaders,
  setServerUrl,
  deviceId,
  deviceName,
  getApiBase,
  localShopOutsideApp,
} from '@zollify/platform';
import { QrCode, ZSegmented, errorText, type ChoiceOption } from '@zollify/ui';
import { openSession } from '../boot';
import GoogleMark from '../components/GoogleMark.vue';

/**
 * Sign in, or create an account with an invite code - ported from ZollTool's
 * web auth gate. A second factor is asked for when the account has one, and
 * "remember this device" keeps a trust token so it is not asked again here.
 */
const router = useRouter();
const route = useRoute();

const mode = ref<'login' | 'register'>('login');
const MODES: ChoiceOption<'login' | 'register'>[] = [
  { value: 'login', label: 'Sign in' },
  { value: 'register', label: 'Create account' },
];
/** The other half of the form starts clean: the last error was about the half just left. */
function switchMode(next: 'login' | 'register'): void {
  mode.value = next;
  error.value = null;
}
/** Android app only: which Zollify server this device talks to. */
const native = isNative();
/**
 * A phone-only shop stored in this browser (a dev build, say). It runs only
 * in the Android app, so it is not opened here, and nothing of it is touched.
 */
const strandedLocalShop = localShopOutsideApp();
/** Pre-filled with the hosted server; still editable for anyone self-hosting. */
const server = ref(getServerUrl() || 'https://zollify.app');
/** A local http address waiting for the person to accept it unencrypted (see server-url.ts). */
const insecureAsk = ref('');
/** The unencrypted address they accepted, for this visit of the screen only. */
const insecureAccepted = ref('');
/** False on a release APK from 6.0, which cannot use plain http at all. */
const cleartextOk = ref(true);
if (native) void cleartextPermitted().then((ok) => (cleartextOk.value = ok));
function pointAtServer(): boolean {
  if (!native) return true;
  insecureAsk.value = '';
  const address = normaliseServerUrl(server.value);
  if (!address.ok) {
    error.value = address.error;
    return false;
  }
  if (!address.encrypted) {
    if (!cleartextOk.value) {
      error.value = 'This app connects only over an encrypted connection. Set the server up with https, then enter its https:// address.';
      return false;
    }
    if (insecureAccepted.value !== address.url) {
      insecureAsk.value = address.url;
      error.value = null;
      return false;
    }
  }
  server.value = address.url;
  setServerUrl(address.url);
  configureApiBase(`${address.url}/api`);
  return true;
}
function acceptInsecure(): void {
  insecureAccepted.value = insecureAsk.value;
  if (pointAtServer()) void Promise.all([checkFirstRun(), loadProviders()]);
}
const email = ref('');
const password = ref('');
const code = ref('');
const needs2fa = ref(false);
const remember = ref(true);
const inviteCode = ref('');
const accountName = ref('');
const error = ref<string | null>(null);
const busy = ref(false);
const TRUST_KEY = 'zollify.deviceTrust';
let myDeviceId = '';
let myDeviceName = '';

/** A server with no users yet: the first registration creates its owner, no invite needed. */
const firstRun = ref(false);
async function checkFirstRun(): Promise<void> {
  try {
    const res = await fetch(`${getApiBase()}/setup`);
    firstRun.value = res.ok && ((await res.json()) as { needsOwner?: boolean }).needsOwner === true;
  } catch {
    firstRun.value = false;
  }
  if (firstRun.value) mode.value = 'register';
}

/** An invite link (`/login?invite=…`, e.g. a store inviting an artist) opens straight on Create account. */
const invitedWith = typeof route.query.invite === 'string' ? route.query.invite.slice(0, 40) : '';
if (invitedWith) {
  inviteCode.value = invitedWith;
  mode.value = 'register';
}

/** Sign-in methods this server offers besides a password. */
const providers = ref<{ google: boolean }>({ google: false });
async function loadProviders(): Promise<void> {
  try {
    const res = await fetch(`${getApiBase()}/auth/providers`);
    providers.value = res.ok ? ((await res.json()) as { google: boolean }) : { google: false };
  } catch {
    providers.value = { google: false };
  }
}

onMounted(async () => {
  if (!native || getServerUrl()) await Promise.all([checkFirstRun(), loadProviders()]);
  // Before the first sign-in the device has a provisional id, which the
  // account adopts once signed in - so even that first session names it.
  try {
    myDeviceId = await deviceId();
    myDeviceName = (await deviceName()) ?? '';
  } catch {
    /* signed out on a fresh device */
  }
  // Back from Google in this tab: finish the sign-in that was started here.
  if (typeof route.query.google === 'string') await resumeGoogle(route.query.google);
});

async function afterLogin(body: unknown): Promise<void> {
  applyLogin(body as never);
  const trust = (body as { deviceTrustToken?: string }).deviceTrustToken;
  if (trust) {
    try {
      localStorage.setItem(TRUST_KEY, trust);
    } catch {
      /* no storage */
    }
  }
  const next = typeof route.query.next === 'string' ? route.query.next : '/home';
  // Signed in now: go in straight away, on whatever this device already has
  // locally. Modules download and data syncs in the background, with a
  // progress card while a first sync runs - rather than holding the user on
  // "Signing in…" for all of it. Same steps, same order as a cold start.
  const { ready } = await openSession({ modules: 'server-first', unlocked: true });
  // A module screen (e.g. the till) only exists once its module is loaded.
  if (next.startsWith('/m/')) await ready;
  await router.replace(next);
}

async function login(): Promise<void> {
  error.value = null;
  if (!pointAtServer()) return;
  busy.value = true;
  try {
    let trustToken: string | undefined;
    try {
      trustToken = localStorage.getItem(TRUST_KEY) ?? undefined;
    } catch {
      /* no storage */
    }
    const res = await fetch(`${getApiBase()}/auth/login`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...nativeHeaders() },
      body: JSON.stringify({
        email: email.value,
        password: password.value,
        deviceId: myDeviceId,
        deviceName: myDeviceName || undefined,
        flavor: deviceFlavor(),
        code: code.value.trim() || undefined,
        trustToken,
        rememberDevice: remember.value,
      }),
    });
    const body = (await res.json().catch(() => ({}))) as { error?: string; needs2fa?: boolean };
    if (res.status === 401 && body.needs2fa) {
      if (needs2fa.value && code.value) error.value = body.error ?? 'That code was not accepted.';
      needs2fa.value = true;
      return;
    }
    if (!res.ok) {
      // Unknown email and wrong password read the same on purpose.
      error.value = 'That email and password combination was not recognised.';
      return;
    }
    await afterLogin(body);
  } catch {
    error.value = 'Could not reach the server. Check your connection and try again.';
  } finally {
    busy.value = false;
  }
}

// ── Sign in with another device (QR) ─────────────────────────────────────────
// This device shows a code that rotates every few seconds; a device that is
// already signed in scans it and approves. Only this device holds the poll
// secret, so the code on screen can't be used to collect the session.

const qrMode = ref(false);
const qrValue = ref('');
const qrState = ref<'waiting' | 'expired' | 'denied'>('waiting');
let link: { id: string; pollSecret: string } | null = null;
let pollTimer: ReturnType<typeof setTimeout> | undefined;
const POLL_MS = 2000;

/** The address the QR points at: this server's link screen, so a phone's own camera app can open it too. */
function qrUrl(code: string): string {
  const base = native ? getServerUrl().replace(/\/+$/, '') + '/' : `${location.origin}${location.pathname}`;
  return `${base}#/link?c=${encodeURIComponent(code)}`;
}

function stopQr(): void {
  clearTimeout(pollTimer);
  pollTimer = undefined;
  link = null;
}

async function startQr(): Promise<void> {
  error.value = null;
  if (!pointAtServer()) return;
  stopQr();
  qrMode.value = true;
  qrState.value = 'waiting';
  qrValue.value = '';
  try {
    const res = await fetch(`${getApiBase()}/auth/link/start`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...nativeHeaders() },
      body: JSON.stringify({ deviceId: myDeviceId || undefined, deviceName: myDeviceName || undefined, flavor: deviceFlavor() }),
    });
    const body = (await res.json().catch(() => ({}))) as { id?: string; pollSecret?: string; code?: string; error?: string };
    if (!res.ok || !body.id || !body.pollSecret || !body.code) {
      error.value = body.error ?? 'Could not start sign-in by QR.';
      qrMode.value = false;
      return;
    }
    link = { id: body.id, pollSecret: body.pollSecret };
    qrValue.value = qrUrl(body.code);
    pollTimer = setTimeout(pollQr, POLL_MS);
  } catch {
    error.value = 'Could not reach the server. Check your connection and try again.';
    qrMode.value = false;
  }
}

/**
 * Finishes a sign-in a poll saw approved, and says whether the app started.
 * The polls run from a timer, so nothing awaits them: a failure thrown from
 * here was an unhandled rejection - polling had stopped, the screen kept
 * waiting, and nothing said why.
 */
async function enterAfterPoll(body: unknown): Promise<boolean> {
  busy.value = true;
  try {
    await afterLogin(body);
    return true;
  } catch (err) {
    error.value = errorText(err, 'Signed in, but the app could not start. Try again.');
    return false;
  } finally {
    busy.value = false;
  }
}

async function pollQr(): Promise<void> {
  const current = link;
  if (!current) return;
  let res: Response;
  try {
    res = await fetch(`${getApiBase()}/auth/link/poll`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...nativeHeaders() },
      body: JSON.stringify(current),
    });
  } catch {
    // A dropped request mid-wait isn't the end - try again next tick.
    if (link === current) pollTimer = setTimeout(pollQr, POLL_MS);
    return;
  }
  // Cancelled, or a fresh code was started while this one was in flight.
  if (link !== current) return;
  const body = (await res.json().catch(() => ({}))) as { status?: string; code?: string };

  if (res.ok && body.status === 'approved') {
    stopQr();
    // Back to the sign-in form, which shows the error and offers the QR again.
    if (!(await enterAfterPoll(body))) qrMode.value = false;
    return;
  }
  if (res.ok && body.status === 'pending') {
    if (body.code) qrValue.value = qrUrl(body.code);
    pollTimer = setTimeout(pollQr, POLL_MS);
    return;
  }
  if (res.status >= 500 || res.status === 429) {
    pollTimer = setTimeout(pollQr, POLL_MS * 2);
    return;
  }
  stopQr();
  qrState.value = body.status === 'denied' ? 'denied' : 'expired';
}

function closeQr(): void {
  stopQr();
  qrMode.value = false;
}

onBeforeUnmount(stopQr);

// ── Sign in with Google ───────────────────────────────────────────────────────
// Google refuses to sign anyone in inside an app's WebView, so the Android app
// hands the sign-in to the device's browser and waits, polling with a secret
// only it holds - the same shape as sign-in by QR. On the web the page itself
// goes to Google and comes back with ?google=<id>, the secret kept in
// sessionStorage meanwhile. Either way the server then says what it needs:
// nothing more, an invite code (a person it does not know yet), or the
// account's authenticator code.

const GOOGLE_KEY = 'zollify.googleLink';
const googleMode = ref(false);
const googleState = ref<'waiting' | 'invite' | '2fa' | 'failed'>('waiting');
const googleEmail = ref('');
let googleLink: { id: string; pollSecret: string } | null = null;
let googleTimer: ReturnType<typeof setTimeout> | undefined;

function stopGoogle(): void {
  clearTimeout(googleTimer);
  googleTimer = undefined;
  googleLink = null;
}

async function startGoogle(): Promise<void> {
  error.value = null;
  if (!pointAtServer()) return;
  stopGoogle();
  busy.value = true;
  try {
    const res = await fetch(`${getApiBase()}/auth/google/begin`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...nativeHeaders() },
      body: JSON.stringify({ deviceId: myDeviceId || undefined, deviceName: myDeviceName || undefined, flavor: deviceFlavor() }),
    });
    const body = (await res.json().catch(() => ({}))) as { id?: string; pollSecret?: string; url?: string; error?: string };
    if (!res.ok || !body.id || !body.pollSecret || !body.url) {
      error.value = body.error ?? 'Could not start sign-in with Google.';
      return;
    }
    googleLink = { id: body.id, pollSecret: body.pollSecret };
    if (!native) {
      // This tab goes to Google and comes back to /login?google=<id>.
      sessionStorage.setItem(GOOGLE_KEY, JSON.stringify(googleLink));
      location.assign(body.url);
      return;
    }
    // The app's WebView opens an outside address in the device's own browser and stays put.
    googleMode.value = true;
    googleState.value = 'waiting';
    if (!window.open(body.url, '_blank')) location.assign(body.url);
    googleTimer = setTimeout(pollGoogle, POLL_MS);
  } catch {
    error.value = 'Could not reach the server. Check your connection and try again.';
  } finally {
    busy.value = false;
  }
}

/** The web tab is back from Google: pick up the sign-in it started. */
async function resumeGoogle(id: string): Promise<void> {
  void router.replace({ query: {} });
  let saved: { id: string; pollSecret: string } | null = null;
  try {
    saved = JSON.parse(sessionStorage.getItem(GOOGLE_KEY) ?? 'null') as { id: string; pollSecret: string } | null;
    sessionStorage.removeItem(GOOGLE_KEY);
  } catch {
    /* no storage */
  }
  if (!saved || saved.id !== id) {
    error.value = 'That Google sign-in was started somewhere else - try again here.';
    return;
  }
  googleLink = saved;
  googleMode.value = true;
  googleState.value = 'waiting';
  await pollGoogle();
}

/** One ask of the server - with the invite or authenticator code when it wanted one. */
async function pollGoogle(extra: Record<string, unknown> = {}): Promise<void> {
  const current = googleLink;
  if (!current) return;
  let res: Response;
  try {
    res = await fetch(`${getApiBase()}/auth/google/poll`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...nativeHeaders() },
      body: JSON.stringify({ ...current, ...extra }),
    });
  } catch {
    if (googleLink === current) googleTimer = setTimeout(pollGoogle, POLL_MS);
    return;
  }
  if (googleLink !== current) return;
  const body = (await res.json().catch(() => ({}))) as { status?: string; email?: string; error?: string };
  if (res.ok && body.status === 'approved') {
    stopGoogle();
    // 'failed' is the state with the "Try again with Google" button.
    if (!(await enterAfterPoll(body))) googleState.value = 'failed';
    return;
  }
  if (body.status === 'pending') {
    googleTimer = setTimeout(pollGoogle, POLL_MS);
    return;
  }
  if (body.status === 'needsInvite' || body.status === 'needs2fa') {
    googleEmail.value = body.email ?? '';
    googleState.value = body.status === 'needsInvite' ? 'invite' : '2fa';
    if (!res.ok) error.value = body.error ?? 'That was not accepted.';
    return;
  }
  if (res.status >= 500 || res.status === 429) {
    googleTimer = setTimeout(pollGoogle, POLL_MS * 2);
    return;
  }
  stopGoogle();
  googleState.value = 'failed';
  error.value = body.error ?? 'Google sign-in did not go through.';
}

async function finishGoogle(): Promise<void> {
  error.value = null;
  busy.value = true;
  try {
    let trustToken: string | undefined;
    try {
      trustToken = localStorage.getItem(TRUST_KEY) ?? undefined;
    } catch {
      /* no storage */
    }
    await pollGoogle(
      googleState.value === 'invite'
        ? { inviteCode: inviteCode.value.trim() || undefined, accountName: accountName.value.trim() || undefined }
        : { code: code.value.trim() || undefined, trustToken, rememberDevice: remember.value },
    );
  } finally {
    busy.value = false;
  }
}

function closeGoogle(): void {
  stopGoogle();
  googleMode.value = false;
  error.value = null;
}

onBeforeUnmount(stopGoogle);

/** Account creation is bot-gated by a proof-of-work challenge solved here before the request. */
async function register(): Promise<void> {
  error.value = null;
  if (!pointAtServer()) return;
  busy.value = true;
  try {
    const challenge = (await (await fetch(`${getApiBase()}/captcha/challenge`)).json()) as { token: string; nonce: string; difficulty: number };
    const { solveChallenge } = await import('../lib/captcha');
    const captchaSolution = solveChallenge(challenge.nonce, challenge.difficulty);
    const res = await fetch(`${getApiBase()}/auth/register`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...nativeHeaders() },
      body: JSON.stringify({
        email: email.value,
        password: password.value,
        inviteCode: inviteCode.value.trim() || undefined,
        accountName: accountName.value.trim() || undefined,
        captchaToken: challenge.token,
        captchaSolution,
      }),
    });
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) {
      error.value = body.error ?? 'Could not create the account.';
      return;
    }
    // Registering signs you in as well.
    await afterLogin(body);
  } catch {
    error.value = 'Could not reach the server. Check your connection and try again.';
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="login">
    <section v-if="qrMode" class="panel qr-panel" aria-live="polite">
      <h1><img src="/favicon.svg" alt="" class="mark" />Zollify<span>.</span></h1>
      <template v-if="qrState === 'waiting'">
        <p class="lede">On a phone or tablet that's already signed in, open <strong>Settings → Account &amp; security → Sign in another device</strong> and scan this code. A phone's camera app works too.</p>
        <QrCode v-if="qrValue" :value="qrValue" :size="220" label="Sign-in QR code" class="qr" />
        <span v-else class="qr qr-wait" aria-hidden="true"></span>
        <p class="hint">{{ busy ? 'Approved - signing in…' : 'The code changes every few seconds. Waiting for approval…' }}</p>
      </template>
      <template v-else>
        <p class="error" role="alert">{{ qrState === 'denied' ? 'The other device declined this sign-in.' : 'This code has expired.' }}</p>
        <button type="button" class="primary" @click="startQr">Show a new code</button>
      </template>
      <button type="button" class="quiet" @click="closeQr">Sign in with a password instead</button>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
    </section>
    <form v-else-if="googleMode" class="panel" @submit.prevent="finishGoogle">
      <h1><img src="/favicon.svg" alt="" class="mark" />Zollify<span>.</span></h1>
      <template v-if="googleState === 'waiting'">
        <p class="lede">Finish signing in with Google in the browser that just opened, then come back here.</p>
        <p class="hint">{{ busy ? 'Signing in…' : 'Waiting for Google…' }}</p>
      </template>
      <template v-else-if="googleState === 'invite'">
        <p class="lede">Google knows you as <strong>{{ googleEmail }}</strong>, but this server does not yet. An invite code puts you in a business, or starts a new one.</p>
        <label><span>Invite code</span><input v-model="inviteCode" type="text" autocomplete="off" placeholder="From whoever invited you" required /></label>
        <label><span>Business name</span><input v-model="accountName" type="text" placeholder="Only for a brand-new account" /></label>
        <button type="submit" class="primary" :disabled="busy">{{ busy ? 'Creating…' : 'Create account' }}</button>
      </template>
      <template v-else-if="googleState === '2fa'">
        <p class="lede">Signing in as <strong>{{ googleEmail }}</strong>. This account also asks for its authenticator code.</p>
        <label><span>Authenticator code</span><input v-model="code" inputmode="numeric" autocomplete="one-time-code" maxlength="12" placeholder="6-digit code, or a recovery code" required /></label>
        <label class="inline"><input v-model="remember" type="checkbox" /> <span>Remember this device</span></label>
        <button type="submit" class="primary" :disabled="busy">{{ busy ? 'Signing in…' : 'Sign in' }}</button>
      </template>
      <template v-else>
        <button type="button" class="primary" @click="startGoogle">Try again with Google</button>
      </template>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <button type="button" class="quiet" @click="closeGoogle">Use a password instead</button>
    </form>
    <form v-else class="panel" @submit.prevent="mode === 'login' ? login() : register()">
      <h1><img src="/favicon.svg" alt="" class="mark" />Zollify<span>.</span></h1>
      <p v-if="strandedLocalShop" class="stranded" role="note">
        This browser holds a shop that was set up with "Use on this phone only". Such a shop runs only in the Zollify Android app, so it is not opened here.
        Its data stays in this browser, untouched. Sign in to a sync account below, or open the shop in the Android app.
      </p>
      <p v-if="firstRun" class="hint setup">First run - the account you create now owns this server.</p>
      <!-- One form whose fields are shared; the choice only changes what it does, so it is a choice, not tabs. -->
      <ZSegmented v-if="!firstRun" :model-value="mode" :options="MODES" label="Sign in or create an account" @update:model-value="switchMode" />

      <label v-if="native"><span>Server</span><input v-model="server" type="url" inputmode="url" autocomplete="url" placeholder="https://zollify.example.com" required @change="pointAtServer() && (checkFirstRun(), loadProviders())" /></label>
      <div v-if="native && insecureAsk" class="insecure" role="alert">
        <p><strong>This connection is not encrypted.</strong> Your password, sales and customer details would travel as plain text that anyone on this network can read. Only for a server on your own private network.</p>
        <div class="insecure-actions">
          <button type="button" class="danger" @click="acceptInsecure">Connect without encryption</button>
          <button type="button" class="quiet" @click="insecureAsk = ''">Cancel</button>
        </div>
      </div>
      <label><span>Email</span><input v-model="email" type="email" autocomplete="username" autofocus required /></label>
      <label><span>Password</span><input v-model="password" type="password" :autocomplete="mode === 'login' ? 'current-password' : 'new-password'" :minlength="mode === 'register' ? 8 : undefined" required /></label>

      <template v-if="mode === 'login'">
        <template v-if="needs2fa">
          <label><span>Authenticator code</span><input v-model="code" inputmode="numeric" autocomplete="one-time-code" maxlength="12" placeholder="6-digit code, or a recovery code" /></label>
          <label class="inline"><input v-model="remember" type="checkbox" /> <span>Remember this device</span></label>
        </template>
        <button type="submit" class="primary" :disabled="busy">{{ busy ? 'Signing in…' : 'Sign in' }}</button>
        <router-link :to="{ name: 'reset-password' }" class="forgot">Forgot password?</router-link>
        <button type="button" class="quiet" :disabled="busy" @click="startQr">Sign in with another device</button>
        <button v-if="providers.google" type="button" class="google" :disabled="busy" @click="startGoogle"><GoogleMark /> Continue with Google</button>
      </template>
      <template v-else>
        <label v-if="!firstRun"><span>Invite code</span><input v-model="inviteCode" type="text" autocomplete="off" placeholder="From whoever invited you" /></label>
        <label><span>Business name</span><input v-model="accountName" type="text" :placeholder="firstRun ? 'Your business or studio' : 'Only for a brand-new account'" /></label>
        <p v-if="!firstRun" class="hint">Joining an existing business? The invite code puts you in it - the business name is ignored.</p>
        <button type="submit" class="primary" :disabled="busy">{{ busy ? 'Creating…' : firstRun ? 'Set up this server' : 'Create account' }}</button>
        <button v-if="providers.google && !firstRun" type="button" class="google" :disabled="busy" @click="startGoogle"><GoogleMark /> Sign up with Google</button>
      </template>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <!-- The third way in, in the Android app only: no account at all (views/LocalSetupView.vue says plainly what that means). -->
      <template v-if="native">
        <div class="or" aria-hidden="true"><span>or</span></div>
        <router-link :to="{ name: 'local-setup' }" class="local-choice">
          <strong>Use on this phone only</strong>
          <small>No account and no server - nothing leaves this phone</small>
        </router-link>
      </template>
    </form>
  </div>
</template>

<style scoped>
.login {
  display: grid; place-items: center; padding: 1rem;
  /* Centred in the viewport, clear of the status and gesture bars in the app. */
  min-height: 100vh;
  min-height: 100dvh;
  padding-top: calc(1rem + var(--safe-area-inset-top, env(safe-area-inset-top, 0px)));
  padding-bottom: calc(1rem + var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px)));
}
.insecure { border: 1px solid #c2410c; background: rgba(194, 65, 12, .1); background: color-mix(in srgb, #c2410c 10%, transparent); border-radius: 10px; padding: .6rem .75rem; font-size: .9rem; }
.insecure p { margin: 0 0 .5rem; }
.insecure-actions { display: flex; gap: .5rem; flex-wrap: wrap; }
.panel { display: flex; flex-direction: column; gap: .75rem; width: 100%; max-width: 21rem; background: var(--zfy-surface, #fff); padding: 1.5rem; border-radius: 14px; border: 1px solid var(--zfy-line, #d6dde4); }
h1 { margin: 0; font-size: 1.5rem; letter-spacing: -.02em; display: flex; align-items: center; gap: .5rem; }
h1 .mark { width: 2rem; height: 2rem; border-radius: 8px; }
h1 span { color: var(--zfy-accent, #0e7c66); }
label { display: flex; flex-direction: column; gap: .25rem; font-size: .875rem; }
label.inline { flex-direction: row; align-items: center; gap: .4rem; }
.forgot { align-self: center; font-size: .82rem; color: var(--zfy-muted, #5a6472); }
.hint { color: var(--zfy-muted, #5a6472); margin: 0; font-size: .78rem; }
.setup { color: var(--zfy-accent-ink, #0a5a4a); font-size: .85rem; }
.error { color: var(--zfy-danger, #c6512f); margin: 0; font-size: .875rem; }
.stranded { margin: 0; padding: .6rem .7rem; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 8px; font-size: .85rem; }
.google { display: inline-flex; align-items: center; justify-content: center; gap: .5rem; min-height: 2.5rem; border: 1px solid var(--zfy-line, #d6dde4); background: var(--zfy-surface, #fff); color: inherit; border-radius: 8px; font-weight: 500; }
.google:hover { background: var(--zfy-surface-2, #e9edf1); }
.or { display: flex; align-items: center; gap: .6rem; color: var(--zfy-faint, #8a94a2); font-size: .78rem; }
.or::before, .or::after { content: ''; flex: 1; border-top: 1px solid var(--zfy-line, #d6dde4); }
.local-choice { display: flex; flex-direction: column; align-items: center; gap: .1rem; padding: .6rem; border: 1px dashed var(--zfy-line, #d6dde4); border-radius: 8px; color: inherit; text-decoration: none; }
.local-choice small { color: var(--zfy-muted, #5a6472); font-size: .78rem; text-align: center; }
.local-choice:hover { background: var(--zfy-surface-2, #e9edf1); }
.seg { display: flex; }
.seg :deep(button) { flex: 1; }
.qr-panel { align-items: stretch; text-align: center; }
.qr-panel h1 { justify-content: center; }
.lede { margin: 0; font-size: .875rem; text-align: left; }
.qr { align-self: center; }
.qr-wait { display: block; width: 220px; height: 220px; border-radius: 12px; background: var(--zfy-bg, #f1f4f6); }
</style>
