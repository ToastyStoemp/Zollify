// @vitest-environment pos-client
import { describe, expect, it } from 'vitest';
import { defineComponent, h } from 'vue';
import type { Product } from '@zollify/shared';
import TypeDrillModal from '../components/TypeDrillModal.vue';
import { provideTillTiles } from '../lib/till-tiles';
import { all, mount } from './helpers/render';

/** An item with nothing left is faded on the floor grid - and the same in a type's sheet. */

const product = (id: string): Product => ({ id, title: id, sku: id, type: 'Print', forSale: true, price: 5, variants: [] }) as unknown as Product;
const left: Record<string, number> = { sold: 0, some: 4 };

const Sheet = defineComponent({
  setup() {
    provideTillTiles({
      stockLabel: () => ({ text: '', cls: '' }),
      productInCart: () => 0,
      productLeft: (p: Product) => left[p.id] ?? null,
      bundleQtys: () => [],
      price: () => '5.00',
      fromPrice: () => '',
      inCartQty: () => 0,
      leftInStock: (pid: string) => left[pid] ?? null,
      bundleChips: () => [],
    } as never);
    return () => h(TypeDrillModal, { type: 'Print', products: [product('sold'), product('some')], justAddedId: null });
  },
});

describe('type sheet', () => {
  it('fades an item that is out of stock, as the floor grid does', () => {
    const m = mount(Sheet);
    const tiles = all(m.root).filter((n) => n.tag === 'button' && String(n.props['aria-label']) !== 'Close');
    const dim = Object.fromEntries(tiles.map((t) => [t.props['aria-label'], JSON.stringify(t.props.class).includes('dim')]));
    expect(dim).toEqual({ sold: true, some: false });
    m.unmount();
  });
});
