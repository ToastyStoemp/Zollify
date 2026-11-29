import { openCoreDb } from '../core/db';
import type { BackupKey } from './crypto';
import { freshState, type AutoBackupState, type ChangeMarker } from './schedule';

/**
 * This device's automatic-backup settings and history, in the account's own
 * database: device-local (never synced - another phone has its own folder),
 * gone with the account's data, and outside every Android backup. The
 * password key sits in a row of its own.
 */

export const STATE_KEY = 'core.autoBackup';
export const KEY_KEY = 'core.autoBackup.key';

export async function loadState(accountId: string, now = Date.now()): Promise<AutoBackupState> {
  const row = await openCoreDb(accountId).settings.get(STATE_KEY);
  const stored = (row?.value ?? null) as Partial<AutoBackupState> | null;
  if (stored) return { ...freshState(now), ...stored };
  // Kept from the first look on: the reminder counts its three days from here.
  const fresh = freshState(now);
  await saveState(accountId, fresh);
  return fresh;
}

export async function saveState(accountId: string, state: AutoBackupState): Promise<void> {
  await openCoreDb(accountId).settings.put({ key: STATE_KEY, value: { ...state } });
}

export async function updateState(accountId: string, patch: (s: AutoBackupState) => Partial<AutoBackupState>): Promise<AutoBackupState> {
  const db = openCoreDb(accountId);
  return db.transaction('rw', db.settings, async () => {
    const state = await loadState(accountId);
    const next = { ...state, ...patch(state) };
    await saveState(accountId, next);
    return next;
  });
}

/** The newest change this device made: the outbox's last op. Its number only grows, even once synced ops are pruned. */
export async function currentChange(accountId: string): Promise<ChangeMarker | null> {
  const last = await openCoreDb(accountId).ops.orderBy('seq').last();
  return last?.seq ? { seq: last.seq, ts: last.ts } : null;
}

export async function loadKey(accountId: string): Promise<BackupKey | null> {
  const row = await openCoreDb(accountId).settings.get(KEY_KEY);
  const v = row?.value as BackupKey | undefined;
  return v?.key && v.salt && v.iterations ? v : null;
}

export async function saveKey(accountId: string, key: BackupKey | null): Promise<void> {
  const db = openCoreDb(accountId);
  if (key) await db.settings.put({ key: KEY_KEY, value: key });
  else await db.settings.delete(KEY_KEY);
}

/** Signing out: the settings and the key go; the folder's files stay. */
export async function forgetState(accountId: string): Promise<void> {
  const db = openCoreDb(accountId);
  await db.settings.bulkDelete([STATE_KEY, KEY_KEY]);
}
