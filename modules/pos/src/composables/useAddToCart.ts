import { computed, ref, type Ref } from 'vue';
import type { DiscountRule, Product } from '@zollify/shared';
import { addLine, itemKey } from '../cart';
import { NO_CHIPS } from '../lib/till-tiles';
import { sdk } from '../runtime';

/** The rules that put "+3 / +5" chips on tiles. */
const chipRules = (): DiscountRule[] => sdk().data.discounts.active().filter((r) => r.type === 'tiered' && r.tiers?.length && !r.hideQuickAdd);

/** Tier quantities of the rules on this item, smallest first, at most three. */
function chipsFor(rules: DiscountRule[], p: Product, vid: string | null): number[] {
  const qtys = new Set<number>();
  for (const rule of rules) {
    const matches = rule.productIds.includes(p.id) || (!!p.type && (rule.productTypes ?? []).includes(p.type)) || (vid !== null && rule.variantIds.includes(`${p.id}:${vid}`));
    if (!matches) continue;
    for (const t of rule.tiers ?? []) if (t.qty > 1) qtys.add(t.qty);
  }
  return [...qtys].sort((a, b) => a - b).slice(0, 3);
}

/** Adding a product to the cart: straight in, through the variant picker, or a bundle's worth at once. */
export function useAddToCart(products: Readonly<Ref<Product[]>>) {
  const variantPicker = ref<Product | null>(null);

  function add(pid: string, vid: string | null): void {
    const p = products.value.find((x) => x.id === pid);
    if (!p) return;
    const variants = p.variants ?? [];
    if (variants.length && !vid) {
      variantPicker.value = p;
      return;
    }
    const v = vid ? variants.find((x) => x.id === vid) : undefined;
    addLine({
      productId: p.id,
      variantId: v?.id ?? null,
      variantLabel: v?.name ?? null,
      sku: v?.sku ?? p.sku ?? null,
      name: v ? `${p.title} · ${v.name}` : p.title,
      qty: 1,
      unitPrice: v?.price ?? p.price,
      // Set at checkout from the event's VAT; p.vatRate is the Swiss import rate.
      taxRate: null,
      type: p.type,
    });
  }

  /**
   * Each item's chips, by itemKey, worked out when the rules or the catalogue
   * change - not by every tile on every render going through every rule.
   */
  const bundleChips = computed(() => {
    const chips = new Map<string, readonly number[]>();
    const rules = chipRules();
    if (!rules.length) return chips;
    for (const p of products.value) {
      for (const vid of [null, ...(p.variants ?? []).map((v) => v.id)]) {
        const qtys = chipsFor(rules, p, vid);
        if (qtys.length) chips.set(itemKey(p.id, vid), qtys);
      }
    }
    return chips;
  });
  /** Tier quantities of tiered rules on this product (or one of its variants) drive the "+3 / +5" chips. */
  function bundleQtys(p: Product, vid: string | null = null): readonly number[] {
    return bundleChips.value.get(itemKey(p.id, vid)) ?? NO_CHIPS;
  }
  function addBundle(pid: string, vid: string | null, qty: number): void {
    for (let i = 0; i < qty; i++) add(pid, vid);
  }
  return { variantPicker, add, bundleQtys, addBundle };
}
