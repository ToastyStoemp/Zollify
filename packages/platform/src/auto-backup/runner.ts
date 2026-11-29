import { reactive } from 'vue';
import { getAccount } from '../session';
import { logDiagnostic } from '../core/diagnostics';
import { createBackupZip, readBackupFile, type LoadedBackup } from '../core/backup';
import { tillBusy } from './activity';
import { decryptBlob, decryptWithKey, deriveBackupKey, encryptBlob, hasEncryptedTrailer, isEncryptedBackup, WrongPasswordError } from './crypto';
import { breathe, deviceFolder, type BackupFolder, type FolderStatus } from './folder';

export { folderSupported } from './folder';
import { accountSlug, autoBackupName, ownBackups, partialName, pickDeletions, type OwnBackup } from './retention';
import { decide, gate, reminder, type AutoBackupState, type BackupReason, type Reminder } from './schedule';
import { currentChange, loadKey, loadState, saveKey, updateState } from './state';
import { backupNotice } from './start';

/**
 * Automatic backups: the app's own Backup & restore, run by itself into a
 * folder the person picked (folder.ts). Loaded only when one is due or the
 * settings screen opens - nothing of it is in the start-up bundle.
 *
 * One run: build the same zip as "Export a backup" (photos included), lock it
 * with the password when one is set, write it under a temporary name, check
 * what landed (size, the zip's first and last bytes), give it its real name,
 * then delete this account's own old automatic backups beyond the newest
 * seven (and the newest of each of the last five days). Every step can be
 * stopped; a stopped or failed write leaves no file that looks like a backup.
 */

export type Outcome =
  | { kind: 'done'; name: string; size: number; at: number }
  | { kind: 'skipped'; why: string }
  | { kind: 'failed'; message: string }
  | { kind: 'cancelled' };

/** What the settings screen shows while a backup runs. */
export const autoBackupRun = reactive<{ running: boolean; reason: BackupReason | null; waiting: string | null; outcome: Outcome | null }>({
  running: false,
  reason: null,
  waiting: null,
  outcome: null,
});

/** Lets the page answer between two steps - longer when it is busy drawing. */
const idle = (): Promise<void> =>
  new Promise((resolve) => {
    const ric = (globalThis as { requestIdleCallback?: (cb: () => void, o: { timeout: number }) => number }).requestIdleCallback;
    if (ric) ric(() => resolve(), { timeout: 500 });
    else void breathe().then(resolve);
  });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const isAbort = (err: unknown): boolean => err instanceof DOMException && err.name === 'AbortError';
const unreachable = (err: unknown): boolean => (err as { code?: string } | null)?.code === 'UNREACHABLE';
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function battery(): Promise<{ level: number; charging: boolean } | null> {
  try {
    const nav = navigator as Navigator & { getBattery?: () => Promise<{ level: number; charging: boolean }> };
    const b = await nav.getBattery?.();
    return b ? { level: b.level, charging: b.charging } : null;
  } catch {
    return null;
  }
}

/**
 * Checks a written file is a whole backup: the size that was sent, and the
 * zip's local-header start and end-of-directory record (a locked file's
 * marker and end marker). A cut-off write fails both.
 */
export async function verifyWritten(folder: BackupFolder, name: string, size: number, encrypted: boolean): Promise<string | null> {
  const p = await folder.peek(name, 22);
  if (p.size !== size) return `wrote ${p.size} of ${size} bytes`;
  if (encrypted) return isEncryptedBackup(p.head) && hasEncryptedTrailer(p.tail) ? null : 'the locked file is incomplete';
  const zipStart = p.head[0] === 0x50 && p.head[1] === 0x4b && p.head[2] === 0x03 && p.head[3] === 0x04;
  const zipEnd = p.tail.length === 22 && p.tail[0] === 0x50 && p.tail[1] === 0x4b && p.tail[2] === 0x05 && p.tail[3] === 0x06;
  return zipStart && zipEnd ? null : 'the zip is incomplete';
}

export interface RunOptions {
  signal?: AbortSignal;
  folder?: BackupFolder | null;
  now?: () => number;
  /** Tests: what the battery and the till report. */
  conditions?: { busy?: () => false | string; battery?: () => Promise<{ level: number; charging: boolean } | null> };
}

/** One backup, now, if `reason` and the device allow it. */
export async function runBackup(reason: BackupReason, opts: RunOptions = {}): Promise<Outcome> {
  const now = opts.now ?? Date.now;
  const account = getAccount();
  if (!account) return { kind: 'skipped', why: 'signed-out' };
  const folder = opts.folder === undefined ? deviceFolder() : opts.folder;
  if (!folder) return { kind: 'skipped', why: 'no-folder-support' };
  const accountId = account.accountId;

  const state = await loadState(accountId);
  const change = await currentChange(accountId);
  const decision = decide({ now: now(), reason, state, change });
  if (!decision.run) return { kind: 'skipped', why: decision.why };

  let status: FolderStatus;
  try {
    status = await folder.status();
  } catch (err) {
    return fail(accountId, message(err), unreachable(err));
  }
  if (!status.configured || !status.reachable || !status.writable) return fail(accountId, 'The backup folder is no longer reachable - pick it again.', true);

  const g = gate(reason, {
    busy: (opts.conditions?.busy ?? tillBusy)(),
    powerSave: status.powerSave,
    battery: await (opts.conditions?.battery ?? battery)(),
    freeBytes: status.freeBytes,
    lastSize: state.last?.size ?? null,
  });
  if (!g.go) {
    if (g.why === 'storage') return fail(accountId, 'Not enough free space in the backup folder.');
    return { kind: 'skipped', why: g.why };
  }

  const slug = state.folder?.slug ?? accountSlug(account.accountName);
  const encrypted = state.encrypted;
  const name = autoBackupName(slug, new Date(now()), encrypted);
  const temp = partialName(name);
  const signal = opts.signal;
  try {
    const key = encrypted ? await loadKey(accountId) : null;
    if (encrypted && !key) return fail(accountId, 'The backup password is missing on this device - set it again.');

    const { blob: zip } = await createBackupZip(undefined, { signal, yieldBetween: idle });
    const blob = key ? await encryptBlob(zip, key, { signal, yieldBetween: idle }) : zip;

    await folder.write(temp, blob, signal);
    const problem = await verifyWritten(folder, temp, blob.size, encrypted);
    if (problem) {
      await folder.remove(temp).catch(() => undefined);
      return fail(accountId, `The written backup did not check out (${problem}).`);
    }
    if (signal?.aborted) throw new DOMException('The backup was cancelled.', 'AbortError');
    await folder.rename(temp, name);
    const files = await folder.list();
    const landed = files.find((f) => f.name === name);
    if (!landed || landed.size !== blob.size) return fail(accountId, 'The backup did not appear in the folder under its name.');

    const at = now();
    await updateState(accountId, () => ({ last: { at, seq: change?.seq ?? 0, name, size: blob.size }, failure: null }));
    // Old ones go only once the new one is in place.
    for (const doomed of pickDeletions(files, slug, state.keep, name)) await folder.remove(doomed).catch(() => undefined);
    logDiagnostic(`auto-backup: wrote ${name} (${blob.size} bytes, ${reason})`);
    return { kind: 'done', name, size: blob.size, at };
  } catch (err) {
    await folder.remove(temp).catch(() => undefined);
    if (isAbort(err)) return { kind: 'cancelled' };
    return fail(accountId, message(err), unreachable(err));
  }
}

async function fail(accountId: string, text: string, isUnreachable = false): Promise<Outcome> {
  logDiagnostic(`auto-backup failed: ${text}`);
  await updateState(accountId, () => ({ failure: { at: Date.now(), message: text, ...(isUnreachable ? { unreachable: true } : {}) } })).catch(() => undefined);
  return { kind: 'failed', message: text };
}

// ── The scheduler ───────────────────────────────────────────────────────────

const PRIORITY: Record<BackupReason, number> = { manual: 3, 'day-end': 2, start: 1, resume: 1 };
/** How often a backup that is due looks whether the till has gone quiet. */
const IDLE_POLL_MS = 10_000;
/** While one runs: how often it looks whether someone started selling. */
const WATCH_MS = 1_000;
/** After giving way to a sale, how long before it tries again. */
const RETRY_MS = 60_000;

let pending: BackupReason | null = null;
let looping = false;
let current: AbortController | null = null;
let stopped = false;

/**
 * Asks for a backup. Automatic reasons wait for a quiet till and give way to
 * a sale; "manual" runs at once and is only stopped by cancelBackup().
 */
export async function requestBackup(reason: BackupReason): Promise<Outcome> {
  stopped = false;
  if (reason === 'manual') {
    current?.abort();
    while (autoBackupRun.running) await sleep(100);
    return runTracked('manual', new AbortController(), false);
  }
  if (!pending || PRIORITY[reason] > PRIORITY[pending]) pending = reason;
  if (!looping) void loop();
  return { kind: 'skipped', why: 'queued' };
}

async function loop(): Promise<void> {
  looping = true;
  try {
    while (pending && !stopped) {
      const reason = pending;
      // Nothing to do (unchanged, no folder, recent): forget it without waiting for a quiet moment.
      const account = getAccount();
      if (!account) break;
      const state = await loadState(account.accountId);
      const verdict = decide({ now: Date.now(), reason, state, change: await currentChange(account.accountId) });
      if (!verdict.run) {
        if (pending === reason) pending = null;
        await refreshReminder();
        break;
      }
      let busy = tillBusy();
      while (busy && !stopped) {
        autoBackupRun.waiting = busy;
        await sleep(IDLE_POLL_MS);
        busy = tillBusy();
      }
      autoBackupRun.waiting = null;
      if (stopped) break;
      await idle();
      pending = null;
      const outcome = await runTracked(reason, new AbortController(), true);
      if (outcome.kind === 'cancelled' && !stopped) {
        if (!pending || PRIORITY[reason] > PRIORITY[pending]) pending = reason;
        await sleep(RETRY_MS);
      }
    }
  } catch (err) {
    logDiagnostic(`auto-backup scheduler: ${message(err)}`);
  } finally {
    looping = false;
    autoBackupRun.waiting = null;
  }
}

async function runTracked(reason: BackupReason, controller: AbortController, givesWay: boolean): Promise<Outcome> {
  current = controller;
  autoBackupRun.running = true;
  autoBackupRun.reason = reason;
  // An automatic backup stops the moment someone sells: a cart or a sale - not a mere tap.
  const watch = givesWay
    ? setInterval(() => {
        const busy = tillBusy();
        if (busy === 'cart' || busy === 'sale') controller.abort();
      }, WATCH_MS)
    : undefined;
  try {
    const outcome = await runBackup(reason, { signal: controller.signal });
    autoBackupRun.outcome = outcome;
    return outcome;
  } finally {
    clearInterval(watch);
    current = null;
    autoBackupRun.running = false;
    autoBackupRun.reason = null;
    void refreshReminder();
  }
}

/** Stops the backup that is running (the half-written file is removed) and forgets any that waits. */
export function cancelBackup(): void {
  pending = null;
  current?.abort();
}

/** Signing out: nothing more runs. */
export function stopScheduler(): void {
  stopped = true;
  cancelBackup();
}

// ── The reminder ────────────────────────────────────────────────────────────

/** Works out the notice for Home and Settings, and puts it where both read it. */
export async function refreshReminder(now = Date.now()): Promise<Reminder> {
  const account = getAccount();
  if (!account) return (backupNotice.value = null);
  const state = await loadState(account.accountId);
  const folder = deviceFolder();
  let folderOk: boolean | null = null;
  if (folder && state.folder) {
    try {
      const s = await folder.status();
      folderOk = s.configured && s.reachable && s.writable;
    } catch (err) {
      folderOk = unreachable(err) ? false : null;
    }
  }
  const next = reminder({ now, state, change: await currentChange(account.accountId), folderSupported: !!folder, folderOk });
  backupNotice.value = next;
  return next;
}

// ── For the settings screen ─────────────────────────────────────────────────

function requireAccount() {
  const account = getAccount();
  if (!account) throw new Error('Signed out.');
  return account;
}

export async function readState(): Promise<AutoBackupState> {
  return loadState(requireAccount().accountId);
}

/** The system folder picker; the choice is remembered, and the first backup is made right away by the caller. */
export async function chooseFolder(): Promise<{ picked: boolean; name: string }> {
  const account = requireAccount();
  const folder = deviceFolder();
  if (!folder) throw new Error('Automatic backups to a folder need the Android app.');
  const r = await folder.pick();
  if (r.picked) {
    await updateState(account.accountId, (s) => ({
      folder: { name: r.name, pickedAt: Date.now(), slug: s.folder?.slug ?? accountSlug(account.accountName) },
      enabled: true,
      failure: null,
    }));
    void refreshReminder();
  }
  return r;
}

export async function setEnabled(on: boolean): Promise<void> {
  const account = requireAccount();
  await updateState(account.accountId, () => ({ enabled: on }));
  if (!on) cancelBackup();
  void refreshReminder();
}

/** Sets the password automatic backups are locked with, or none (null). Backups already written keep theirs. */
export async function setBackupPassword(password: string | null): Promise<void> {
  const account = requireAccount();
  if (password) {
    const key = await deriveBackupKey(password);
    await saveKey(account.accountId, key);
    await updateState(account.accountId, () => ({ encrypted: true }));
  } else {
    await saveKey(account.accountId, null);
    await updateState(account.accountId, () => ({ encrypted: false }));
  }
}

/** A backup exported by hand counts for the reminder too. */
export async function noteManualBackup(): Promise<void> {
  const account = getAccount();
  if (!account) return;
  const change = await currentChange(account.accountId);
  await updateState(account.accountId, () => ({ manual: { at: Date.now(), seq: change?.seq ?? 0 } }));
  void refreshReminder();
}

/** This account's backups in the folder, newest first. */
export async function folderBackups(): Promise<OwnBackup[]> {
  const account = requireAccount();
  const folder = deviceFolder();
  if (!folder) return [];
  const state = await loadState(account.accountId);
  const slug = state.folder?.slug ?? accountSlug(account.accountName);
  return ownBackups(await folder.list(), slug);
}

export class PasswordNeededError extends Error {
  constructor() {
    super('This backup is locked with a password.');
  }
}

/**
 * Opens a locked backup: with the key this device keeps when it fits, else
 * with `password`. No password and no fitting key: PasswordNeededError.
 */
export async function unlockBackup(blob: Blob, password?: string): Promise<Blob> {
  const head = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
  if (!isEncryptedBackup(head)) return blob;
  if (password) return decryptBlob(blob, password);
  const account = getAccount();
  const stored = account ? await loadKey(account.accountId) : null;
  if (stored) {
    try {
      return await decryptWithKey(blob, stored.key);
    } catch (err) {
      if (!(err instanceof WrongPasswordError)) throw err;
    }
  }
  throw new PasswordNeededError();
}

/** Reads one of this account's backups from the folder, ready for inspectBackup/restoreBackup. */
export async function loadFolderBackup(name: string, password?: string): Promise<LoadedBackup> {
  const folder = deviceFolder();
  if (!folder) throw new Error('No backup folder on this device.');
  const blob = await folder.read(name);
  return readBackupFile(await unlockBackup(blob, password));
}
