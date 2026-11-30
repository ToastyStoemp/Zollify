import type { InventoryItem, Product } from '@zollify/shared';
import { stockKey, type CatalogRow } from './shared.js';

/**
 * The catalogue and its stock from Zollify's op log, reduced as Print Desk does
 * (apps/print-desk/electron/reduce.ts): a copy, because @zollify/shared is TS source the Electron
 * main process cannot load at runtime, and Print Farm takes every product, not only art prints.
 */

export interface PulledOp {
  type: string;
  payload: unknown;
}

/** Products by id: product.upsert last writer wins by updatedAt, product.delete marks deletedAt. */
function reduceProducts(ops: PulledOp[]): Map<string, Product> {
  const products = new Map<string, Product>();
  for (const op of ops) {
    if (op.type === 'product.upsert') {
      const p = op.payload as Product;
      const cur = products.get(p.id);
      if (!cur || p.updatedAt >= cur.updatedAt) products.set(p.id, p);
    } else if (op.type === 'product.delete') {
      const d = op.payload as { id?: string; deletedAt?: number; productId?: string; updatedAt?: number };
      const id = d.id ?? d.productId ?? '';
      const at = d.deletedAt ?? d.updatedAt ?? 0;
      const p = products.get(id);
      if (p && at >= p.updatedAt) products.set(id, { ...p, deletedAt: at });
    }
  }
  return products;
}

/**
 * The sales that come off the stock, as Zollify's inventory counts them (stockTransactions in the
 * platform): every sale (tx.create) not reverted, and test-mode sales (tx.test.create) while
 * their run is on: a run's sales stop counting once it ends (tx.test.end), and clearing test data
 * (tx.test.clear) removes the test sales made up to then.
 */
export function stockSales(ops: PulledOp[]): { timestamp: number; items: { pid: string; vid: string | null; qty: number }[] }[] {
  type Sale = { timestamp: number; items: { pid: string; vid: string | null; qty: number }[]; run?: string; reverted?: boolean };
  const sales = new Map<string, Sale>();
  const ended = new Set<string>();
  let clearedAt = 0;
  for (const op of ops) {
    const p = op.payload as Record<string, unknown>;
    if (op.type === 'tx.create' || op.type === 'tx.test.create') {
      const id = String(p.id ?? '');
      if (!id || sales.has(id)) continue;
      sales.set(id, {
        timestamp: Number(p.timestamp) || 0,
        items: (p.items as Sale['items'] | undefined) ?? [],
        ...(op.type === 'tx.test.create' ? { run: typeof p.testRun === 'string' ? p.testRun : 'unknown' } : {}),
      });
    } else if (op.type === 'tx.revert' || op.type === 'tx.test.revert') {
      // ZollTool wrote `txId`, Zollify writes `id`.
      const sale = sales.get(String(p.txId ?? p.id ?? ''));
      if (sale) sale.reverted = true;
    } else if (op.type === 'tx.test.end') {
      if (typeof p.run === 'string') ended.add(p.run);
    } else if (op.type === 'tx.test.clear') {
      if (typeof p.at === 'number') clearedAt = Math.max(clearedAt, p.at);
    }
  }
  return [...sales.values()].filter((s) => !s.reverted && (s.run === undefined || (!ended.has(s.run) && s.timestamp > clearedAt)));
}

/**
 * Every live product or variant and its stock, as Zollify shows it: the last count (inventory.set,
 * last writer wins by updatedAt) less every sale made since that count. An item never counted has 0.
 */
export function catalogRows(ops: PulledOp[]): CatalogRow[] {
  const products = reduceProducts(ops);
  const stock = new Map<string, InventoryItem>();
  for (const op of ops) {
    if (op.type === 'inventory.set') {
      const i = op.payload as InventoryItem;
      const k = stockKey(i.productId, i.variantId);
      const cur = stock.get(k);
      if (!cur || i.updatedAt >= cur.updatedAt) stock.set(k, i);
    }
  }
  const soldSinceCount = new Map<string, number>();
  for (const sale of stockSales(ops)) {
    for (const it of sale.items) {
      const k = stockKey(it.pid, it.vid);
      const count = stock.get(k);
      if (!count || sale.timestamp < count.updatedAt) continue;
      soldSinceCount.set(k, (soldSinceCount.get(k) ?? 0) + (Number(it.qty) || 0));
    }
  }
  const inStock = (k: string): number => {
    const count = stock.get(k);
    return count ? count.onHand - (soldSinceCount.get(k) ?? 0) : 0;
  };
  const rows: CatalogRow[] = [];
  for (const p of products.values()) {
    if (p.deletedAt) continue;
    const variants = p.variants ?? [];
    const row = (variantId: string, variant: string, sku: string): CatalogRow => {
      const key = stockKey(p.id, variantId);
      return { key, productId: p.id, variantId, title: p.title || '', variant, sku, onHand: inStock(key) };
    };
    if (variants.length) for (const v of variants) rows.push(row(v.id, v.name || '', v.sku || p.sku || ''));
    else rows.push(row('', '', p.sku || ''));
  }
  rows.sort((a, b) => `${a.title} ${a.variant}`.localeCompare(`${b.title} ${b.variant}`));
  return rows;
}
