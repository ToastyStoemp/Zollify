import { ref } from 'vue';
import { openFileSink } from '../native';
import { authDownload, authFetch, getAccount } from '../session';

/**
 * The complete account export: one zip from the server with every record it
 * holds for the account, saved to a file the merchant keeps.
 *
 * Unlike the backup (backup.ts), which is built on this device from what it
 * has synced, this comes from the server and carries what never reaches a
 * device: invoices issued, the expense ledger with its receipts, payouts.
 * It is what the server asks for before bookkeeping records are erased.
 */

/** What the server says about erasing the account's records (server-core account-retention.ts). */
export interface RetentionVerdict {
  allowed: boolean;
  reason: 'nothing-to-keep' | 'exported' | 'export-needed' | 'export-outdated' | 'confirm-needed';
  /** The same, in plain words. */
  message: string;
  years: number;
  records: { table: string; holds: string; rows: number }[];
  lastExportAt: number | null;
  /** What changed since the last download. */
  changed: { table: string; holds: string; rows: number }[];
}

/** Counts the downloads finished in this session, so a screen waiting for one can ask the server again. */
export const accountExportsMade = ref(0);

/** Whether wiping the data, or deleting the account, is held back by records that were not downloaded yet. */
export async function accountRetention(mode: 'wipe' | 'delete'): Promise<RetentionVerdict> {
  return (await authFetch(`/account/retention?for=${mode}`)) as RetentionVerdict;
}

/** The verdict a refused erasure came back with (HTTP 409), if that is what the error is. */
export function retentionRefusal(err: unknown): RetentionVerdict | null {
  const e = err as { status?: number; body?: { error?: string } };
  return e?.status === 409 && e.body?.error === 'retention' ? (e.body as unknown as RetentionVerdict) : null;
}

function exportFilename(): string {
  const account = (getAccount()?.accountName ?? 'account').replace(/[^A-Za-z0-9-]+/g, '-').toLowerCase();
  return `zollify-export-${account}-${new Date().toISOString().slice(0, 10)}.zip`;
}

/**
 * Downloads the export and saves it: the save dialog in the app, a download
 * in a browser. `onProgress` gets the bytes received so far - the total is
 * not known ahead, the server writes the zip as it reads. Resolves `false`
 * when the user cancelled the save dialog; throws, leaving no half file,
 * when the download breaks off.
 */
export async function downloadAccountExport(onProgress?: (bytes: number) => void): Promise<boolean> {
  const sink = await openFileSink(exportFilename(), 'application/zip');
  if (!sink) return false;
  try {
    const res = await authDownload('/account/export');
    const reader = res.body!.getReader();
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await sink.write(value);
      received += value.length;
      onProgress?.(received);
    }
    await sink.close();
  } catch (err) {
    await sink.abort();
    throw err;
  }
  accountExportsMade.value += 1;
  return true;
}
