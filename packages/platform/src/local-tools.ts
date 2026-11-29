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
