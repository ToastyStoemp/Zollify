import { beforeEach, describe, expect, it } from 'vitest';
import { ref } from 'vue';
import { readWaitingCash } from '@zollify/shared';
import { ExpenseQueue, QUEUE_LIMIT, QueueFullError, RECEIPTS_LIMIT_BYTES, type QueueStore, type QueuedExpense, type QueuedExpenseBody } from '../expense-queue';
import type { Expense } from '../api';

/**
 * A quick expense at an event with no connection: kept on the phone at once,
 * shown as waiting, sent when the connection is back - and recorded by the
 * server exactly once, whatever happens to the sends on the way.
 */

const ls = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => ls.get(k) ?? null,
  setItem: (k: string, v: string) => void ls.set(k, v),
  removeItem: (k: string) => void ls.delete(k),
};

/** The queue's table, as IndexedDB keeps it: survives a new queue over it (an app restart). */
function memoryStore(): QueueStore & { rows: Map<string, QueuedExpense> } {
  const rows = new Map<string, QueuedExpense>();
  const copy = <T>(v: T): T => structuredClone(v);
  return {
    rows,
    get: async (id) => (rows.has(id) ? copy(rows.get(id)!) : undefined),
    put: async (row) => void rows.set(row.id, copy(row)),
    delete: async (id) => void rows.delete(id),
    toArray: async () => [...rows.values()].map(copy),
  };
}

/** The server's side, as POST /ledger/expenses behaves: an id is recorded once. */
function fakeServer() {
  const recorded = new Map<string, Expense>();
  let mode: 'offline' | 'up' | 'lose-answer' | { status: number; message: string } = 'up';
  let calls = 0;
  const send = async (row: QueuedExpense): Promise<{ expense: Expense }> => {
    calls++;
    if (mode === 'offline') throw new TypeError('Failed to fetch');
    if (typeof mode === 'object') throw Object.assign(new Error(mode.message), { status: mode.status });
    const expense = recorded.get(row.id) ?? ({ id: row.id, ...row.body, invoice: row.receipt ? { filename: row.receipt.name, uploadedAt: 1 } : null } as unknown as Expense);
    recorded.set(row.id, expense);
    // The server recorded it; the answer never reached the phone.
    if (mode === 'lose-answer') throw Object.assign(new Error('The server did not answer within 20 s - the connection may be weak.'), { timeout: true });
    return { expense };
  };
  return {
    recorded,
    send,
    get calls() {
      return calls;
    },
    set: (m: typeof mode) => (mode = m),
  };
}

const pretzels: QueuedExpenseBody = { eventId: 'ev-1', category: 'food', amount: 7.5, currency: 'EUR', date: '2026-03-07', vendor: 'Pretzels', note: '', paidFrom: 'cash' };

let clock = 1_000_000;
let ids = 0;
function makeQueue(store: QueueStore, server: ReturnType<typeof fakeServer>, user: () => string | null = () => 'u1') {
  const timers: { ms: number; run: () => void }[] = [];
  const sent: string[] = [];
  const seen: QueuedExpense[][] = [];
  const queue = new ExpenseQueue({
    store,
    send: server.send,
    userId: user,
    accountId: () => 'acc',
    now: () => clock,
    newId: () => `local-${String(++ids).padStart(4, '0')}-0000-0000`,
    onChange: (rows) => seen.push(rows),
    onSent: (row) => sent.push(row.id),
    schedule: (ms, run) => {
      const t = { ms, run };
      timers.push(t);
      return () => timers.splice(timers.indexOf(t), 1);
    },
  });
  return { queue, timers, sent, seen };
}

beforeEach(() => {
  ls.clear();
  clock = 1_000_000;
});

describe('a quick expense with no connection', () => {
  it('is kept and shown at once, with a plain reason, and the till is not held up', async () => {
    const store = memoryStore();
    const server = fakeServer();
    server.set('offline');
    const { queue, seen, timers } = makeQueue(store, server);
    const row = await queue.add(pretzels);
    // Stored before any answer: the screen lists it straight away.
    expect(seen[0]!.map((r) => r.id)).toEqual([row.id]);
    await queue.drain();
    const [waiting] = await queue.list();
    expect(waiting).toMatchObject({ id: row.id, attempts: 1, problem: expect.stringMatching(/No connection/) });
    expect(waiting!.nextAt).toBeGreaterThan(clock);
    expect(timers).toHaveLength(1);
    // The cash-up's copy holds it, not yet sent.
    expect(readWaitingCash('acc')).toEqual([{ id: row.id, eventId: 'ev-1', amount: 7.5, currency: 'EUR', createdBy: 'u1', vendor: 'Pretzels', category: 'food' }]);
  });

  it('resolves the add even while a send hangs on a stalled connection', async () => {
    const store = memoryStore();
    const { queue } = makeQueue(store, { ...fakeServer(), send: () => new Promise(() => undefined) } as never);
    const added = await Promise.race([queue.add(pretzels).then(() => 'stored'), new Promise((r) => setTimeout(() => r('blocked'), 200))]);
    expect(added).toBe('stored');
  });

  it('keeps trying while it fails, and says why', async () => {
    const store = memoryStore();
    const server = fakeServer();
    server.set({ status: 403, message: 'That event is not one of yours.' });
    const { queue } = makeQueue(store, server);
    await queue.add(pretzels);
    await queue.drain();
    expect((await queue.list())[0]!.problem).toBe('The server did not take it: That event is not one of yours. It is tried again now and then - or remove it here.');
    server.set({ status: 503, message: 'Request failed with 503' });
    clock += 16 * 60_000;
    await queue.drain();
    expect((await queue.list())[0]).toMatchObject({ attempts: 2, problem: 'The server could not take it just now - trying again in a moment.' });
  });
});

describe('back online', () => {
  it('is sent once, and its waiting mark goes', async () => {
    const store = memoryStore();
    const server = fakeServer();
    server.set('offline');
    const { queue, sent } = makeQueue(store, server);
    const row = await queue.add(pretzels);
    await queue.drain();
    server.set('up');
    await queue.retryNow();
    expect([...server.recorded.keys()]).toEqual([row.id]);
    expect(sent).toEqual([row.id]);
    expect(await queue.list()).toEqual([]);
    // Still counted by the cash-up from here, now as sent, until the server's own figure has it.
    expect(readWaitingCash('acc')).toEqual([expect.objectContaining({ id: row.id, sentAt: clock })]);
  });

  it('is recorded once when the answer to a send is lost and it goes again', async () => {
    const store = memoryStore();
    const server = fakeServer();
    const { queue, sent } = makeQueue(store, server);
    server.set('lose-answer');
    const row = await queue.add(pretzels);
    await queue.drain();
    expect(await queue.list()).toHaveLength(1);
    server.set('up');
    await queue.retryNow();
    expect(server.calls).toBe(2);
    expect(server.recorded.size).toBe(1);
    expect(sent).toEqual([row.id]);
  });

  it('is recorded once when the app is killed mid-send and starts again', async () => {
    const store = memoryStore();
    const server = fakeServer();
    server.set('lose-answer');
    const first = makeQueue(store, server);
    await first.queue.add(pretzels);
    await first.queue.drain();
    first.queue.stop();
    // A new start over the same database.
    server.set('up');
    const second = makeQueue(store, server);
    // What the module does on start.
    await second.queue.retryNow();
    expect(server.recorded.size).toBe(1);
    expect(await second.queue.list()).toEqual([]);
  });

  it('sends each expense once however many triggers fire together (online, resume, timer, a second tap)', async () => {
    const store = memoryStore();
    const server = fakeServer();
    server.set('offline');
    const { queue } = makeQueue(store, server);
    await queue.add(pretzels);
    await queue.add({ ...pretzels, vendor: 'Tape', paidFrom: 'card' });
    server.set('up');
    const before = server.calls;
    await Promise.all([queue.retryNow(), queue.drain(), queue.drain(), queue.retryNow()]);
    expect(server.calls - before).toBe(2);
    expect(server.recorded.size).toBe(2);
  });

  it('sends a receipt with it, kept on the phone until then', async () => {
    const store = memoryStore();
    const server = fakeServer();
    server.set('offline');
    const { queue } = makeQueue(store, server);
    const receipt = { name: 'receipt.pdf', bytes: new TextEncoder().encode('%PDF-1.4 receipt') };
    const row = await queue.add(pretzels, receipt);
    await queue.drain();
    expect(store.rows.get(row.id)!.receipt!.bytes).toEqual(receipt.bytes);
    server.set('up');
    await queue.retryNow();
    expect(server.recorded.get(row.id)!.invoice).toMatchObject({ filename: 'receipt.pdf' });
    expect(store.rows.size).toBe(0);
  });

  it('stores the receipt the form holds in a reactive ref (IndexedDB cannot clone a proxy)', async () => {
    const store = memoryStore();
    const { queue } = makeQueue(store, fakeServer());
    const photo = ref<{ name: string; bytes: Uint8Array } | null>({ name: 'r.pdf', bytes: new TextEncoder().encode('%PDF-1.4') });
    await expect(queue.add(pretzels, photo.value)).resolves.toBeTruthy();
  });
});

describe('removing one before it is sent', () => {
  it('takes it off the phone and the cash-up, and it is never sent', async () => {
    const store = memoryStore();
    const server = fakeServer();
    server.set('offline');
    const { queue } = makeQueue(store, server);
    const row = await queue.add(pretzels);
    await queue.drain();
    expect(await queue.remove(row.id)).toBe('removed');
    expect(readWaitingCash('acc')).toEqual([]);
    server.set('up');
    await queue.retryNow();
    expect(server.recorded.size).toBe(0);
  });

  it('waits for a send already on its way, and says when it got there first', async () => {
    const store = memoryStore();
    const server = fakeServer();
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const onItsWay = new Promise<void>((r) => (started = r));
    const { queue } = makeQueue(store, { ...server, send: async (r: QueuedExpense) => (started(), await gate, server.send(r)) } as never);
    const row = await queue.add(pretzels);
    await onItsWay;
    const removal = queue.remove(row.id);
    release();
    expect(await removal).toBe('sent');
    expect(server.recorded.size).toBe(1);
  });
});

describe('what the phone keeps', () => {
  it(`holds at most ${RECEIPTS_LIMIT_BYTES / 1024 / 1024} MB of receipts, and says so plainly`, async () => {
    const store = memoryStore();
    const server = fakeServer();
    server.set('offline');
    const { queue } = makeQueue(store, server);
    const big = { name: 'r.pdf', bytes: new Uint8Array(10 * 1024 * 1024) };
    for (let i = 0; i < 3; i++) await queue.add(pretzels, big);
    await expect(queue.add(pretzels, { name: 'r.pdf', bytes: new Uint8Array(1) })).rejects.toThrow(/without the receipt/);
    await expect(queue.add(pretzels, { name: 'r.pdf', bytes: new Uint8Array(1) })).rejects.toBeInstanceOf(QueueFullError);
    // Without a receipt it is still kept.
    await expect(queue.add(pretzels)).resolves.toBeTruthy();
  });

  it(`holds at most ${QUEUE_LIMIT} expenses`, async () => {
    const store = memoryStore();
    const server = fakeServer();
    server.set('offline');
    const { queue } = makeQueue(store, server);
    for (let i = 0; i < QUEUE_LIMIT; i++) await store.put({ id: `x${i}`, createdAt: i, createdBy: 'u1', body: pretzels, receipt: null, attempts: 0, nextAt: 0, problem: null });
    await expect(queue.add(pretzels)).rejects.toBeInstanceOf(QueueFullError);
  });

  it('sends a colleague\'s expense on a shared till only as them', async () => {
    const store = memoryStore();
    const server = fakeServer();
    let who = 'u1';
    const { queue } = makeQueue(store, server, () => who);
    server.set('offline');
    await queue.add(pretzels);
    await queue.drain();
    server.set('up');
    who = 'u2';
    await queue.retryNow();
    expect(server.recorded.size).toBe(0);
    who = 'u1';
    await queue.retryNow();
    expect(server.recorded.size).toBe(1);
  });
});

describe('an expense restored from a backup', () => {
  it('is held: shown as waiting, never sent by itself, and goes once released', async () => {
    const store = memoryStore();
    const server = fakeServer();
    const { queue, timers } = makeQueue(store, server);
    await store.put({ id: 'restored-0001-0000-0000', createdAt: 1, createdBy: 'u1', body: pretzels, receipt: null, attempts: 0, nextAt: 0, problem: 'Restored from a backup', held: true });
    await queue.drain();
    await queue.retryNow();
    expect(server.calls).toBe(0);
    expect(timers).toHaveLength(0);
    expect((await queue.list())[0]).toMatchObject({ held: true });
    // It still counts as cash waiting for the cash-up (the restore announces it).
    await queue.announce();
    expect(readWaitingCash('acc').map((e) => e.id)).toEqual(['restored-0001-0000-0000']);
    await queue.release('restored-0001-0000-0000');
    expect([...server.recorded.keys()]).toEqual(['restored-0001-0000-0000']);
    expect(await queue.list()).toEqual([]);
  });
});
