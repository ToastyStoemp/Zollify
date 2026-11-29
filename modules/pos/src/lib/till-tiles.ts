import { inject, provide, type InjectionKey } from 'vue';
import type { Product, Variant } from '@zollify/shared';

/**
 * What the till knows about each item for its tile: stock at the till's event,
 * how many are in the cart, the bundle chips and the price as charged. The
 * till screen owns these (they hang on its event and its cart) and provides
 * them once; each lookup reads a Map the till works out once per change.
 */
export interface TillLookups {
  stockLabel: (pid: string, vid: string | null) => { text: string; cls: string };
  inCart: (pid: string, vid: string | null) => number;
  productInCart: (p: Product) => number;
  productLeft: (p: Product) => number | null;
  bundleQtys: (p: Product, vid?: string | null) => readonly number[];
  price: (pid: string, vid: string | null, base: number) => string;
  fromPrice: (p: Product) => string;
}

/**
 * Everything a tile shows that changes, as plain values. A grid works these
 * out and hands them to each tile as props, so after a tap only the tile whose
 * figures changed draws again - not all six hundred.
 */
export interface TileFigures {
  /** Units in the cart (all sizes, on a product's tile). */
  count: number;
  stockText: string;
  stockCls: string;
  /** "+3 / +5" bundle chips. The same array until the rules change. */
  chips: readonly number[];
  price: string;
  /** Nothing left to sell: faded. */
  dim: boolean;
}

/** One shared empty list: an item without chips always gets the same one, so its tile sees no change. */
export const NO_CHIPS: readonly number[] = Object.freeze([]);

function variantFigures(t: TillLookups, p: Product, v: Variant): TileFigures {
  const stock = t.stockLabel(p.id, v.id);
  return { count: t.inCart(p.id, v.id), stockText: stock.text, stockCls: stock.cls, chips: t.bundleQtys(p, v.id), price: t.price(p.id, v.id, v.price ?? p.price), dim: false };
}

function productFigures(t: TillLookups, p: Product): TileFigures {
  const sizes = p.variants?.length ?? 0;
  const stock = t.stockLabel(p.id, null);
  return {
    count: t.productInCart(p),
    stockText: sizes ? `${sizes} sizes` : stock.text,
    stockCls: stock.cls,
    // A product with sizes has its chips on its sizes instead.
    chips: sizes ? NO_CHIPS : t.bundleQtys(p),
    price: sizes ? t.fromPrice(p) : t.price(p.id, null, p.price),
    dim: (t.productLeft(p) ?? 1) <= 0,
  };
}

/** A product's tile, or - with `variant` - one of its sizes in the variant picker. */
export function tileFigures(t: TillLookups, p: Product, variant?: Variant): TileFigures {
  return variant ? variantFigures(t, p, variant) : productFigures(t, p);
}

const KEY: InjectionKey<TillLookups> = Symbol('pos.till-tiles');

export function provideTillTiles(lookups: TillLookups): void {
  provide(KEY, lookups);
}

/** For a component that lays out product tiles: the figures of each. */
export function useTillTiles(): { figures: (p: Product, variant?: Variant) => TileFigures } {
  const lookups = inject(KEY);
  if (!lookups) throw new Error('A product tile was used outside the till screen.');
  return { figures: (p, variant) => tileFigures(lookups, p, variant) };
}
