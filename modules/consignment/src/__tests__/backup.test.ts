import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackupReader, BackupWriter, Sdk } from '@zollify/sdk';
import { setSdk } from '../runtime';
import { DETAILS_KEY, copyKey } from '../lib/till-places';

/**
 * Consignment's part of a backup: who the workshop places sold at this till
 * are for, while the server does not have the names. Not the till's copy of
 * the workshop list (the server's, fetched again), not a name for a place
 * that was never paid for, and nothing from another account.
 */

const sent = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../till-workshops', () => ({ sendDetails: () => (sent.calls++, Promise.resolve(0)) }));
const { default: consignmentBackup } = await import('../backup');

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

let kept: Map<string, unknown>;
function useTill(initial: Record<string, unknown> = {}): void {
  kept = new Map(Object.entries(initial));
  setSdk({
    config: {
      get: async (k: string) => structuredClone(kept.get(k)),
      set: async (k: string, v: unknown) => void kept.set(k, structuredClone(v)),
      remove: async (k: string) => void kept.delete(k),
    },
  } as unknown as Sdk);
}

const now = Date.now();
const sold = { id: 'su-sold', name: 'Ada Example', email: 'ada@example.test', sold: true, at: now - 60_000 };
const inCart = { id: 'su-cart', name: 'Bo Example', email: '', sold: false, at: now - 60_000 };

beforeEach(() => {
  sent.calls = 0;
  useTill();
});

describe("consignment's part", () => {
  it('round-trips the names of places sold, and hands them to the server again', async () => {
    useTill({ [DETAILS_KEY]: [sold, inCart], [copyKey('zh')]: { at: 1, workshops: [{ id: 'lino' }], counted: [] } });
    const m = memory();
    await consignmentBackup.export(m.writer);
    expect(m.tables.get('placeDetails')).toEqual([sold]);
    expect(JSON.stringify([...m.tables.values()])).not.toContain('lino');

    useTill();
    const result = await consignmentBackup.restore(m.reader, { version: 1, sameAccount: true, exportedAt: 'x' });
    expect(result).toEqual({ restored: 1, skipped: 0 });
    expect(kept.get(DETAILS_KEY)).toEqual([sold]);
    expect(sent.calls).toBe(1);
  });

  it('a name the till would have dropped by now (30 days) stays dropped', async () => {
    const m = memory();
    await m.writer.rows('placeDetails', [{ ...sold, at: now - 31 * 24 * 3600 * 1000 }]);
    const result = await consignmentBackup.restore(m.reader, { version: 1, sameAccount: true, exportedAt: 'x' });
    expect(result).toEqual({ restored: 0, skipped: 1 });
    expect(kept.has(DETAILS_KEY)).toBe(false);
    expect(sent.calls).toBe(0);
  });

  it("leaves another account's names out", async () => {
    const m = memory();
    await m.writer.rows('placeDetails', [sold]);
    const result = await consignmentBackup.restore(m.reader, { version: 1, sameAccount: false, exportedAt: 'x' });
    expect(result).toMatchObject({ restored: 0, skipped: 1, note: expect.stringMatching(/other account/) });
    expect(kept.has(DETAILS_KEY)).toBe(false);
  });
});
