import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Sdk, TillLine } from '@zollify/sdk';
import type { Transaction } from '@zollify/shared';
import { clearSdk, setSdk } from '../runtime';
import { SHEET_BUDGET_MS, resetTillServer } from '../till-server';
import { loadTillWorkshops, placesSold, sellPlace, sendDetails, signOutWarning } from '../till-workshops';
import { DETAILS_KEY, copyKey, placesLeft, readPending, type PendingDetail } from '../lib/till-places';

/**
 * A store's till selling workshop places at an event with no connection.
 * It sells from the workshops as it last saw them, says so, counts its own
 * unsynced places, and never keeps who booked ahead. The place goes on the
 * sale with the workshop and a booking id; the name stays on the device until
 * the server, once the sale has synced, takes it.
 */

const LINO = { id: 'lino', storeId: 'zh', title: 'Linocut', description: '', date: '2026-12-05', time: '10:00', durationMin: 120, capacity: 6, price: 30, currency: 'CHF', hostConsignorId: null, hostSharePct: 0, published: true, signupsOpen: true, waitlist: true, cancelledAt: null, createdAt: 1, updatedAt: 1 };
const ANSWER = {
  workshops: [{ ...LINO, booked: 4, waiting: 0, unpaid: [{ id: 'su-1', workshopId: 'lino', name: 'Bartholomew Quist', email: 'bq@example.test', seats: 1, note: 'vegan', status: 'booked', paid: false, source: 'public', createdAt: 1, cancelledAt: null }] }],
  counted: ['sale-old'],
};

type Net = { get: (path: string) => Promise<unknown>; post: (path: string, body: unknown) => Promise<unknown> };
const stalled = () => new Promise<never>(() => undefined);

function fakeTill(net: Net, recent: Transaction[] = []) {
  const kept = new Map<string, unknown>();
  const lines: TillLine[] = [];
  const posted: unknown[] = [];
  setSdk({
    http: { get: (p: string) => net.get(p), post: (p: string, b: unknown) => (posted.push(b), net.post(p, b)) },
    config: {
      get: async (k: string) => structuredClone(kept.get(k)),
      set: async (k: string, v: unknown) => void kept.set(k, structuredClone(v)),
      remove: async (k: string) => void kept.delete(k),
    },
    data: { transactions: { recent: () => recent } },
    till: { addLine: (l: TillLine) => (lines.push(l), true) },
  } as unknown as Sdk);
  return { kept, lines, posted };
}

async function settled<T>(work: Promise<T>): Promise<T> {
  let done = false;
  let value: T | undefined;
  let error: unknown;
  void work.then((v) => ((done = true), (value = v)), (e) => ((done = true), (error = e)));
  for (await vi.advanceTimersByTimeAsync(0); !done; ) await vi.advanceTimersByTimeAsync(25);
  if (error) throw error;
  return value as T;
}

const placeSale = (id: string, workshopId: string, signupId: string, qty: number): Transaction =>
  ({ id, eventId: 'zh', items: [{ pid: `module:place:${workshopId}:${signupId}`, vid: null, title: 'Workshop place - Linocut', qty, unitPrice: 30, lineTotal: 30 * qty, ref: { moduleId: 'consignment', kind: 'workshop-signup', id: signupId } }] }) as unknown as Transaction;

beforeEach(() => {
  vi.useFakeTimers();
  resetTillServer();
});
afterEach(() => {
  clearSdk();
  vi.useRealTimers();
});

describe('the Workshop sheet with a connection', () => {
  it('shows the server list as today, and keeps a copy without anyone in it', async () => {
    const { kept } = fakeTill({ get: async () => ANSWER, post: stalled });
    const view = await settled(loadTillWorkshops('zh'));
    expect(view).toMatchObject({ live: true, rows: [{ id: 'lino', booked: 4, left: 2, unpaid: [{ name: 'Bartholomew Quist' }] }] });
    const copy = JSON.stringify(kept.get(copyKey('zh')));
    expect(copy).toContain('Linocut');
    for (const personal of ['Bartholomew', 'bq@example', 'vegan', 'su-1']) expect(copy).not.toContain(personal);
  });
});

describe('the Workshop sheet without a connection', () => {
  it('answers from the copy within the sheet budget, marked as maybe out of date, with nobody to charge', async () => {
    const net: Net = { get: async () => ANSWER, post: stalled };
    fakeTill(net);
    const first = await settled(loadTillWorkshops('zh'));
    net.get = stalled;
    const start = Date.now();
    const view = await settled(loadTillWorkshops('zh'));
    expect(Date.now() - start).toBeLessThanOrEqual(SHEET_BUDGET_MS + 25);
    expect(view).toMatchObject({ live: false, at: first!.at, rows: [{ id: 'lino', title: 'Linocut', booked: 4, left: 2, unpaid: [] }] });
    // The next opening does not even wait.
    const again = Date.now();
    await settled(loadTillWorkshops('zh'));
    expect(Date.now() - again).toBe(0);
  });

  it('counts the places this till sold since, and not those the server had counted', async () => {
    const recent = [placeSale('sale-old', 'lino', 'p0', 3), placeSale('sale-new', 'lino', 'p1', 1)];
    const net: Net = { get: async () => ANSWER, post: stalled };
    fakeTill(net, recent);
    await settled(loadTillWorkshops('zh'));
    net.get = stalled;
    const view = await settled(loadTillWorkshops('zh'));
    expect(view!.rows[0]).toMatchObject({ booked: 5, left: 1 });
  });

  it('has nothing to show on a till that never saw the workshops - and says so rather than waiting', async () => {
    fakeTill({ get: stalled, post: stalled });
    expect(await settled(loadTillWorkshops('zh'))).toBeNull();
  });

  it('a refusal from the server is not "no connection"', async () => {
    fakeTill({ get: async () => Promise.reject(Object.assign(new Error('Forbidden'), { status: 403 })), post: stalled });
    await expect(settled(loadTillWorkshops('zh'))).rejects.toThrow('Forbidden');
  });

  it('someone on the waitlist comes first, as the server would book it', () => {
    expect(placesLeft({ capacity: 6, booked: 2, waiting: 1 })).toBe(0);
    expect(placesLeft({ capacity: 6, booked: 2, waiting: 0 }, 3)).toBe(1);
    expect(placesLeft({ capacity: 6, booked: 7, waiting: 0 })).toBe(0);
  });
});

describe('selling a place to someone at the counter', () => {
  it('puts the workshop and a new booking id on the sale - the name only in the cart and on this device', async () => {
    const { lines, kept } = fakeTill({ get: stalled, post: stalled });
    expect(await sellPlace(LINO, { name: 'Ada Lovelace', email: 'ada@example.test', seats: 2 })).toBe(true);
    const [line] = lines;
    const id = line!.ref!.id;
    expect(line).toMatchObject({ key: `place:lino:${id}`, name: 'Workshop place - Linocut', qty: 2, unitPrice: 30, person: 'Ada Lovelace', ref: { kind: 'workshop-signup', id } });
    const { person: _p, ...onSale } = line!;
    expect(JSON.stringify(onSale)).not.toContain('Ada');
    expect(kept.get(DETAILS_KEY)).toMatchObject([{ id, name: 'Ada Lovelace', email: 'ada@example.test', sold: false }]);
  });

  it('hands the name over only for places whose sale went through, and keeps it while the server does not have the sale', async () => {
    const net: Net = { get: stalled, post: stalled };
    const { lines, kept, posted } = fakeTill(net);
    await sellPlace(LINO, { name: 'Ada Lovelace', email: '', seats: 1 });
    await sellPlace(LINO, { name: 'Never Paid', email: '', seats: 1 });
    const [ada, never] = lines.map((l) => l.ref!.id);
    await placesSold({ lines: [{ productId: `module:${lines[0]!.key}`, ref: { moduleId: 'consignment', kind: 'workshop-signup', id: ada! } }] } as never);

    // Offline: nothing taken, nothing lost.
    expect(await settled(sendDetails())).toBe(0);
    expect((kept.get(DETAILS_KEY) as PendingDetail[]).map((d) => [d.id, d.sold])).toEqual([[ada, true], [never, false]]);

    // Back, but the sale has not synced yet: still kept.
    resetTillServer();
    net.post = async () => ({ done: [], waiting: [ada], gone: [] });
    expect(await settled(sendDetails())).toBe(0);
    expect(posted.at(-1)).toEqual({ details: [{ id: ada, name: 'Ada Lovelace', email: '' }] });
    expect((await readPending(kept as never)).map((d) => d.id)).toEqual([ada, never]);

    // The server has it: the name leaves the device. The unsold one never went.
    net.post = async () => ({ done: [ada], waiting: [], gone: [] });
    expect(await settled(sendDetails())).toBe(1);
    expect((kept.get(DETAILS_KEY) as PendingDetail[]).map((d) => d.id)).toEqual([never]);
    expect(JSON.stringify(posted)).not.toContain('Never Paid');
  });

  it('forgets a place that never sold after a day', async () => {
    const { kept } = fakeTill({ get: stalled, post: stalled });
    await sellPlace(LINO, { name: 'Walked Off', email: '', seats: 1 });
    vi.advanceTimersByTime(25 * 3600 * 1000);
    expect(await readPending(kept as never)).toEqual([]);
  });
});

describe('signing out with names not handed over yet', () => {
  const sold = async (lines: TillLine[]) => placesSold({ lines: lines.map((l) => ({ productId: `module:${l.key}`, ref: { moduleId: 'consignment', kind: 'workshop-signup', id: l.ref!.id } })) } as never);

  it('says nothing, and asks nobody, when no sold place waits for its name', async () => {
    const { posted } = fakeTill({ get: stalled, post: stalled });
    await sellPlace(LINO, { name: 'Only In The Cart', email: '', seats: 1 });
    expect(await settled(signOutWarning(3000))).toBeNull();
    expect(posted).toEqual([]);
  });

  it('hands them over within the budget when the server takes them, and then has nothing to warn about', async () => {
    const net: Net = { get: stalled, post: async (_p, b) => ({ done: (b as { details: { id: string }[] }).details.map((d) => d.id), waiting: [], gone: [] }) };
    const { lines, kept } = fakeTill(net);
    await sellPlace(LINO, { name: 'Ada Lovelace', email: '', seats: 1 });
    await sold(lines);
    expect(await settled(signOutWarning(3000))).toBeNull();
    expect(kept.get(DETAILS_KEY)).toBeUndefined();
  });

  it('without a connection, gives up within the budget and says in plain words how many names would be lost', async () => {
    const { lines } = fakeTill({ get: stalled, post: stalled });
    await sellPlace(LINO, { name: 'Ada Lovelace', email: '', seats: 1 });
    await sellPlace(LINO, { name: 'Grace Hopper', email: '', seats: 2 });
    await sold(lines);
    const start = Date.now();
    const warning = await settled(signOutWarning(3000));
    expect(Date.now() - start).toBeLessThanOrEqual(3025);
    expect(warning).toBe('2 workshop names have not reached the server yet and will be lost if you sign out now. The places stay booked, but nobody will know who they are for.');
    expect(warning).not.toContain('Ada');
  });
});
