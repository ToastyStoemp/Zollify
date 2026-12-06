import { ref, watch } from 'vue';
import type {
  EventStock,
  Product,
  PullResponse,
  PushResponse,
  SalesEvent,
  ServerOp,
  Transaction,
  DiscountRule,
  InventoryItem,
  ProductMerge,
} from '@zollify/shared';
import { openCoreDb, type OutboxOp } from './db';
import { isStaffOp } from '@zollify/shared';
import { authFetchAs, deviceFetch, getAccount, getDeviceAccount, personSession } from '../session';
import { isLocalMode } from '../local-mode';
import { deviceFlavor, deviceId, deviceName } from './device';
import { markSynced, pendingCount, pruneOutboxInBackground, refreshPendingCount, unsyncedOps } from './outbox';
import { loadCatalog } from './catalog';
import { loadSalesEvents } from './sales-events';
import { loadTransactions, removeTestRows } from './transactions';
import { TEST_CLEARED_AT_KEY, TEST_ENDED_RUNS_KEY } from './test-state';
import { materializeMerge } from './merge';
import { loadDiscounts } from './discounts';
import { loadTagGroups } from './tags';
import { claimClearedAt, loadInventory, rememberClaimCleared } from './inventory';
import { loadSellLockSettings } from './sell-lock';
import { base64ToBlob } from './images';
import { logDiagnostic } from './diagnostics';
import { isSyncedSettingKey } from './synced-settings';
import { applyRedaction, catchUpRedactions } from './redactions';

/**
 * Offline-first sync.
 *
 * Push first, then pull. Doing it in that order means a device's own changes
 * reach the server before it adopts anyone else's, so a slow device can't have
 * its unsent work silently overwritten by a pull it triggered itself.
 */

const CURSOR_KEY = 'core.syncCursor';
const EPOCH_KEY = 'core.syncEpoch';

export type SyncState = 'idle' | 'syncing' | 'offline' | 'error';

export const syncState = ref<SyncState>('idle');
/**
 * How far a pull with a real backlog has got - the first sync of a device,
 * or one back from a long time offline. Null while there is nothing worth a
 * progress bar (a routine pull is a page or less).
 */
export const syncProgress = ref<{ done: number; total: number } | null>(null);
/** Ops behind before a pull counts as a backlog worth showing progress for. */
const BACKLOG_OPS = 300;
export const lastSyncAt = ref(0);

/** Told after every sync that went through - proof the server answers. */
type SyncCompleted = (done: { at: number; pulled: number; pushed: number }) => void;
const completedListeners = new Set<SyncCompleted>();
export function onSyncCompleted(listener: SyncCompleted): () => void {
  completedListeners.add(listener);
  return () => void completedListeners.delete(listener);
}
function announceCompleted(done: Parameters<SyncCompleted>[0]): void {
  for (const listener of [...completedListeners]) {
    try {
      listener(done);
    } catch {
      // A listener failing is its own trouble; the sync went through.
    }
  }
}
export const lastSyncError = ref<string | null>(null);

/** A sale made on this device that the server refused (PushResponse.refused). */
export interface RefusedSale {
  txId: string;
  eventId: string | null;
  total: number;
  currency: string;
  at: number;
}
const REFUSED_KEY = 'sync.refusedSales';
/**
 * Sales the server would not take - a helper selling at an event they no
 * longer have. They stay in this device's history, but nowhere else, so the
 * device says so until someone deals with them (Home).
 */
export const refusedSales = ref<RefusedSale[]>([]);

export async function loadRefusedSales(): Promise<void> {
  if (!getAccount()) return;
  const row = await openCoreDb(getAccount()!.accountId).settings.get(REFUSED_KEY);
  refusedSales.value = Array.isArray(row?.value) ? (row.value as RefusedSale[]) : [];
}

async function recordRefused(batch: OutboxOp[], refused: string[]): Promise<void> {
  const ids = new Set(refused);
  const sales = batch
    .filter((op) => op.type === 'tx.create' && ids.has(op.opId))
    .map((op) => {
      const tx = op.payload as Pick<Transaction, 'id' | 'eventId' | 'total' | 'currency' | 'timestamp'>;
      return { txId: tx.id, eventId: tx.eventId ?? null, total: tx.total, currency: tx.currency, at: tx.timestamp ?? op.ts };
    });
  if (!sales.length) return;
  await loadRefusedSales();
  const known = new Set(refusedSales.value.map((r) => r.txId));
  refusedSales.value = [...refusedSales.value, ...sales.filter((r) => !known.has(r.txId))];
  await openCoreDb(getAccount()!.accountId).settings.put({ key: REFUSED_KEY, value: toPlainList(refusedSales.value) });
}

/** Dealt with (exported, re-entered by an admin): stop warning. The sales stay in this device's history. */
export async function dismissRefusedSales(): Promise<void> {
  refusedSales.value = [];
  if (getAccount()) await openCoreDb(getAccount()!.accountId).settings.put({ key: REFUSED_KEY, value: [] });
}

const toPlainList = (rows: RefusedSale[]): RefusedSale[] => rows.map((r) => ({ ...r }));

let inFlight: Promise<SyncResult> | null = null;

export interface SyncResult {
  pushed: number;
  pulled: number;
  ok: boolean;
  error?: string;
}

function requireAccountId(): string {
  const account = getAccount();
  if (!account) throw new Error('Sync was used while signed out.');
  return account.accountId;
}

async function readCursor(): Promise<{ since: number; epoch: number }> {
  const db = openCoreDb(requireAccountId());
  const [cursor, epoch] = await Promise.all([db.settings.get(CURSOR_KEY), db.settings.get(EPOCH_KEY)]);
  return {
    since: Number(cursor?.value ?? 0),
    epoch: Number(epoch?.value ?? 0),
  };
}

async function writeCursor(since: number, epoch: number): Promise<void> {
  const db = openCoreDb(requireAccountId());
  await db.settings.bulkPut([
    { key: CURSOR_KEY, value: since },
    { key: EPOCH_KEY, value: epoch },
  ]);
}

/**
 * Applies ops the server fanned out to us.
 *
 * Resolution is last-write-wins on `updatedAt`, matching the server. Anything
 * the client doesn't recognise is skipped rather than treated as an error: a
 * newer device on the account may legitimately emit op types this build has
 * never heard of, and refusing to sync over that would be worse than ignoring
 * them.
 */
async function applyOps(ops: ServerOp[]): Promise<number> {
  if (!ops.length) return 0;
  const db = openCoreDb(requireAccountId());
  let applied = 0;

  await db.transaction(
    'rw',
    // db.ops only for tx.redact, which also rewrites the sale's own unsent copy in the outbox.
    [db.products, db.events, db.eventStock, db.transactions, db.discounts, db.inventory, db.images, db.settings, db.ops],
    async () => {
    for (const op of ops) {
      try {
        applied += await applyOne(db, op);
      } catch (err) {
        // One malformed op must not poison the whole pull. A peer on a newer
        // build can emit a payload this one cannot read, and refusing every
        // other change because of it would strand the device.
        console.warn(`[zollify] skipped a bad ${op.type} op`, err);
      }
    }
  });

  return applied;
}

/** Applies a single op. Returns 1 when it changed something, 0 when superseded. */
async function applyOne(db: ReturnType<typeof openCoreDb>, op: ServerOp): Promise<number> {
  switch (op.type) {
    case 'product.upsert': {
      const incoming = op.payload as Product;
      const existing = await db.products.get(incoming.id);
      if (!existing || (incoming.updatedAt ?? 0) >= (existing.updatedAt ?? 0)) {
        await db.products.put(incoming);
        return 1;
      }
      return 0;
    }
    case 'product.delete': {
      // Last change wins, as on the server (reduceProducts): a delete older
      // than an edit that already arrived is ignored, whatever order the two
      // reach this device in. Older payloads were { productId, updatedAt }.
      const d = op.payload as { id?: string; deletedAt?: number; productId?: string; updatedAt?: number };
      const id = d.id ?? d.productId ?? '';
      const deletedAt = d.deletedAt ?? d.updatedAt ?? 0;
      const existing = await db.products.get(id);
      if (existing && deletedAt >= (existing.updatedAt ?? 0)) {
        await db.products.put({ ...existing, deletedAt, updatedAt: deletedAt });
        return 1;
      }
      return 0;
    }
    case 'event.upsert': {
      const incoming = op.payload as SalesEvent;
      const existing = await db.events.get(incoming.id);
      if (!existing || (incoming.updatedAt ?? 0) >= (existing.updatedAt ?? 0)) {
        await db.events.put(incoming);
        return 1;
      }
      return 0;
    }
    case 'tx.create': {
      const incoming = op.payload as Transaction;
      // Sales are immutable once made; first write wins and a replayed op
      // is a no-op rather than a duplicate row.
      if (!(await db.transactions.get(incoming.id))) {
        await db.transactions.put(incoming);
        return 1;
      }
      return 0;
    }
    case 'tx.revert': {
      const { id, revertedAt, revertedBy } = op.payload as {
        id: string;
        revertedAt: number;
        revertedBy: string;
      };
      const existing = await db.transactions.get(id);
      if (existing && !existing.revertedAt) {
        await db.transactions.put({ ...existing, revertedAt, revertedBy });
        return 1;
      }
      return 0;
    }
    // An erased customer's label taken off a sale's lines (redactions.ts). Server-written; a build
    // from before it falls to `default` below and skips it, and catches up once it is updated.
    case 'tx.redact':
      return applyRedaction(db, op.payload);
    // Test mode (test-mode.ts): kept like any sale, but apart from the real ones.
    case 'tx.test.create': {
      const incoming = op.payload as Transaction;
      const cleared = (await db.settings.get(TEST_CLEARED_AT_KEY))?.value;
      // Made before test data was cleared, by a device that synced late: already wiped.
      if (typeof cleared === 'number' && incoming.timestamp <= cleared) return 0;
      if (!(await db.transactions.get(incoming.id))) {
        await db.transactions.put({ ...incoming, testRun: incoming.testRun ?? 'unknown' });
        return 1;
      }
      return 0;
    }
    case 'tx.test.revert': {
      const { id, revertedAt, revertedBy } = op.payload as { id: string; revertedAt: number; revertedBy: string };
      const existing = await db.transactions.get(id);
      if (existing && existing.testRun && !existing.revertedAt) {
        await db.transactions.put({ ...existing, revertedAt, revertedBy });
        return 1;
      }
      return 0;
    }
    case 'tx.test.end': {
      const { run } = op.payload as { run: string };
      const row = await db.settings.get(TEST_ENDED_RUNS_KEY);
      const ended = Array.isArray(row?.value) ? (row.value as string[]) : [];
      if (typeof run !== 'string' || ended.includes(run)) return 0;
      await db.settings.put({ key: TEST_ENDED_RUNS_KEY, value: [...ended, run] });
      return 1;
    }
    case 'tx.test.clear': {
      const { at } = op.payload as { at: number };
      if (typeof at !== 'number') return 0;
      await removeTestRows(db, at);
      return 1;
    }
    case 'discount.upsert': {
      const incoming = op.payload as DiscountRule & { updatedAt?: number };
      const existing = (await db.discounts.get(incoming.id)) as
        | (DiscountRule & { updatedAt?: number })
        | undefined;
      if (!existing || (incoming.updatedAt ?? 0) >= (existing.updatedAt ?? 0)) {
        await db.discounts.put(incoming);
        return 1;
      }
      return 0;
    }
    case 'discount.delete': {
      // Last change wins, as on the server (reduceDiscounts). Older payloads were { ruleId, updatedAt }.
      const d = op.payload as { id?: string; deletedAt?: number; ruleId?: string; updatedAt?: number };
      const id = d.id ?? d.ruleId ?? '';
      const deletedAt = d.deletedAt ?? d.updatedAt ?? 0;
      const existing = (await db.discounts.get(id)) as (DiscountRule & { updatedAt?: number }) | undefined;
      if (existing && deletedAt >= (existing.updatedAt ?? 0)) {
        await db.discounts.put({ ...existing, deletedAt, updatedAt: deletedAt } as never);
        return 1;
      }
      return 0;
    }
    case 'inventory.set': {
      const incoming = op.payload as InventoryItem;
      const key: [string, string] = [incoming.productId, incoming.variantId ?? ''];
      const existing = await db.inventory.get(key);
      if (!existing || (incoming.updatedAt ?? 0) >= (existing.updatedAt ?? 0)) {
        await db.inventory.put({ ...incoming, variantId: incoming.variantId ?? '' });
        return 1;
      }
      return 0;
    }
    case 'stock.set': {
      const incoming = op.payload as EventStock;
      const key: [string, string, string] = [
        incoming.eventId,
        incoming.productId,
        incoming.variantId ?? '',
      ];
      const existing = await db.eventStock.get(key);
      if (existing && (incoming.updatedAt ?? 0) < (existing.updatedAt ?? 0)) return 0;
      // Cleared after this was set: an older claim arriving late stays cleared.
      if (!existing && (incoming.updatedAt ?? 0) < (await claimClearedAt(db, key))) return 0;

      // A negative quantity is the tombstone for a dropped claim: the protocol
      // has no stock.delete, and the event must fall back to the shared pool
      // rather than keep a stale reservation.
      if (incoming.broughtQty < 0) {
        await db.eventStock.delete(key);
        await rememberClaimCleared(db, key, incoming.updatedAt ?? 0);
        return 1;
      }

      await db.eventStock.put({ ...incoming, variantId: incoming.variantId ?? '' });
      return 1;
    }
    case 'product.merge': {
      // Append-only; the rewrite is idempotent, so a replayed op changes nothing.
      await materializeMerge(db, op.payload as ProductMerge);
      return 1;
    }
    case 'image.meta': {
      // Only the thumbnail travels. Until this device gets the full-size blob
      // (it never will, unless a backup is restored here) the thumb stands in
      // for it, which is what a second register's catalogue needs anyway.
      const incoming = op.payload as { imageId: string; productId: string; updatedAt: number; thumbB64?: string };
      if (!incoming.thumbB64) return 0;
      const existing = await db.images.get(incoming.imageId);
      if (existing && (existing.updatedAt ?? 0) >= (incoming.updatedAt ?? 0)) return 0;
      const thumb = base64ToBlob(incoming.thumbB64, 'image/webp');
      await db.images.put({ id: incoming.imageId, productId: incoming.productId, updatedAt: incoming.updatedAt, thumb, full: existing?.full ?? thumb });
      return 1;
    }
    case 'setting.upsert': {
      // Generic account-wide key/value, LWW on updatedAt - currently used
      // for the synced default active event (see DEFAULT_ACTIVE_KEY in
      // sales-events.ts). Applying it here only ever writes the row; a
      // helper without access to the event it names is protected at
      // read time, in loadSalesEvents()'s visibleEvents check, not here.
      const incoming = op.payload as { key: string; value: unknown; updatedAt?: number };
      // Device-local rows (this device's id, cursor, receipt counter) share
      // the table. No device should send one; if one arrives it is dropped,
      // never written over this device's own.
      if (!isSyncedSettingKey(incoming.key)) {
        console.warn(`[zollify] ignored a synced setting for the device-local key "${String(incoming.key)}" (from device ${op.deviceId})`);
        return 0;
      }
      const existing = await db.settings.get(incoming.key);
      if (!existing || (incoming.updatedAt ?? 0) >= (existing.updatedAt ?? 0)) {
        await db.settings.put(incoming);
        return 1;
      }
      return 0;
    }
    default:
      // Unknown to this build - skip rather than fail the whole batch.
      return 0;
  }
}

/** Well under the gateway's body limit, so a batch of image thumbnails still fits. */
export const PUSH_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Time limits on mobile data. A page of pulled changes can carry hundreds of
 * thumbnails; a push gets the usual 30 s plus time for its size at a slow
 * 256 kbit/s upload, so a full batch on a weak signal is not cut off and
 * retried forever.
 */
const PULL_TIMEOUT_MS = 90_000;
const SLOW_UPLOAD_BYTES_PER_S = 32 * 1024;
export const pushTimeoutMs = (bytes: number): number => 30_000 + Math.ceil(bytes / SLOW_UPLOAD_BYTES_PER_S) * 1000;

/**
 * Drains the outbox in batches bounded by op count and by bytes. Counting ops
 * alone let a restore with a few hundred thumbnails build one request the
 * server refused, after which nothing on the device ever synced again.
 */
async function push(): Promise<number> {
  let accepted = 0;
  const deviceInfo = { deviceId: await deviceId(), deviceName: await deviceName(), flavor: deviceFlavor() };
  const device = getDeviceAccount();
  // On a shared till each person's changes go up with their own token, so the
  // server applies their role and credits their sales. A change by someone
  // whose session is gone goes up as the device - the server still credits a
  // sale to a colleague added to this device - unless the device's own user
  // may not make that change: then it waits for that person to unlock again.
  const pusherOf = (op: OutboxOp): string | null | undefined => {
    if (!op.userId || !device || op.userId === device.userId) return null;
    if (personSession(op.userId)?.token) return op.userId;
    if (device.role !== 'member' || isStaffOp(op)) return null;
    return undefined;
  };
  for (let round = 0; round < 50; round++) {
    const pending = (await unsyncedOps()).map((op) => ({ op, by: pusherOf(op) })).filter((p) => p.by !== undefined);
    if (!pending.length) break;
    const by = pending[0]!.by as string | null;

    // Strip the local bookkeeping columns; the server validates against the
    // wire schema and would reject the extras.
    const batch: OutboxOp[] = [];
    let bytes = 0;
    for (const { op, by: who } of pending) {
      if (who !== by) continue;
      const size = JSON.stringify(op.payload).length + 200;
      if (batch.length && (bytes + size > PUSH_MAX_BYTES || batch.length >= 500)) break;
      batch.push(op);
      bytes += size;
    }

    let res: PushResponse;
    try {
      const body = JSON.stringify({ ...deviceInfo, ops: batch.map(({ seq: _seq, synced: _synced, userId: _userId, ...wire }) => wire) });
      res = (await authFetchAs(by, '/sync/push', { method: 'POST', body, timeoutMs: pushTimeoutMs(body.length) })) as PushResponse;
    } catch (err) {
      // That person's session ended mid-push: their changes go round again as the device.
      if (by && !personSession(by)) continue;
      throw err;
    }

    // A refused op is marked synced too - retrying would only be refused
    // again - but a refused sale is kept on record so the device can say so.
    if (res.refused?.length) await recordRefused(batch, res.refused);
    // Marked synced whether accepted or duplicate: a duplicate means the server
    // already has it, which is exactly what we were trying to achieve.
    await markSynced(batch.map((op) => op.seq!).filter((seq) => typeof seq === 'number'));
    accepted += res.accepted;
  }
  return accepted;
}

/**
 * How far the server looked to build a page. An older server does not say, so
 * it is worked out the old way: the last op of the page, or the tail when the
 * page is empty or marked caught up.
 */
function scannedTo(page: PullResponse): number {
  if (typeof page.scannedTo === 'number') return page.scannedTo;
  if (!page.ops.length || page.caughtUp) return page.latestSeq;
  return page.ops[page.ops.length - 1]!.serverSeq;
}

/**
 * Applies pages of ops until the server's tail is reached. The server pages
 * at 500, so the cursor moves to where the server says it looked - never
 * straight to latestSeq, which would silently skip everything between the end
 * of one page and the tail of the log. A page can be empty and still not be
 * the end: a restricted user's page may hold nothing they are allowed to read
 * while products and prices they do need lie further on.
 */
async function drain(first: PullResponse, since: number, query: string): Promise<{ applied: number; cursor: number }> {
  let page = first;
  let cursor = since;
  let applied = 0;
  const total = first.latestSeq - since;
  // A device's first sync always reports, however small: the screens are
  // empty until it lands and the user should know why.
  const track = since === 0 ? total > 0 : total >= BACKLOG_OPS;
  if (track) syncProgress.value = { done: 0, total };
  try {
    for (;;) {
      applied += await applyOps(page.ops);
      const reached = scannedTo(page);
      // A page that gets nowhere would be asked for again forever: stop here
      // and let the next sync try, rather than guess at the tail.
      if (reached <= cursor) break;
      cursor = reached;
      if (track) syncProgress.value = { done: Math.min(total, cursor - since), total };
      if (cursor >= page.latestSeq) break;
      await writeCursor(cursor, page.epoch ?? 0);
      page = (await deviceFetch(`/sync/pull?since=${cursor}${query}`, { timeoutMs: PULL_TIMEOUT_MS })) as PullResponse;
    }
  } finally {
    if (track) syncProgress.value = null;
  }
  return { applied, cursor };
}

/** Redactions this device skipped on an older build (redactions.ts). Never fails a sync: it is asked again next time. */
async function redactionsMissed(firstSync: boolean): Promise<number> {
  const fetchAll = () => deviceFetch('/sync/redactions', { timeoutMs: PULL_TIMEOUT_MS }) as Promise<{ ops?: ServerOp[] }>;
  return catchUpRedactions(openCoreDb(requireAccountId()), firstSync, fetchAll).catch(() => 0);
}

async function pull(): Promise<number> {
  const { since, epoch } = await readCursor();
  const caughtUp = await redactionsMissed(since === 0);
  // Past the first pull, skip this device's own ops: it made them and has
  // them already. A first pull (since 0) takes everything - a reinstall may
  // be getting back what it sent from this very device id.
  const query = since > 0 ? `&device=${encodeURIComponent(await deviceId())}` : '';
  // First sync: say so before the first page arrives, which can take a while.
  if (since === 0) syncProgress.value = { done: 0, total: 0 };
  let res: PullResponse;
  try {
    res = (await deviceFetch(`/sync/pull?since=${since}${query}`, { timeoutMs: PULL_TIMEOUT_MS })) as PullResponse;
  } catch (err) {
    syncProgress.value = null;
    throw err;
  }
  if (since === 0 && res.latestSeq === 0) syncProgress.value = null;

  const serverEpoch = res.epoch ?? 0;
  if (epoch !== 0 && serverEpoch !== 0 && serverEpoch !== epoch) {
    // The server rewrote its op log in place, so everything we cached from it
    // is stale. Discard synced data and re-pull from the beginning rather than
    // trying to reconcile against payloads that no longer exist.
    const db = openCoreDb(requireAccountId());
    await db.transaction('rw', [db.products, db.events, db.eventStock, db.transactions], async () => {
      // Transactions are deliberately kept. They are financial records and are
      // immutable once written, so there is nothing stale to discard - and a
      // sale made on this device but not yet pushed would be lost forever.
      await Promise.all([db.products.clear(), db.events.clear(), db.eventStock.clear()]);
    });
    await writeCursor(0, serverEpoch);
    const fresh = (await deviceFetch('/sync/pull?since=0', { timeoutMs: PULL_TIMEOUT_MS })) as PullResponse;
    const result = await drain(fresh, 0, '');
    await writeCursor(result.cursor, fresh.epoch ?? serverEpoch);
    return result.applied;
  }

  const result = await drain(res, since, query);
  await writeCursor(result.cursor, serverEpoch);
  return result.applied + caughtUp;
}

/** Failed syncs in a row - logged when it starts failing and when it works again, not on every retry. */
let failuresInRow = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
/** After a failure, try again soon and then less often; the minute's poll takes over past these. */
const RETRY_AFTER_MS = [5_000, 15_000, 30_000, 60_000];

/** What the device says its connection is ("cellular/4g", "wifi"), for the log; unknown where it does not say. */
function networkKind(): string {
  const c = typeof navigator !== 'undefined' ? (navigator as Navigator & { connection?: { type?: string; effectiveType?: string } }).connection : undefined;
  return [c?.type, c?.effectiveType].filter(Boolean).join('/') || 'unknown';
}

/**
 * Runs one sync cycle. Concurrent callers share the in-flight run - a screen
 * that syncs on mount plus a timer tick should not produce two pushes racing
 * over the same outbox rows.
 */
export async function syncNow(): Promise<SyncResult> {
  // On this phone only there is nowhere to sync to; nothing is attempted.
  if (isLocalMode()) return { pushed: 0, pulled: 0, ok: false, error: 'On this phone only - there is no sync account.' };
  if (inFlight) return inFlight;
  if (!getAccount()) return { pushed: 0, pulled: 0, ok: false, error: 'Not signed in.' };

  inFlight = (async () => {
    syncState.value = 'syncing';
    lastSyncError.value = null;
    try {
      const pushed = await push();
      const pulled = await pull();

      // Reload the in-memory stores so the UI reflects what just arrived.
      if (pulled > 0) {
        await Promise.all([
          loadCatalog(),
          loadSalesEvents(),
          loadTransactions(),
          loadDiscounts(),
          loadInventory(),
          loadSellLockSettings().catch(() => undefined),
          loadTagGroups().catch(() => undefined),
        ]);
      }
      await refreshPendingCount();
      pruneOutboxInBackground();

      lastSyncAt.value = Date.now();
      syncState.value = 'idle';
      announceCompleted({ at: lastSyncAt.value, pulled, pushed });
      if (failuresInRow > 0) logDiagnostic(`sync working again after ${failuresInRow} failed attempt${failuresInRow === 1 ? '' : 's'} (network: ${networkKind()})`);
      failuresInRow = 0;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      return { pushed, pulled, ok: true };
    } catch (err) {
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      syncState.value = offline ? 'offline' : 'error';
      const message = err instanceof Error ? err.message : String(err);
      lastSyncError.value = message;
      failuresInRow++;
      // In the device log a support request sends: the first failure, then every tenth.
      if (failuresInRow === 1 || failuresInRow % 10 === 0) {
        console.warn(`[zollify] sync failed (attempt ${failuresInRow}, network: ${networkKind()}${offline ? ', offline' : ''}): ${message}`);
      }
      scheduleRetry(offline);
      // Not a thrown error: being offline is the normal state at a booth, and
      // callers should not have to treat it as exceptional.
      return { pushed: 0, pulled: 0, ok: false, error: message };
    } finally {
      inFlight = null;
    }
  })();

  return inFlight;
}

let timer: ReturnType<typeof setInterval> | null = null;
let pushSoon: ReturnType<typeof setTimeout> | null = null;
let stopWatchingOutbox: (() => void) | null = null;

/** How long to let a burst of edits settle before pushing them as one batch. */
const PUSH_DEBOUNCE_MS = 1_500;

/**
 * Polling is only the fallback. While the live channel is up, every push by
 * another device rings it and this one pulls at once (see realtime.ts), so a
 * poll every minute only re-asked a question already answered - 1,440 times a
 * day. With the channel down it is the only way to hear of changes, so it
 * stays brisk then.
 */
const POLL_LIVE_MS = 5 * 60_000;
const POLL_FALLBACK_MS = 60_000;
let liveChannel: () => boolean = () => false;
let lastPollAt = 0;

/** Lets realtime.ts tell the poller whether nudges are arriving. */
export function setLiveChannelProbe(probe: () => boolean): void {
  liveChannel = probe;
}

/**
 * Starts periodic sync, plus an immediate attempt whenever the network
 * returns, plus a push shortly after anything is queued - a sale on one
 * register should be on the other within seconds, not at the next tick.
 */
export function startAutoSync(): void {
  stopAutoSync();
  if (isLocalMode()) return console.warn('[zollify] sync is not started on this phone only');
  lastPollAt = Date.now();
  timer = setInterval(() => {
    const due = liveChannel() ? POLL_LIVE_MS : POLL_FALLBACK_MS;
    if (Date.now() - Math.max(lastPollAt, lastSyncAt.value) < due) return;
    lastPollAt = Date.now();
    void syncNow();
  }, 15_000);
  stopWatchingOutbox = watch(pendingCount, (count) => {
    if (count === 0 || pushSoon) return;
    pushSoon = setTimeout(() => {
      pushSoon = null;
      void syncNow();
    }, PUSH_DEBOUNCE_MS);
  });
  if (typeof window !== 'undefined') {
    window.addEventListener('online', onOnline);
  }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
  void syncNow();
}

function onOnline(): void {
  void syncNow();
}

/** Back in front - the screen woke, the app reopened: a connection held while asleep is likely gone, so sync now. */
function onVisible(): void {
  if (document.visibilityState === 'visible') void syncNow();
}

/** A failed sync is tried again soon while auto-sync runs; offline, the `online` event does it instead. */
function scheduleRetry(offline: boolean): void {
  if (!timer || offline || retryTimer) return;
  const wait = RETRY_AFTER_MS[Math.min(failuresInRow, RETRY_AFTER_MS.length) - 1]!;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void syncNow();
  }, wait);
}

export function stopAutoSync(): void {
  if (timer) clearInterval(timer);
  timer = null;
  if (pushSoon) clearTimeout(pushSoon);
  pushSoon = null;
  stopWatchingOutbox?.();
  stopWatchingOutbox = null;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  if (typeof window !== 'undefined') window.removeEventListener('online', onOnline);
  if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
}
