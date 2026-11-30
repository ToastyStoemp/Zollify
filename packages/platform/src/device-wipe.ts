import Dexie from 'dexie';
import { closeCoreDb, openCoreDb } from './core/db';
import { logDiagnostic } from './core/diagnostics';
import { listZollifyDbs } from './module-db';
import { clearSharedFiles } from './native';
import { forgetAutoBackup } from './auto-backup/start';
import { clearSecrets, flushSecrets, removeSecretsWithPrefix, secretsReady, setSecret } from './secure-store';
import { getDeviceAccount, onAccountChange, onSessionEnded, type SessionEnd } from './session';
import { createShellUi } from './shell-ui';

/**
 * What is left on the device when an account leaves it.
 *
 * Signing out, or the server saying this device (or its user) was removed,
 * takes the account's credentials and till grants off the device at once -
 * they are what lets someone act as the account. The account's data goes
 * too: the catalogue, the sales history, customers, module data, cached
 * bundles and shared files. A thief, the next person to borrow the tablet,
 * a repair shop - none of them should find a booth's customers on it.
 *
 * With one exception, which wins over everything else: changes that have not
 * reached the server yet. Those are the merchant's bookkeeping records - a
 * sale the customer paid for - and no button, and certainly no remote action,
 * destroys them. When the outbox holds any, the account's database stays
 * whole (the same goes for a module's own `outbox` table - quick expenses
 * typed in offline - see moduleOutboxCount; picking the outbox out of it and keeping only that would leave the
 * sync state inconsistent, and a sale is worth more than tidiness), the app
 * is locked behind sign-in, and the sign-in screen says how many changes
 * wait. Signing in to the same account sends them; the same local database
 * is reattached, because its name is the account id (core/db.ts).
 *
 * Signing one colleague out of a shared till is not this: till-lock.ts drops
 * their grant only, and the device and its data stay as they are.
 */

const KEPT_KEY = 'zollify.kept-unsynced';

interface KeptRecord {
  accountId: string;
  accountName: string;
  count: number;
  at: number;
}

const safe = (accountId: string): string => accountId.replace(/[^A-Za-z0-9_-]/g, '_');
/** Every database of one account: `zollify_<account>_core` and `zollify_<account>_<module>` (core/db.ts, module-db.ts). */
const dbPrefix = (accountId: string): string => `zollify_${safe(accountId)}_`;

function lsKeys(): string[] {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k) keys.push(k);
    }
    return keys;
  } catch {
    return [];
  }
}
function lsRemove(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    /* no storage */
  }
}

/**
 * How many changes of this account have not reached the server, read from
 * its database (the session, and with it pendingCount, may be gone by now).
 * Null when it cannot be told - which is treated as "some", never as none.
 */
export async function unsyncedCount(accountId: string): Promise<number | null> {
  try {
    const names = await listZollifyDbs();
    const core = `${dbPrefix(accountId)}core`;
    let count = names.includes(core) ? await openCoreDb(accountId).ops.where('synced').equals(0).count() : 0;
    for (const name of names.filter((n) => n.startsWith(dbPrefix(accountId)) && n !== core)) count += await moduleOutboxCount(name);
    return count;
  } catch (err) {
    logDiagnostic(`wipe: could not count unsynced changes (${err instanceof Error ? err.message : String(err)})`);
    return null;
  }
}

/**
 * Records a module keeps on the device until its server half has them: a
 * module database's table named `outbox` holds only those (the tax module's
 * quick expenses typed in offline, with their receipts). They are the
 * merchant's bookkeeping like an unsent sale, and count the same. The
 * database is opened as it is, whatever its version, and closed again.
 */
async function moduleOutboxCount(name: string): Promise<number> {
  const db = new Dexie(name);
  try {
    await db.open();
    return db.tables.some((t) => t.name === 'outbox') ? await db.table('outbox').count() : 0;
  } finally {
    db.close();
  }
}

/** The credentials: the refresh token, this account's till grants and offline checks, the 2FA device trust. */
export async function forgetCredentials(accountId: string): Promise<void> {
  await secretsReady();
  setSecret('zollify.refreshToken', null);
  removeSecretsWithPrefix([`zollify.till.grants.${accountId}`, `zollify.till.offline.${accountId}`, `zollify.till.badges.${accountId}`]);
  lsRemove('zollify.deviceTrust');
  await flushSecrets();
}

/** localStorage entries that belong to this account: they carry its id. */
function forgetAccountKeys(accountId: string): void {
  for (const k of lsKeys()) if (k.endsWith(`.${accountId}`) || k.includes(`.${accountId}.`)) lsRemove(k);
}

/** Once no account's data is left: the caches every account shared, and every secret. */
async function forgetSharedCaches(): Promise<void> {
  await Dexie.delete('zollify_module_cache').catch(() => undefined);
  for (const k of lsKeys()) if (k.startsWith('zollify.cashup.') || k.startsWith('zollify.fxrate.') || k === 'zollify.device-account') lsRemove(k);
  await clearSecrets();
  await clearSharedFiles();
}

export type WipeOutcome = { wiped: true } | { wiped: false; kept: number | null };

/**
 * Removes one account's data from this device - unless it holds unsynced
 * changes, in which case nothing of its data is touched and the count is
 * remembered for the sign-in screen. Credentials go either way.
 */
export async function wipeAccountFromDevice(accountId: string, accountName = ''): Promise<WipeOutcome> {
  await forgetCredentials(accountId);
  // The backup folder's permission and this device's backup settings and password key go
  // like the credentials, kept data or not; the backup files in the folder are the owner's and stay.
  await forgetAutoBackup(accountId).catch(() => undefined);
  // Counted right before deleting: a sale recorded a moment ago counts too.
  const kept = await unsyncedCount(accountId);
  if (kept !== 0) {
    rememberKept({ accountId, accountName, count: kept ?? 0, at: Date.now() });
    logDiagnostic(`wipe: kept the data of ${accountId}, ${kept ?? 'an unknown number of'} unsynced change(s)`);
    return { wiped: false, kept };
  }
  closeCoreDb(accountId);
  const all = await listZollifyDbs().catch(() => [] as string[]);
  for (const name of all.filter((n) => n.startsWith(dbPrefix(accountId)))) await Dexie.delete(name);
  forgetAccountKeys(accountId);
  forgetKept(accountId);
  const others = (await listZollifyDbs().catch(() => ['?'])).filter((n) => n !== 'zollify_module_cache');
  if (others.length === 0) await forgetSharedCaches();
  return { wiped: true };
}

// ── What stays for upload ───────────────────────────────────────────────────

function readKept(): KeptRecord[] {
  try {
    const list = JSON.parse(localStorage.getItem(KEPT_KEY) ?? '[]') as KeptRecord[];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
function writeKept(list: KeptRecord[]): void {
  try {
    if (list.length) localStorage.setItem(KEPT_KEY, JSON.stringify(list));
    else localStorage.removeItem(KEPT_KEY);
  } catch {
    /* no storage */
  }
}
function rememberKept(record: KeptRecord): void {
  writeKept([...readKept().filter((r) => r.accountId !== record.accountId), record]);
}
function forgetKept(accountId: string): void {
  writeKept(readKept().filter((r) => r.accountId !== accountId));
}

/** Accounts whose unsynced changes wait on this device for someone to sign in to them. */
export function keptUnsynced(): KeptRecord[] {
  return readKept();
}

export function keptMessage(record: KeptRecord): string {
  const n = record.count;
  const what = n > 0 ? `${n} change${n === 1 ? '' : 's'}` : 'Changes';
  const name = record.accountName ? `"${record.accountName}"` : 'the account that was signed in';
  return `${what} made on this device ${n === 1 ? 'has' : 'have'} not reached the server yet. ${n === 1 ? 'It is' : 'They are'} kept here, locked: sign in to ${name} to send ${n === 1 ? 'it' : 'them'}.`;
}

// ── Explicit sign-out ───────────────────────────────────────────────────────

/** The question the sign-out button asks: with unsynced changes it offers to sync first. */
export function signOutQuestion(unsynced: number, offline: boolean): { title: string; message: string; confirm: string; cancel: string } {
  if (unsynced > 0) {
    const one = unsynced === 1;
    return {
      title: 'Not synced yet',
      message: `${unsynced} change${one ? '' : 's'} made on this device ${one ? 'has' : 'have'} not reached the server yet${offline ? ' - you are offline' : ''}.\n\nSign out now and ${one ? 'it stays' : 'they stay'} on this device, locked, together with the rest of this account's data, until someone signs in to this account here again and ${one ? 'it is' : 'they are'} sent. Nothing is deleted while ${one ? 'it waits' : 'they wait'}.`,
      confirm: 'Sign out, keep them here',
      cancel: 'Sync first',
    };
  }
  return {
    title: 'Sign out',
    message: "Signing out removes this account's data from this device - catalogue, sales history, customers. Everything is on the server; signing in again downloads it, which needs a connection.",
    confirm: 'Sign out',
    cancel: 'Stay signed in',
  };
}

// ── The server removing the device ──────────────────────────────────────────

let installed = false;
const handled = new Set<string>();

/**
 * Listens for the server ending the session. "Removed" takes the credentials
 * and, unless unsynced changes wait, the data; then the app reloads onto the
 * sign-in screen. "Refused" (a session that simply ran out) leaves the data:
 * signing in again carries on where it was.
 */
export function installDeviceWipe(opts: { reload?: () => void } = {}): void {
  if (installed) return;
  installed = true;
  const reload =
    opts.reload ??
    (() => {
      window.location.hash = '#/login';
      window.location.reload();
    });
  onSessionEnded((reason: SessionEnd, accountId: string | null) => {
    if (reason !== 'removed' || !accountId || handled.has(accountId)) return;
    handled.add(accountId);
    void afterRemoval(accountId).then(reload, (err: unknown) => {
      logDiagnostic(`wipe after removal failed: ${err instanceof Error ? err.message : String(err)}`);
      reload();
    });
  });
  // Signing in to an account whose changes were kept: they go up with its first sync.
  onAccountChange((account) => {
    if (account && getDeviceAccount()?.accountId === account.accountId) forgetKept(account.accountId);
  });
  if (!getDeviceAccount()) for (const record of readKept()) createShellUi('shell').toast(keptMessage(record), { kind: 'warning', timeoutMs: 0 });
}

async function afterRemoval(accountId: string): Promise<void> {
  const outcome = await wipeAccountFromDevice(accountId);
  logDiagnostic(`device removed from ${accountId}: ${outcome.wiped ? 'data wiped' : 'data kept for unsynced changes'}`);
}

/** Tests only. */
export function resetDeviceWipeForTests(): void {
  installed = false;
  handled.clear();
}
