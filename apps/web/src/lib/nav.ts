import type { NavGroup, Role } from '@zollify/sdk';

/**
 * The menu: a short list of sections named by the job, each holding its pages.
 *
 * Modules say which section a page belongs in (NavGroup), but the shell has
 * the last word through PLACEMENT below. That way the menu can be regrouped
 * without touching a module - and a module built against an older or newer
 * shell never loses a page: a group this shell does not know lands in Add-ons.
 */

export type SectionId = NavGroup | 'print' | 'reports' | 'addons';

export interface NavEntry {
  routeName: string;
  label: string;
  icon: string;
  group: SectionId;
  order: number;
  minRole?: Role;
}

export interface NavSection {
  id: SectionId;
  icon: string;
  head: NavEntry;
  /** What the sidebar calls it. */
  title: string;
  /** Listed under the title in the sidebar. */
  children: NavEntry[];
  /** Every page, once - for the phone's chip row and the breadcrumb. */
  pages: NavEntry[];
}

/**
 * In menu order. The phone's bottom bar takes the first three that exist, so
 * the everyday ones come first. A `label` names the section itself; without
 * one, its first page is the section.
 */
export const SECTIONS: { id: SectionId; icon: string; label?: string }[] = [
  { id: 'selling', icon: 'shopping-cart' },
  { id: 'stock', icon: 'package' },
  { id: 'events', icon: 'calendar' },
  { id: 'stores', icon: 'store' },
  { id: 'reports', icon: 'bar-chart', label: 'Reports' },
  { id: 'print', icon: 'printer', label: 'Print' },
  { id: 'books', icon: 'book', label: 'Books' },
  { id: 'suppliers', icon: 'truck' },
  { id: 'addons', icon: 'puzzle' },
];

const KNOWN = new Set<string>([...SECTIONS.map((s) => s.id), 'account']);

export const CORE_NAV: NavEntry[] = [
  { routeName: 'history', label: 'History', icon: 'clock', group: 'selling', order: 110 },
  { routeName: 'cashup', label: 'Cash up', icon: 'banknote', group: 'selling', order: 115 },
  { routeName: 'catalog', label: 'Products', icon: 'package', group: 'stock', order: 20 },
  { routeName: 'stock', label: 'Inventory', icon: 'layers', group: 'stock', order: 25 },
  { routeName: 'discounts', label: 'Discounts', icon: 'tag', group: 'stock', order: 30, minRole: 'admin' },
  { routeName: 'events', label: 'Events', icon: 'calendar', group: 'events', order: 10 },
  // Heads the Stores section, above the consignment pages (200+).
  { routeName: 'stores', label: 'Stores', icon: 'store', group: 'stores', order: 10 },
  { routeName: 'analytics', label: 'Analytics', icon: 'bar-chart', group: 'reports', order: 10 },
];

/**
 * Where the shell puts a module's page, by its route name, when that differs
 * from what the module asks for. Printing got its own section (it crowded
 * Stock), and the looking-back pages moved out of Books into Reports.
 */
export const PLACEMENT: Record<string, { group: SectionId; order?: number }> = {
  'price-cards:index': { group: 'print', order: 10 },
  'price-cards:cards': { group: 'print', order: 20 },
  'label-printer:index': { group: 'print', order: 30 },
  'print-stories:index': { group: 'print', order: 40 },
  'print-desk:index': { group: 'print', order: 50 },
  'print-farm:index': { group: 'print', order: 60 },
  'tax:ledger': { group: 'reports', order: 20 },
  'tax:ranking': { group: 'reports', order: 30 },
  'tax:year': { group: 'reports', order: 40 },
};

/** A module's page as the menu shows it: placed by the shell, and in Add-ons when its group is unknown here. */
export function placeModuleEntry(item: { routeName: string; label: string; icon?: string; group?: string; order?: number }): NavEntry {
  const placed = PLACEMENT[item.routeName];
  const asked = item.group && KNOWN.has(item.group) ? (item.group as SectionId) : 'addons';
  return { routeName: item.routeName, label: item.label, icon: item.icon ?? '', group: placed?.group ?? asked, order: placed?.order ?? item.order ?? 100 };
}

/** The sections that have pages, in menu order. Entries should already be filtered by role. */
export function buildSections(entries: NavEntry[]): NavSection[] {
  const all = [...entries].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
  return SECTIONS.flatMap((sec) => {
    const pages = all.filter((e) => e.group === sec.id);
    const [head, ...rest] = pages;
    if (!head) return [];
    // A named section with several pages lists them all beneath its own name; otherwise
    // the first page is the section and the others hang below it.
    const named = Boolean(sec.label) && rest.length > 0;
    return [{ id: sec.id, icon: named ? sec.icon : head.icon || sec.icon, head, title: named ? sec.label! : head.label, children: named ? pages : rest, pages }];
  });
}

/** The section a route belongs to, if any. */
export function sectionOf(sections: NavSection[], routeName: unknown): NavSection | null {
  return sections.find((s) => s.pages.some((p) => p.routeName === routeName)) ?? null;
}

/** Search: every word of the query appears in the text, in any order ("card pri" finds "Price cards"). */
export function matchesQuery(text: string, query: string): boolean {
  const hay = text.toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}
