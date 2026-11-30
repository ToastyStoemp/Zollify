import { ref } from 'vue';
import type { ImportStatus } from '@zollify/shared';
import { deviceId } from '../core/device';
import { flushSecrets, getSecret, secretsReady, setSecret } from '../secure-store';
import { MOVE_REFRESH_KEY, MoveHttpError, MoveSession, signInForMove } from './session';
import { readCleanup, writeCleanup, type MoveCleanup, type MoveState } from './state';

/**
 * Cancelling a move always clears the server: what it got of the shop is
 * taken off it (DELETE /api/sync/import/:id), and the account is empty and
 * open again. When the server cannot be reached the phone writes down that a
 * clean-up is owed and keeps asking - at every start, when the connection
 * comes back, and on a timer that waits longer after each miss - with the
 * cancelled move's refresh token, kept in the secure store under its own key
 * so a new sign-in cannot replace it. Until the server confirms, erasing a
 * customer's name on the phone waits (state.ts moveHoldsServerCopy): the
 * name would stay in the server's copy.
 *
 * The person can give up on it, after a warning that names the server: a
 * server of one's own can be gone for good, and the name erasure would wait
 * forever. Then the copy stays on that server, locked, and the phone says so.
 */

/** The cancelled move's refresh token. Device-local and wiped with the phone-only shop. */
export const CLEANUP_REFRESH_KEY = 'zollify.local.move.cleanup.refresh';

/** The clean-up still owed, for the screens; null when there is none. */
export const moveCleanup = ref<MoveCleanup | null>(readCleanup());

export type CleanupOutcome = 'cleared' | 'owed' | 'signin' | 'refused';

const MIN_WAIT = 30_000;
const MAX_WAIT = 60 * 60_000;
/** The wait before the next try after `attempts` misses: 30 s, 1 min, 2 min, ... at most an hour. */
export const cleanupBackoff = (attempts: number): number => Math.min(MAX_WAIT, MIN_WAIT * 2 ** Math.max(0, attempts - 1));

function store(next: MoveCleanup | null): void {
  writeCleanup(next);
  moveCleanup.value = next;
}

/**
 * Writes down the clean-up a cancelled move owes, and moves its sign-in to
 * the clean-up's own key. Called before anything of the move is forgotten,
 * so a phone killed in between still owes it.
 */
export async function oweCleanup(s: MoveState): Promise<void> {
  await secretsReady();
  const token = getSecret(MOVE_REFRESH_KEY);
  if (token) setSecret(CLEANUP_REFRESH_KEY, token);
  store({ server: s.server, user: s.user, importId: s.importId, heldCopy: s.snapshotAt !== null, since: Date.now(), attempts: 0, lastTriedAt: null, nextAt: 0, problem: null });
  await flushSecrets();
}

async function cleared(): Promise<'cleared'> {
  store(null);
  stopRetries();
  await secretsReady();
  setSecret(CLEANUP_REFRESH_KEY, null);
  await flushSecrets();
  return 'cleared';
}

let running: Promise<CleanupOutcome> | null = null;

/**
 * One try at clearing the server, now. `session`: a fresh sign-in to that
 * server (the password typed again); without it, the kept one.
 */
export function tryCleanup(session?: MoveSession | null): Promise<CleanupOutcome> {
  running ??= attempt(session ?? null).finally(() => (running = null));
  return running;
}

async function attempt(given: MoveSession | null): Promise<CleanupOutcome> {
  let c = readCleanup();
  if (!c) return 'cleared';
  const now = Date.now();
  c = { ...c, attempts: c.attempts + 1, lastTriedAt: now };
  store(c);
  const stop = (problem: 'signin' | 'refused', message: string): CleanupOutcome => {
    store({ ...c!, problem, message });
    stopRetries();
    return problem;
  };
  try {
    const session = given ?? (await MoveSession.resume(c.server, c.user, CLEANUP_REFRESH_KEY));
    if (!session) return stop('signin', 'The sign-in to the sync account ran out. Type its password to clear the server.');
    let id = c.importId;
    if (!id) {
      // Cancelled before the phone heard back that its move had begun: the server says whether this phone holds a lock there.
      const status = await session.call<ImportStatus>('/sync/import/status');
      id = status.state === 'importing' && status.deviceId === (await deviceId()) ? status.importId : null;
    }
    if (id) await session.call(`/sync/import/${encodeURIComponent(id)}`, { method: 'DELETE' });
    return cleared();
  } catch (err) {
    if (err instanceof MoveHttpError) {
      // Nothing of this move is there any more.
      if (err.status === 404) return cleared();
      if (err.status === 401) return stop('signin', 'The sign-in to the sync account ran out. Type its password to clear the server.');
      // Refused for good (not the owner any more, the move already finished there, a request it will not take): asking again changes nothing.
      if (err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) return stop('refused', err.message);
    }
    // Not reached, or the server failed for now: again later.
    store({ ...c, problem: null, message: undefined, nextAt: now + cleanupBackoff(c.attempts) });
    return 'owed';
  }
}

/** Signs in to the clean-up's server again (its kept sign-in ran out) and tries at once. */
export async function cleanupWithPassword(input: { password: string; code?: string; deviceName?: string }): Promise<CleanupOutcome | { error: string; needs2fa?: boolean }> {
  const c = readCleanup();
  if (!c) return 'cleared';
  const answer = await signInForMove(c.server, { email: c.user.email, password: input.password, code: input.code, deviceId: await deviceId(), deviceName: input.deviceName }, CLEANUP_REFRESH_KEY);
  if (!answer.ok) return { error: answer.error, ...(answer.needs2fa ? { needs2fa: true } : {}) };
  const outcome = await tryCleanup(answer.session);
  if (outcome === 'owed') keepCleaningUp();
  return outcome;
}

/**
 * Gives up on the clean-up: the phone stops asking and forgets the sign-in.
 * The copy stays on that server, locked; only whoever runs it can delete it.
 */
export async function abandonCleanup(): Promise<void> {
  await cleared();
}

// ── Trying again by itself ──────────────────────────────────────────────────

let timer: ReturnType<typeof setTimeout> | null = null;
let listening = false;

const onOnline = (): void => void tryCleanup().then(() => keepCleaningUp());

function stopRetries(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  if (listening && typeof window !== 'undefined') window.removeEventListener('online', onOnline);
  listening = false;
}

/**
 * Keeps trying while a clean-up is owed and nothing needs the person: on
 * the back-off timer, and at once when the connection comes back. Called at
 * start (boot.ts, only when one is owed: otherwise nothing here runs) and
 * after a cancel that could not reach the server.
 */
export function keepCleaningUp(): void {
  const c = readCleanup();
  moveCleanup.value = c;
  if (!c || c.problem) {
    stopRetries();
    return;
  }
  if (!listening && typeof window !== 'undefined') {
    window.addEventListener('online', onOnline);
    listening = true;
  }
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void tryCleanup().then(() => keepCleaningUp()), Math.max(0, c.nextAt - Date.now()));
}
