import { computed, type Ref } from 'vue';
import type { Product, SalesEvent } from '@zollify/shared';
import { cartQty, inCart, itemKey } from '../cart';
import { sdk } from '../runtime';

/** "3 left", "Out of stock"... for what is left of an item, and how it is coloured. */
export function stockLabelFor(left: number | null): { text: string; cls: string } {
  if (left === null) return { text: '', cls: '' };
  if (left < 0) return { text: `${-left} over stock`, cls: 'bad' };
  if (left === 0) return { text: 'Out of stock', cls: 'bad' };
  if (left <= 3) return { text: `${left} left`, cls: 'warn' };
  return { text: `${left} in stock`, cls: 'muted' };
}

/** What is left to sell at the till's event, less what is already in the cart. */
export function useStock(activeEvent: Readonly<Ref<SalesEvent | null>>) {
  const availability = computed(() => {
    const event = activeEvent.value;
    if (!event) return new Map<string, number>();
    const inv = sdk().data.inventory;
    // An item never counted and not claimed has no known stock: no figure rather
    // than "3 over stock" for every sale of it.
    return new Map(
      inv
        .availability(event.id)
        .filter((r) => r.source === 'claim' || inv.counted(r.productId, r.variantId))
        .map((r) => [`${r.productId}:${r.variantId}`, r.available]),
    );
  });
  /** Left of each item with a known stock, by itemKey, less the cart: once per cart or stock change, not once per tile. */
  const leftInStock = computed(() => {
    const left = new Map<string, number>();
    const inCartNow = cartQty.value;
    for (const [key, available] of availability.value) left.set(key, available - (inCartNow.get(key) ?? 0));
    return left;
  });
  function remaining(pid: string, vid: string | null): number | null {
    if (!activeEvent.value) return null;
    return leftInStock.value.get(itemKey(pid, vid)) ?? null;
  }
  const stockLabel = (pid: string, vid: string | null): { text: string; cls: string } => stockLabelFor(remaining(pid, vid));
  const productInCart = (p: Product): number => (p.variants?.length ? p.variants.reduce((s, v) => s + inCart(p.id, v.id), 0) : inCart(p.id, null));
  /** Units still sellable across a product's sizes; null when no event is active. */
  function productLeft(p: Product): number | null {
    if (!activeEvent.value) return null;
    const keys = p.variants?.length ? p.variants.map((v) => v.id) : [null];
    return keys.reduce((s, vid) => s + Math.max(0, remaining(p.id, vid) ?? 0), 0);
  }
  return { stockLabel, productInCart, productLeft, remaining };
}
