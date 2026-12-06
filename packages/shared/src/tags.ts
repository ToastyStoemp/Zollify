import type { DiscountRule, Product, Variant } from './types';

/**
 * Tags: free labels on products and variants that say what kind of thing an
 * item is across products - every A3 print, whatever it is a print of.
 *
 * A discount rule that targets a tag picks up a new product the moment it is
 * tagged, where a rule listing products and variants has to be edited for
 * each one. The tag is stored on the item itself (like Product.type), so the
 * till never guesses from a name: renaming a variant cannot change what it
 * costs, and a till that is offline has everything it needs.
 *
 * Tag groups are only a help in the catalogue: they name the tags an account
 * uses and the words a variant's name can be recognised by, so the editor can
 * fill a tag in. Nothing at the till reads them.
 */

/** A tag, and the names it is recognised by ("Large": A3, 20x45cm). */
export interface TagDef {
  name: string;
  /** Other names an item of this tag goes by. The tag's own name always counts. */
  keywords?: string[];
}

/** A set of tags that belong together ("Print size"), optionally only for some product types. */
export interface TagGroup {
  id: string;
  name: string;
  /**
   * The product types whose items the keywords are matched on; absent or
   * empty = every type. Names repeat across a catalogue ("Small" is a notepad
   * and a print), so a group says where its words mean what it thinks.
   */
  productTypes?: string[];
  tags: TagDef[];
}

/** The synced setting the groups are kept under (one row: they are edited as one list). */
export const TAG_GROUPS_KEY = 'catalog.tagGroups';

/** What a discount rule is matched against: one product, or one variant of it. */
export interface RuleItem {
  pid: string;
  vid: string | null;
  type?: string;
  consignorId?: string;
  tags?: readonly string[];
}

/** A tag list as it is stored: trimmed, no empties, no repeats; undefined when nothing is left. */
export function cleanTags(tags: unknown): string[] | undefined {
  if (!Array.isArray(tags)) return undefined;
  const out: string[] = [];
  for (const t of tags) {
    const name = typeof t === 'string' ? t.trim() : '';
    if (name && !out.includes(name)) out.push(name);
  }
  return out.length ? out : undefined;
}

/** The tags an item carries: its product's, and its own when it is a variant. */
export function tagsOf(product: Pick<Product, 'tags' | 'variants'>, variantId: string | null | undefined): string[] {
  const variant = variantId ? (product.variants ?? []).find((v) => v.id === variantId) : undefined;
  return cleanTags([...(product.tags ?? []), ...(variant?.tags ?? [])]) ?? [];
}

/** A product or one of its variants, as rules see it. The artist is left to the caller: only the till discounts by artist. */
export function ruleItem(product: Product, variantId: string | null | undefined): RuleItem {
  return { pid: product.id, vid: variantId || null, type: product.type, tags: tagsOf(product, variantId) };
}

/** Whether a rule targets an item: by product, variant, type, artist or tag. */
export function ruleTargets(rule: DiscountRule, item: RuleItem): boolean {
  if (rule.productIds?.includes(item.pid)) return true;
  if (item.vid && rule.variantIds?.includes(`${item.pid}:${item.vid}`)) return true;
  if (item.type && rule.productTypes?.includes(item.type)) return true;
  if (item.consignorId && rule.consignorIds?.includes(item.consignorId)) return true;
  if (item.tags?.length && rule.tags?.some((t) => item.tags!.includes(t))) return true;
  return false;
}

/** Whether a rule targets anything at all. */
export function ruleHasTargets(rule: DiscountRule): boolean {
  return Boolean(rule.productIds?.length || rule.variantIds?.length || rule.productTypes?.length || rule.consignorIds?.length || rule.tags?.length);
}

/**
 * A combo rule's members, each as a test for "is this item one of it": every
 * listed product, variant, type and tag is one member, and a set needs one of
 * each. (Artists are not members: a bundle is of things, not of whose they are.)
 */
export function comboMembers(rule: DiscountRule): ((item: RuleItem) => boolean)[] {
  return [
    ...(rule.productIds ?? []).map((pid) => (item: RuleItem) => item.pid === pid),
    ...(rule.variantIds ?? []).map((key) => (item: RuleItem) => !!item.vid && `${item.pid}:${item.vid}` === key),
    ...(rule.productTypes ?? []).map((type) => (item: RuleItem) => item.type === type),
    ...(rule.tags ?? []).map((tag) => (item: RuleItem) => !!item.tags?.includes(tag)),
  ];
}

// ── Recognising tags from names ─────────────────────────────────────────────

/** Names compared without case or spaces: "50x30 cm" is "50x30cm". */
const squash = (s: string): string => s.toLowerCase().replace(/\s+/g, '');
/** A title as its words: "Deskmat - Sky" → " deskmat sky ". */
const words = (s: string): string => ` ${s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(' ')} `;

const groupCovers = (group: TagGroup, type: string | undefined): boolean => !group.productTypes?.length || (!!type && group.productTypes.includes(type));
const namesOf = (tag: TagDef): string[] => [tag.name, ...(tag.keywords ?? [])].map((k) => k.trim()).filter(Boolean);

/**
 * The tags a name stands for.
 *
 * A variant's name has to be one of a tag's names as a whole - "50x50 framed"
 * is not "50x50". A product's title only has to contain one as whole words
 * ("Deskmat - Sky" is a Deskmat), since a title always says more than the kind.
 */
export function suggestTags(groups: readonly TagGroup[], type: string | undefined, name: string, of: 'variant' | 'title'): string[] {
  const out: string[] = [];
  if (!name.trim()) return out;
  const whole = squash(name);
  const title = words(name);
  for (const group of groups) {
    if (!groupCovers(group, type?.trim() || undefined)) continue;
    for (const tag of group.tags) {
      const tagName = tag.name.trim();
      if (!tagName || out.includes(tagName)) continue;
      const hit = of === 'variant' ? namesOf(tag).some((k) => squash(k) === whole) : namesOf(tag).some((k) => words(k).trim() && title.includes(words(k)));
      if (hit) out.push(tagName);
    }
  }
  return out;
}

/** A tag the catalogue pass would add: to a variant, or to the product itself (variantId null). */
export interface TagProposal {
  productId: string;
  variantId: string | null;
  /** "Art Print - Sky · A3" */
  label: string;
  add: string[];
}

/**
 * What tagging the whole catalogue by its names would add - only tags an item
 * does not already carry, and nothing is ever taken off. Deleted products are
 * left alone.
 */
export function proposeTags(groups: readonly TagGroup[], products: readonly Product[]): TagProposal[] {
  const out: TagProposal[] = [];
  for (const p of products) {
    if (p.deletedAt) continue;
    const own = suggestTags(groups, p.type, p.title ?? '', 'title').filter((t) => !p.tags?.includes(t));
    if (own.length) out.push({ productId: p.id, variantId: null, label: p.title || '(untitled)', add: own });
    for (const v of p.variants ?? []) {
      // A tag the product already carries (or is about to) covers its variants.
      const add = suggestTags(groups, p.type, v.name ?? '', 'variant').filter((t) => !v.tags?.includes(t) && !p.tags?.includes(t) && !own.includes(t));
      if (add.length) out.push({ productId: p.id, variantId: v.id, label: `${p.title || '(untitled)'} · ${v.name}`, add });
    }
  }
  return out;
}

/** A product with the proposals for it applied, or null when none is for it. */
export function applyProposals(product: Product, proposals: readonly TagProposal[]): Product | null {
  const mine = proposals.filter((x) => x.productId === product.id);
  if (!mine.length) return null;
  const adds = (vid: string | null): string[] => mine.filter((x) => x.variantId === vid).flatMap((x) => x.add);
  const withTags = <T extends { tags?: string[] }>(row: T, add: string[]): T => (add.length ? { ...row, tags: cleanTags([...(row.tags ?? []), ...add]) } : row);
  return { ...withTags(product, adds(null)), variants: (product.variants ?? []).map((v) => withTags(v, adds(v.id))) };
}

/** Every tag in use: the groups' own, then any the catalogue or a rule carries besides, by name. */
export function knownTags(groups: readonly TagGroup[], products: readonly Product[], rules: readonly DiscountRule[] = []): string[] {
  const defined = cleanTags(groups.flatMap((g) => g.tags.map((t) => t.name))) ?? [];
  const loose = cleanTags([
    ...products.filter((p) => !p.deletedAt).flatMap((p) => [...(p.tags ?? []), ...(p.variants ?? []).flatMap((v) => v.tags ?? [])]),
    ...rules.filter((r) => !r.deletedAt).flatMap((r) => r.tags ?? []),
  ]) ?? [];
  return [...defined, ...loose.filter((t) => !defined.includes(t)).sort((a, b) => a.localeCompare(b))];
}

/** How many sellable items carry a tag: variants each count, a product without any counts once. */
export function taggedCount(products: readonly Product[], tag: string): number {
  let n = 0;
  for (const p of products) {
    if (p.deletedAt) continue;
    if (p.variants?.length) n += p.variants.filter((v) => tagsOf(p, v.id).includes(tag)).length;
    else if (p.tags?.includes(tag)) n += 1;
  }
  return n;
}

// ── Renaming and removing a tag everywhere ──────────────────────────────────

/** Old name → new name, or null to take the tag off. */
export type TagRenames = ReadonlyMap<string, string | null>;

function retag(tags: string[] | undefined, renames: TagRenames): string[] | undefined | false {
  if (!tags?.some((t) => renames.has(t))) return false;
  return cleanTags(tags.map((t) => (renames.has(t) ? renames.get(t) : t)).filter((t): t is string => !!t));
}

/** The product with its tags renamed, or null when it carries none of them. */
export function retagProduct(product: Product, renames: TagRenames): Product | null {
  let changed = false;
  const own = retag(product.tags, renames);
  if (own !== false) changed = true;
  const variants: Variant[] = (product.variants ?? []).map((v) => {
    const next = retag(v.tags, renames);
    if (next === false) return v;
    changed = true;
    return { ...v, tags: next };
  });
  return changed ? { ...product, ...(own !== false ? { tags: own } : {}), variants } : null;
}

/** The rule with its tag targets renamed, or null when it targets none of them. */
export function retagRule(rule: DiscountRule, renames: TagRenames): DiscountRule | null {
  const next = retag(rule.tags, renames);
  return next === false ? null : { ...rule, tags: next };
}
