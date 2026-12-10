import { flushSecrets, getSecret, secretsReady, setSecret } from '@zollify/platform';
import { APP_LOCK_SETTINGS_KEY, appLock, type AppLockSettings } from './app-lock-state';

/**
 * The app lock of a phone-only shop: nobody who picks the phone up gets at
 * the sales without the owner's PIN or the phone's own screen lock.
 *
 * There is no server to check a PIN against or to count wrong guesses, so
 * the phone does both. The PIN is never stored: only a PBKDF2 hash of it with
 * a random salt, in the secure store (Keystore-encrypted in the app, see
 * platform secure-store.ts), together with the count of wrong tries. From the
 * third wrong PIN in a row each try waits longer - 30 seconds, doubling, at
 * most 15 minutes - and a restart does not reset it. Nothing is ever erased
 * for wrong PINs: the sales on the phone are the shop's only copy.
 *
 * Loaded when the app lock starts (boot.ts) or is set up; the switch that
 * decides whether the first frame is locked is in app-lock-state.ts.
 */

const CHECK_KEY = 'zollify.local.lock';
const ITERATIONS = 210_000;
const FREE_TRIES = 3;
const FIRST_WAIT_MS = 30_000;
const LONGEST_WAIT_MS = 15 * 60_000;

interface PinCheck {
  salt: string;
  hash: string;
  iterations: number;
  misses: number;
  waitUntil: number;
}

// ── The PIN ─────────────────────────────────────────────────────────────────

/** Why a PIN will not do, or null. Digits only: it is typed on a till, often with one thumb. */
export function pinProblem(pin: string): string | null {
  if (!/^\d{4,12}$/.test(pin)) return 'Use 4 to 12 digits.';
  if (/^(\d)\1+$/.test(pin)) return 'Not the same digit over and over - it is the first thing anyone tries.';
  if ('01234567890'.includes(pin) || '09876543210'.includes(pin)) return 'Not a run like 1234 - it is the first thing anyone tries.';
  return null;
}

/** How long to wait before the next try, after this many wrong ones in a row. */
export function waitAfter(misses: number): number {
  if (misses < FREE_TRIES) return 0;
  return Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** (misses - FREE_TRIES));
}

const hex = (buf: ArrayBuffer): string => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

async function derive(pin: string, salt: string, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations }, key, 256));
}

function readCheck(): PinCheck | null {
  try {
    const raw = JSON.parse(getSecret(CHECK_KEY) ?? 'null') as Partial<PinCheck> | null;
    if (!raw || typeof raw.salt !== 'string' || typeof raw.hash !== 'string') return null;
    return { salt: raw.salt, hash: raw.hash, iterations: Number(raw.iterations) || ITERATIONS, misses: Number(raw.misses) || 0, waitUntil: Number(raw.waitUntil) || 0 };
  } catch {
    return null;
  }
}

function writeCheck(check: PinCheck | null): void {
  setSecret(CHECK_KEY, check ? JSON.stringify(check) : null);
}

/** Whether a PIN is set on this phone. */
export async function hasPin(): Promise<boolean> {
  await secretsReady();
  return readCheck() !== null;
}

/** Sets (or replaces) the PIN. Resolves once it is on the device. */
export async function setPin(pin: string): Promise<void> {
  const problem = pinProblem(pin);
  if (problem) throw new Error(problem);
  await secretsReady();
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)).buffer);
  writeCheck({ salt, hash: await derive(pin, salt, ITERATIONS), iterations: ITERATIONS, misses: 0, waitUntil: 0 });
  await flushSecrets();
}

export type PinAnswer = { ok: true } | { ok: false; misses: number; waitMs: number };

/** Checks a PIN, counting wrong ones and making the next try wait. */
export async function checkPin(pin: string, now = Date.now()): Promise<PinAnswer> {
  await secretsReady();
  const check = readCheck();
  if (!check) return { ok: false, misses: 0, waitMs: 0 };
  if (now < check.waitUntil) return { ok: false, misses: check.misses, waitMs: check.waitUntil - now };
  const hash = await derive(pin, check.salt, check.iterations);
  if (hash === check.hash) {
    if (check.misses || check.waitUntil) writeCheck({ ...check, misses: 0, waitUntil: 0 });
    await flushSecrets();
    return { ok: true };
  }
  const misses = check.misses + 1;
  const waitMs = waitAfter(misses);
  writeCheck({ ...check, misses, waitUntil: waitMs ? now + waitMs : 0 });
  await flushSecrets();
  return { ok: false, misses, waitMs };
}

/** How long until the PIN may be tried again; 0 now. */
export async function pinWait(now = Date.now()): Promise<number> {
  await secretsReady();
  const check = readCheck();
  return check ? Math.max(0, check.waitUntil - now) : 0;
}

// ── The phone's own screen lock ─────────────────────────────────────────────

interface DeviceLockPlugin {
  /** True when the phone has a screen lock (PIN, pattern, password, fingerprint) Android can ask for. */
  isAvailable(): Promise<{ available: boolean }>;
  authenticate(opts: { title: string; description: string }): Promise<{ ok: boolean }>;
}

function deviceLock(): DeviceLockPlugin | null {
  const c = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean; isPluginAvailable?: (n: string) => boolean; Plugins?: Record<string, unknown> } }).Capacitor;
  if (!c || c.isNativePlatform?.() !== true) return null;
  if (typeof c.isPluginAvailable === 'function' && !c.isPluginAvailable('DeviceLock')) return null;
  return (c.Plugins?.DeviceLock as DeviceLockPlugin | undefined) ?? null;
}

/** False in a browser, in an app from before 6.x's DeviceLock plugin, and on a phone with no screen lock set. */
export async function systemLockAvailable(): Promise<boolean> {
  const plugin = deviceLock();
  if (!plugin) return false;
  try {
    return (await plugin.isAvailable()).available === true;
  } catch {
    return false;
  }
}

/** Asks Android for the phone's screen lock; true when the person passed it. */
export async function confirmWithSystemLock(description = 'Unlock Zollify'): Promise<boolean> {
  const plugin = deviceLock();
  if (!plugin) return false;
  try {
    return (await plugin.authenticate({ title: 'Zollify', description })).ok === true;
  } catch {
    return false;
  }
}

/**
 * "Forgot PIN": the phone's screen lock stands in for the PIN once, so a new
 * one can be set. False when the phone has none (then a forgotten PIN stays
 * forgotten, as the setup says) or the person did not pass it. The wrong-PIN
 * count is not touched here; setting the new PIN starts it again.
 */
export async function resetPinWithSystemLock(): Promise<boolean> {
  if (!(await systemLockAvailable())) return false;
  return confirmWithSystemLock('Confirm it is you to choose a new Zollify PIN');
}

// ── Settings and the lock itself ────────────────────────────────────────────

export function saveAppLockSettings(next: AppLockSettings): void {
  appLock.settings = { ...next };
  try {
    localStorage.setItem(APP_LOCK_SETTINGS_KEY, JSON.stringify(next));
  } catch {
    /* no storage: on for this run only */
  }
}

/** Turns the lock on with a PIN (setting it first), or with the phone's screen lock. */
export async function enableAppLock(method: 'pin' | 'system', pin?: string): Promise<void> {
  if (method === 'pin') {
    if (!pin) throw new Error('Choose a PIN first.');
    await setPin(pin);
  } else if (!(await systemLockAvailable())) throw new Error('This phone has no screen lock to use - set one in Android settings, or use a PIN.');
  saveAppLockSettings({ ...appLock.settings, enabled: true, method });
}

/** Turns the lock off; the PIN check goes with it. Asked for the PIN or screen lock first by the caller. */
export function disableAppLock(): void {
  writeCheck(null);
  saveAppLockSettings({ ...appLock.settings, enabled: false });
}

let lastActivity = Date.now();
let hiddenAt = 0;
let timer: ReturnType<typeof setInterval> | undefined;
/** Back from the background after this long: locked, as if it had been idle. */
const AWAY_MS = 60_000;

const touch = (): void => {
  lastActivity = Date.now();
};
const onVisibility = (): void => {
  if (document.visibilityState === 'hidden') hiddenAt = Date.now();
  else if (hiddenAt && Date.now() - hiddenAt >= AWAY_MS) lockApp();
};

export function lockApp(): void {
  if (appLock.settings.enabled) appLock.locked = true;
}

export function unlockApp(): void {
  appLock.locked = false;
  lastActivity = Date.now();
}

/** Starts watching for idle time and for the app coming back to the front. Calling again is harmless. */
export function startAppLock(): void {
  if (timer || typeof window === 'undefined') return;
  for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const) window.addEventListener(ev, touch, { passive: true });
  document.addEventListener('visibilitychange', onVisibility);
  timer = setInterval(() => {
    const s = appLock.settings;
    if (!s.enabled || appLock.locked || s.idleMinutes <= 0) return;
    if (Date.now() - lastActivity >= s.idleMinutes * 60_000) lockApp();
  }, 5_000);
}
