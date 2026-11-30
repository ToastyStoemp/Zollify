import { ref } from 'vue';
import type { AccountSnapshot } from '@zollify/sdk';

/**
 * "Use on this phone only": a shop with no sync server at all.
 *
 * The account lives on this device alone, under an id that starts with
 * `local-`, and the app talks to nothing - not even to a server it might
 * have known before. Every request to a server fails at once with a
 * LocalModeError, before anything leaves the device (session.ts), so a
 * screen that forgot to hide a server feature fails the way it does
 * offline, not by reaching out.
 *
 * It is the Android app's alone: a browser has no app lock in the Keystore,
 * can lose its storage when the browser tidies up, and is not "this phone".
 * In a browser that holds such a shop anyway (a dev build, an APK's storage
 * copied over) the app does not run it: the login screen says so in plain
 * words (localShopOutsideApp) and the shop's data stays where it is,
 * untouched, for the Android app or a backup to take it on.
 *
 * The mode is decided when the app starts, from what this device remembers
 * (`zollify.local-account`), and changes only through startLocalAccount()
 * (and, later, the confirmed move to a sync account), each followed by a
 * full reload. Both the stored mode and the account id say "local": one
 * without the other is not local mode, and a server that ever hands out an
 * id starting with `local-` is refused (applyLogin).
 *
 * This file is loaded at start and stays small; the setup, the app lock and
 * the erasure tools load when they are used.
 */

/** Every local id starts with this; no server id ever may. */
export const LOCAL_ID_PREFIX = 'local-';
/** What this device remembers about its local account. Separate from the server sign-in's `zollify.device-account`. */
export const LOCAL_ACCOUNT_KEY = 'zollify.local-account';
/** The one person in a local account. */
export const LOCAL_OWNER_ID = 'local-owner';

export interface LocalAccountRecord {
  mode: 'local';
  snapshot: AccountSnapshot;
  createdAt: number;
}

/** Thrown, before any network call, by every request to a server while the app runs on this phone only. */
export class LocalModeError extends Error {
  readonly localMode = true as const;
  /** Read like an HTTP error by callers that check `status`: 0, nothing was sent. */
  readonly status = 0;
  constructor(what = 'This') {
    super(`${what} needs a sync account - this app runs on this phone only.`);
    this.name = 'LocalModeError';
  }
}

export function isLocalModeError(err: unknown): err is LocalModeError {
  return !!err && typeof err === 'object' && (err as { localMode?: unknown }).localMode === true;
}

export const isLocalId = (id: string | null | undefined): boolean => typeof id === 'string' && id.startsWith(LOCAL_ID_PREFIX);

/** A local account record as stored, or null when there is none or it does not read as one. */
export function readLocalRecord(): LocalAccountRecord | null {
  try {
    const raw = localStorage.getItem(LOCAL_ACCOUNT_KEY);
    if (!raw) return null;
    const rec = JSON.parse(raw) as Partial<LocalAccountRecord>;
    if (rec?.mode !== 'local' || !rec.snapshot || !isLocalId(rec.snapshot.accountId) || !isLocalId(rec.snapshot.userId)) return null;
    return { mode: 'local', snapshot: { ...rec.snapshot, localOnly: true }, createdAt: typeof rec.createdAt === 'number' ? rec.createdAt : 0 };
  } catch {
    return null;
  }
}

export function writeLocalRecord(record: LocalAccountRecord | null): void {
  try {
    if (record) localStorage.setItem(LOCAL_ACCOUNT_KEY, JSON.stringify(record));
    else localStorage.removeItem(LOCAL_ACCOUNT_KEY);
  } catch {
    /* no storage: a local account cannot be kept here (see startLocalAccount) */
  }
}

/**
 * The Android app (Capacitor), the only place a phone-only shop runs. Read
 * here rather than from native.ts, which imports this file.
 */
export function inAndroidApp(): boolean {
  return (globalThis as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.() === true;
}

/**
 * A phone-only shop stored where it does not run: a browser. Nothing is
 * done with it - not opened, not erased; the login screen says so.
 */
export function localShopOutsideApp(): boolean {
  return !inAndroidApp() && readLocalRecord() !== null;
}

/**
 * True while the app runs on this phone only: in the Android app, with a
 * phone-only shop stored. Fixed for the run: read once, when first asked
 * (the start of the app), from what the device remembers.
 */
let fixed: boolean | null = null;
/** The same, for screens. */
export const localMode = ref(false);

export function isLocalMode(): boolean {
  if (fixed === null) {
    fixed = inAndroidApp() && readLocalRecord() !== null;
    localMode.value = fixed;
  }
  return fixed;
}

/** Tests only: forget what this run decided, as a fresh start would. */
export function resetLocalModeForTests(): void {
  fixed = null;
  localMode.value = false;
}

/** startLocalAccount() only: the record is written and the app reloads into local mode. */
export function enterLocalModeForReload(): void {
  fixed = true;
  localMode.value = true;
}

/** The move to a sync account only (session.ts finishMoveToServer): the record is gone and the app reloads as the server account. */
export function leaveLocalModeForReload(): void {
  fixed = false;
  localMode.value = false;
}

// ── App updates on this phone only ──────────────────────────────────────────

/** The public server a phone-only shop asks for app updates: an anonymous GET, no account, nothing about the shop. */
export const DEFAULT_PUBLIC_HOST = 'https://zollify.app';
const UPDATE_CHECK_KEY = 'zollify.local.updateCheck';

/** On this phone only: may the app ask zollify.app for updates? On unless turned off under Settings → This device. */
export function localUpdateChecks(): boolean {
  try {
    return localStorage.getItem(UPDATE_CHECK_KEY) !== 'off';
  } catch {
    return true;
  }
}

export function setLocalUpdateChecks(on: boolean): void {
  try {
    localStorage.setItem(UPDATE_CHECK_KEY, on ? 'on' : 'off');
  } catch {
    /* no storage: stays as it was for this run */
  }
}

/**
 * The server app updates come from: the device's own server, or on this phone
 * only the public host - or none at all when its update check is off, and
 * then nothing is asked.
 */
export function updateServer(serverUrl: () => string): string {
  if (!isLocalMode()) return serverUrl();
  return localUpdateChecks() ? DEFAULT_PUBLIC_HOST : '';
}
