// @vitest-environment pos-client
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, reactive } from 'vue';
import { routeLocationKey, routerKey } from 'vue-router';
import type { Product } from '@zollify/shared';
import type { Sdk } from '@zollify/sdk';
import { all, mount, textOf, type FakeNode } from './helpers/render';

/**
 * The till's product grid on a long catalogue: a tap changes the cart, and
 * only the tile it changed should draw again; typing in the search box should
 * filter once the box is still, while Enter - a handheld scanner's - takes
 * the full code at once.
 */

vi.mock('../payments/registry', () => ({
  getProvider: () => ({ id: 'manual', label: 'By hand', isAvailable: async () => true, getStatus: async () => ({ connected: true }) }),
  defaultProviderId: () => 'manual',
  allProviders: () => [],
  onActiveProviderChanged: () => undefined,
}));

const { setSdk } = await import('../runtime');
const { addMisc, cart, clear, setCartEvent } = await import('../cart');
const PosView = (await import('../views/PosView.vue')).default;

const N = 30;
const products: Product[] = Array.from({ length: N }, (_, i) => ({ id: `p${i}`, title: `Item ${i}`, sku: `SKU-${i}`, type: `Type ${i}`, forSale: true, unlisted: false, price: 5, variants: [] }) as unknown as Product);
const event = { id: 'con', name: 'Con', venue: {}, currency: 'EUR', status: 'active', updatedAt: 1 } as never;

const empty = (): unknown => new Proxy(() => [], { get: (_t, k) => (k === 'then' ? undefined : empty()), apply: () => [] });
const fake = new Proxy(
  {
    data: new Proxy({ events: { sellLock: () => null, list: () => [], get: () => undefined, active: () => event }, products: { forSale: () => products, get: (id: string) => products.find((p) => p.id === id) }, discounts: { active: () => [] } } as Record<string, unknown>, {
      get: (t, k: string) => (k in t ? t[k] : empty()),
    }),
    account: () => null,
    onAccountChange: () => () => undefined,
    testMode: null,
    lock: { available: () => false },
    till: new Proxy({ onAddLine: () => () => undefined, onLineAccess: () => () => undefined, onTotal: () => () => undefined } as Record<string, unknown>, { get: (t, k: string) => (k in t ? t[k] : empty()) }),
    config: { get: async () => undefined, set: async () => undefined },
  } as Record<string, unknown>,
  { get: (t, k: string) => (k in t ? t[k] : empty()) },
) as unknown as Sdk;

/** Draws of each component, by name, since the last reset. */
const draws = new Map<string, number>();
const drawsOf = (name: string): number => draws.get(name) ?? 0;
const routing = { [routeLocationKey]: reactive({ query: {} }), [routerKey]: { replace: async () => undefined, push: async () => undefined } };

async function openTill() {
  const till = mount(PosView, {}, routing, (app) =>
    app.mixin({
      updated(this: { $options: { __name?: string } }) {
        const name = this.$options.__name ?? '?';
        draws.set(name, (draws.get(name) ?? 0) + 1);
      },
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  draws.clear();
  return till;
}
const tiles = (root: FakeNode): FakeNode[] => all(root).filter((n) => n.tag === 'button' && JSON.stringify(n.props.class ?? '').includes('tile'));
const tap = async (root: FakeNode, title: string): Promise<void> => {
  (tiles(root).find((t) => t.props['aria-label'] === title)!.props.onClick as () => void)();
  await nextTick();
};

beforeEach(() => {
  vi.useFakeTimers();
  setSdk(fake);
  clear();
  setCartEvent(event, 'EUR');
  vi.stubGlobal('localStorage', { getItem: () => 'flat', setItem: () => undefined, removeItem: () => undefined });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('a cart change draws only the tiles it changed', () => {
  it(`a tap on one of ${N} tiles draws that tile again, not the others`, async () => {
    const till = await openTill();
    expect(tiles(till.root)).toHaveLength(N);
    await tap(till.root, 'Item 3');
    expect(cart.lines).toHaveLength(1);
    expect(drawsOf('ProductTile')).toBe(1);
    draws.clear();
    await tap(till.root, 'Item 3');
    expect(drawsOf('ProductTile')).toBe(1);
    expect(textOf(tiles(till.root).find((t) => t.props['aria-label'] === 'Item 3')!)).toContain('2');
    till.unmount();
  });

  it('a line that is on no tile (a misc item) draws no tile', async () => {
    const till = await openTill();
    addMisc('Commission sketch', 25, 1);
    await nextTick();
    expect(drawsOf('ProductTile')).toBe(0);
    till.unmount();
  });

  it('clearing the cart draws only the tiles that had a count', async () => {
    const till = await openTill();
    await tap(till.root, 'Item 1');
    await tap(till.root, 'Item 2');
    draws.clear();
    clear();
    await nextTick();
    expect(drawsOf('ProductTile')).toBe(2);
    till.unmount();
  });
});

describe('the search box', () => {
  const input = (root: FakeNode): FakeNode => all(root).find((n) => n.tag === 'input' && n.props.class === 'search')!;
  /** What v-model hands the till when the box changes. */
  function typeInto(root: FakeNode, text: string): void {
    const el = input(root) as unknown as Record<symbol, unknown>;
    const assign = Object.getOwnPropertySymbols(el).map((s) => el[s]).find((f) => typeof f === 'function') as (v: string) => void;
    assign(text);
  }
  const enter = (root: FakeNode): void => (input(root).props.onKeydown as (e: unknown) => void)({ key: 'Enter', preventDefault: () => undefined, stopPropagation: () => undefined });

  it('a scanner: the code typed at scanner speed, then Enter, adds the item at once with the full code', async () => {
    const till = await openTill();
    const code = 'SKU-17';
    for (let i = 1; i <= code.length; i++) typeInto(till.root, code.slice(0, i));
    enter(till.root);
    expect(cart.lines.map((l) => [l.productId, l.qty])).toEqual([['p17', 1]]);
    await nextTick();
    // The grid never filtered on the half-typed code.
    expect(drawsOf('CatalogGrid')).toBeLessThanOrEqual(1);
    till.unmount();
  });

  it('typing filters the grid once the box is still, not once per letter', async () => {
    const till = await openTill();
    for (const text of ['I', 'It', 'Ite', 'Item', 'Item ', 'Item 2']) {
      typeInto(till.root, text);
      await vi.advanceTimersByTimeAsync(30);
    }
    expect(tiles(till.root)).toHaveLength(N);
    await vi.advanceTimersByTimeAsync(100);
    expect(tiles(till.root).map((t) => t.props['aria-label'])).toEqual(['Item 2', 'Item 20', 'Item 21', 'Item 22', 'Item 23', 'Item 24', 'Item 25', 'Item 26', 'Item 27', 'Item 28', 'Item 29']);
    expect(drawsOf('CatalogGrid')).toBe(1);
    typeInto(till.root, '');
    await nextTick();
    expect(tiles(till.root)).toHaveLength(N);
    till.unmount();
  });
});
