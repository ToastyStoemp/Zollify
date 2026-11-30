import { describe, expect, it } from 'vitest';
import { CORE_NAV, buildSections, matchesQuery, placeModuleEntry, sectionOf } from '../nav';

const mod = (routeName: string, label: string, group?: string, order = 100) => placeModuleEntry({ routeName, label, group, order });

describe('the menu', () => {
  const entries = [
    ...CORE_NAV,
    mod('pos:index', 'Sell', 'selling', 100),
    mod('price-cards:index', 'Price sheet', 'stock', 140),
    mod('price-cards:cards', 'Price cards', 'stock', 141),
    mod('label-printer:index', 'Print labels', 'stock', 150),
    mod('shopify-sync:index', 'Shopify', 'stock', 150),
    mod('tax:index', 'Card statements', 'books', 200),
    mod('tax:ledger', 'Event profit', 'books', 210),
    mod('tax:year', 'Year in review', 'books', 216),
    mod('future:index', 'Something new', 'some-group-this-shell-does-not-know'),
  ];
  const sections = buildSections(entries);
  const titles = (id: string) => sections.find((s) => s.id === id)?.pages.map((p) => p.label);

  it('puts printing in its own section, out of Stock', () => {
    expect(titles('print')).toEqual(['Price sheet', 'Price cards', 'Print labels']);
    expect(titles('stock')).toEqual(['Products', 'Inventory', 'Discounts', 'Shopify']);
  });

  it('gathers the looking-back pages under Reports, Analytics first', () => {
    expect(titles('reports')).toEqual(['Analytics', 'Event profit', 'Year in review']);
    expect(titles('books')).toEqual(['Card statements']);
  });

  it('names a section with several pages, and lets a lone page stand for its section', () => {
    expect(sections.find((s) => s.id === 'reports')?.title).toBe('Reports');
    expect(sections.find((s) => s.id === 'books')?.title).toBe('Card statements');
    expect(sections.find((s) => s.id === 'selling')?.title).toBe('Sell');
  });

  it('keeps the everyday sections first, for the phone tab bar', () => {
    expect(sections.slice(0, 3).map((s) => s.id)).toEqual(['selling', 'stock', 'events']);
  });

  it('never loses a page whose section it does not know', () => {
    expect(titles('addons')).toEqual(['Something new']);
  });

  it('finds the section of the page you are on', () => {
    expect(sectionOf(sections, 'label-printer:index')?.id).toBe('print');
    expect(sectionOf(sections, 'nowhere')).toBeNull();
  });
});

describe('Go to search', () => {
  it('matches every word in any order', () => {
    expect(matchesQuery('Price cards Print', 'card pri')).toBe(true);
    expect(matchesQuery('Price cards', 'labels')).toBe(false);
    expect(matchesQuery('Year in review Reports', 'year')).toBe(true);
  });
});
