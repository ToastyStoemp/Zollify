import type Dexie from 'dexie';
import { sdk } from './runtime';
import type { QueuedExpense } from './expense-queue';
import type { Cluster } from './engine/types';
import type { TidNames } from './engine/parse';

/**
 * This module's own database on the device (`zollify_<account>_tax`).
 *
 * `work`: the clusters being reconciled (state.ts). `outbox`: quick expenses
 * waiting to be sent (expense-queue.ts) - the table name is what the device
 * wipe looks for to tell unsent records from what can go.
 */

export interface ClusterRow {
  key: string;
  clusters: Cluster[];
  tidNames: TidNames;
  updatedAt: number;
}

export type TaxDb = Dexie & { work: Dexie.Table<ClusterRow, string>; outbox: Dexie.Table<QueuedExpense, string> };

let db: TaxDb | null = null;

/** Version 2 added `outbox`; version 1 had `work` only. */
export function localDb(): TaxDb {
  return (db ??= sdk().db({ work: 'key', outbox: 'id, createdAt' }, 2) as TaxDb);
}

export function forgetLocalDb(): void {
  db = null;
}
