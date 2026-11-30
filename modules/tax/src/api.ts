import type { ExpenseDetail, SalesEvent, SetAsideSettings, SplitMethod, TravelRates } from '@zollify/shared';
import { sdk } from './runtime';
import type { BookingPayload } from './engine/clusters';
import type { QueuedExpense } from './expense-queue';

/** Typed wrapper over this module's server half at `/api/m/tax/…`. */

export interface SourceRow {
  date: string;
  type: 'Payment' | 'Fee';
  amount: number;
  currency: string;
  terminal: string;
  card: string;
  ref: string;
  desc: string;
  source: 'mypos' | 'sumup' | 'shopify';
  isOnline: boolean;
  orderNum?: string;
  isManual?: boolean;
}

export interface Booking {
  voucherNumber: string;
  voucherId: string;
  kind: string;
  totalMinor: number;
  bookedAt: number;
}

export interface TaxStatus {
  enabled: Record<string, boolean>;
  mypos: { mode: 'live' | 'mock' };
  shopify: { mode: string; shop: string | null; ready: boolean; error?: string };
  sumup: { mode: 'live' | 'mock'; ready: boolean };
  lexware: { configured: boolean; feeCategory: boolean };
  ai: { configured: boolean };
  values: Record<string, string | boolean>;
  bookings: Booking[];
}

export interface ConfigField {
  key: string;
  label: string;
  secret?: boolean;
  placeholder?: string;
  hint?: string;
  template?: boolean;
  select?: { value: string; label: string }[];
}
export interface ConfigGroup {
  id: string;
  label: string;
  hint: string;
  fields: ConfigField[];
}

export type PaidFrom = 'card' | 'cash' | 'other';
export interface Expense {
  id: string;
  eventId: string;
  category: string;
  amount: number;
  currency: string;
  date: string;
  vendor: string;
  note: string;
  /** The attached PDF or receipt photo; `mime` is absent from older servers (a PDF then). */
  invoice: { filename: string; uploadedAt: number | null; mime?: string } | null;
  bookedVoucherId: string | null;
  /** How a computed expense came about (per diems, mileage, a shared cost's split); null when typed in. */
  detail: ExpenseDetail | null;
  /** Who added it; absent or null for expenses from before this was kept. */
  createdBy?: { userId: string; email: string | null } | null;
  /** Where the money came from; null for expenses from before this was asked. Cash up takes cash off the box. */
  paidFrom: PaidFrom | null;
  createdAt: number;
  updatedAt: number;
}

/** A cost covering several events, split across them on the server. */
export interface SharedExpenseInput {
  eventIds: string[];
  method: SplitMethod;
  category: string;
  amount: number;
  currency: string;
  date: string;
  vendor: string;
  note: string;
  paidFrom?: PaidFrom | null;
}

export interface PnlRow {
  eventId: string;
  name: string;
  country: string;
  start: string;
  currency: string;
  revenue: number;
  expenses: number;
  margin: number;
  expenseCount: number;
  unbooked: number;
  currencies: string[];
  byCategory: Record<string, number>;
}

export interface InvoiceScan {
  fields: { vendor: string; category: string; amount: number; currency: string; date: string; stayStart: string; stayEnd: string; country: string; confidence: number };
  match: { eventId: string; name: string } | null;
  candidates: { eventId: string; name: string; score: number; why: string[] }[];
  remainingToday: number;
}

/**
 * The categories as the server knows them (ids are stable: added, never renamed), so Add an
 * expense works with no connection. The server's own list replaces this whenever it answers.
 */
export const KNOWN_CATEGORIES: { id: string; label: string }[] = [
  { id: 'booth', label: 'Booth / table fee' },
  { id: 'travel', label: 'Travel (tickets, fuel, tolls)' },
  { id: 'mileage', label: 'Mileage (own car)' },
  { id: 'accommodation', label: 'Accommodation' },
  { id: 'perdiem', label: 'Per diems (meals)' },
  { id: 'food', label: 'Food and drinks' },
  { id: 'shipping', label: 'Shipping and freight' },
  { id: 'customs', label: 'Customs and duties' },
  { id: 'marketing', label: 'Marketing and printing' },
  { id: 'furniture', label: 'Booth furniture and rental' },
  { id: 'staff', label: 'Staff and helpers' },
  { id: 'insurance', label: 'Insurance' },
  { id: 'fees', label: 'Fees (payment, platform)' },
  { id: 'stock', label: 'Stock bought for the event' },
  { id: 'other', label: 'Other' },
];

export function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** A receipt of up to 10 MB on a weak connection takes longer than an ordinary request may. */
const SEND_TIMEOUT_MS = 20_000;
const SEND_WITH_RECEIPT_TIMEOUT_MS = 120_000;

const q = (params: Record<string, string | undefined>): string =>
  '?' + new URLSearchParams(Object.fromEntries(Object.entries(params).filter((e): e is [string, string] => Boolean(e[1])))).toString();

/** The printing side of a year, from Sourcing: materials bought and misprints, in the account's currency. */
export interface YearMaterials {
  materials: { spent: number; orders: number; byType: Record<string, number> };
  waste: { qty: number; cost: number; byMaterial: { id: string; name: string; unit: string; qty: number; cost: number }[] };
}

/** A card the phone has named by its last four digits; `role` is null until the owner marks it. */
export interface CardRow {
  last4: string;
  role: 'business' | 'personal' | null;
  label: string;
}
/** A payment the phone saw on a card (Google Wallet), kept until dismissed. */
export interface CardPayment {
  id: string;
  at: number;
  amount: number;
  currency: string;
  merchant: string;
  last4: string;
  addedExpenseId: string | null;
}

export const api = {
  cards: () => sdk().http.get<{ cards: CardRow[] }>('cards'),
  markCard: (last4: string, role: 'business' | 'personal', label: string) => sdk().http.put<{ ok: boolean }>(`cards/${last4}`, { role, label }),
  cardPayments: () => sdk().http.get<{ payments: CardPayment[] }>('card-payments'),
  sendCardPayment: (body: { id: string; at: number; amount: number; currency: string; merchant: string; last4: string }) => sdk().http.post<{ stored: boolean; duplicate: boolean }>('card-payments', body),
  /** Quick-adds a card payment as an expense on the event; the same payment can be added again. */
  addCardPayment: (id: string, body: { eventId: string; category: string; vendor?: string; note?: string }) => sdk().http.post<{ expense: Expense }>(`card-payments/${id}/add`, body),
  dismissCardPayment: (id: string) => sdk().http.del<{ ok: boolean }>(`card-payments/${id}`),
  /** A period's books as one zip - sales, lines, expenses and their invoices - for the accountant. */
  export: (from: string, to: string) => sdk().http.get<{ filename: string; base64: string; counts: { sales: number; lines: number; expenses: number; invoices: number } }>(`export${q({ from, to })}`),
  year: (year: number) => sdk().http.get<YearMaterials>(`year/${year}`),
  setAside: () => sdk().http.get<{ settings: SetAsideSettings }>('ledger/set-aside'),
  saveSetAside: (settings: SetAsideSettings) => sdk().http.put<{ settings: SetAsideSettings }>('ledger/set-aside', settings),
  status: () => sdk().http.get<TaxStatus>('status'),
  config: () => sdk().http.get<{ groups: ConfigGroup[]; values: Record<string, string | boolean>; enabled: Record<string, boolean> }>('config'),
  saveConfig: (patch: { set?: Record<string, string>; clear?: string[]; enabled?: Record<string, boolean> }) =>
    sdk().http.put<{ ok: true; values: Record<string, string | boolean>; enabled: Record<string, boolean> }>('config', patch),
  testConfig: (group: string) => sdk().http.post<{ ok: boolean; detail: string }>('config/test', { group }),

  events: () => sdk().http.get<{ events: SalesEvent[] }>('events'),
  eventCash: (eventId: string) => sdk().http.get<{ cash: number; currency: string; count: number; taken?: Record<string, number> }>(`events/${encodeURIComponent(eventId)}/cash`),

  myposAccounts: () => sdk().http.get<{ mode: string; accounts: { account_number: string; currency?: string; name?: string }[] }>('mypos/accounts'),
  myposTransactions: (from: string, to: string, accounts?: string[]) =>
    sdk().http.get<{ mode: string; transactions: SourceRow[] }>('mypos/transactions' + q({ from, to, accounts: accounts?.join(',') })),
  myposVerify: (from: string, to: string) =>
    sdk().http.get<{ mode: string; summary: { gross: number; fees: number; net: number; count: number } }>('mypos/verify' + q({ from, to })),
  shopifyOrders: (from: string, to: string) => sdk().http.get<{ mode: string; orders: SourceRow[] }>('shopify/orders' + q({ from, to })),
  sumupTransactions: (from: string, to: string) => sdk().http.get<{ mode: string; transactions: SourceRow[] }>('sumup/transactions' + q({ from, to })),

  book: (payload: BookingPayload & { dryRun: boolean }) =>
    sdk().http.post<{ dryRun: boolean; voucherId?: string; permalink?: string }>('lexware/book', payload),
  bookings: () => sdk().http.get<{ bookings: Booking[] }>('bookings'),

  expenses: (eventId?: string) => sdk().http.get<{ categories: { id: string; label: string }[]; expenses: Expense[] }>('ledger/expenses' + q({ eventId })),
  /** The categories alone - all a staff member's quick expense may read. */
  categories: () => sdk().http.get<{ categories: { id: string; label: string }[] }>('ledger/categories'),
  /** A queued quick expense, under its own id and with its receipt: sending it again records nothing new. */
  sendQueuedExpense: (row: QueuedExpense) =>
    sdk().http.post<{ expense: Expense; duplicate: boolean }>(
      'ledger/expenses',
      { ...row.body, id: row.id, ...(row.receipt ? { invoice: { base64: toBase64(row.receipt.bytes), filename: row.receipt.name } } : {}) },
      // The shell's request takes a time limit beside the fetch options.
      { timeoutMs: row.receipt ? SEND_WITH_RECEIPT_TIMEOUT_MS : SEND_TIMEOUT_MS } as RequestInit,
    ),
  addExpense: (e: Partial<Expense>) => sdk().http.post<{ expense: Expense }>('ledger/expenses', e),
  updateExpense: (id: string, e: Partial<Expense>) => sdk().http.put<{ expense: Expense }>(`ledger/expenses/${id}`, e),
  deleteExpense: (id: string) => sdk().http.del<{ ok: true }>(`ledger/expenses/${id}`),
  addShared: (e: SharedExpenseInput) => sdk().http.post<{ expenses: Expense[] }>('ledger/expenses/shared', e),
  rates: () => sdk().http.get<{ rates: TravelRates; defaults: string[] }>('ledger/rates'),
  /** `added`: the closed events that got their per diem by the save, when the automatic per diems are on. */
  saveRates: (rates: TravelRates) => sdk().http.put<{ rates: TravelRates; added: number }>('ledger/rates', rates),
  resetRates: (homeCountry: string) => sdk().http.post<{ rates: TravelRates }>('ledger/rates/reset', { homeCountry }),
  invoice: (id: string) => sdk().http.get<{ filename: string; base64: string; mime?: string }>(`ledger/expenses/${id}/invoice`),
  attachInvoice: (id: string, base64: string, filename: string) => sdk().http.post<{ expense: Expense }>(`ledger/expenses/${id}/invoice`, { base64, filename }),
  pnl: () => sdk().http.get<{ rows: PnlRow[] }>('ledger/pnl'),
  scanInvoice: (base64: string) => sdk().http.post<InvoiceScan>('ledger/parse', { base64 }),
};
