import { importFigures, type ImportFigures, type Transaction, type WireOp } from '@zollify/shared';

type OpType = WireOp['type'];
import type { CoreDb, ImportOpRec } from '../core/db';
import { blobToBase64 } from '../core/images';
import { isSyncedSettingKey } from '../core/synced-settings';
import { toPlain } from '../core/plain';

/**
 * The shop on this phone as the ops a sync account is filled with (the
 * move, move/index.ts): built from the data as it is now - never from old
 * history - so a name erased on this phone (core/local-erasures.ts) is
 * already gone from what travels, and the phone's own outbox (ops marked
 * local, never sent) is not needed at all.
 *
 * Order matters for anyone reading the log from the top: the catalogue,
 * events, what the booth owns and brings, discounts, the settings, photos,
 * and then the sales, each sale taken back after the sale itself.
 *
 * Every op id is worked out, not drawn: the same change gives the same id
 * (uuidv5 of the local account, the type, the entity and when it last
 * changed), so building again after a restart, or for the changes made
 * while uploading, finds what was sent and sends only what is new. The
 * namespace is the target account's, so a move given up and made again into
 * another account never clashes with ids the first one stored (op ids are
 * unique across a server).
 */

/** The fixed root namespace of move op ids (a random uuid, chosen once). */
const MOVE_NAMESPACE = '6f1c2f86-3c55-4d4e-9b6e-2f7e0a7c9d41';

function uuidBytes(uuid: string): Uint8Array {
  const hex = uuid.replace(/-/g, '');
  return Uint8Array.from({ length: 16 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));
}

/** RFC 4122 version 5 (SHA-1, name-based). */
export async function uuidv5(namespace: string, name: string): Promise<string> {
  const ns = uuidBytes(namespace);
  const text = new TextEncoder().encode(name);
  const input = new Uint8Array(ns.length + text.length);
  input.set(ns);
  input.set(text, ns.length);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-1', input)).slice(0, 16);
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = [...hash].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The namespace of one move: the target account's. */
export const moveNamespace = (serverAccountId: string): Promise<string> => uuidv5(MOVE_NAMESPACE, serverAccountId);

export interface SnapshotContext {
  db: CoreDb;
  localAccountId: string;
  /** From moveNamespace(). */
  namespace: string;
  /** This phone's device id: every op is the phone's. */
  deviceId: string;
}

/** What one op describes, before its id is worked out. */
interface Draft {
  type: OpType;
  entity: string;
  at: number;
  payload: unknown;
}

/** A sale as it goes up: the revert travels as its own op after it, as on any till. */
function saleAsMade(tx: Transaction): Transaction {
  const { revertedBy: _by, revertedAt: _at, ...made } = tx;
  return made as Transaction;
}

/** Every op the shop is made of right now, in upload order, and the figures of the same data. */
export async function currentOps(ctx: SnapshotContext): Promise<{ drafts: Draft[]; figures: ImportFigures }> {
  const { db } = ctx;
  const [products, events, inventory, stock, discounts, settings, images, transactions] = await Promise.all([
    db.products.toArray(),
    db.events.toArray(),
    db.inventory.toArray(),
    db.eventStock.toArray(),
    db.discounts.toArray(),
    db.settings.toArray(),
    db.images.toArray(),
    db.transactions.toArray(),
  ]);
  const drafts: Draft[] = [];
  const add = (type: OpType, entity: string, at: number | undefined, payload: unknown): void => void drafts.push({ type, entity, at: Number(at) || 0, payload: toPlain(payload) });

  // Products deleted on the phone go too: as tombstones, so nothing deleted comes back on another device.
  for (const p of products) add('product.upsert', p.id, p.updatedAt, p);
  for (const e of events) add('event.upsert', e.id, e.updatedAt, e);
  for (const i of inventory) add('inventory.set', `${i.productId}:${i.variantId ?? ''}`, i.updatedAt, { ...i, variantId: i.variantId ?? '' });
  for (const s of stock) add('stock.set', `${s.eventId}:${s.productId}:${s.variantId ?? ''}`, s.updatedAt, { ...s, variantId: s.variantId ?? '' });
  // A deleted rule goes as an upsert carrying its deletedAt, which every reducer keeps as a tombstone (as a restore does).
  for (const d of discounts) add('discount.upsert', d.id, (d as { updatedAt?: number }).updatedAt, d);
  // Only what syncs: the rest of the table is this phone's own (its id, cursor, receipt counter, the erasure log).
  for (const row of settings) if (isSyncedSettingKey(row.key)) add('setting.upsert', row.key, row.updatedAt, { key: row.key, value: row.value, updatedAt: row.updatedAt ?? 0 });
  // Only photos a live product or variant points at; the thumbnail travels, as from any till.
  const referenced = new Set<string>();
  for (const p of products) {
    if (p.deletedAt) continue;
    if (p.imageId) referenced.add(p.imageId);
    for (const v of p.variants ?? []) if (v.imageId) referenced.add(v.imageId);
  }
  for (const rec of images) {
    if (!referenced.has(rec.id)) continue;
    add('image.meta', rec.id, rec.updatedAt, { imageId: rec.id, productId: rec.productId, updatedAt: rec.updatedAt, thumbB64: await blobToBase64(rec.thumb) });
  }
  const sales = [...transactions].sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));
  for (const tx of sales) add(tx.testRun ? 'tx.test.create' : 'tx.create', tx.id, tx.timestamp, saleAsMade(tx));
  for (const tx of sales) {
    if (!tx.revertedAt) continue;
    add(tx.testRun ? 'tx.test.revert' : 'tx.revert', tx.id, tx.revertedAt, { id: tx.id, revertedAt: tx.revertedAt, revertedBy: tx.revertedBy ?? '' });
  }
  return { drafts, figures: importFigures({ products, events, stock, transactions }) };
}

async function toOp(ctx: SnapshotContext, d: Draft): Promise<WireOp> {
  return {
    opId: await uuidv5(ctx.namespace, `${ctx.localAccountId}|${d.type}|${d.entity}|${d.at}`),
    deviceId: ctx.deviceId,
    ts: d.at || Date.now(),
    type: d.type,
    payload: d.payload,
  };
}

/**
 * Adds to the move every op of the shop as it is now that the move does not
 * hold yet - all of them the first time (the snapshot), only the changes
 * after that (the delta). A stock claim sent before and cleared since goes
 * as a cleared claim (a negative amount, the protocol's tombstone). Returns
 * how many ops were added and the figures of the data they were built from.
 */
export async function addCurrentOps(ctx: SnapshotContext, part: ImportOpRec['part'], now = Date.now()): Promise<{ added: number; figures: ImportFigures }> {
  const { drafts, figures } = await currentOps(ctx);
  const ops = await Promise.all(drafts.map((d) => toOp(ctx, d)));
  const { db } = ctx;
  // Claims that went up and are gone now: cleared on the server too.
  const live = new Set(drafts.filter((d) => d.type === 'stock.set').map((d) => d.entity));
  const sentClaims = new Map<string, boolean>();
  for (const rec of await db.importOps.orderBy('idx').toArray()) {
    if (rec.op.type !== 'stock.set') continue;
    const s = rec.op.payload as { eventId: string; productId: string; variantId?: string; broughtQty: number };
    const entity = `${s.eventId}:${s.productId}:${s.variantId ?? ''}`;
    // The newest op for the claim says whether it stands on the server now.
    sentClaims.set(entity, s.broughtQty >= 0);
  }
  for (const [entity, stands] of sentClaims) {
    if (!stands || live.has(entity)) continue;
    const [eventId, productId, variantId] = entity.split(':') as [string, string, string];
    ops.push(await toOp(ctx, { type: 'stock.set', entity: `${entity}|cleared`, at: now, payload: { eventId, productId, variantId, broughtQty: -1, updatedAt: now } }));
  }
  let added = 0;
  // One write, and nothing but the table in it (a Dexie transaction ends at the first other wait):
  // a snapshot is on the phone whole or not at all, whatever happens to the app.
  await db.transaction('rw', db.importOps, async () => {
    const known = new Set((await db.importOps.toCollection().primaryKeys()) as string[]);
    let idx = ((await db.importOps.orderBy('idx').last())?.idx ?? -1) + 1;
    const rows: ImportOpRec[] = [];
    for (const op of ops) {
      if (known.has(op.opId)) continue;
      known.add(op.opId);
      rows.push({ opId: op.opId, idx: idx++, sent: 0, part, op });
    }
    if (rows.length) await db.importOps.bulkAdd(rows);
    added = rows.length;
  });
  return { added, figures };
}
