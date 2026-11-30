import { logDiagnostic } from './core/diagnostics';

/**
 * Secrets on the device: the Android refresh token, shared-till grants and
 * the offline PIN and badge checks.
 *
 * In the Android app (from 6.0) they live in the SecureStore plugin
 * (SecureStorePlugin.kt): AES-256-GCM with a key held in the Android
 * Keystore, ciphertext in a private file that never goes into a backup. On
 * the web, and in an older APK without the plugin, they stay in localStorage
 * exactly as before - this module must behave identically there, because the
 * web layer reaches old APKs through live updates.
 *
 * What this protects against: backups and device transfers, other apps,
 * someone copying the app's files off a rooted or seized device, and the
 * secrets turning up in a WebView storage dump. What it does not: a hostile
 * module running in this page can call the plugin as easily as we can - code
 * in this origin is trusted by design (see SECURITY.md).
 *
 * The rule above all: a misbehaving Keystore must never sign a seller out or
 * lose a till grant. Every failure falls back to localStorage, keeps the
 * value, and leaves a diagnostic; only a value that is present but cannot be
 * decrypted any more (the key is gone) is lost, and that means "signed out",
 * never "sales lost" - the sales live in IndexedDB, untouched by any of this.
 *
 * Reads are synchronous (callers such as the till lock read grants in the
 * middle of synchronous code), so the store keeps an in-memory copy, loaded
 * once by secretsReady(). Until it is loaded, reads go to localStorage, which
 * is where every secret is on the first start after the update anyway.
 */

/** The plugin's surface, as SecureStorePlugin.kt implements it. */
export interface NativeSecureStore {
  /** Every entry that decrypts; `unreadable` counts the ones that did not. */
  getAll(): Promise<{ values: Record<string, string>; unreadable?: number }>;
  get(opts: { key: string }): Promise<{ value: string | null }>;
  set(opts: { key: string; value: string }): Promise<void>;
  remove(opts: { key: string }): Promise<void>;
  clear(): Promise<void>;
}

/** Keys that hold a secret. Everything else in localStorage is not touched here. */
// zollify.local.move.refresh: the sign-in of a phone-only shop's move to a sync account (move/session.ts).
const SECRET_KEYS: RegExp[] = [/^zollify\.refreshToken$/, /^zollify\.till\.(grants|offline|badges)\./, /^zollify\.local\.lock$/, /^zollify\.local\.move\.refresh$/];

export function isSecretKey(key: string): boolean {
  return SECRET_KEYS.some((re) => re.test(key));
}

/** 'legacy': localStorage, as before (web, old APK, Keystore failure). 'native': the plugin. */
export type SecureMode = 'pending' | 'legacy' | 'native';

/** How long the plugin may take to answer at start before we carry on without it. */
export const OPEN_TIMEOUT_MS = 8_000;

let mode: SecureMode = 'pending';
/** True when the plugin is there but did not answer or failed - nothing stored there can be read this run. */
let degraded = false;
let plugin: NativeSecureStore | null = null;
const mirror = new Map<string, string>();
let opening: Promise<void> | null = null;
/** Writes to the plugin run one after another, in the order they were made. */
let queue: Promise<void> = Promise.resolve();

// ── localStorage, wrapped: private mode and full storage throw ───────────────

function lsGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function lsSet(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* no storage: the in-memory copy still serves this session */
  }
}
function lsRemove(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    /* no storage */
  }
}
function lsSecretKeys(): string[] {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && isSecretKey(k)) keys.push(k);
    }
    return keys;
  } catch {
    return [];
  }
}

// ── Finding the plugin ──────────────────────────────────────────────────────

interface CapacitorLike {
  isNativePlatform?: () => boolean;
  isPluginAvailable?: (name: string) => boolean;
  Plugins?: Record<string, unknown>;
}

/** The SecureStore plugin, or null on the web and in an APK built before it existed. */
export function findSecureStore(): NativeSecureStore | null {
  const cap = (globalThis as { Capacitor?: CapacitorLike }).Capacitor;
  if (!cap || cap.isNativePlatform?.() !== true) return null;
  if (typeof cap.isPluginAvailable === 'function' && !cap.isPluginAvailable('SecureStore')) return null;
  const p = cap.Plugins?.SecureStore as Partial<NativeSecureStore> | undefined;
  return p && typeof p.getAll === 'function' && typeof p.set === 'function' ? (p as NativeSecureStore) : null;
}

const describe = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function note(message: string): void {
  try {
    logDiagnostic(`secure store: ${message}`);
  } catch {
    /* diagnostics must never break storage */
  }
}

// ── Opening and migrating ───────────────────────────────────────────────────

function withLimit<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
    work.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/**
 * Takes over what the plugin holds, then every secret still in localStorage -
 * which wins, because a copy there is either not migrated yet or a write the
 * plugin refused, and so newer. Synchronous from here on, so no write made
 * meanwhile can slip between the copy and the switch.
 */
function adopt(values: Record<string, string>): string[] {
  mirror.clear();
  for (const [k, v] of Object.entries(values)) if (isSecretKey(k) && typeof v === 'string') mirror.set(k, v);
  const pending = lsSecretKeys();
  for (const k of pending) {
    const v = lsGet(k);
    if (v !== null) mirror.set(k, v);
  }
  mode = 'native';
  return pending;
}

/**
 * Moves one secret from localStorage into the plugin: write, read it back,
 * and only when the copy matches delete the old one. Any failure keeps the
 * localStorage copy, so the next start tries again and nothing is lost.
 */
async function migrate(store: NativeSecureStore, key: string): Promise<void> {
  const value = mirror.get(key);
  if (value === undefined) return;
  try {
    await store.set({ key, value });
    const back = await store.get({ key });
    if (back?.value !== value) {
      note(`read-back of ${key} did not match - kept in localStorage`);
      return;
    }
    // Only if nothing changed it meanwhile: a newer value stays where it is.
    if (lsGet(key) === value && mirror.get(key) === value) lsRemove(key);
  } catch (err) {
    note(`could not move ${key} (${describe(err)}) - kept in localStorage`);
  }
}

async function open(): Promise<void> {
  const store = findSecureStore();
  if (!store) {
    mode = 'legacy';
    return;
  }
  let answer: { values: Record<string, string>; unreadable?: number };
  try {
    answer = await withLimit(store.getAll(), OPEN_TIMEOUT_MS);
  } catch (err) {
    // The Keystore misbehaved: carry on exactly as an old APK would.
    mode = 'legacy';
    degraded = true;
    note(`unavailable, using localStorage (${describe(err)})`);
    return;
  }
  plugin = store;
  if (answer.unreadable) note(`${answer.unreadable} entr${answer.unreadable === 1 ? 'y' : 'ies'} could not be decrypted (key lost?) - treated as not stored`);
  const pending = adopt(answer.values ?? {});
  for (const key of pending) enqueue(() => migrate(store, key));
}

/** Loads the store once. Never rejects: on any failure secrets stay in localStorage. */
export function secretsReady(): Promise<void> {
  if (!opening) opening = open().catch((err: unknown) => {
    mode = 'legacy';
    degraded = true;
    note(`failed to open (${describe(err)})`);
  });
  return opening;
}

// ── Reading and writing ─────────────────────────────────────────────────────

function enqueue(job: () => Promise<void>): void {
  queue = queue.then(job, job);
}

/** Puts a secret's current in-memory value into the plugin; on failure into localStorage, so it is never lost. */
async function persist(store: NativeSecureStore, key: string): Promise<void> {
  const value = mirror.get(key);
  try {
    if (value === undefined) await store.remove({ key });
    else await store.set({ key, value });
    if (mirror.get(key) === value) lsRemove(key);
  } catch (err) {
    if (value !== undefined && mirror.get(key) === value) lsSet(key, value);
    note(`could not ${value === undefined ? 'remove' : 'save'} ${key} (${describe(err)})${value === undefined ? '' : ' - kept in localStorage'}`);
  }
}

export function getSecret(key: string): string | null {
  if (mode === 'native') return mirror.get(key) ?? null;
  return lsGet(key);
}

/** Saves (or with null, removes) a secret. The in-memory copy changes at once; the device copy follows. */
export function setSecret(key: string, value: string | null): void {
  if (mode !== 'native' || !plugin) {
    // Not loaded yet, or no plugin: localStorage, as before. A value written
    // before loading finishes is picked up by adopt() and moved then.
    if (value === null) lsRemove(key);
    else lsSet(key, value);
    return;
  }
  if (value === null) {
    mirror.delete(key);
    lsRemove(key);
  } else mirror.set(key, value);
  const store = plugin;
  enqueue(() => persist(store, key));
}

/** Resolves once every write made so far has reached the device. Never rejects. */
export function flushSecrets(): Promise<void> {
  return queue.then(
    () => undefined,
    () => undefined,
  );
}

/** Forgets every secret on this device: the plugin's file and any localStorage copy. */
export async function clearSecrets(): Promise<void> {
  await secretsReady();
  mirror.clear();
  for (const k of lsSecretKeys()) lsRemove(k);
  const store = plugin ?? findSecureStore();
  if (!store) return;
  await flushSecrets();
  try {
    await store.clear();
  } catch (err) {
    note(`could not clear (${describe(err)})`);
  }
}

/** Removes every secret whose key starts with one of these prefixes. */
export function removeSecretsWithPrefix(prefixes: string[]): void {
  const keys = new Set<string>(lsSecretKeys());
  for (const k of mirror.keys()) keys.add(k);
  for (const k of keys) if (prefixes.some((p) => k.startsWith(p))) setSecret(k, null);
}

/** Where secrets are kept right now, for the This device screen and for tests. */
export function secureStoreMode(): SecureMode {
  return mode;
}

/**
 * True when the plugin is in this APK but could not be used this run. A
 * missing refresh token then means "could not read it", not "never had one" -
 * so it must not be taken as the server's refusal (see session.ts).
 */
export function secureStoreDegraded(): boolean {
  return degraded;
}

/** Tests only: forget everything loaded, as a fresh app start would. */
export function resetSecureStoreForTests(): void {
  mode = 'pending';
  degraded = false;
  plugin = null;
  mirror.clear();
  opening = null;
  queue = Promise.resolve();
}
