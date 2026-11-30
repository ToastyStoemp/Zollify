import Dexie from 'dexie';
import type { Transaction } from '@zollify/shared';
import { closeCoreDb, openCoreDb } from './core/db';
import { listZollifyDbs } from './module-db';
import { forgetAutoBackup } from './auto-backup/start';
import { eraseNameFromSales, salesNaming } from './core/local-erasures';
import { transactionsToCsv } from './core/csv';
import { loadTransactions, resetTransactionCache } from './core/transactions';
import { clearSession, getAccount } from './session';
import { flushSecrets, removeSecretsWithPrefix, secretsReady } from './secure-store';
import { isLocalMode, writeLocalRecord } from './local-mode';

/**
 * What a server does for a shop's data, done on the phone for a shop that
 * runs on this phone only (local-mode.ts): erase one customer's name, hand
 * a customer the sales that name them, and erase the whole phone.
 *
 * The complete record of the shop is the backup zip (core/backup.ts); these
 * are the pieces a data-protection request asks for.
 */

function localAccount() {
  const account = getAccount();
  if (!account || !isLocalMode()) throw new Error('Only for a shop on this phone only.');
  return account;
}

/** How many sales and lines name this person, before anything is erased. */
export async function previewCustomerName(name: string): Promise<{ sales: number; lines: number }> {
  const found = salesNaming(await openCoreDb(localAccount().accountId).transactions.toArray(), name);
  return { sales: found.length, lines: found.reduce((n, f) => n + f.lines.length, 0) };
}

/** Takes the name out of every sale line that carries it (the sale and its money stay), and logs the rule. */
export async function eraseCustomerName(name: string): Promise<{ sales: number; lines: number }> {
  // A move to a sync account under way has sent the sales as they are now: erasing here would leave the name in that copy.
  const { moveHoldsServerCopy, readCleanup } = await import('./move/state');
  if (moveHoldsServerCopy()) {
    const cleanup = readCleanup();
    throw new Error(
      cleanup
        ? `The move to a sync account was cancelled, but ${cleanup.server.url || 'its server'} has not yet confirmed that it removed its copy of the sales. Erasing a name waits until it has (Settings, Move to a sync account).`
        : 'A move to a sync account is under way and the server already holds a copy of the sales. Cancel the move first (Settings, Move to a sync account), which clears the server - or finish it and erase the name in the sync account.',
    );
  }
  const result = await eraseNameFromSales(openCoreDb(localAccount().accountId), name);
  resetTransactionCache();
  await loadTransactions();
  return result;
}

/**
 * The sales that name this person, as a CSV - what a customer asking "what
 * do you hold about me" gets. Every sale when no name is given.
 */
export async function salesCsvNaming(name?: string): Promise<{ csv: string; sales: number }> {
  const all = await openCoreDb(localAccount().accountId).transactions.toArray();
  const sales: Transaction[] = name?.trim() ? salesNaming(all, name).map((f) => f.sale) : all;
  return { csv: transactionsToCsv(sales), sales: sales.length };
}

/**
 * Erases the phone-only shop from this phone: every database of the
 * account, what this device remembers about it, the app lock and the backup
 * folder's permission. The backup files already in the folder are the
 * owner's and stay. The caller reloads the app, which then starts signed
 * out, as on a new phone.
 */
export async function wipeLocalAccount(): Promise<void> {
  const account = localAccount();
  const id = account.accountId;
  // Erased, the phone would forget the sign-in that removes a server's copy of the shop: that copy would stay there for good.
  const { readCleanup, readMoveState } = await import('./move/state');
  const move = readMoveState();
  if (readCleanup() || (move?.importId && !move.committed)) {
    throw new Error('A sync account server still holds a copy of this shop from a move. Cancel the move, or let the clearing of the server finish (Settings, Move to a sync account), then erase the phone.');
  }
  await forgetAutoBackup(id).catch(() => undefined);
  closeCoreDb(id);
  const prefix = `zollify_${id.replace(/[^A-Za-z0-9_-]/g, '_')}_`;
  for (const name of (await listZollifyDbs().catch(() => [] as string[])).filter((n) => n.startsWith(prefix))) await Dexie.delete(name);
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && (k.startsWith('zollify.local.') || k.endsWith(`.${id}`) || k.includes(`.${id}.`))) keys.push(k);
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch {
    /* no storage */
  }
  await secretsReady();
  removeSecretsWithPrefix(['zollify.local.']);
  await flushSecrets();
  writeLocalRecord(null);
  clearSession();
}
