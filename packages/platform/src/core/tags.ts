import { computed, ref } from 'vue';
import { TAG_GROUPS_KEY, applyProposals, retagProduct, retagRule, type TagGroup, type TagProposal, type TagRenames } from '@zollify/shared';
import { allProducts, upsertProduct } from './catalog';
import { allDiscounts, upsertDiscount } from './discounts';
import { getSyncedSetting, setSyncedSetting } from './synced-settings';

/**
 * The account's tag groups - which tags it uses and the names they are
 * recognised by (see tags.ts in shared).
 *
 * They are one synced setting rather than rows of their own: a short list
 * edited as a whole, and only the catalogue editor reads it. The tags
 * themselves live on the products, so the till needs none of this.
 */

const groups = ref<TagGroup[]>([]);

/** Whatever is stored, as groups: a row from another version or a hand-edited backup must not break the editor. */
function sanitize(value: unknown): TagGroup[] {
  if (!Array.isArray(value)) return [];
  const out: TagGroup[] = [];
  for (const g of value as Partial<TagGroup>[]) {
    if (!g || typeof g.id !== 'string' || typeof g.name !== 'string') continue;
    const types = Array.isArray(g.productTypes) ? g.productTypes.filter((t): t is string => typeof t === 'string' && !!t) : [];
    const tags = (Array.isArray(g.tags) ? g.tags : [])
      .filter((t) => t && typeof t.name === 'string' && t.name.trim())
      .map((t) => {
        const keywords = Array.isArray(t.keywords) ? t.keywords.filter((k): k is string => typeof k === 'string' && !!k.trim()) : [];
        return { name: t.name.trim(), ...(keywords.length ? { keywords } : {}) };
      });
    out.push({ id: g.id, name: g.name, ...(types.length ? { productTypes: types } : {}), tags });
  }
  return out;
}

export const tagGroups = computed(() => groups.value);

export async function loadTagGroups(): Promise<void> {
  groups.value = sanitize(await getSyncedSetting<unknown>(TAG_GROUPS_KEY));
}

export async function saveTagGroups(next: TagGroup[]): Promise<void> {
  const clean = sanitize(next);
  await setSyncedSetting(TAG_GROUPS_KEY, clean);
  groups.value = clean;
}

/** Renames tags (or, with null, takes them off) on every product and discount rule that carries them. Returns how many rows changed. */
export async function renameTags(renames: TagRenames): Promise<number> {
  if (!renames.size) return 0;
  let changed = 0;
  for (const p of allProducts.value) {
    const next = retagProduct(p, renames);
    if (next) {
      await upsertProduct(next);
      changed++;
    }
  }
  for (const r of allDiscounts.value) {
    const next = retagRule(r, renames);
    if (next) {
      await upsertDiscount(next);
      changed++;
    }
  }
  return changed;
}

/** Adds the proposed tags to the catalogue. Returns how many products changed. */
export async function applyTagProposals(proposals: readonly TagProposal[]): Promise<number> {
  let changed = 0;
  for (const p of allProducts.value) {
    const next = applyProposals(p, proposals);
    if (next) {
      await upsertProduct(next);
      changed++;
    }
  }
  return changed;
}
