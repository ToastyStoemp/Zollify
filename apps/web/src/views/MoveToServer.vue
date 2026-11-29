<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { currentAccount, deviceId, deviceName, isNative, leaveOnPurpose, loadMove, shellConfirm, type MoveProgress, type MoveSession, type MoveState } from '@zollify/platform';
import { localEnabledModules } from '../lib/local-gating';

/**
 * Settings → Move to a sync account, for a shop on this phone only: the
 * shop, with its sales, goes into a new, empty account on zollify.app or a
 * server of your own (platform move/). Nothing on the phone changes until
 * the very last step, and the phone sells on while the upload runs.
 *
 * Opening this screen reaches nobody: the network is used only once the
 * person signs in, and then only the server they chose.
 */
type Move = Awaited<ReturnType<typeof loadMove>>;
let move: Move | null = null;
const lib = async (): Promise<Move> => (move ??= await loadMove());

const native = isNative();
const serverInput = ref('https://zollify.app');
const insecureAsk = ref('');
const insecureOk = ref('');
const mode = ref<'register' | 'login'>('register');
const email = ref('');
const password = ref('');
const code = ref('');
const needs2fa = ref(false);
const inviteCode = ref('');
const accountName = ref(currentAccount.value?.accountName ?? '');

const state = ref<MoveState | null>(null);
let session: MoveSession | null = null;
const signedIn = ref(false);
const busy = ref(false);
const error = ref<string | null>(null);
const differences = ref<string[]>([]);
const status = ref<string | null>(null);
const progress = ref<MoveProgress | null>(null);
const uploaded = ref(false);
const finishing = ref(false);
const done = ref(false);
let pause: AbortController | null = null;

onMounted(async () => {
  state.value = (await lib()).readMoveState();
  if (state.value) {
    email.value = state.value.user.email;
    mode.value = 'login';
  }
});

const where = computed(() => (state.value ? state.value.server.url || location.origin : native ? serverInput.value : location.origin));
const percent = computed(() => (progress.value?.total ? Math.round((progress.value.sent / progress.value.total) * 100) : 0));
const STEP_WORDS: Record<MoveProgress['step'], string> = {
  backup: 'Making the backup',
  snapshot: 'Getting the shop ready to send',
  upload: 'Sending the shop',
  verify: 'Checking the server holds the same as this phone',
  'catch-up': 'Sending what changed meanwhile',
  details: 'Sending the business profile and receipt details',
  commit: 'Opening the account',
  switch: 'Switching this phone over',
};

function fail(err: unknown): void {
  const e = err as { message?: string; differences?: string[] };
  error.value = e?.message ?? 'Something went wrong. Your shop is unchanged on this phone.';
  differences.value = Array.isArray(e?.differences) ? e.differences : [];
}

/** Signs in (or creates the account), on the side: the app stays a phone-only shop. */
async function signIn(): Promise<void> {
  error.value = null;
  differences.value = [];
  const m = await lib();
  const server = state.value?.server ?? m.moveServer(serverInput.value, { insecureOk: !!insecureOk.value });
  if ('error' in server) {
    error.value = server.error;
    insecureAsk.value = server.insecure ?? '';
    return;
  }
  busy.value = true;
  try {
    const answer =
      mode.value === 'login'
        ? await m.signInForMove(server, { email: email.value, password: password.value, code: code.value, deviceId: await deviceId(), deviceName: (await deviceName().catch(() => undefined)) ?? undefined })
        : await m.registerForMove(server, { email: email.value, password: password.value, accountName: accountName.value, inviteCode: inviteCode.value }, (await import('../lib/captcha')).solveChallenge);
    if (!answer.ok) {
      needs2fa.value = answer.needs2fa === true;
      error.value = answer.error;
      return;
    }
    session = answer.session;
    password.value = '';
    code.value = '';
    await m.chooseAccount(session);
    state.value = m.readMoveState();
    signedIn.value = true;
  } catch (err) {
    fail(err);
  } finally {
    busy.value = false;
  }
}

/** Back after the app was closed: the kept sign-in, or the password again. */
async function resume(): Promise<boolean> {
  if (session) return true;
  const m = await lib();
  session = state.value ? await m.resumeMoveSession(state.value) : null;
  if (!session) {
    error.value = 'The sign-in to the sync account ran out. Type the password again to go on.';
    return false;
  }
  signedIn.value = true;
  return true;
}

const onProgress = (p: MoveProgress): void => void (progress.value = p);

/** Backup first, then the upload. Selling goes on meanwhile. */
async function upload(): Promise<void> {
  error.value = null;
  differences.value = [];
  if (!(await resume())) return;
  const m = await lib();
  busy.value = true;
  pause = new AbortController();
  try {
    if (!state.value?.backup) {
      const toFolder = await m.backupGoesToFolder();
      if (!toFolder && !(await shellConfirm('Before anything leaves this phone, a complete backup is saved. Choose where to keep it.', 'A backup first', { confirm: 'Save the backup', cancel: 'Not now' }))) return;
      progress.value = { step: 'backup', sent: 0, total: 0 };
      await m.backupBeforeMove();
    }
    state.value = await m.uploadShop(session!, onProgress, pause.signal);
    uploaded.value = true;
    status.value = 'The server holds the same as this phone. Finish the move when you are ready - it takes a moment, and selling waits for it.';
  } catch (err) {
    fail(err);
  } finally {
    state.value = m.readMoveState();
    busy.value = false;
    pause = null;
  }
}

function stopUpload(): void {
  pause?.abort();
}

/** The last step: a short screen that blocks selling, then the app starts again as the sync account. */
async function finish(): Promise<void> {
  error.value = null;
  differences.value = [];
  if (!(await resume())) return;
  const ok = await shellConfirm(
    `This phone becomes part of the sync account ${state.value?.user.email ?? ''} on ${where.value}. Selling waits for a moment while the last changes go up and are checked. Going back to a phone-only shop afterwards is not offered.`,
    'Finish the move',
    { confirm: 'Finish the move', cancel: 'Not yet' },
  );
  if (!ok) return;
  const m = await lib();
  finishing.value = true;
  try {
    const result = await m.finishMove(session!, { localModules: localEnabledModules(state.value!.localAccountId), onProgress });
    done.value = true;
    status.value = result.missed.length ? `Moved. Not carried over: ${result.missed.join(', ')} - set them again in Settings.` : 'Moved.';
    setTimeout(() => {
      leaveOnPurpose();
      window.location.hash = '#/home';
      window.location.reload();
    }, 1500);
  } catch (err) {
    finishing.value = false;
    fail(err);
  } finally {
    state.value = m.readMoveState();
  }
}

async function cancel(clearServer: boolean): Promise<void> {
  error.value = null;
  const words = clearServer
    ? 'What was sent is taken off the server, and the account is empty again. Your shop stays on this phone, unchanged.'
    : 'Your shop stays on this phone, unchanged. The server keeps what was sent so far, in its account locked against other devices: start the move again from this phone, or delete that account on the server.';
  if (!(await shellConfirm(words, 'Cancel the move', { confirm: 'Cancel the move', cancel: 'Keep going' }))) return;
  const m = await lib();
  busy.value = true;
  try {
    if (clearServer && !(await resume())) return;
    await m.cancelMove(session, { clearServer });
    state.value = null;
    session = null;
    signedIn.value = false;
    uploaded.value = false;
    progress.value = null;
    status.value = clearServer ? 'The move is cancelled and the server account is empty again.' : 'The move is cancelled on this phone.';
  } catch (err) {
    fail(err);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section class="move">
    <h2>Move to a sync account</h2>
    <p class="hint">
      Takes this shop - products, events, stock, every sale and cash-up - into an account on a server, so other phones and tablets can sell with it and
      nothing is lost with this phone. Only into a new, empty account. Until the last step this phone stays exactly as it is, and you can sell all the while.
    </p>

    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <ul v-if="differences.length" class="diffs">
      <li v-for="d in differences" :key="d">{{ d }}</li>
    </ul>
    <p v-if="status" class="ok" role="status">{{ status }}</p>

    <template v-if="!state || (!signedIn && !state.importId && !state.snapshotAt)">
      <h3>1. The account to move into</h3>
      <label v-if="native && !state">
        <span>Server</span>
        <input v-model="serverInput" type="url" autocomplete="url" inputmode="url" spellcheck="false" />
        <span class="hint">zollify.app, or the address of your own server. The connection is always encrypted (https).</span>
      </label>
      <p v-else class="hint">Server: <strong>{{ where }}</strong></p>
      <p v-if="insecureAsk" class="warn">
        {{ insecureAsk }} is not encrypted. Use it only for a server in your own network.
        <button type="button" class="quiet" @click="insecureOk = insecureAsk; insecureAsk = ''; signIn()">Use it unencrypted</button>
      </p>
      <div class="row tabs" role="tablist">
        <button type="button" role="tab" :aria-selected="mode === 'register'" :class="{ on: mode === 'register' }" @click="mode = 'register'">Create a new account</button>
        <button type="button" role="tab" :aria-selected="mode === 'login'" :class="{ on: mode === 'login' }" @click="mode = 'login'">Sign in to an empty one</button>
      </div>
      <form class="form" @submit.prevent="signIn">
        <label><span>Email</span><input v-model="email" type="email" autocomplete="email" required /></label>
        <label><span>Password</span><input v-model="password" type="password" :autocomplete="mode === 'login' ? 'current-password' : 'new-password'" required minlength="8" /></label>
        <label v-if="mode === 'login' && needs2fa"><span>Authenticator code</span><input v-model="code" inputmode="numeric" autocomplete="one-time-code" maxlength="12" /></label>
        <template v-if="mode === 'register'">
          <label><span>Business name</span><input v-model="accountName" type="text" maxlength="80" /></label>
          <label><span>Invite code (if the server asks for one)</span><input v-model="inviteCode" type="text" autocomplete="off" /></label>
        </template>
        <button type="submit" class="primary" :disabled="busy">{{ busy ? 'Signing in…' : mode === 'register' ? 'Create the account' : 'Sign in' }}</button>
      </form>
      <p class="hint small">You must be the account's owner. Signing in here does not sign this phone in yet: it stays a phone-only shop until the move is finished.</p>
    </template>

    <template v-else>
      <p class="hint">
        Moving into <strong>{{ state.user.email }}</strong> ({{ state.user.accountName }}) on <strong>{{ where }}</strong>.
        <template v-if="state.backup"> Backup made {{ new Date(state.backup.at).toLocaleString() }}{{ state.backup.how === 'folder' ? ' in the backup folder' : '' }}.</template>
      </p>
      <form v-if="!signedIn && !session" class="form" @submit.prevent="signIn">
        <p class="hint">To go on, the sync account's password (kept sign-ins run out).</p>
        <label><span>Password</span><input v-model="password" type="password" autocomplete="current-password" /></label>
        <label v-if="needs2fa"><span>Authenticator code</span><input v-model="code" inputmode="numeric" autocomplete="one-time-code" maxlength="12" /></label>
        <div class="row">
          <button type="button" class="primary" :disabled="busy" @click="password ? signIn() : resume()">Continue</button>
        </div>
      </form>

      <div v-if="progress" class="progress" role="progressbar" :aria-valuenow="percent" aria-valuemin="0" aria-valuemax="100">
        <div class="bar"><span :style="{ width: `${percent}%` }"></span></div>
        <p class="hint">{{ STEP_WORDS[progress.step] }}{{ progress.total ? ` - ${progress.sent} of ${progress.total}` : '' }}</p>
      </div>

      <h3>2. Send the shop</h3>
      <p class="hint">A complete backup is made first. Then the shop goes up piece by piece; if the connection drops, it goes on where it stopped - nothing is sent twice. You can keep selling.</p>
      <div class="row">
        <button v-if="!busy" type="button" :class="uploaded ? '' : 'primary'" @click="upload">{{ state.snapshotAt ? 'Continue sending' : 'Make the backup and send the shop' }}</button>
        <button v-else type="button" @click="stopUpload">Pause</button>
      </div>

      <h3>3. Finish the move</h3>
      <p class="hint">What changed while sending goes up, the server's counts are checked once more against this phone, and the app starts again as the sync account.</p>
      <div class="row">
        <button type="button" :class="uploaded || state.committed ? 'primary' : ''" :disabled="busy || (!uploaded && !state.committed && !state.outboxMark)" @click="finish">Finish the move</button>
      </div>

      <h3>Cancel</h3>
      <div class="row">
        <button type="button" class="quiet danger" :disabled="busy || !!state.committed" @click="cancel(true)">Cancel and empty the server account</button>
        <button type="button" class="quiet" :disabled="busy || !!state.committed" @click="cancel(false)">Cancel on this phone only</button>
      </div>
    </template>

    <h3>Your data on the way</h3>
    <ul class="hint notes">
      <li>Only to the server you chose, encrypted, and only signed in as the account's owner.</li>
      <li>The shop as it is now: a customer's name erased on this phone is not sent. Erasing a name waits while a move is under way.</li>
      <li>After the move the account follows the server's rules for export, retention and erasure, like any other.</li>
    </ul>

    <Teleport to="body">
      <div v-if="finishing" class="finishing" role="alertdialog" aria-modal="true" aria-labelledby="finishing-title">
        <div class="card">
          <h2 id="finishing-title">{{ done ? 'Moved' : 'Finishing the move' }}</h2>
          <p>{{ done ? status : progress ? STEP_WORDS[progress.step] : 'Starting…' }}</p>
          <p v-if="!done" class="hint">Selling waits a moment. Keep the app open.</p>
        </div>
      </div>
    </Teleport>
  </section>
</template>

<style scoped>
.move { display: flex; flex-direction: column; gap: .6rem; max-width: 40rem; }
h2 { margin: 0; font-size: 1.15rem; }
h3 { margin: .8rem 0 0; font-size: .95rem; }
.hint { margin: 0; color: var(--zfy-muted, #5a6472); font-size: .9rem; }
.small { font-size: .8rem; }
.row { display: flex; flex-wrap: wrap; gap: .5rem; align-items: center; }
.form { display: flex; flex-direction: column; gap: .5rem; }
label { display: flex; flex-direction: column; gap: .25rem; font-size: .875rem; }
.tabs button.on { border-color: var(--zfy-accent, #0e7c66); color: var(--zfy-accent-ink, #0a5a4a); font-weight: 600; }
.error { color: var(--zfy-danger, #c6512f); margin: 0; }
.ok { color: var(--zfy-accent-ink, #0a5a4a); margin: 0; }
.warn { color: #b45309; margin: 0; font-size: .875rem; }
.diffs { margin: 0; padding-left: 1.2rem; color: var(--zfy-danger, #c6512f); font-size: .875rem; }
.notes { padding-left: 1.2rem; display: flex; flex-direction: column; gap: .2rem; }
.progress .bar { height: .5rem; background: var(--zfy-line, #d6dde4); border-radius: 999px; overflow: hidden; }
.progress .bar span { display: block; height: 100%; background: var(--zfy-accent, #0e7c66); transition: width .2s; }
.finishing { position: fixed; inset: 0; z-index: 2000; display: grid; place-items: center; padding: 1rem; background: rgba(15, 23, 32, .55); }
.finishing .card { background: var(--zfy-surface, #fff); border-radius: 14px; padding: 1.5rem; max-width: 22rem; display: flex; flex-direction: column; gap: .5rem; }
.finishing h2 { margin: 0; }
.finishing p { margin: 0; }
</style>
