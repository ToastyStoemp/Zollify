import { localIsoDay } from '@zollify/shared';

/**
 * When an automatic backup runs, and when the app says one is overdue.
 * Pure decisions only - the runner and the screens call these with what
 * they read, so every rule here is tested without a device.
 */

export const DAY_MS = 24 * 60 * 60 * 1000;
/** A backup older than this is renewed at the next start or return to the app, if anything changed. */
export const MAX_AGE_MS = DAY_MS;
/** No backup for this long, with changes since: the reminder shows. */
export const REMIND_AFTER_MS = 3 * DAY_MS;

/**
 * Why a backup was asked for:
 * - `day-end`: the event day ended - the cash-up was counted, or the till's event was closed;
 * - `start` / `resume`: the app started, or came back to the front (also checked every hour);
 * - `manual`: "Back up now".
 */
export type BackupReason = 'day-end' | 'start' | 'resume' | 'manual';

/** The newest change on this device: the outbox's last op (its number only ever grows). */
export interface ChangeMarker {
  seq: number;
  ts: number;
}

export interface BackupRecord {
  at: number;
  /** The outbox op number the backup covered. */
  seq: number;
}

export interface AutoBackupState {
  enabled: boolean;
  /** Set once a folder was picked, on this device. */
  folder: { name: string; pickedAt: number; slug?: string } | null;
  keep: number;
  /** Automatic backups are locked with a password (its key is stored separately). */
  encrypted: boolean;
  /** The last automatic backup that was written and checked. */
  last: (BackupRecord & { name: string; size: number }) | null;
  /** The last backup exported by hand (Export a backup). */
  manual: BackupRecord | null;
  /** The last automatic backup that failed, until one succeeds. */
  failure: { at: number; message: string; unreachable?: boolean } | null;
  /** When sync last brought changes from other devices into this one. */
  pulledAt: number | null;
  /** When this device first looked: the reminder waits three days from here before nagging a fresh install. */
  since: number;
}

export function freshState(now: number): AutoBackupState {
  return { enabled: true, folder: null, keep: 7, encrypted: false, last: null, manual: null, failure: null, pulledAt: null, since: now };
}

/** The newest good backup of either kind. */
export function latestBackup(state: Pick<AutoBackupState, 'last' | 'manual'>): BackupRecord | null {
  const { last, manual } = state;
  if (!last) return manual;
  if (!manual) return last;
  return manual.at > last.at ? manual : last;
}

/** Whether anything changed on this device since `since`: a new op, or changes pulled from another device. */
export function changedSince(since: BackupRecord | null, change: ChangeMarker | null, pulledAt: number | null): boolean {
  if (!since) return !!change || !!pulledAt;
  if (change && change.seq > since.seq) return true;
  return !!pulledAt && pulledAt > since.at;
}

export type Decision =
  | { run: true; why: 'asked' | 'day-end' | 'first' | 'old' | 'day-over' }
  | { run: false; why: 'off' | 'no-folder' | 'unchanged' | 'recent' };

/**
 * Whether to back up now, for this reason. Only when something changed since
 * the last automatic backup (even "Back up now" goes ahead - it was asked
 * for); at a start or a return to the app only when the last one is a day
 * old, or the day of the last change is over and no backup has it yet - the
 * event day ended while the app was closed.
 */
export function decide(input: { now: number; reason: BackupReason; state: AutoBackupState; change: ChangeMarker | null }): Decision {
  const { now, reason, state, change } = input;
  if (!state.folder) return { run: false, why: 'no-folder' };
  if (reason === 'manual') return { run: true, why: 'asked' };
  if (!state.enabled) return { run: false, why: 'off' };
  if (!changedSince(state.last, change, state.pulledAt)) return { run: false, why: 'unchanged' };
  if (reason === 'day-end') return { run: true, why: 'day-end' };
  if (!state.last) return { run: true, why: 'first' };
  if (now - state.last.at >= MAX_AGE_MS) return { run: true, why: 'old' };
  const lastChangeAt = Math.max(change?.ts ?? 0, state.pulledAt ?? 0);
  if (lastChangeAt > state.last.at && localIsoDay(lastChangeAt) < localIsoDay(now)) return { run: true, why: 'day-over' };
  return { run: false, why: 'recent' };
}

/** What the device is doing, as far as a backup must care. */
export interface Conditions {
  /** The till is in use (tillBusy() in activity.ts): a cart, a sale a moment ago, someone tapping. */
  busy: false | string;
  powerSave: boolean;
  /** 0..1, when the browser says. */
  battery?: { level: number; charging: boolean } | null;
  /** Free space where the folder is, when Android says. */
  freeBytes?: number | null;
  /** Size of the last backup, to guess the next one. */
  lastSize?: number | null;
}

export const MIN_FREE_BYTES = 20 * 1024 * 1024;

export type Gate = { go: true } | { go: false; wait: true; why: string } | { go: false; wait: false; why: string };

/**
 * Whether a backup that is due may start now. A busy till waits; battery
 * saver, a nearly flat battery and a full folder skip until the next
 * reason. "Back up now" was asked for: only a full folder stops it.
 */
export function gate(reason: BackupReason, c: Conditions): Gate {
  const needed = Math.max(MIN_FREE_BYTES, (c.lastSize ?? 0) * 2);
  if (c.freeBytes != null && c.freeBytes < needed) return { go: false, wait: false, why: 'storage' };
  if (reason === 'manual') return { go: true };
  if (c.busy) return { go: false, wait: true, why: c.busy };
  if (c.powerSave) return { go: false, wait: false, why: 'power-save' };
  if (c.battery && !c.battery.charging && c.battery.level < 0.15) return { go: false, wait: false, why: 'battery' };
  return { go: true };
}

export type Reminder = { kind: 'unreachable' | 'failing' | 'stale' | 'no-folder'; message: string } | null;

/**
 * The plain-words notice on Home and in Settings → Backup & restore.
 * `folderOk` is null while not known (not checked yet, or no folder support
 * - the browser, an older app): only the age rule speaks then.
 */
export function reminder(input: { now: number; state: AutoBackupState; change: ChangeMarker | null; folderSupported: boolean; folderOk: boolean | null }): Reminder {
  const { now, state, change, folderSupported, folderOk } = input;
  if (state.folder && state.enabled && folderOk === false) {
    return { kind: 'unreachable', message: 'The backup folder is no longer reachable - pick it again.' };
  }
  const latest = latestBackup(state);
  if (!changedSince(latest, change, state.pulledAt)) return null;
  const since = latest?.at ?? state.since;
  if (now - since < REMIND_AFTER_MS) return null;
  const days = Math.floor((now - since) / DAY_MS);
  const when = latest ? `No backup in ${days} days` : 'No backup yet';
  if (state.folder && state.enabled && state.failure) {
    return { kind: 'failing', message: `${when}: the automatic backup did not work (${state.failure.message}). Open Backup & restore.` };
  }
  if (folderSupported && (!state.folder || !state.enabled)) {
    return { kind: 'no-folder', message: `${when}, and this device holds changes since. Pick a backup folder in Backup & restore and it happens by itself.` };
  }
  return { kind: 'stale', message: `${when}, and this device holds changes since. Export a backup in Backup & restore.` };
}
