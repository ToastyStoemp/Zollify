import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { describe, expect, it } from 'vitest';
import type { CostBatch } from '@zollify/shared';
import type { BackupReader, BackupWriter, Sdk } from '@zollify/sdk';
import { setSdk } from '../runtime';
import costsBackup from '../backup';

/** The cost batches live on this device only: a backup carries them, and the newer copy of a batch wins. */

function memory() {
  const tables = new Map<string, unknown[]>();
  const writer: BackupWriter = {
    rows: async (t, r) => void tables.set(t, [...(tables.get(t) ?? []), ...(JSON.parse(JSON.stringify(r)) as unknown[])]),
    file: async () => '',
    checkpoint: async () => undefined,
  };
  const reader: BackupReader = { rows: <T>(t: string) => (tables.get(t) ?? []) as T[], file: () => null };
  return { writer, reader, tables };
}

const db = new Dexie('costs-test');
db.version(1).stores({ batches: 'id, date' });
const batches = (db as Dexie & { batches: Dexie.Table<CostBatch, string> }).batches;
setSdk({ db: () => db } as unknown as Sdk);

const batch = (id: string, updatedAt: number, note = ''): CostBatch => ({ id, date: '2026-02-01', total: 120, weighting: 'even', lines: [{ pid: 'p1', vid: '', qty: 10 }], updatedAt, note });

describe("costs' part", () => {
  it('round-trips the batches, keeping a newer one already here', async () => {
    await batches.bulkPut([batch('b1', 1, 'from the backup'), batch('b2', 1)]);
    const m = memory();
    await costsBackup.export(m.writer);
    expect(m.tables.get('batches')).toHaveLength(2);

    // Since the backup: one lost, one changed here.
    await batches.clear();
    await batches.put(batch('b1', 9, 'changed here since'));
    const result = await costsBackup.restore(m.reader, { version: 1, sameAccount: true, exportedAt: 'x' });
    expect(result).toEqual({ restored: 1 });
    expect((await batches.get('b1'))?.note).toBe('changed here since');
    expect(await batches.get('b2')).toBeTruthy();
  });
});
