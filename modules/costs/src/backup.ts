import type { CostBatch } from '@zollify/shared';
import type { ModuleBackup } from '@zollify/sdk';
import { costsDb } from './state';

/**
 * Costs' part of a backup: the cost batches. They stay on the device that
 * recorded them - only the unit costs they produce sync, on the products -
 * so without this a lost phone takes every batch with it. On restore the
 * newer of two copies of a batch stays. A batch deleted here after the
 * backup comes back with it (a deletion leaves no trace to tell by); it only
 * shows in the list - the unit costs on the products change only when a
 * batch is saved again.
 */

const CHUNK = 200;

const isBatch = (b: unknown): b is CostBatch =>
  !!b && typeof b === 'object' && typeof (b as CostBatch).id === 'string' && Array.isArray((b as CostBatch).lines);

const costsBackup: ModuleBackup = {
  version: 1,
  async export(out) {
    const all = await costsDb().batches.toArray();
    for (let i = 0; i < all.length; i += CHUNK) await out.rows('batches', all.slice(i, i + CHUNK));
  },
  async restore(input) {
    const db = costsDb();
    let restored = 0;
    for (const batch of input.rows('batches').filter(isBatch)) {
      const here = await db.batches.get(batch.id);
      if (here && (here.updatedAt ?? 0) >= (batch.updatedAt ?? 0)) continue;
      await db.batches.put(batch);
      restored++;
    }
    return { restored };
  },
};

export default costsBackup;
