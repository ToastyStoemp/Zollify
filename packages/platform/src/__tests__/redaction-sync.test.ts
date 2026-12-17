import 'fake-indexeddb/auto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountSnapshot } from '@zollify/sdk';
import type { Transaction } from '@zollify/shared';

/**
 * An erased customer leaves the sales a device holds: the server's
 * `tx.redact` op rewrites the label of the named lines here, in the local
 * sale and in its unsent copy, and nothing else. A build from before the op
 * existed must keep syncing when it meets one.
 */

const account: AccountSnapshot = {
  accountId: 'acct-redact',
  accountName: 'Ink Booth',
  userId: 'u-1',
  email: 'owner@example.com',
  role: 'owner',
  allowedEventIds: null,
  profile: { setupCompletedAt: 1, artist: { companyName: '', fullName: '', street: '', street2: '', postCodeCity: '', countryOfOrigin: '', phone: '', email: '', vatId: '', eori: '' }, defaultCurrency: 'EUR' },
};

const calls: string[] = [];
let pullResponses: unknown[] = [];
let redactions: unknown = { ops: [] };
const fakeFetch = async (path: string) => {
  calls.push(path);
  if (path.startsWith('/sync/push')) return { accepted: 0, duplicates: 0, latestSeq: 0 };
  if (path.startsWith('/sync/redactions')) {
    if (redactions instanceof Error) throw redactions;
    return redactions;
  }
  return pullResponses.shift() ?? { ops: [], latestSeq: 0 };
};

vi.mock('../session', () => ({
  getAccount: () => account,
  getDeviceAccount: () => account,
  personSession: () => null,
  onAccountChange: () => () => {},
  authFetch: (path: string) => fakeFetch(path),
  authFetchAs: (_as: string | null, path: string) => fakeFetch(path),
  deviceFetch: (path: string) => fakeFetch(path),
}));

const { deleteCoreDb, openCoreDb } = await import('../core/db');
const catalog = await import('../core/catalog');
const events = await import('../core/sales-events');
const txs = await import('../core/transactions');
const sync = await import('../core/sync');
const device = await import('../core/device');

const NAME = 'Annelies Vandenberghe';
const print = { pid: 'p-fox', vid: null, title: 'Fox print', qty: 2, unitPrice: 12.5, lineTotal: 25 };
const memberLine = (title: string, id = 'mem-1') => ({ pid: 'module:loyalty:member', vid: null, title, qty: 1, unitPrice: 0, lineTotal: 0, ref: { moduleId: 'loyalty', kind: 'member', id } });
const sale = (id: string, memberTitle: string, memberId?: string): Transaction =>
  ({
    id, eventId: 'ev-1', deviceId: 'till-1', timestamp: 1_760_000_000_000, method: 'cash', payments: [{ kind: 'cash', amount: 25, provider: 'manual' }],
    items: [print, memberLine(memberTitle, memberId)], discounts: [], total: 25, currency: 'EUR', receiptNumber: 'T1-00007', receiptToken: 'tok',
    tax: { country: 'BE', exempt: false, rates: [21, 21] },
  }) as unknown as Transaction;
/** A redaction as the server writes it (see the server's sale-redaction test). */
const redact = (seq: number, id: string) => ({
  serverSeq: seq, opId: `srv-${seq}`, deviceId: 'server:redaction', ts: 9, type: 'tx.redact',
  payload: { id, eventId: 'ev-1', redactionId: 'r1', at: 9, lines: [{ index: 1, title: 'Loyalty card' }] },
});
const db = () => openCoreDb(account.accountId);
const everything = async (): Promise<string> => JSON.stringify([await db().transactions.toArray(), await db().ops.toArray()]);

beforeEach(async () => {
  calls.length = 0;
  pullResponses = [];
  redactions = { ops: [] };
  await deleteCoreDb(account.accountId);
  catalog.resetCatalogCache();
  events.resetSalesEventCache();
  txs.resetTransactionCache();
  device.resetDeviceCache();
});

describe('a device that already holds the sale', () => {
  beforeEach(async () => {
    await db().settings.bulkPut([{ key: 'core.syncCursor', value: 4 }, { key: 'core.redactionsCaughtUp', value: true }]);
    await db().transactions.bulkPut([sale('t1', `Ink Club · ${NAME}`), sale('t2', 'Ink Club · Annelie Vandenberghe', 'mem-2')]);
  });

  it('rewrites the label of the named line on its next pull, and nothing else', async () => {
    pullResponses = [{ ops: [redact(5, 't1')], latestSeq: 5 }];
    const result = await sync.syncNow();
    expect(result).toMatchObject({ ok: true, pulled: 1 });
    const now = (await db().transactions.get('t1'))!;
    expect(now).toEqual({ ...sale('t1', 'Loyalty card') });
    expect(JSON.stringify(now)).not.toContain(NAME);
    // The near-namesake's sale is as it was.
    expect(await db().transactions.get('t2')).toEqual(sale('t2', 'Ink Club · Annelie Vandenberghe', 'mem-2'));
    // What the screens read was reloaded.
    expect(txs.getTransaction('t1')?.items[1]?.title).toBe('Loyalty card');
  });

  it('rewrites the copy still waiting in the outbox too, so the name is not pushed later', async () => {
    await db().ops.add({ opId: 'op-unsent-0000000001', deviceId: 'till-1', ts: 1, type: 'tx.create', payload: sale('t1', `Ink Club · ${NAME}`), synced: 0 } as never);
    pullResponses = [{ ops: [redact(5, 't1')], latestSeq: 5 }];
    await sync.syncNow();
    expect(await everything()).not.toContain(NAME);
    const queued = (await db().ops.toArray())[0]!;
    expect(queued.payload).toEqual(sale('t1', 'Loyalty card'));
    expect(queued).toMatchObject({ opId: 'op-unsent-0000000001', type: 'tx.create', ts: 1 });
  });

  it('takes a line\'s link with the label, and is the same applied twice', async () => {
    const withLink = sale('t3', 'Deposit · Dog portrait');
    (withLink.items[1] as { link?: unknown }).link = { label: 'Follow your commission', path: '/p/commissions/k3Jx9QmZ7tYwB2nL5vRc8HdP' };
    await db().transactions.put(withLink);
    const op = { ...redact(5, 't3'), payload: { ...redact(5, 't3').payload, lines: [{ index: 1, title: 'Commission payment' }] } };
    pullResponses = [{ ops: [op], latestSeq: 5 }, { ops: [{ ...op, serverSeq: 6, opId: 'srv-again' }], latestSeq: 6 }];
    await sync.syncNow();
    const once = await db().transactions.get('t3');
    expect(JSON.stringify(once)).not.toContain('/p/commissions/');
    expect(once?.items[1]).toMatchObject({ title: 'Commission payment', lineTotal: 0 });
    expect((await sync.syncNow()).pulled).toBe(0);
    expect(await db().transactions.get('t3')).toEqual(once);
  });

  it('takes only the link off when the op gives no label - the clean-up of tracking links', async () => {
    const TOKEN = 'k3Jx9QmZ7tYwB2nL5vRc8HdPfGs4AaUe';
    const withLink = sale('t4', 'Deposit · Dog portrait');
    (withLink.items[1] as { link?: unknown }).link = { label: 'Follow your commission', path: `/p/commissions/${TOKEN}` };
    await db().transactions.put(withLink);
    await db().ops.add({ opId: 'op-unsent-0000000004', deviceId: 'till-1', ts: 1, type: 'tx.create', payload: withLink, synced: 0 } as never);
    const linkOnly = { ...redact(5, 't4'), payload: { id: 't4', eventId: 'ev-1', redactionId: 'r2', at: 9, lines: [{ index: 1 }] } };
    pullResponses = [{ ops: [linkOnly], latestSeq: 5 }];
    expect(await sync.syncNow()).toMatchObject({ ok: true, pulled: 1 });
    expect(await everything()).not.toContain(TOKEN);
    // The label, the amounts and everything else are what they were.
    expect(await db().transactions.get('t4')).toEqual(sale('t4', 'Deposit · Dog portrait'));
    expect((await db().ops.toArray())[0]!.payload).toEqual(sale('t4', 'Deposit · Dog portrait'));
  });

  it('tells the modules which records the rewritten lines were for, so they can forget the person here', async () => {
    const { onLinesRedacted } = await import('../core/redactions');
    const heard: unknown[] = [];
    const off = onLinesRedacted((refs) => heard.push(...refs));
    pullResponses = [{ ops: [redact(5, 't1')], latestSeq: 5 }];
    await sync.syncNow();
    // Outside the sync's database transaction, on a timer.
    await new Promise((resolve) => setTimeout(resolve, 0));
    off();
    expect(heard).toEqual([{ moduleId: 'loyalty', kind: 'member', id: 'mem-1' }]);
  });

  it('ignores a redaction that names no sale or line it has', async () => {
    const before = await everything();
    pullResponses = [{ ops: [redact(5, 'unknown-sale'), { ...redact(6, 't1'), payload: { id: 't1', lines: [{ index: 9, title: 'x' }] } }, { ...redact(7, 't1'), payload: null }], latestSeq: 7 }];
    expect(await sync.syncNow()).toMatchObject({ ok: true, pulled: 0 });
    expect(await everything()).toBe(before);
  });
});

describe('a new device', () => {
  it('never sees the name: the sales it pulls were rewritten on the server', async () => {
    pullResponses = [{ ops: [{ serverSeq: 2, opId: 'op-t1-000000000000', deviceId: 'till-1', ts: 1, type: 'tx.create', payload: sale('t1', 'Loyalty card') }, redact(5, 't1')], latestSeq: 5 }];
    expect(await sync.syncNow()).toMatchObject({ ok: true });
    expect(await everything()).not.toContain(NAME);
    expect(await db().transactions.get('t1')).toEqual(sale('t1', 'Loyalty card'));
    // It has nothing to catch up on, and does not ask.
    expect(calls).not.toContain('/sync/redactions');
    expect((await db().settings.get('core.redactionsCaughtUp'))?.value).toBe(true);
  });
});

describe('a device updated from a build that skipped redactions', () => {
  beforeEach(async () => {
    // Its cursor is already past the redaction it ignored; the name is still in its sale.
    await db().settings.put({ key: 'core.syncCursor', value: 9 });
    await db().transactions.put(sale('t1', `Ink Club · ${NAME}`));
  });

  it('asks the server for every redaction once, and applies them', async () => {
    redactions = { ops: [redact(5, 't1')] };
    expect(await sync.syncNow()).toMatchObject({ ok: true, pulled: 1 });
    expect(await everything()).not.toContain(NAME);
    await sync.syncNow();
    expect(calls.filter((c) => c === '/sync/redactions')).toHaveLength(1);
  });

  it('keeps syncing when that cannot be had, and asks again next time', async () => {
    redactions = new Error('404');
    pullResponses = [{ ops: [], latestSeq: 9 }];
    expect(await sync.syncNow()).toMatchObject({ ok: true });
    redactions = { ops: [redact(5, 't1')] };
    await sync.syncNow();
    expect(await everything()).not.toContain(NAME);
  });
});

/**
 * The same pull, given to the sync code of the release before this one
 * (commit e05eb12), taken from git and run as it was. It must not stop
 * syncing over an op type it has never heard of.
 */
const BASE = 'e05eb12';
// Node's own modules, loaded by name: this package is typed for the browser and has no Node types.
const node = (name: string) => import(/* @vite-ignore */ `node:${name}`);
const { execFileSync } = await node('child_process');
const { mkdirSync, rmSync, writeFileSync } = await node('fs');
const { dirname, join } = await node('path');
const { fileURLToPath } = await node('url');
const here: string = dirname(fileURLToPath(import.meta.url));
const baseDir: string = join(here, '..', 'core', `__base_${BASE}__`);
function baseSyncSource(): string | null {
  try {
    return execFileSync('git', ['show', `${BASE}:packages/platform/src/core/sync.ts`], { cwd: here, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    // A checkout without that commit (a shallow clone): nothing to run.
    return null;
  }
}
const baseSource = baseSyncSource();
afterAll(() => rmSync(baseDir, { recursive: true, force: true }));

describe.skipIf(!baseSource)(`the build before redactions (${BASE})`, () => {
  it('skips the op it does not know, applies the rest of the page and moves its cursor on', async () => {
    mkdirSync(baseDir, { recursive: true });
    // One directory deeper than the original, so its relative imports are too.
    const source = baseSource!.replace(/from '\.\.\//g, "from '../../").replace(/from '\.\//g, "from '../");
    expect(source).not.toContain('tx.redact');
    writeFileSync(join(baseDir, 'sync.ts'), source);
    const old = (await import(/* @vite-ignore */ join(baseDir, 'sync.ts'))) as typeof sync;

    await db().settings.put({ key: 'core.syncCursor', value: 4 });
    await db().transactions.put(sale('t1', `Ink Club · ${NAME}`));
    pullResponses = [
      {
        ops: [
          redact(5, 't1'),
          // And one that only takes a link off (no label).
          { ...redact(5, 't1'), opId: 'srv-link-only', payload: { id: 't1', redactionId: 'r2', at: 9, lines: [{ index: 1 }] } },
          { serverSeq: 6, opId: 'op-p1-000000000000', deviceId: 'till-2', ts: 1, type: 'product.upsert', payload: { id: 'p1', title: 'Heron print', price: 5, forSale: true, unlisted: false, updatedAt: 1 } },
          { serverSeq: 7, opId: 'op-t9-000000000000', deviceId: 'till-2', ts: 1, type: 'tx.create', payload: sale('t9', 'Loyalty card - Ink Club') },
        ],
        latestSeq: 7,
      },
    ];
    const result = await old.syncNow();
    expect(result).toMatchObject({ ok: true, pulled: 2 });
    expect(old.lastSyncError.value).toBeNull();
    expect((await db().settings.get('core.syncCursor'))?.value).toBe(7);
    expect(await db().products.get('p1')).toBeTruthy();
    expect(await db().transactions.get('t9')).toBeTruthy();
    // It cannot rewrite its own copy - that waits for the update (see the catch-up above) - but it is not harmed.
    expect((await db().transactions.get('t1'))?.items[1]?.title).toBe(`Ink Club · ${NAME}`);
    // And the next sync is an ordinary one from where it stands.
    pullResponses = [{ ops: [], latestSeq: 7 }];
    expect(await old.syncNow()).toMatchObject({ ok: true, pulled: 0 });
    expect(calls.filter((c) => c.startsWith('/sync/pull')).at(-1)).toContain('since=7');
  });
});
