import { describe, expect, it } from 'vitest';
import type { DiscountRule, Product } from '../types';
import { applyProposals, cleanTags, comboMembers, knownTags, proposeTags, retagProduct, retagRule, ruleHasTargets, ruleItem, ruleTargets, suggestTags, taggedCount, tagsOf, type TagGroup } from '../tags';
import { priceRows } from '../price-rows';

/** Tags: what an item is across products, the names that give one away, and the rules that go by them. */

const product = (id: string, extra: Partial<Product> = {}): Product => ({ id, title: id, forSale: true, unlisted: false, price: 10, variants: [], sortOrder: 0, updatedAt: 1, ...extra });
const rule = (extra: Partial<DiscountRule>): DiscountRule => ({ id: 'r', name: 'Rule', type: 'tiered', productIds: [], variantIds: [], updatedAt: 1, ...extra });

const sizes: TagGroup = {
  id: 'g',
  name: 'Print size',
  productTypes: ['Art Print'],
  tags: [
    { name: 'A4' },
    { name: 'A3', keywords: ['20x45cm', '20x40cm', '50x30cm'] },
  ],
};
const kinds: TagGroup = { id: 'k', name: 'Kind', tags: [{ name: 'Deskmat' }] };

const sky = product('sky', { title: 'Art Print - Sky', type: 'Art Print', variants: [{ id: 'a4', name: 'A4', price: 25 }, { id: 'a3', name: 'A3', price: 40, tags: ['A3'] }, { id: 'big', name: '100x60', price: 400 }] });
const valley = product('valley', { title: 'Art Print - Valley', type: 'Art Print', variants: [{ id: 's', name: '50x30 cm', price: 50 }, { id: 'l', name: '100x60 cm', price: 400 }] });
const peach = product('peach', { title: 'Art Print - Peach', type: 'Art Print', variants: [{ id: 'f', name: '50x50 framed' }] });
const notepad = product('notepad', { title: 'Notepad', type: 'Stationary', variants: [{ id: 'sm', name: 'A4' }] });
const mat = product('mat', { title: 'Deskmat - Sushi Set', type: 'Desk Mat', variants: [{ id: 'light', name: 'Light' }, { id: 'dark', name: 'Dark' }] });

describe('tagsOf', () => {
  it("is the product's tags and, for a variant, its own on top - once each", () => {
    const p = product('p', { tags: ['Print', 'A3'], variants: [{ id: 'v', name: 'A3', tags: ['A3', 'Signed'] }, { id: 'w', name: 'A4' }] });
    expect(tagsOf(p, 'v')).toEqual(['Print', 'A3', 'Signed']);
    expect(tagsOf(p, 'w')).toEqual(['Print', 'A3']);
    expect(tagsOf(p, null)).toEqual(['Print', 'A3']);
    expect(tagsOf(product('plain'), null)).toEqual([]);
  });
  it('stores a tag list trimmed and without empties or repeats, or not at all', () => {
    expect(cleanTags([' A3 ', '', 'A3', 'A4'])).toEqual(['A3', 'A4']);
    expect(cleanTags([' '])).toBeUndefined();
    expect(cleanTags(undefined)).toBeUndefined();
  });
});

describe('suggestTags', () => {
  it("takes a variant's whole name, whatever its capitals and spaces - never a part of it", () => {
    expect(suggestTags([sizes], 'Art Print', 'a3', 'variant')).toEqual(['A3']);
    expect(suggestTags([sizes], 'Art Print', '50x30 cm', 'variant')).toEqual(['A3']);
    expect(suggestTags([sizes], 'Art Print', 'A3 framed', 'variant')).toEqual([]);
    expect(suggestTags([sizes], 'Art Print', '', 'variant')).toEqual([]);
  });
  it('keeps a group to its product types: an A4 notepad is not an A4 print', () => {
    expect(suggestTags([sizes], 'Stationary', 'A4', 'variant')).toEqual([]);
    expect(suggestTags([sizes], undefined, 'A4', 'variant')).toEqual([]);
    expect(suggestTags([kinds], undefined, 'Deskmat', 'variant')).toEqual(['Deskmat']);
  });
  it('finds a tag in a title as whole words', () => {
    expect(suggestTags([kinds], 'Desk Mat', 'Deskmat - Sky', 'title')).toEqual(['Deskmat']);
    expect(suggestTags([kinds], 'Desk Mat', 'Deskmats', 'title')).toEqual([]);
  });
});

describe('proposeTags', () => {
  const proposals = proposeTags([sizes, kinds], [sky, valley, peach, notepad, mat, product('gone', { title: 'Deskmat - Gone', deletedAt: 1 })]);
  it('proposes only what an item does not carry yet, and nothing for names it does not know', () => {
    expect(proposals.map((p) => [p.label, p.add])).toEqual([
      ['Art Print - Sky · A4', ['A4']],
      ['Art Print - Valley · 50x30 cm', ['A3']],
      ['Deskmat - Sushi Set', ['Deskmat']],
    ]);
  });
  it('adds them to the product without touching anything else', () => {
    const tagged = applyProposals(valley, proposals)!;
    expect(tagged.variants.map((v) => v.tags)).toEqual([['A3'], undefined]);
    expect(applyProposals(mat, proposals)!.tags).toEqual(['Deskmat']);
    expect(applyProposals(peach, proposals)).toBeNull();
    expect(valley.variants[0]!.tags).toBeUndefined();
  });
  it('counts and lists the tags in use', () => {
    const all = [sky, applyProposals(valley, proposals)!, applyProposals(mat, proposals)!];
    expect(taggedCount(all, 'A3')).toBe(2);
    expect(taggedCount(all, 'Deskmat')).toBe(2); // both variants of the one deskmat
    expect(knownTags([sizes], all, [rule({ tags: ['Signed'] })])).toEqual(['A4', 'A3', 'Deskmat', 'Signed']);
  });
});

describe('rules on tags', () => {
  const a3 = rule({ tags: ['A3'] });
  it('target every item carrying the tag, in any product, and nothing else of that product', () => {
    expect(ruleTargets(a3, ruleItem(sky, 'a3'))).toBe(true);
    expect(ruleTargets(a3, ruleItem(sky, 'big'))).toBe(false);
    expect(ruleTargets(a3, ruleItem(product('thanks', { tags: ['A3'], variants: [{ id: 'only', name: '20x40cm' }] }), 'only'))).toBe(true);
    expect(ruleTargets(a3, ruleItem(notepad, 'sm'))).toBe(false);
  });
  it('count as a target, and as one member of a combo', () => {
    expect(ruleHasTargets(a3)).toBe(true);
    expect(ruleHasTargets(rule({}))).toBe(false);
    const members = comboMembers(rule({ type: 'combo', productIds: ['mat'], tags: ['A3'] }));
    expect(members.map((m) => m(ruleItem(sky, 'a3')))).toEqual([false, true]);
    expect(members.map((m) => m(ruleItem(mat, 'light')))).toEqual([true, false]);
  });
  it('put the deal on the price rows of tagged items only', () => {
    const feed = priceRows([sky], { currency: 'CHF' }, [rule({ name: 'A3 Bundle', tags: ['A3'], tiers: [{ qty: 3, total: 105 }] })]);
    expect(feed.rows.map((r) => [r.variant, r.discountName])).toEqual([['100x60', ''], ['A3', 'A3 Bundle'], ['A4', '']]);
  });
});

describe('renaming a tag', () => {
  const renames = new Map<string, string | null>([['A3', 'Large'], ['Signed', null]]);
  it('follows it onto products, variants and rules, and leaves the rest be', () => {
    const p = product('p', { tags: ['Signed', 'Print'], variants: [{ id: 'v', name: 'A3', tags: ['A3'] }, { id: 'w', name: 'A4', tags: ['A4'] }] });
    const next = retagProduct(p, renames)!;
    expect(next.tags).toEqual(['Print']);
    expect(next.variants.map((v) => v.tags)).toEqual([['Large'], ['A4']]);
    expect(retagProduct(notepad, renames)).toBeNull();
    expect(retagRule(rule({ tags: ['A3', 'A4'] }), renames)!.tags).toEqual(['Large', 'A4']);
    expect(retagRule(rule({ tags: ['Signed'] }), renames)!.tags).toBeUndefined();
    expect(retagRule(rule({ productTypes: ['Art Print'] }), renames)).toBeNull();
  });
});
