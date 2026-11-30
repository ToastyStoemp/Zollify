/**
 * Names of automatic backups, and which ones to keep.
 *
 * The folder is the owner's: they may keep their own files there, or the
 * backups of another account. Only a file whose name is exactly that of one
 * of this account's automatic backups is ever deleted - anything else in the
 * folder, a manual export included, is never touched.
 */

/** Mirrors OWN_NAME in BackupFolderPlugin.kt, which refuses any other name. */
export const OWN_NAME = /^zollify-auto-([a-z0-9-]{1,60})-(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})\.zip(\.enc)?(\.partial)?$/;

export const DEFAULT_KEEP = 7;
/** Beside the newest N: the newest backup of each of this many most recent days, so a busy weekend does not push out last month's last event day. */
export const KEEP_DAYS = 5;

export interface FolderFile {
  name: string;
  size: number;
  modified: number;
}

export interface OwnBackup extends FolderFile {
  account: string;
  /** Local day it was made, YYYY-MM-DD. */
  day: string;
  /** Sortable stamp from the name: YYYY-MM-DD_HH-MM-SS. */
  stamp: string;
  encrypted: boolean;
  partial: boolean;
}

/** The account part of a name: the account's name, plain. */
export function accountSlug(accountName: string): string {
  const slug = accountName
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug || 'booth';
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** zollify-auto-<account>-YYYY-MM-DD_HH-MM-SS.zip(.enc), in local time so it reads right in a file manager. */
export function autoBackupName(accountName: string, at: Date, encrypted: boolean): string {
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}_${pad(at.getHours())}-${pad(at.getMinutes())}-${pad(at.getSeconds())}`;
  return `zollify-auto-${accountSlug(accountName)}-${stamp}.zip${encrypted ? '.enc' : ''}`;
}

export const partialName = (name: string): string => `${name}.partial`;

/**
 * A file of this account's automatic backups, or null for anything else.
 * The account part is matched exactly: "anna" never claims "anna-2"'s files.
 */
export function parseOwn(file: FolderFile, slug: string): OwnBackup | null {
  const m = OWN_NAME.exec(file.name);
  if (!m || m[1] !== slug) return null;
  return { ...file, account: m[1]!, day: m[2]!, stamp: `${m[2]}_${m[3]}-${m[4]}-${m[5]}`, encrypted: !!m[6], partial: !!m[7] };
}

/** This account's finished backups, newest first. */
export function ownBackups(files: FolderFile[], slug: string): OwnBackup[] {
  return files
    .map((f) => parseOwn(f, slug))
    .filter((f): f is OwnBackup => !!f && !f.partial)
    .sort((a, b) => (a.stamp === b.stamp ? b.modified - a.modified : a.stamp < b.stamp ? 1 : -1));
}

/**
 * Which files to delete after a backup: this account's finished backups
 * beyond the newest `keep`, except the newest of each of the last KEEP_DAYS
 * days; and temporary files left by a write that never finished (not the
 * one in progress). `justWritten` is never deleted, whatever else holds.
 */
export function pickDeletions(files: FolderFile[], slug: string, keep = DEFAULT_KEEP, justWritten?: string, writing?: string): string[] {
  const own = ownBackups(files, slug);
  const kept = new Set(own.slice(0, Math.max(1, keep)).map((f) => f.name));
  const days: string[] = [];
  for (const f of own) {
    if (days.includes(f.day)) continue;
    if (days.length >= KEEP_DAYS) break;
    days.push(f.day);
    kept.add(f.name); // own is newest first: the first of each day is its newest
  }
  if (justWritten) kept.add(justWritten);
  const doomed = own.filter((f) => !kept.has(f.name)).map((f) => f.name);
  const leftovers = files
    .map((f) => parseOwn(f, slug))
    .filter((f): f is OwnBackup => !!f && f.partial && f.name !== writing)
    .map((f) => f.name);
  return [...doomed, ...leftovers];
}
