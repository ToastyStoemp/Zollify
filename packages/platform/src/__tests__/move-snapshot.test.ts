import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import Dexie from 'dexie';
import { figureDifferences, importFigures } from '@zollify/shared';
import { openCoreDb } from '../core/db';
import { addCurrentOps, moveNamespace, uuidv5 } from '../move/snapshot';

/**
 * The copy of a phone-only shop a move sends (move/snapshot.ts): worked-out
 * op ids, so building it again finds what is there and adds only what
 * changed; a stock claim cleared after it went up goes up as cleared; and the
 * figures both sides count by.
 */

const ctxFor = async (accountId: string) => ({ db: openCoreDb(accountId), localAccountId: accountId, namespace: await moveNamespace('server-account-1'), deviceId: 'phone-1' });

describe('move op ids', () => {
  it('are RFC 4122 version 5', async () => {
    // The RFC's own example: the DNS namespace and www.example.com.
    expect(await uuidv5('6ba7b810-9dad-11d1-80b4-00c04fd430c8', 'www.example.com')).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2');
  });

  it('differ between target accounts, so a move made again into another account never clashes', async () => {
    expect(await moveNamespace('a')).not.toBe(await moveNamespace('b'));
  });
});

describe('the copy of the shop', () => {
  it('built twice adds nothing; a change adds only itself; a cleared claim goes up as cleared', async () => {
    const id = `local-${crypto.randomUUID()}`;
    const ctx = await ctxFor(id);
    const db = ctx.db;
    await db.products.put({ id: 'p1', title: 'Print', price: 10, forSale: true, updatedAt: 1 } as never);
    await db.events.bulkPut([{ id: 'e1', name: 'Fair', currency: 'EUR', status: 'active', updatedAt: 1 }, { id: 'test', name: 'Test', currency: 'EUR', status: 'active', updatedAt: 1, test: true }] as never);
    await db.eventStock.put({ eventId: 'e1', productId: 'p1', variantId: '', broughtQty: 4, updatedAt: 2 } as never);
    await db.settings.bulkPut([
      { key: 'core.deviceId', value: 'phone-1' },
      { key: 'core.syncCursor', value: 0 },
      { key: 'checklist.items', value: ['Table'], updatedAt: 3 },
    ]);
    const sale = { id: 't1', eventId: 'e1', timestamp: 5, total: 10, currency: 'EUR', items: [], payments: [], discounts: [], revertedAt: 9, revertedBy: 'x' };
    await db.transactions.bulkPut([sale, { ...sale, id: 't2', timestamp: 6, revertedAt: undefined, revertedBy: undefined }, { ...sale, id: 't3', timestamp: 7, testRun: 'run1', revertedAt: undefined }] as never);

    const first = await addCurrentOps(ctx, 'snapshot');
    const ops = (await db.importOps.orderBy('idx').toArray()).map((r) => r.op);
    expect(first.added).toBe(ops.length);
    expect(ops.map((o) => o.type)).toEqual(['product.upsert', 'event.upsert', 'event.upsert', 'stock.set', 'setting.upsert', 'tx.create', 'tx.create', 'tx.test.create', 'tx.revert']);
    // The sale goes up as made; its revert follows as its own op.
    expect(ops[5]!.payload).not.toHaveProperty('revertedAt');
    expect(ops[8]!.payload).toEqual({ id: 't1', revertedAt: 9, revertedBy: 'x' });
    // Only synced settings: never this phone's id or its cursor.
    expect(JSON.stringify(ops)).not.toMatch(/core\.deviceId|core\.syncCursor/);
    expect(first.figures).toEqual({ products: 1, events: 1, stock: 1, sales: 2, reverted: 1, totals: { 'e1|EUR': 10 } });

    expect((await addCurrentOps(ctx, 'delta')).added).toBe(0);

    await db.products.put({ id: 'p1', title: 'Print', price: 12, forSale: true, updatedAt: 20 } as never);
    await db.eventStock.delete(['e1', 'p1', '']);
    const delta = await addCurrentOps(ctx, 'delta', 30);
    expect(delta.added).toBe(2);
    const added = (await db.importOps.orderBy('idx').toArray()).slice(-2).map((r) => r.op);
    expect(added.map((o) => o.type)).toEqual(['product.upsert', 'stock.set']);
    expect(added[1]!.payload).toEqual({ eventId: 'e1', productId: 'p1', variantId: '', broughtQty: -1, updatedAt: 30 });
    // Once cleared, it is not cleared again.
    expect((await addCurrentOps(ctx, 'delta', 40)).added).toBe(0);
    await Dexie.delete(db.name);
  });
});

describe('the figures', () => {
  it('say in plain words where the phone and the server differ', () => {
    const phone = importFigures({ products: [], events: [], stock: [], transactions: [{ id: 'a', eventId: 'e', total: 5, currency: 'CHF' }] as never });
    const server = importFigures({ products: [], events: [], stock: [], transactions: [] });
    expect(figureDifferences(phone, phone)).toEqual([]);
    expect(figureDifferences(phone, server)).toEqual(['sales: 1 on this phone, 0 on the server', 'takings for one event (CHF): 5 on this phone, 0 on the server']);
  });
});
