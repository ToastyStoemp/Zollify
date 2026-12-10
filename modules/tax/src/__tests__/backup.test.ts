import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackupReader, BackupWriter, Sdk } from '@zollify/sdk';
import type { QueuedExpense } from '../expense-queue';

/**
 * The books' part of a backup: quick expenses not yet sent, with their
 * receipts as files of their own, and the reconciliation in progress. They
 * come back held for someone to check, and never from another account.
 */

vi.mock('../outbox', () => ({ expenseQueue: () => ({ announce: async () => undefined }) }));

const { setSdk } = await import('../runtime');
const { forgetLocalDb, localDb } = await import('../local-db');
const { default: taxBackup, HELD_PROBLEM } = await import('../backup');

/** A backup in memory, serialised as the zip would be: rows through JSON, files as bytes. */
function memory() {
  const tables = new Map<string, unknown[]>();
  const files = new Map<string, Uint8Array>();
  const writer: BackupWriter = {
    rows: async (t, r) => void tables.set(t, [...(tables.get(t) ?? []), ...(JSON.parse(JSON.stringify(r)) as unknown[])]),
    file: async (name, data) => {
      const path = `modules/tax/files/${name}`;
      files.set(path, data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(await data.arrayBuffer()));
      return path;
    },
    checkpoint: async () => undefined,
  };
  const reader: BackupReader = { rows: <T>(t: string) => (tables.get(t) ?? []) as T[], file: (p) => files.get(p) ?? null };
  return { writer, reader, tables, files };
}

let dbName = 0;
function useDevice(): void {
  forgetLocalDb();
  const name = `tax-test-${++dbName}`;
  let db: Dexie | null = null;
  setSdk({ db: (schema: Record<string, string>, version = 1) => (db ??= (() => { const d = new Dexie(name); d.version(version).stores(schema); return d; })()) } as unknown as Sdk);
}

const receipt = new Uint8Array(50_000).map((_, i) => i % 256);
const expense = (id: string, withReceipt: boolean): QueuedExpense => ({
  id,
  createdAt: 5,
  createdBy: 'u1',
  body: { eventId: 'ev-1', category: 'parking', amount: 12, currency: 'EUR', date: '2026-03-07', vendor: 'Garage', note: '', paidFrom: 'cash' },
  receipt: withReceipt ? { name: 'ticket.jpg', bytes: receipt } : null,
  attempts: 3,
  nextAt: 99,
  problem: 'No connection',
});

beforeEach(() => useDevice());

describe("the books' part", () => {
  it('round-trips waiting expenses with their receipts, held, and the work in progress', async () => {
    await localDb().outbox.bulkPut([expense('exp-0001-aaaa-bbbb', true), expense('exp-0002-aaaa-bbbb', false)]);
    await localDb().work.put({ key: 'current', clusters: [{ uid: 'c1' } as never], tidNames: { t: 'Con' }, updatedAt: 7 });
    const m = memory();
    await taxBackup.export(m.writer);
    // The receipt is a file, not in the rows.
    expect(JSON.stringify(m.tables.get('outbox'))).not.toContain('"bytes"');
    expect([...m.files.keys()]).toEqual(['modules/tax/files/exp-0001-aaaa-bbbb-ticket.jpg']);

    useDevice(); // a new phone
    const result = await taxBackup.restore(m.reader, { version: 1, sameAccount: true, exportedAt: 'x' });
    expect(result).toMatchObject({ restored: 3, skipped: 0, note: expect.stringMatching(/2 quick expenses wait/) });
    const back = await localDb().outbox.get('exp-0001-aaaa-bbbb');
    expect(back).toMatchObject({ held: true, problem: HELD_PROBLEM, nextAt: 0, createdBy: 'u1', receipt: { name: 'ticket.jpg' } });
    expect(new Uint8Array(back!.receipt!.bytes)).toEqual(receipt);
    expect((await localDb().outbox.get('exp-0002-aaaa-bbbb'))?.receipt).toBeNull();
    expect((await localDb().work.get('current'))?.tidNames).toEqual({ t: 'Con' });
  });

  it('leaves an expense already waiting here as it is, and newer work stays', async () => {
    await localDb().outbox.put(expense('exp-0001-aaaa-bbbb', false));
    await localDb().work.put({ key: 'current', clusters: [], tidNames: {}, updatedAt: 1 });
    const m = memory();
    await taxBackup.export(m.writer);
    await localDb().work.put({ key: 'current', clusters: [{ uid: 'newer' } as never], tidNames: {}, updatedAt: 50 });
    const result = await taxBackup.restore(m.reader, { version: 1, sameAccount: true, exportedAt: 'x' });
    expect(result).toMatchObject({ restored: 0, skipped: 1 });
    expect((await localDb().outbox.get('exp-0001-aaaa-bbbb'))?.held).toBeUndefined();
    expect((await localDb().work.get('current'))?.clusters).toEqual([{ uid: 'newer' }]);
  });

  it("brings nothing back from another account's backup", async () => {
    await localDb().outbox.put(expense('exp-0001-aaaa-bbbb', true));
    await localDb().work.put({ key: 'current', clusters: [], tidNames: {}, updatedAt: 1 });
    const m = memory();
    await taxBackup.export(m.writer);
    useDevice();
    const result = await taxBackup.restore(m.reader, { version: 1, sameAccount: false, exportedAt: 'x' });
    expect(result).toMatchObject({ restored: 0, skipped: 2, note: expect.stringMatching(/left out/) });
    expect(await localDb().outbox.count()).toBe(0);
    expect(await localDb().work.count()).toBe(0);
  });
});
