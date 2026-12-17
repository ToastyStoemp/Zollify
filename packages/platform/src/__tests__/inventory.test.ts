import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountSnapshot, SaleEvent } from '@zollify/sdk';

const account: AccountSnapshot = {
  accountId: 'acct-inv',
  accountName: 'Inventory Test',
  userId: 'u-1',
  email: 'owner@example.com',
  role: 'owner',
  allowedEventIds: null,
  profile: { setupCompletedAt: 1, artist: { companyName: '', fullName: '', street: '', street2: '', postCodeCity: '', countryOfOrigin: '', phone: '', email: '', vatId: '', eori: '' }, defaultCurrency: 'CHF' },
};

vi.mock('../session', () => ({
  getAccount: () => account,
  onAccountChange: () => () => {},
  authFetch: async () => ({}),
}));

const { deleteCoreDb } = await import('../core/db');
const inv = await import('../core/inventory');
const events = await import('../core/sales-events');
const EVENT = { venue: {}, currency: 'CHF', status: 'active' as const, updatedAt: 1 };
const catalog = await import('../core/catalog');
const tx = await import('../core/transactions');
const device = await import('../core/device');

const PRINT = 'p-print';

async function addPrint(): Promise<void> {
  await catalog.upsertProduct({
    id: PRINT,
    title: 'Harbour print',
    price: 40,
    forSale: true,
    unlisted: false,
    variants: [],
    sortOrder: 0,
    updatedAt: Date.now(),
  });
}

async function sell(eventId: string, qty: number, saleId: string = crypto.randomUUID()): Promise<void> {
  const sale: SaleEvent = {
    saleId,
    eventId,
    at: Date.now(),
    currency: 'CHF',
    total: 40 * qty,
    lines: [
      { productId: PRINT, variantId: null, sku: null, name: 'Harbour print', qty, unitPrice: 40, lineTotal: 40 * qty, taxRate: null },
    ],
    payment: { provider: 'manual', approved: true },
  };
  await tx.recordSale(sale);
}

function availability(eventId: string) {
  return inv.availabilityFor(eventId).find((r) => r.productId === PRINT)!;
}

function inventoryRow() {
  return inv.inventoryRows().find((r) => r.productId === PRINT)!;
}

beforeEach(async () => {
  await deleteCoreDb(account.accountId);
  inv.resetInventoryCache();
  catalog.resetCatalogCache();
  tx.resetTransactionCache();
  device.resetDeviceCache();
  events.resetSalesEventCache();
  await addPrint();
  // Claims only reserve for events that are still on; both test events are.
  await events.upsertSalesEvent({ ...EVENT, id: 'ev-a', name: 'A', dateStart: '2999-01-01' });
  await events.upsertSalesEvent({ ...EVENT, id: 'ev-b', name: 'B', dateStart: '2999-01-01' });
});

describe('one inventory', () => {
  it('starts at zero until counted', () => {
    expect(inv.onHandFor(PRINT)).toBe(0);
    expect(inventoryRow().free).toBe(0);
  });

  it('records what the booth owns', async () => {
    await inv.setOnHand(PRINT, null, 100);

    expect(inv.onHandFor(PRINT)).toBe(100);
    expect(inventoryRow().free).toBe(100);
  });

  it('survives a reload', async () => {
    await inv.setOnHand(PRINT, null, 42);
    inv.resetInventoryCache();
    await inv.loadInventory();

    expect(inv.onHandFor(PRINT)).toBe(42);
  });
});

describe('an event with no claim', () => {
  it('sells from the whole unclaimed pool', async () => {
    await inv.setOnHand(PRINT, null, 100);

    const row = availability('ev-a');
    expect(row.source).toBe('pool');
    expect(row.available).toBe(100);
  });

  it('shares that pool with every other unclaimed event', async () => {
    // Two events with no claims are drawing on one physical pile. Treating
    // them separately would let the booth sell the same print twice.
    await inv.setOnHand(PRINT, null, 10);
    await sell('ev-a', 4);

    expect(availability('ev-b').available).toBe(6);
  });

  it('cannot touch stock another event has claimed', async () => {
    await inv.setOnHand(PRINT, null, 100);
    await inv.setClaim('ev-a', PRINT, null, 30);

    const row = availability('ev-b');
    expect(row.reservedElsewhere).toBe(30);
    expect(row.available).toBe(70);
  });
});

describe('an event with a claim', () => {
  it('sells only against its claim, however much is left elsewhere', async () => {
    await inv.setOnHand(PRINT, null, 100);
    await inv.setClaim('ev-a', PRINT, null, 30);

    const row = availability('ev-a');
    expect(row.source).toBe('claim');
    expect(row.claimed).toBe(30);
    expect(row.available).toBe(30);
  });

  it('counts down its own sales', async () => {
    await inv.setOnHand(PRINT, null, 100);
    await inv.setClaim('ev-a', PRINT, null, 30);
    await sell('ev-a', 10);

    expect(availability('ev-a').available).toBe(20);
  });

  it('is unaffected by sales at other events', async () => {
    // This is what reserving means: nobody else's trading can eat it.
    await inv.setOnHand(PRINT, null, 100);
    await inv.setClaim('ev-a', PRINT, null, 30);
    await sell('ev-b', 50);

    expect(availability('ev-a').available).toBe(30);
  });

  it('treats a claim of zero as taking none, not as having no claim', async () => {
    await inv.setOnHand(PRINT, null, 100);
    await inv.setClaim('ev-a', PRINT, null, 0);

    const row = availability('ev-a');
    expect(row.source).toBe('claim');
    expect(row.available).toBe(0);
  });

  it('falls back to the pool once the claim is dropped', async () => {
    await inv.setOnHand(PRINT, null, 100);
    await inv.setClaim('ev-a', PRINT, null, 30);
    expect(availability('ev-a').source).toBe('claim');

    await inv.clearClaim('ev-a', PRINT, null);

    const row = availability('ev-a');
    expect(row.source).toBe('pool');
    expect(row.available).toBe(100);
  });

  it('goes negative rather than silently clamping when oversold', async () => {
    // Physical reality wins: the sale happened. A negative number says the
    // claim was wrong, which is the thing worth surfacing.
    await inv.setOnHand(PRINT, null, 100);
    await inv.setClaim('ev-a', PRINT, null, 5);
    await sell('ev-a', 8);

    expect(availability('ev-a').available).toBe(-3);
  });
});

describe('the free pool', () => {
  it('does not subtract a claimed sale twice', async () => {
    // The obvious mistake: a sale out of a claim reduces both the claim and
    // the pool, so the pool shrinks twice for one print.
    await inv.setOnHand(PRINT, null, 100);
    await inv.setClaim('ev-a', PRINT, null, 30);
    await sell('ev-a', 10);

    // 100 owned, 30 set aside for ev-a, nothing sold from the pool.
    expect(inventoryRow().free).toBe(70);
  });

  it('subtracts sales made from the pool', async () => {
    await inv.setOnHand(PRINT, null, 100);
    await sell('ev-b', 15);

    expect(inventoryRow().free).toBe(85);
  });

  it('accounts for claims and pool sales together', async () => {
    await inv.setOnHand(PRINT, null, 100);
    await inv.setClaim('ev-a', PRINT, null, 30);
    await sell('ev-a', 10);
    await sell('ev-b', 5);

    expect(inventoryRow().free).toBe(65);
    expect(availability('ev-b').available).toBe(65);
  });

  it('loses the overage when a claim is oversold', async () => {
    // Three prints past the claim still physically left the pile. They came
    // out of the unclaimed stock, so the pool - and every unclaimed event -
    // must see them gone, or a second event could sell the same prints.
    await inv.setOnHand(PRINT, null, 100);
    await inv.setClaim('ev-a', PRINT, null, 5);
    await sell('ev-a', 8);

    expect(inventoryRow().free).toBe(92);
    expect(availability('ev-b').available).toBe(92);
    // The claimed event still shows its own shortfall.
    expect(availability('ev-a').available).toBe(-3);
  });

  it('drains the pool to zero, not below, when only the claim is oversold', async () => {
    // Overage is the excess past the claim, not the whole sale: 30 claimed,
    // 32 sold means 2 left the pool, not 32.
    await inv.setOnHand(PRINT, null, 100);
    await inv.setClaim('ev-a', PRINT, null, 30);
    await sell('ev-a', 32);

    expect(inventoryRow().free).toBe(68);
  });

  it('flags over-commitment when more is promised than owned', async () => {
    await inv.setOnHand(PRINT, null, 40);
    await inv.setClaim('ev-a', PRINT, null, 30);
    await inv.setClaim('ev-b', PRINT, null, 25);

    const row = inventoryRow();
    expect(row.claimed).toBe(55);
    expect(row.free).toBe(-15);
    expect(row.overCommitted).toBe(true);
  });
});

describe('reverted sales', () => {
  it('return stock to whatever they came out of', async () => {
    await inv.setOnHand(PRINT, null, 100);
    await inv.setClaim('ev-a', PRINT, null, 30);
    await sell('ev-a', 10, 'sale-1');
    expect(availability('ev-a').available).toBe(20);

    await tx.revertTransaction('sale-1');

    // Derived, not decremented - which is exactly why a revert needs no
    // compensating write anywhere.
    expect(availability('ev-a').available).toBe(30);
    expect(inventoryRow().sold).toBe(0);
  });
});

describe('a past event', () => {
  const base = EVENT;

  it('no longer reserves its claim once it is over, but keeps it while it runs', async () => {
    await events.upsertSalesEvent({ ...base, id: 'ev-old', name: 'Old', dateStart: '2020-01-01', dateEnd: '2020-01-02' });
    await events.upsertSalesEvent({ ...base, id: 'ev-now', name: 'Now', dateStart: '2999-01-01' });
    await inv.setOnHand(PRINT, '', 10);
    await inv.setClaim('ev-old', PRINT, '', 4);
    await inv.setClaim('ev-now', PRINT, '', 3);

    expect(inv.claimedTotal(PRINT, '')).toBe(3);
    expect(inv.freeFor(PRINT, '')).toBe(7);
    expect(inv.eventIsOver({ ...base, id: 'x', name: 'x', status: 'closed' })).toBe(true);
    // A claim whose event was deleted reserves nothing either.
    expect(inv.eventIsOver(undefined)).toBe(true);
  });

  it('still shows the claim to edit, even though it no longer reserves anything', async () => {
    await events.upsertSalesEvent({ ...base, id: 'ev-old', name: 'Old', dateStart: '2020-01-01', dateEnd: '2020-01-02' });
    await inv.setOnHand(PRINT, '', 10);
    await inv.setClaim('ev-old', PRINT, '', 4);

    const row = availability('ev-old');
    // Soft-released: it no longer reserves stock, so it reads from the pool
    // (the whole 10, since a soft-released claim also drops out of what other
    // events' pool math sees as spoken for)...
    expect(row.source).toBe('pool');
    expect(row.available).toBe(10);
    // ...but the number the seller typed in is still there to look at and edit,
    // e.g. after reopening a finished event to correct what it took.
    expect(row.claimed).toBe(4);
  });
});

describe('a fresh count', () => {
  it('already reflects earlier sales, so only later ones reduce it', async () => {
    await inv.setOnHand(PRINT, '', 10);
    await sell('ev-a', 4);
    expect(inv.freeFor(PRINT, '')).toBe(6);

    // Recount: the 4 sold are gone from the pile, the count says so.
    await new Promise((r) => setTimeout(r, 2));
    await inv.setOnHand(PRINT, '', 6);
    expect(inv.soldTotal(PRINT, '')).toBe(4); // lifetime counter, unaffected by the recount
    expect(inv.freeFor(PRINT, '')).toBe(6);

    await new Promise((r) => setTimeout(r, 2));
    await sell('ev-a', 1);
    expect(inv.freeFor(PRINT, '')).toBe(5);
    expect(inv.inventoryRows().find((r) => r.productId === PRINT)?.counted).toBe(true);
  });
});

describe('carrying unsold stock to the next event', () => {
  it('claims what the source claimed and did not sell', async () => {
    await inv.setOnHand(PRINT, null, 100);
    await inv.setClaim('ev-a', PRINT, null, 30);
    await sell('ev-a', 12);
    await events.upsertSalesEvent({ ...events.getSalesEvent('ev-a')!, status: 'closed' });

    expect(await inv.claimUnsoldFrom('ev-a', 'ev-b')).toBe(1);

    expect(inv.claimFor('ev-b', PRINT)).toBe(18);
    // The finished event no longer reserves, so the 18 are held once, not twice.
    expect(inventoryRow().claimed).toBe(18);
  });

  it('carries nothing over for an oversold claim, rather than going negative', async () => {
    await inv.setClaim('ev-a', PRINT, null, 5);
    await sell('ev-a', 7);

    expect(inv.unsoldFrom('ev-a')).toEqual([{ productId: PRINT, variantId: '', qty: 0 }]);
  });

  it('leaves the target alone when the source sold from the shared pool', async () => {
    await inv.setClaim('ev-b', PRINT, null, 9);
    await sell('ev-a', 3);

    expect(await inv.claimUnsoldFrom('ev-a', 'ev-b')).toBe(0);
    expect(inv.claimFor('ev-b', PRINT)).toBe(9);
  });

  it('copies currency, rate, rounding and price overrides together', async () => {
    await events.upsertSalesEvent({
      ...events.getSalesEvent('ev-a')!,
      localCurrency: 'EUR',
      exchangeRate: 1.05,
      roundingIncrement: 1,
      localPriceOverrides: { [`${PRINT}`]: 39 },
      localTierOverrides: { 'rule:0': 70 },
    });

    await events.copyEventPricing('ev-a', 'ev-b');

    const b = events.getSalesEvent('ev-b')!;
    expect(b).toMatchObject({ localCurrency: 'EUR', exchangeRate: 1.05, roundingIncrement: 1, localPriceOverrides: { [PRINT]: 39 }, localTierOverrides: { 'rule:0': 70 } });
    expect(b.name).toBe('B');
    // A copy, not a shared object - editing one event's overrides must not touch the other.
    expect(b.localPriceOverrides).not.toBe(events.getSalesEvent('ev-a')!.localPriceOverrides);
  });
});

describe('what is physically left', () => {
  it('is the count minus every sale since, claimed or not', async () => {
    await inv.setOnHand(PRINT, null, 50);
    await inv.setClaim('ev-a', PRINT, null, 20);
    await sell('ev-a', 5);
    await sell('ev-b', 3);

    // Free leaves the claim out; what is left still includes it.
    expect(inv.freeFor(PRINT)).toBe(27);
    expect(inv.remainingFor(PRINT)).toBe(42);
  });

  it('starts again from a new count', async () => {
    await inv.setOnHand(PRINT, null, 50);
    await sell('ev-a', 5, 'old-sale');
    // A recount after the sale already reflects it.
    await new Promise((r) => setTimeout(r, 2));
    await inv.setOnHand(PRINT, null, 45);

    expect(inv.remainingFor(PRINT)).toBe(45);
  });
});

describe('synced settings by prefix', () => {
  it('lists only the keys under the prefix', async () => {
    const settings = await import('../core/synced-settings');
    await settings.setSyncedSetting('mod.row.a', { qty: 1 });
    await settings.setSyncedSetting('mod.row.b', { qty: 2 });
    await settings.setSyncedSetting('mod.other', true);

    expect(await settings.listSyncedSettings('mod.row.')).toEqual({ 'mod.row.a': { qty: 1 }, 'mod.row.b': { qty: 2 } });
    await expect(settings.listSyncedSettings('')).rejects.toThrow();
  });
});
