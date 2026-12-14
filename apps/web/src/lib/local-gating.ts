/**
 * What a phone-only shop (no sync server, see platform local-mode.ts) can
 * and cannot use - the one table the router, Settings, the module list and
 * setup all read, so the app never offers a screen that would only fail.
 *
 * Everything not listed here works on the phone. A server-only screen is
 * not hidden without a word: it says "Needs a sync account", and what a
 * sync account adds.
 *
 * Loaded at start (the router reads it): plain data only, nothing heavy.
 */

export const NEEDS_SYNC_ACCOUNT = 'Needs a sync account';

/** What a sync account adds over this phone only, in a seller's words. */
export const SYNC_ACCOUNT_ADDS: string[] = [
  'The same shop on several phones, tablets and computers, kept in step',
  'A copy of everything on the server - and a lost phone can be signed out and erased from another device',
  'Staff and helpers with their own sign-in and PIN, and what each may do',
  'Online receipts: the QR code on the receipt, and receipts by email',
  'Card terminals that go through the server: a Carbon used from another device, Nexi SmartPOS, SumUp Solo over the internet',
  'A customer display on a second screen',
  'Bookkeeping, commissions, consignment, loyalty, public event pages, Shopify, e-invoices and the other modules that keep data on a server',
  'Notifications, webhooks, the audit log and help from support with your data',
];

/** Core routes that only work with a server, by route name, with what they are. */
export const SERVER_ONLY_ROUTES: Record<string, string> = {
  link: 'Signing in another device',
  display: 'The customer display on a second screen',
};

/** Core Settings panels that only work with a server, by panel id, with what they are. */
export const SERVER_ONLY_PANELS: Record<string, string> = {
  'core.team': 'Team: staff, roles and invites',
  'core.webhooks': 'Webhooks',
  'core.problems': 'Problems reported by the server',
  'core.admin': 'Server admin',
};

/**
 * Settings panels with a phone-only stand-in: the server one is not shown,
 * the stand-in is (by its own id), under the same label's place.
 */
export const LOCAL_PANEL_FOR: Record<string, string> = {
  'core.security': 'core.phone',
};

/**
 * Modules that work on the phone alone: no server routes, nothing that needs
 * one to be useful (checked by a test that reads their sources). The till
 * first; the rest by the owner's list.
 */
export const LOCAL_MODULES = ['pos', 'label-printer', 'customs-hub', 'customs-ch', 'customs-de', 'customs-fr', 'costs', 'convention-checklist', 'multi-storage', 'print-stories', 'sme-scheme'] as const;

/** Module titles and a line each, for the phone-only module list (the server's list is not there to ask). */
export const LOCAL_MODULE_INFO: Record<string, { title: string; description: string }> = {
  pos: { title: 'Till', description: 'The till: sell, take cash and cards, print receipts.' },
  'label-printer': { title: 'Label Printer', description: 'Barcode and name labels on a Phomemo printer over Bluetooth.' },
  'customs-hub': { title: 'Customs', description: 'Goods lists and paperwork for taking stock across a border.' },
  'customs-ch': { title: 'Customs (Switzerland)', description: 'EDEC, forms 1174 and 1187.' },
  'customs-de': { title: 'Customs (Germany)', description: 'ATLAS paperwork.' },
  'customs-fr': { title: 'Customs (France)', description: 'DELTA IE paperwork.' },
  costs: { title: 'Costs', description: 'What each event cost you, next to what it took.' },
  'convention-checklist': { title: 'Convention Checklist', description: 'What to pack and do before each event.' },
  'multi-storage': { title: 'Storage locations', description: 'Stock in more than one place, and what to fetch for each event.' },
  'print-stories': { title: 'Print Stories', description: 'Story cards for your prints.' },
  'sme-scheme': { title: 'SME scheme', description: 'For businesses exempt from VAT: where, the EX number, the quarterly report.' },
};

/** Modules that need a server, with their title, for the "Needs a sync account" list. */
export const SERVER_ONLY_MODULES: Record<string, string> = {
  tax: 'Tax & books',
  commissions: 'Commissions',
  consignment: 'Consignment',
  'consignment-artist': 'My stores',
  loyalty: 'Loyalty',
  'public-events': 'Public events',
  'shopify-sync': 'Shopify sync',
  'peppol-be': 'E-invoices for Belgium (Peppol)',
  economic: 'e-conomic bookkeeping',
  wholesale: 'Wholesale',
  'print-desk': 'Print Desk',
  sourcing: 'Sourcing',
  'tax-deadlines': 'Tax deadlines',
  'price-cards': 'Price Cards',
  migration: 'Migration from ZollTool',
};

export const isLocalModule = (id: string): boolean => (LOCAL_MODULES as readonly string[]).includes(id);

// ── Which modules are on, on this phone only ────────────────────────────────
// A server keeps this per account; here the phone does, in its own storage.

const enabledKey = (accountId: string): string => `zollify.local.modules.${accountId}`;

/** The phone-only modules switched on; the till until anything else is chosen. */
export function localEnabledModules(accountId: string): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(enabledKey(accountId)) ?? 'null') as unknown;
    if (Array.isArray(raw)) return raw.filter((id): id is string => typeof id === 'string' && isLocalModule(id));
  } catch {
    /* unreadable: the default */
  }
  return ['pos'];
}

/** Switches phone-only modules on or off. Anything that is not one is ignored. */
export function setLocalEnabledModules(accountId: string, ids: Iterable<string>): void {
  const clean = [...new Set([...ids].filter(isLocalModule))];
  // A country's customs paperwork needs the customs plumbing under it.
  if (clean.some((id) => id === 'customs-ch' || id === 'customs-de' || id === 'customs-fr') && !clean.includes('customs-hub')) clean.push('customs-hub');
  try {
    localStorage.setItem(enabledKey(accountId), JSON.stringify(clean));
  } catch {
    /* no storage: this run only */
  }
}
