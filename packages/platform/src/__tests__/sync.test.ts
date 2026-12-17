import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountSnapshot } from '@zollify/sdk';

const account: AccountSnapshot = {
  accountId: 'acct-sync',
  accountName: 'Sync Booth',
  userId: 'u-1',
  email: 'owner@example.com',
  role: 'owner',
  allowedEventIds: null,
  profile: { setupCompletedAt: 1, artist: { companyName: '', fullName: '', street: '', street2: '', postCodeCity: '', countryOfOrigin: '', phone: '', email: '', vatId: '', eori: '' }, defaultCurrency: 'CHF' },
};

/** Requests the fake server has seen, so tests can assert on ordering. */
const calls: { path: string; body?: unknown; as?: string | null; timeoutMs?: number }[] = [];
let pushResponse: unknown = { accepted: 0, duplicates: 0, latestSeq: 0 };
let failPush = false;
let pullResponses: unknown[] = [];

/** People unlocked on a shared till whose sessions the fake device holds. */
const heldPeople = new Set<string>();
let actingAs: string | null = null;
let deviceRole = 'owner';
const fakeFetch = async (path: string, init?: RequestInit & { timeoutMs?: number }, as: string | null = null) => {
  calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined, as, timeoutMs: init?.timeoutMs });
  if (path.startsWith('/sync/push')) {
    if (failPush) throw new Error('network down');
    return pushResponse;
  }
  return pullResponses.shift() ?? { ops: [], latestSeq: 0 };
};

vi.mock('../session', () => ({
  getAccount: () => (account && actingAs ? { ...account, userId: actingAs } : account),
  getDeviceAccount: () => (account ? { ...account, role: deviceRole } : null),
  personSession: (id: string) => (heldPeople.has(id) ? { token: 't' } : null),
  onAccountChange: () => () => {},
  authFetch: (path: string, init?: RequestInit) => fakeFetch(path, init, actingAs),
  authFetchAs: (as: string | null, path: string, init?: RequestInit) => fakeFetch(path, init, as),
  deviceFetch: (path: string, init?: RequestInit) => fakeFetch(path, init, null),
}));

const { deleteCoreDb, openCoreDb } = await import('../core/db');
const catalog = await import('../core/catalog');
const events = await import('../core/sales-events');
const outbox = await import('../core/outbox');
const sync = await import('../core/sync');
const device = await import('../core/device');

function product(id: string, title: string, updatedAt: number) {
  return { id, title, price: 5, forSale: true, unlisted: false, updatedAt } as never;
}

beforeEach(async () => {
  calls.length = 0;
  pullResponses = [];
  pushResponse = { accepted: 0, duplicates: 0, latestSeq: 0 };
  failPush = false;
  heldPeople.clear();
  actingAs = null;
  deviceRole = 'owner';
  await deleteCoreDb(account.accountId);
  catalog.resetCatalogCache();
  events.resetSalesEventCache();
  device.resetDeviceCache();
});

describe('sync on a shared till', () => {
  it("pushes each person's changes with their own session, and holds what the device may not send for them", async () => {
    deviceRole = 'member';
    actingAs = 'sam';
    heldPeople.add('sam');
    await outbox.queueOp({ type: 'tx.create', payload: { id: 'by-sam' } });
    actingAs = 'owner-2';
    await outbox.queueOp({ type: 'tx.create', payload: { id: 'by-owner' } });
    await outbox.queueOp({ type: 'product.upsert', payload: product('p9', 'Owner edit', 1) });
    actingAs = null;
    await outbox.queueOp({ type: 'tx.create', payload: { id: 'by-device' } });

    await sync.syncNow();

    const pushes = calls.filter((c) => c.path === '/sync/push').map((c) => ({ as: c.as, ids: (c.body as { ops: { payload: { id: string } }[] }).ops.map((o) => o.payload.id) }));
    // Sam's sale under Sam; the owner's sale and the device's own as the device. The
    // owner's product edit waits: a staff device may not make it, and the owner is gone.
    expect(pushes).toEqual([
      { as: 'sam', ids: ['by-sam'] },
      { as: null, ids: ['by-owner', 'by-device'] },
    ]);
    expect((await outbox.unsyncedOps()).map((o) => o.type)).toEqual(['product.upsert']);
    expect(pushes.flatMap((p) => p.ids)).not.toContain('p9');
  });
});

describe('sync on a weak connection', () => {
  it('gives a pull 90 s and a push 30 s plus time for its size', async () => {
    await catalog.upsertProduct(product('p1', 'Print', 1));
    await sync.syncNow();
    const push = calls.find((c) => c.path === '/sync/push')!;
    const pull = calls.find((c) => c.path.startsWith('/sync/pull'))!;
    expect(pull.timeoutMs).toBe(90_000);
    expect(push.timeoutMs).toBeGreaterThanOrEqual(31_000);
    expect(push.timeoutMs).toBeLessThan(40_000);
  });

  it('tells the listeners when a sync went through - and only then (how the till learns the server is back)', async () => {
    const heard: number[] = [];
    const off = sync.onSyncCompleted((done) => heard.push(done.at));
    await catalog.upsertProduct(product('p1', 'Print', 1));
    failPush = true;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await sync.syncNow();
    expect(heard).toHaveLength(0);
    failPush = false;
    await sync.syncNow();
    expect(heard).toHaveLength(1);
    off();
    vi.mocked(console.warn).mockRestore();
  });

  it('notes in the log when sync starts failing, and when it works again', async () => {
    const { diagnosticLogText } = await import('../core/diagnostics');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await catalog.upsertProduct(product('p1', 'Print', 1));
    failPush = true;
    expect((await sync.syncNow()).ok).toBe(false);
    expect((await sync.syncNow()).ok).toBe(false);
    // The first failure is noted, the next ones are not repeated every minute.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/sync failed \(attempt 1, network: .+\): network down/);
    failPush = false;
    expect((await sync.syncNow()).ok).toBe(true);
    expect(diagnosticLogText()).toMatch(/sync working again after 2 failed attempts/);
    warn.mockRestore();
  });
});

describe('sync', () => {
  it('pushes before it pulls', async () => {
    // A device must get its own work to the server before adopting anyone
    // else's, or a slow client can have unsent changes overwritten by a pull it
    // triggered itself.
    await catalog.upsertProduct(product('p1', 'Anchor print', 1000));

    await sync.syncNow();

    expect(calls.map((c) => c.path.split('?')[0])).toEqual(['/sync/push', '/sync/pull']);
  });

  it('sends wire ops without local bookkeeping columns', async () => {
    await catalog.upsertProduct(product('p1', 'Anchor print', 1000));

    await sync.syncNow();

    const body = calls[0]?.body as { ops: Record<string, unknown>[] };
    expect(body.ops).toHaveLength(1);
    expect(body.ops[0]).toHaveProperty('opId');
    expect(body.ops[0]).toHaveProperty('deviceId');
    expect(body.ops[0]).not.toHaveProperty('synced');
    expect(body.ops[0]).not.toHaveProperty('seq');
  });

  it('marks the outbox synced once the server has the ops', async () => {
    await catalog.upsertProduct(product('p1', 'Anchor print', 1000));
    expect(await outbox.unsyncedOps()).toHaveLength(1);

    await sync.syncNow();

    expect(await outbox.unsyncedOps()).toHaveLength(0);
  });

  it('applies a newer incoming product and ignores a stale one', async () => {
    // upsertProduct stamps updatedAt with Date.now(), so incoming fixtures are
    // anchored to now too - a peer's clock is in the same era, not in 1970.
    await catalog.upsertProduct(product('p1', 'Local title', 0));
    const localAt = (await openCoreDb(account.accountId).products.get('p1'))!.updatedAt!;

    pullResponses = [
      {
        ops: [
          { opId: 'a'.repeat(16), deviceId: 'other', ts: 1, serverSeq: 1, type: 'product.upsert', payload: product('p1', 'Newer title', localAt + 1000) },
          { opId: 'b'.repeat(16), deviceId: 'other', ts: 1, serverSeq: 2, type: 'product.upsert', payload: product('p2', 'Stale', 500) },
          { opId: 'c'.repeat(16), deviceId: 'other', ts: 1, serverSeq: 3, type: 'product.upsert', payload: product('p2', 'Winner', 900) },
        ],
        latestSeq: 3,
      },
    ];

    await sync.syncNow();

    const db = openCoreDb(account.accountId);
    expect((await db.products.get('p1'))?.title).toBe('Newer title');
    // Last-write-wins on updatedAt, regardless of arrival order.
    expect((await db.products.get('p2'))?.title).toBe('Winner');
  });

  it('skips op types this build does not understand', async () => {
    // A newer device on the account may emit types this build has never heard
    // of; refusing the whole batch would be worse than ignoring them.
    pullResponses = [
      {
        ops: [
          { opId: 'd'.repeat(16), deviceId: 'other', ts: 1, serverSeq: 1, type: 'image.meta', payload: {} },
          { opId: 'e'.repeat(16), deviceId: 'other', ts: 1, serverSeq: 2, type: 'product.upsert', payload: product('p9', 'Kept', 100) },
        ],
        latestSeq: 2,
      },
    ];

    const result = await sync.syncNow();

    expect(result.ok).toBe(true);
    await expect(openCoreDb(account.accountId).products.get('p9')).resolves.toBeDefined();
  });

  it('keeps applying the batch when one known op has a malformed payload', async () => {
    // A peer on a newer build can send a payload this one cannot read. That is
    // a reason to skip the op, not to strand the device on an old cursor.
    pullResponses = [
      {
        ops: [
          { opId: 'f'.repeat(16), deviceId: 'other', ts: 1, serverSeq: 1, type: 'product.upsert', payload: { nonsense: true } },
          { opId: 'g'.repeat(16), deviceId: 'other', ts: 1, serverSeq: 2, type: 'product.upsert', payload: product('p8', 'Survived', 100) },
        ],
        latestSeq: 2,
      },
    ];

    const result = await sync.syncNow();

    expect(result.ok).toBe(true);
    await expect(openCoreDb(account.accountId).products.get('p8')).resolves.toBeDefined();
  });

  it('advances the cursor so the next pull asks only for what is new', async () => {
    pullResponses = [
      { ops: [], latestSeq: 42 },
      { ops: [], latestSeq: 42 },
    ];

    await sync.syncNow();
    calls.length = 0;
    await sync.syncNow();

    // Past the first pull, this device's own ops are left out - it has them.
    const id = await device.deviceId();
    expect(calls.find((c) => c.path.startsWith('/sync/pull'))?.path).toBe(`/sync/pull?since=42&device=${id}`);
  });

  it('jumps to the tail when the server says the rest is all its own ops', async () => {
    const op = (seq: number, id: string) => ({ opId: id.repeat(16), deviceId: 'other', ts: 1, serverSeq: seq, type: 'product.upsert', payload: product(id, `P${seq}`, 1000 + seq) });
    pullResponses = [
      { ops: [], latestSeq: 10 },
      // Ops 6-10 were this device's own sales: skipped, and no need to ask again.
      { ops: [op(15, 'j')], latestSeq: 20, caughtUp: true },
      { ops: [], latestSeq: 20 },
    ];
    await sync.syncNow();
    calls.length = 0;
    await sync.syncNow();
    expect(calls.filter((c) => c.path.startsWith('/sync/pull'))).toHaveLength(1);
    expect(catalog.getProduct('j')?.title).toBe('P15');
    calls.length = 0;
    await sync.syncNow();
    expect(calls.find((c) => c.path.startsWith('/sync/pull'))?.path).toMatch(/^\/sync\/pull\?since=20&device=/);
  });

  it('keeps pulling pages until the server tail, and the cursor follows the last op applied', async () => {
    // The server pages at 500; a client that jumped its cursor to latestSeq
    // after one page would silently skip everything in between.
    const op = (seq: number, id: string) => ({ opId: id.repeat(16), deviceId: 'other', ts: 1, serverSeq: seq, type: 'product.upsert', payload: product(id, `P${seq}`, 1000 + seq) });
    pullResponses = [
      { ops: [op(1, 'e'), op(2, 'f')], latestSeq: 4 },
      { ops: [op(3, 'g'), op(4, 'h')], latestSeq: 4 },
    ];

    await sync.syncNow();

    const pulls = calls.filter((c) => c.path.startsWith('/sync/pull')).map((c) => c.path);
    expect(pulls).toEqual(['/sync/pull?since=0', '/sync/pull?since=2']);
    expect(catalog.getProduct('h')?.title).toBe('P4');
    calls.length = 0;
    await sync.syncNow();
    expect(calls.find((c) => c.path.startsWith('/sync/pull'))?.path).toBe(`/sync/pull?since=4&device=${await device.deviceId()}`);
  });

  it('keeps pulling past pages a restricted user may read nothing of, to the ops behind them', async () => {
    // A helper's pages can filter down to nothing while the catalogue lies
    // further on; jumping to latestSeq there would lose it for good.
    const op = (seq: number, id: string) => ({ opId: id.repeat(16), deviceId: 'other', ts: 1, serverSeq: seq, type: 'product.upsert', payload: product(id, `P${seq}`, 1000 + seq) });
    pullResponses = [
      { ops: [], latestSeq: 1200, scannedTo: 500 },
      { ops: [], latestSeq: 1200, scannedTo: 1000 },
      { ops: [op(1100, 'k')], latestSeq: 1200, scannedTo: 1200 },
    ];

    await sync.syncNow();

    const pulls = calls.filter((c) => c.path.startsWith('/sync/pull')).map((c) => c.path);
    expect(pulls).toEqual(['/sync/pull?since=0', '/sync/pull?since=500', '/sync/pull?since=1000']);
    expect(catalog.getProduct('k')?.title).toBe('P1100');
    calls.length = 0;
    await sync.syncNow();
    expect(calls.find((c) => c.path.startsWith('/sync/pull'))?.path).toMatch(/^\/sync\/pull\?since=1200&device=/);
  });

  it('stops, without skipping ahead, when a page does not move the scan forward', async () => {
    pullResponses = [
      { ops: [], latestSeq: 900, scannedTo: 500 },
      { ops: [], latestSeq: 900, scannedTo: 500 },
    ];

    await sync.syncNow();

    expect(calls.filter((c) => c.path.startsWith('/sync/pull'))).toHaveLength(2);
    calls.length = 0;
    await sync.syncNow();
    expect(calls.find((c) => c.path.startsWith('/sync/pull'))?.path).toMatch(/^\/sync\/pull\?since=500&device=/);
  });

  it('discards local data and re-pulls when the server epoch changes', async () => {
    pullResponses = [{ ops: [], latestSeq: 5, epoch: 1 }];
    await sync.syncNow();

    pullResponses = [
      { ops: [], latestSeq: 9, epoch: 2 },
      { ops: [{ opId: 'f'.repeat(16), deviceId: 'o', ts: 1, serverSeq: 1, type: 'product.upsert', payload: product('p1', 'Rebuilt', 10) }], latestSeq: 9, epoch: 2 },
    ];
    calls.length = 0;

    await sync.syncNow();

    // A changed epoch means the server rewrote its log, so the cached payloads
    // are stale and the only safe move is a full re-pull from zero.
    expect(calls.some((c) => c.path === '/sync/pull?since=0')).toBe(true);
    expect((await openCoreDb(account.accountId).products.get('p1'))?.title).toBe('Rebuilt');
  });

  it('reports being offline instead of throwing', async () => {
    failPush = true;
    await catalog.upsertProduct(product('p1', 'Anchor print', 1000));

    const result = await sync.syncNow();

    expect(result.ok).toBe(false);
    // Being offline is the normal state at a booth; callers should not have to
    // treat it as exceptional.
    expect(sync.syncState.value === 'error' || sync.syncState.value === 'offline').toBe(true);
  });

  it('splits a push into byte-bounded batches so big payloads cannot wedge the outbox', async () => {
    // Twelve ops of ~1 MB each: counted alone they are one batch of 12; by
    // bytes they must go in several requests, each under the cap.
    const big = 'x'.repeat(1_000_000);
    for (let i = 0; i < 12; i++) await outbox.queueOp({ type: 'image.meta', payload: { imageId: `img${i}`, productId: 'p1', updatedAt: i, thumbB64: big } });

    await sync.syncNow();

    const pushes = calls.filter((c) => c.path === '/sync/push');
    expect(pushes.length).toBeGreaterThan(1);
    for (const p of pushes) expect(JSON.stringify(p.body).length).toBeLessThan(5 * 1024 * 1024);
    expect(pushes.reduce((n, p) => n + (p.body as { ops: unknown[] }).ops.length, 0)).toBe(12);
    expect(await outbox.unsyncedOps()).toHaveLength(0);
  });

  it('stores a pulled image thumbnail so a second device can show the photo', async () => {
    const thumbB64 = btoa('webp-bytes');
    pullResponses = [{ ops: [{ seq: 1, opId: 'op-image-000000001', deviceId: 'other', ts: 1, type: 'image.meta', payload: { imageId: 'img1', productId: 'p1', updatedAt: 5, thumbB64 } }], latestSeq: 1 }];

    await sync.syncNow();

    const rec = await openCoreDb(account.accountId).images.get('img1');
    expect(rec?.productId).toBe('p1');
    expect(rec?.thumb.type).toBe('image/webp');
    // No full-size copy travels; the thumbnail stands in for it here.
    expect(rec?.full).toBe(rec?.thumb);
  });
});

describe('sales the server refuses', () => {
  it('are marked synced (no endless retry) but kept on record, and can be dismissed', async () => {
    await outbox.queueOp({ type: 'tx.create', payload: { id: 'tx-ok', eventId: 'A', total: 10, currency: 'CHF', timestamp: 5 } });
    await outbox.queueOp({ type: 'tx.create', payload: { id: 'tx-refused', eventId: 'B', total: 25, currency: 'EUR', timestamp: 6 } });
    const pending = await outbox.unsyncedOps();
    const refusedOp = pending.find((op) => (op.payload as { id: string }).id === 'tx-refused')!;
    pushResponse = { accepted: 1, duplicates: 0, latestSeq: 1, refused: [refusedOp.opId] };
    await sync.syncNow();
    expect(await outbox.unsyncedOps()).toHaveLength(0);
    expect(sync.refusedSales.value).toEqual([{ txId: 'tx-refused', eventId: 'B', total: 25, currency: 'EUR', at: 6 }]);
    // Survives a restart.
    sync.refusedSales.value = [];
    await sync.loadRefusedSales();
    expect(sync.refusedSales.value.map((r) => r.txId)).toEqual(['tx-refused']);
    await sync.dismissRefusedSales();
    await sync.loadRefusedSales();
    expect(sync.refusedSales.value).toEqual([]);
  });
});

describe('a helper whose event was taken away', () => {
  it('is not put back on it at start-up, and the till has no event', async () => {
    const db = openCoreDb(account.accountId);
    for (const id of ['A', 'B']) await db.events.put({ id, name: id, venue: {}, currency: 'CHF', status: 'active', updatedAt: 1 } as never);
    await db.settings.put({ key: 'core.activeEventId', value: 'A' });
    account.allowedEventIds = ['B'];
    try {
      events.resetSalesEventCache();
      await events.loadSalesEvents();
      expect(events.activeEventId.value).not.toBe('A');
      expect(events.activeEvent.value).toBeNull();
    } finally {
      account.allowedEventIds = null;
    }
  });
});

describe('last change wins, as on the server', () => {
  const op = (n: number, type: string, payload: unknown) => ({ opId: String(n).padStart(16, '0'), deviceId: 'other', ts: 1, serverSeq: n, type, payload });

  it('a delete made before an edit does not delete the edited product, whichever arrives first', async () => {
    pullResponses = [{ ops: [op(1, 'product.upsert', product('p1', 'Edited at 10:05', 1005)), op(2, 'product.delete', { id: 'p1', deletedAt: 1000 })], latestSeq: 2 }];
    await sync.syncNow();
    expect((await openCoreDb(account.accountId).products.get('p1'))?.deletedAt).toBeUndefined();
  });

  it('a delete made after the last edit deletes it', async () => {
    pullResponses = [{ ops: [op(1, 'product.upsert', product('p1', 'Print', 1000)), op(2, 'product.delete', { id: 'p1', deletedAt: 1005 })], latestSeq: 2 }];
    await sync.syncNow();
    expect((await openCoreDb(account.accountId).products.get('p1'))?.deletedAt).toBe(1005);
  });

  it('a cleared claim stays cleared when an older claim from an offline device syncs in later', async () => {
    const claim = (qty: number, at: number) => ({ eventId: 'A', productId: 'p1', variantId: '', broughtQty: qty, updatedAt: at });
    pullResponses = [{ ops: [op(1, 'stock.set', claim(5, 1000)), op(2, 'stock.set', claim(-1, 1100))], latestSeq: 2 }];
    await sync.syncNow();
    pullResponses = [{ ops: [op(3, 'stock.set', claim(7, 1050))], latestSeq: 3 }];
    await sync.syncNow();
    expect(await openCoreDb(account.accountId).eventStock.get(['A', 'p1', ''])).toBeUndefined();
    // A newer claim after the clear does count.
    pullResponses = [{ ops: [op(4, 'stock.set', claim(3, 1200))], latestSeq: 4 }];
    await sync.syncNow();
    expect((await openCoreDb(account.accountId).eventStock.get(['A', 'p1', '']))?.broughtQty).toBe(3);
  });
});
