import type { Component } from 'vue';
import type Dexie from 'dexie';
import type { AccountProfile, CardRateSource, CardSettlement, DeviceSummary, DiscountRule, DisplayCart, EventStock, PaymentCancelMessage, PaymentResultMessage, PaymentTriggerMessage, Product, SaleTax, SalesEvent, Transaction } from '@zollify/shared';

/**
 * Roles carried forward from ZollTool unchanged. A `member` with
 * `allowedEventIds` set is what the product calls a "helper": scoped to
 * specific events, with restricted catalog pricing.
 */
export type Role = 'owner' | 'admin' | 'member';

export const ROLE_RANK: Readonly<Record<Role, number>> = Object.freeze({
  member: 0,
  admin: 1,
  owner: 2,
});

export function roleAtLeast(actual: Role, required: Role): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}

// ── Identity ────────────────────────────────────────────────────────────────

export interface AccountSnapshot {
  accountId: string;
  accountName: string;
  userId: string;
  email: string;
  role: Role;
  /** null = unrestricted. A non-empty list marks a helper, scoped to these events. */
  allowedEventIds: string[] | null;
  /** Account-wide profile shared by every device: who the booth is. */
  profile: AccountProfile;
  /** Leads the store (its lead admin, or the server owner in their own account): may wipe or delete it. Absent from older servers. */
  lead?: boolean;
  /**
   * The account lives on this device only, with no sync server ("Use on this
   * phone only"). Anything that needs a server (sdk.http, realtime, online
   * receipts) fails or is hidden; say "Needs a sync account". Absent otherwise.
   */
  localOnly?: boolean;
}

// ── Shell contributions ─────────────────────────────────────────────────────

/** Lazily-loaded route component. Kept async so a module's screens stay out of its entry chunk. */
export type ComponentLoader = () => Promise<Component | { default: Component }>;

export interface RouteDef {
  /**
   * Path relative to the module's mount point. '' is the module's index.
   * The shell mounts these under `/m/<moduleId>/…`, so two modules can never
   * collide on a route and a module cannot claim a core path.
   */
  path: string;
  name: string;
  component: ComponentLoader;
  /** Hidden entirely from users below this role. Defaults to the module's minRole. */
  minRole?: Role;
  title?: string;
}

/**
 * Where a nav entry sits in the sidebar. Groups are named by the job someone is
 * doing, not by which package the screen came from - a seller looking for the
 * till should not need to know it is a module.
 */
export type NavGroup = 'selling' | 'stock' | 'events' | 'stores' | 'books' | 'suppliers' | 'account';

export interface NavItem {
  /** Route name registered via `routes.add`. */
  routeName: string;
  label: string;
  /** Sidebar group. Omitted entries land under "Add-ons". */
  group?: NavGroup;
  /** Lucide icon name, resolved by the shell so modules ship no icon payload. */
  icon?: string;
  /** Lower sorts earlier. Core items occupy 0-99; modules should use 100+. */
  order?: number;
  minRole?: Role;
}

export interface SettingsPanel {
  id: string;
  label: string;
  component: ComponentLoader;
  minRole?: Role;
  order?: number;
}

/**
 * A step a module adds to first-run setup, after the business and the first
 * store or event. The shell owns the progress list and Back / Continue; the
 * component is only the body, and every step can be skipped.
 */
export interface SetupStep {
  id: string;
  /** Names the step in the progress list. */
  title: string;
  component: ComponentLoader;
  minRole?: Role;
  order?: number;
}

// ── Cross-module events ─────────────────────────────────────────────────────

export interface SaleLine {
  productId: string;
  /** Variant id, or null for the product itself. */
  variantId?: string | null;
  sku: string | null;
  name: string;
  qty: number;
  /** Major units (12.50), matching the payment provider contracts. */
  unitPrice: number;
  /**
   * What this line actually contributed to the total, after discounts were
   * spread across the basket.
   *
   * Carried explicitly rather than recomputed from `unitPrice × qty`: with a
   * discount applied those two disagree, and a receipt whose lines do not add
   * up to its total is the first thing anyone notices.
   */
  lineTotal: number;
  taxRate: number | null;
  /** Consignment artist this line's money is shared with; absent = read from the product. */
  consignorId?: string;
  /** Percent of the line the store keeps when `consignorId` is set; absent = the artist's usual commission. */
  commissionPct?: number;
  /** What the line pays for, when a module added it to the till - see TillApi. */
  ref?: SaleLineRef;
  /** A page the receipt sends the customer to for this line - see TillLine.link. */
  link?: SaleLineLink;
}

/** A public page of this server, e.g. a commission's tracking page. */
export interface SaleLineLink {
  /** Short, for the customer: "Follow your commission". At most 60 characters. */
  label: string;
  /** Server-relative and public: `/p/<module>/...`. Anything else is dropped. */
  path: string;
}

/** Ties a sale line back to the module record it settles, e.g. a workshop booking. */
export interface SaleLineRef {
  /** Stamped by the host with the module that added the line; a module cannot claim another's. */
  moduleId: string;
  kind: string;
  id: string;
}

/** A button (or, with `tile`, a tile in the product grid) a module adds to the till, opening one of its own screens over it. */
export interface TillAction {
  id: string;
  label: string;
  icon?: string;
  /**
   * Shown in a sheet over the till. Receives a `close` emit to dismiss itself,
   * and a `focus` prop (string, or absent) when the till was opened with a link
   * naming this action - `/m/pos?action=<moduleId>:<id>&focus=<what>` - so a
   * module's own page can send the seller to the till with something picked.
   */
  component: ComponentLoader;
  order?: number;
  /** Show it as a tile beside the products instead of a button under the cart. */
  tile?: boolean;
}

/** What a module found for a code the till did not know. */
export interface TillLookup {
  productId: string;
  variantId: string | null;
  /** Shown to the seller, e.g. "Shared from Ana's catalogue - Ana has been told." */
  message?: string;
}
/** A module took the code itself - put its own line in the cart, say (a loyalty card). The till shows `message` and clears the search. */
export interface TillHandled {
  handled: true;
  message?: string;
}
/** What the sale comes to right now, as charged. */
export interface TillTotal {
  total: number;
  currency: string;
}

/** Something a module puts in the till's cart that is not a catalogue product - a workshop place, say. */
export interface TillLine {
  /** Unique per thing being paid for; adding the same key twice keeps one line. */
  key: string;
  name: string;
  /** Fixed: the seller cannot change it at the till. */
  qty: number;
  unitPrice: number;
  consignorId?: string;
  commissionPct?: number;
  ref?: { kind: string; id: string };
  /**
   * Who the line is for, for the seller's eyes only: shown beside the name in
   * the cart and never written into the sale, the receipt or the customer
   * display. A sale is kept for years and cannot be erased, so a person is
   * only ever the `ref` - see `till.describeLines`.
   */
  person?: string;
  /**
   * Printed on the receipt as a QR code with `label` under it, and linked
   * from the online receipt - where the customer follows what they paid for.
   */
  link?: SaleLineLink;
}

/**
 * What the module behind a sale line's `ref` can say about it right now. Read
 * live and never stored with the sale: once the person is erased, or the page
 * gone, there is simply nothing to say.
 */
export interface SaleLineDetail {
  /** Who it was for - a member, a participant - for the seller's screen. */
  person?: string;
  /** A page for the customer (a commission to follow), for the receipt of the moment. Must not be kept. */
  link?: SaleLineLink;
}

/** See `Sdk.beforeSignOut`: hands over what it can within `budgetMs`, then says what would be lost, or null. */
export type SignOutGuard = (budgetMs: number) => Promise<string | null>;

// ── Backups ─────────────────────────────────────────────────────────────────

/**
 * Where a module writes its part of a backup (see `Sdk.backup`). Rows are
 * plain JSON - no Blob, Uint8Array, Date or class instance; anything binary
 * goes through `file()`, which writes it as its own entry in the zip instead
 * of base64 inside the JSON. Each call is a step the backup may stop at: it
 * throws an AbortError when the backup was cancelled (a sale started, say) -
 * let it through, do not catch it.
 */
export interface BackupWriter {
  /** Adds rows to `table` (a name of the module's choosing). Call it again for the next chunk of the same table. */
  rows(table: string, rows: unknown[]): Promise<void>;
  /**
   * Adds one binary file; resolves to the path it was stored under, which is
   * what a row keeps to find it again (`BackupReader.file(path)`).
   */
  file(name: string, data: Blob | Uint8Array): Promise<string>;
  /** Gives way between two pieces of the module's own work; throws an AbortError when the backup was cancelled. */
  checkpoint(): Promise<void>;
}

/** A module's part of a backup, read back for a restore. */
export interface BackupReader {
  /** Every row the module wrote to `table`, in the order it wrote them; [] when there are none. */
  rows<T = unknown>(table: string): T[];
  /** A file the module wrote, by the path `BackupWriter.file` gave; null when it is not in the zip. */
  file(path: string): Uint8Array | null;
}

export interface BackupRestoreContext {
  /** The `version` of the module's part when the backup was made: never newer than the module's own (the shell skips those). */
  version: number;
  /**
   * The backup was made in this account. False: it is another account's, and
   * anything it holds that waits to be sent to the server (unsent expenses,
   * names for bookings) must not be restored - it would land in this
   * account's books, or nowhere. The shell lets the person restore another
   * account's backup on purpose, as core does; queues stay behind.
   */
  sameAccount: boolean;
  /** When the backup was made (ISO). */
  exportedAt: string;
}

/** What a module's restore did, in numbers and, when something was held back, a sentence for the person. */
export interface BackupRestoreResult {
  restored: number;
  /** Rows deliberately left out (another account's queue, say). */
  skipped?: number;
  note?: string;
}

/**
 * A module's part of a backup. Only what exists on this device alone, and
 * only what the person would want back on a new phone:
 *   - never a secret: a token, a password, an API key (those live in the
 *     secure store or must be entered again);
 *   - never a copy of the server's data the module fetches again by itself
 *     (an offline list of workshops or loyalty cards), unless the device's
 *     copy is the only one;
 *   - never device-only state that means nothing elsewhere (a paired
 *     camera or Bluetooth printer, a folder permission).
 * The shell includes nothing of a module's database or config on its own.
 */
export interface ModuleBackup {
  /**
   * The shape of this part. Raise it when `restore` would need to read rows
   * differently; an older module that meets a newer part is not asked to
   * restore it (the person is told to update), and a newer one gets the old
   * version in `BackupRestoreContext.version` to read old rows by.
   */
  version: number;
  export(out: BackupWriter): Promise<void>;
  /**
   * Writes a part back. Merge, never wipe: the restore is usually recovering
   * a device, and what happened here since the backup must survive it.
   */
  restore(input: BackupReader, ctx: BackupRestoreContext): Promise<BackupRestoreResult>;
}

/** See `Sdk.backup`. */
export interface ModuleBackupHook {
  /** What the part holds, in a few words, for the restore preview: "quick expenses waiting to be sent". */
  label: string;
  /**
   * Keys of this module's `sdk.config` to carry, by name: the shell copies
   * them out and, on a restore, sets those of them not set on the device
   * yet (config rows carry no time, so a value already here counts as the
   * newer). A key not listed never goes, and a file cannot set one - so
   * list settings only, never a key, a token or a copy of server data.
   */
  config?: readonly string[];
  /** Loads the rest of the part (rows, files), as a dynamic import, so none of it is in the module's start-up code. */
  load?(): Promise<ModuleBackup>;
}

/** A line a module put in the cart, as it stands now. */
export interface TillLineInfo {
  key: string;
  name: string;
  qty: number;
  unitPrice: number;
}

/** The till's side of reading and changing the lines modules added. */
export interface TillLineAccess {
  find(key: string): (TillLineInfo & { ref?: SaleLineRef }) | null;
  /** Swaps name, quantity and price of the line with `line.key`, in place. False when there is none. */
  replace(line: Omit<TillLine, 'ref'>): boolean;
}

/**
 * Emitted by POS after a completed checkout. This is the contract that lets Tax
 * book revenue without importing POS - the reason it lives in the SDK and not
 * in either module.
 */
export interface SaleEvent {
  saleId: string;
  eventId: string | null;
  at: number;
  /** What the customer was charged in. */
  currency: string;
  total: number;
  /**
   * The event's own currency and the equivalent figure in it, when the sale was
   * charged in a converted local currency.
   *
   * Both are recorded because they answer different questions: `total` is what
   * the terminal took, `baseTotal` is what the books count. Deriving one from
   * the other later would use whatever rate is current then, not the rate that
   * was actually applied.
   */
  baseCurrency?: string;
  baseTotal?: number;
  exchangeRate?: number;
  /** The day's market rate (base -> currency) the till had, so the sale's base value is what it was worth that day. */
  marketRate?: { rate: number; at: number };
  lines: SaleLine[];
  /** Secret for the customer's online receipt; see @zollify/shared receipt-link. */
  receiptToken?: string;
  /**
   * The sale as the till showed it, for receipts: each line's list amount
   * (paired with `lines` by index) and each named discount, in `currency`.
   * The line totals above already include the discounts.
   */
  asCharged?: {
    listTotals: number[];
    /** Each line's share of the discounts, paired with `lines` - see @zollify/shared AsCharged. */
    lineDiscounts?: number[];
    discounts: { name: string; amount: number; ruleId?: string; lines?: number[] }[];
  };
  /** VAT as applied: rates per line (paired with `lines`) or the exemption. */
  tax?: SaleTax;
  payment: {
    provider: string;
    approved: boolean;
    /**
     * How the money actually moved. A terminal provider is always card; a
     * manual sale says which, because an external terminal the app never
     * talks to is still a card sale and must not land in the cash count.
     * `free`: given away - the sale came to nothing and nothing was paid.
     */
    method?: 'cash' | 'card' | 'split' | 'free' | (string & {});
    /** How the total was made up when more than one way paid (a split). */
    legs?: { kind: 'cash' | 'card'; amount: number; provider?: string; settled?: CardSettlement; rateSource?: CardRateSource }[];
    txRef?: string;
    cardBrand?: string;
    /** The card was charged in another currency than `currency` - see PaymentLeg.settled. */
    settled?: CardSettlement;
    /** Which rate the card was charged at, when cards are charged in the base currency ('market' or 'none'). */
    rateSource?: CardRateSource;
    /** Cash handed over, when the seller counted it; change follows from it. */
    cashReceived?: number;
  };
}

export interface CoreEvents {
  sale: SaleEvent;
  'catalog:changed': { productIds: string[] };
  'event:activated': { eventId: string | null };
  'sync:completed': { at: number; pulled: number; pushed: number };
  /**
   * Lines of sales this device holds were taken out for a person a module
   * erased (a loyalty member, say - the server's redaction, on any device).
   * The refs those lines had, so a module can drop what it keeps about that
   * person on this device too.
   */
  'sale:lines-redacted': { refs: SaleLineRef[] };
  /**
   * Someone opened a notification under the bell. Announced after the shell
   * has navigated to its link, so a module whose screen was already open can
   * show what the notification was about.
   */
  'notification:opened': { moduleId: string | null; link: string | null };
  /**
   * Something to print on a label - a staff badge, say - handed to whichever
   * module prints labels. The shell opens that module's screen right after.
   */
  'label:print': LabelPrintJob;
}

/** A label to print: a title, a smaller line under it, a barcode and the text under the bars. */
export interface LabelPrintJob {
  title: string;
  subtitle?: string;
  caption?: string;
  /** Encoded as Code 128. */
  barcode: string;
}

export type EventName = keyof CoreEvents | (string & {});
export type EventPayload<K extends EventName> = K extends keyof CoreEvents ? CoreEvents[K] : unknown;
export type Unsubscribe = () => void;

export interface EventBus {
  on<K extends EventName>(name: K, handler: (payload: EventPayload<K>) => void): Unsubscribe;
  once<K extends EventName>(name: K, handler: (payload: EventPayload<K>) => void): Unsubscribe;
  emit<K extends EventName>(name: K, payload: EventPayload<K>): void;
}

// ── Server access ───────────────────────────────────────────────────────────

export interface HttpError extends Error {
  status: number;
  body: unknown;
}

/**
 * Calls are namespaced to the module's own server half - a request from module
 * `tax` reaches `/api/m/tax/…` and cannot address another module's routes.
 * Auth headers and tenant scoping are applied by the host.
 */
export interface HttpClient {
  get<T = unknown>(path: string, init?: RequestInit): Promise<T>;
  post<T = unknown>(path: string, body?: unknown, init?: RequestInit): Promise<T>;
  put<T = unknown>(path: string, body?: unknown, init?: RequestInit): Promise<T>;
  del<T = unknown>(path: string, init?: RequestInit): Promise<T>;
}

// ── Storage ─────────────────────────────────────────────────────────────────

/** Dexie store definitions, exactly as `db.version(n).stores({ … })` takes them. */
export type StoreSchema = Record<string, string | null>;

// ── Core data ───────────────────────────────────────────────────────────────

/**
 * Read access to the shared catalogue. Modules never open core's database
 * themselves - going through here keeps core the only writer, so every change
 * records a sync op and no module can quietly diverge from what syncs.
 */
export interface CatalogApi {
  /** Every product, title-sorted. Soft-deleted rows are already excluded. */
  list(): Product[];
  forSale(): Product[];
  get(id: string): Product | undefined;

  /**
   * Writes go through core rather than into a module's own tables, so the sync
   * outbox records them and every device converges. A module that stored
   * products itself would be invisible to sync.
   */
  upsert(product: Product): Promise<void>;
  remove(id: string): Promise<void>;
}

export interface SalesEventApi {
  /**
   * Events this user may see. For a helper that is only their allowed events -
   * the server applies the same filter on sync, so this is what they can act
   * on rather than the boundary itself.
   */
  list(): SalesEvent[];
  get(id: string): SalesEvent | undefined;
  /** The event the till is currently working. Device-local, not synced. */
  active(): SalesEvent | null;
  setActive(id: string | null): Promise<void>;
  stock(eventId: string): Promise<EventStock[]>;

  upsert(event: SalesEvent): Promise<void>;
  remove(id: string): Promise<void>;
  setStock(entry: EventStock): Promise<void>;
  /**
   * Sell 🔒: another open event took over this one's leftovers, so the till
   * must not sell here. Null when it may sell. `forced` = an owner or admin
   * forced it open and the account allows that; `canForce` = this user may.
   */
  sellLock(eventId: string): { by: { id: string; name: string }[]; forced: boolean; canForce: boolean } | null;
  /** Force a locked event open for sales (`on`), or lock it again. */
  forceSell(eventId: string, on: boolean): Promise<void>;
}

/** What one event can still sell of an item. */
export interface ItemAvailability {
  productId: string;
  variantId: string;
  label: string;
  /** The last count as entered - not less the sales since it. What is here now is `inventory.inStock()`. */
  onHand: number;
  /** This event's claim, or null when it sells from the shared pool. */
  claimed: number | null;
  soldHere: number;
  reservedElsewhere: number;
  available: number;
  source: 'claim' | 'pool';
}

/**
 * The booth's single inventory, with per-event claims on top.
 *
 * A claim reserves stock for one event; an event with no claim sells from
 * whatever is unclaimed. Availability is derived from recorded sales, never
 * decremented, so a revert needs no compensating write.
 */
export interface InventoryApi {
  /** Everything this event can still sell. */
  availability(eventId: string): ItemAvailability[];
  /** What this event can still sell of one item. */
  availableFor(eventId: string, productId: string, variantId?: string | null): number;
  /** The last count as entered, before any sale since. For "how many are here" use `inStock`. */
  onHand(productId: string, variantId?: string | null): number;
  /** What is physically left: the last count minus every sale since. Claimed stock is still counted - it exists, it is only promised. */
  remaining(productId: string, variantId?: string | null): number;
  /** Here now, as the Stock page shows it: `remaining`, or 0 for an item never counted (whose `remaining` would be minus its sales). */
  inStock(productId: string, variantId?: string | null): number;
  /** Whether anyone has counted this item yet; until then its stock is unknown. */
  counted(productId: string, variantId?: string | null): boolean;
  setOnHand(productId: string, variantId: string | null, qty: number): Promise<void>;
  /** Reserve stock for an event. */
  claim(eventId: string, productId: string, variantId: string | null, qty: number): Promise<void>;
  /** Drop a claim so the event falls back to the shared pool. */
  clearClaim(eventId: string, productId: string, variantId: string | null): Promise<void>;
}

/**
 * Discount rules, stored by core because they reference products and must
 * survive POS being switched off. Modules compute with them; core owns them.
 */
export interface DiscountApi {
  list(): DiscountRule[];
  /** Only rules that should be applied at checkout. */
  active(): DiscountRule[];
  get(id: string): DiscountRule | undefined;
  upsert(rule: DiscountRule): Promise<void>;
  remove(id: string): Promise<void>;
}

/**
 * Recorded sales. Read-only from a module's side: sales are written by core
 * when a `sale` event is announced, so there is exactly one path by which a
 * transaction comes into existence.
 */
export interface TransactionApi {
  /** Most recent first, bounded to what core has loaded. */
  recent(): Transaction[];
  get(id: string): Transaction | undefined;
  /** Marks a sale reverted. The record stays; stock is derived, so nothing else moves. */
  revert(id: string): Promise<void>;
  /**
   * Restores past sales from a backup, ids kept. Rows already present are
   * skipped, so an import can be re-run safely. Returns how many were new.
   */
  restore(rows: Transaction[]): Promise<number>;
  /** Per-currency totals, for an event or across all of them. */
  totals(eventId?: string | null): {
    currency: string;
    sales: number;
    gross: number;
    reverted: number;
  }[];
}

/**
 * Product images. Blobs stay on the device that added them; only thumbnails
 * sync, so a catalogue of photos never competes with sale ops for a
 * convention's connection.
 */
export interface ImageApi {
  /** Object URL for an image, or null when it isn't on this device. */
  url(imageId: string | undefined, kind?: 'thumb' | 'full'): Promise<string | null>;
  /**
   * Stores an image under a known id, for restores where products already
   * reference it. Both renditions are stored as given; nothing is re-encoded.
   */
  put(image: { id: string; productId: string; full: Blob; thumb: Blob; updatedAt: number }): Promise<void>;
}

/**
 * Small key/value settings, synced account-wide (same 'setting.upsert'
 * mechanism core uses for the default active event) - last-write-wins on a
 * server timestamp. Shared across modules like the rest of DataApi, so pick
 * a key namespaced to your module (e.g. 'my-module.template') to avoid
 * colliding with another one. Not for anything large or high-frequency;
 * this is for the odd shared list or flag a module wants every device to
 * agree on.
 *
 * Only admins' writes reach other devices, except under `team.` (e.g.
 * 'team.my-module.row'): those staff may write too, so keep there what
 * colleagues change day to day, and configuration outside it.
 */
export interface SyncedSettingsApi {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  /** Every setting whose key starts with `prefix`, keyed by full key - for one key per row, read back in one go. */
  list<T = unknown>(prefix: string): Promise<Record<string, T>>;
}

export interface DataApi {
  products: CatalogApi;
  inventory: InventoryApi;
  images: ImageApi;
  events: SalesEventApi;
  discounts: DiscountApi;
  transactions: TransactionApi;
  settings: SyncedSettingsApi;
}

export interface Logger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export interface ToastOptions {
  kind?: 'info' | 'success' | 'warning' | 'error';
  timeoutMs?: number;
  /** Optional single action button, e.g. "Reload now" - the toast stays until dismissed or clicked. */
  action?: { label: string; onClick(): void };
}

export interface ShellUi {
  toast(message: string, options?: ToastOptions): void;
  /** Yes or no. `labels` names the two buttons (defaults: Confirm / Cancel). */
  confirm(message: string, title?: string, labels?: { confirm?: string; cancel?: string }): Promise<boolean>;
  /** Hands the user a file: a download on the web, the save dialog in the Android app. */
  saveFile(filename: string, content: string | Blob, mimeType: string): Promise<void>;
  /** Hands a file to another app: the share sheet in the Android app or a phone browser. False where there is none - save it instead. */
  shareFile(filename: string, content: Blob, mimeType: string): Promise<boolean>;
  /** Opens a document to read or print: a new tab on the web, the device viewer in the app. False if a pop-up was blocked. */
  openDocument(filename: string, content: string, mimeType?: string): Promise<boolean>;
}

// ── The home calendar ───────────────────────────────────────────────────────

/** Something dated a module puts on the home screen's calendar, beside the sales events. */
export interface CalendarEntry {
  id: string;
  /** Local calendar day, YYYY-MM-DD. */
  date: string;
  /** HH:mm, when it has one. */
  time?: string;
  title: string;
  /** `attention` draws it as needing an answer (a setup to confirm). */
  tone?: 'normal' | 'attention' | 'muted';
  /** Icon name (as for nav items), drawn before the title. */
  icon?: string;
  /** In-app path to open when it is clicked, e.g. "/m/consignment/planner". */
  link?: string;
}
/** A card a module puts on the home screen, below the shell's own. */
export interface HomeCard {
  id: string;
  component: ComponentLoader;
  /** Lower comes first. */
  order?: number;
  /** Hidden from users below this role. Defaults to the module's minRole. */
  minRole?: Role;
}
/** Asked for the days on screen, `from` to `to` inclusive (YYYY-MM-DD). Throwing just leaves the source out. */
export type CalendarSource = (range: { from: string; to: string }) => Promise<CalendarEntry[]>;

// ── The catalogue ───────────────────────────────────────────────────────────

/** Someone whose items the catalogue holds on their behalf - a consignment artist - as `Product.consignorId` names them. */
export interface CatalogConsignor {
  id: string;
  name: string;
}
/**
 * Who a product can be tagged as belonging to. Read synchronously each time
 * core's product editor opens, so return the module's current list (a Vue
 * ref read inside keeps the editor in step with it); an empty list hides
 * the picker. Core only writes `consignorId` and `consignorName` on the
 * product - the module owns everything else about the artist.
 */
export type ConsignorSource = () => CatalogConsignor[];

// ── The SDK surface ─────────────────────────────────────────────────────────

/**
 * Everything a module is allowed to touch. A module imports `@zollify/sdk` and
 * nothing else from the platform - that boundary is what makes a published SDK
 * possible later without a rewrite, so it is enforced in review, not by
 * convention.
 */
export interface Sdk {
  readonly moduleId: string;
  readonly sdkVersion: string;

  routes: { add(route: RouteDef): void; addAll(routes: RouteDef[]): void };
  nav: { add(item: NavItem): void };
  settings: { panel(panel: SettingsPanel): void };
  /** Adds a step to first-run setup (taking card payments, say). */
  setup: { step(step: SetupStep): void };
  /** Adds dated entries (setups, deliveries…) to the home screen's calendar. */
  calendar: { source(source: CalendarSource): void };
  /** Adds a card to the home screen (low stock at the stores you consign with, say). */
  home: { card(card: HomeCard): void };
  /**
   * Names the people core's Products page may tag a product as consigned by
   * (see ConsignorSource). Absent on older shells, so call it guarded.
   */
  catalog?: { consignors(source: ConsignorSource): void };

  events: EventBus;
  http: HttpClient;
  ui: ShellUi;
  log: Logger;

  /**
   * Opens this module's own Dexie database, namespaced
   * `zollify_<accountId>_<moduleId>`. Each module versions its schema
   * independently, so installing or removing one never migrates another's data,
   * and uninstalling is a clean database delete.
   */
  db(schema: StoreSchema, version?: number): Dexie;

  /** Read access to core's shared domain - the catalogue and sales events. */
  data: DataApi;

  /** Current account and user. Returns a snapshot; use `onAccountChange` to react. */
  account(): AccountSnapshot | null;
  onAccountChange(handler: (account: AccountSnapshot | null) => void): Unsubscribe;
  /**
   * Called when someone signs this device out, before its data goes: hand
   * the server what only this device still holds, within `budgetMs`, and
   * resolve to what would be lost if that failed - in plain words, for the
   * person signing out - or null when nothing would be. They may then wait
   * instead. Not called when a removed device is wiped. One per module.
   * Absent on older shells, so call it guarded.
   */
  beforeSignOut?(guard: SignOutGuard): Unsubscribe;

  /**
   * Adds this module's own data to every backup ("Export a backup" and the
   * automatic ones) and restores it from them - see ModuleBackup for what
   * belongs in one. A module that declares nothing is left out. One per
   * module. Absent on older shells, so call it guarded.
   */
  backup?(hook: ModuleBackupHook): Unsubscribe;

  /**
   * A shared till: several people unlock this device with their own PIN.
   * `available()` is true when this device has it switched on; `lock()` hands
   * the till back to the lock screen, where the next person says who they are;
   * `badge(code)` hands the till to the owner of a scanned staff badge (see
   * `isStaffBadge` in @zollify/shared) and throws when the badge is refused.
   */
  lock: { available(): boolean; lock(): Promise<void>; badge(code: string): Promise<void> };

  /**
   * Customer display: publish what this register's cart looks like right now.
   * `afterSale` is what this device's owner chose to show once a sale is paid
   * (device-local, set under Settings → This device); `receiptUrl` turns a
   * sale's receipt token into the link its QR code carries; `publicUrl`
   * does the same for any public page of the server (`/p/...`).
   */
  display: {
    publish(cart: DisplayCart): void;
    afterSale(): Promise<{ thankYou: boolean; receiptQr: boolean }>;
    receiptUrl(token: string): string;
    publicUrl(path: string): string;
  };

  /**
   * Point-to-point messages between this account's devices over the live
   * channel - a register asking a satellite terminal to take a card, and the
   * terminal's answer. `connected` says whether the channel is up right now.
   */
  realtime: {
    connected(): boolean;
    deviceId(): Promise<string>;
    /** Every device that has signed in to this account - the possible targets. */
    devices(): Promise<DeviceSummary[]>;
    sendPayment(msg: PaymentTriggerMessage | PaymentResultMessage | PaymentCancelMessage): boolean;
    onPayment(handler: (msg: PaymentTriggerMessage | PaymentResultMessage | PaymentCancelMessage) => void): Unsubscribe;
  };

  /**
   * The till. A module contributes buttons to it and puts its own lines in
   * the cart; the till (POS) registers itself as the receiver while open.
   * The sale those lines end up in is recorded like any other, with each
   * line's `ref` kept, so the module can tell later what was paid.
   */
  till: {
    action(action: TillAction): void;
    /** Actions every module contributed, in order - read by the till. */
    actions(): (TillAction & { moduleId: string })[];
    /** False when no till is open to take it (or it refused, e.g. no active event). */
    addLine(line: TillLine): boolean;
    /** The line this module already has in the cart under `key` (never another module's), or null. */
    findLine(key: string): TillLineInfo | null;
    /** Changes the amount of a line this module added, keeping its place in the cart. False when it has no such line or no till is open. */
    replaceLine(line: Omit<TillLine, 'ref'>): boolean;
    /** The till's side: read and change the lines modules added. Only one till listens at a time. */
    onLineAccess(access: TillLineAccess): Unsubscribe;
    /** The till's side: receive lines modules add. Only one till listens at a time. */
    onAddLine(handler: (line: Omit<TillLine, 'ref'> & { ref?: SaleLineRef }) => boolean): Unsubscribe;
    /**
     * A module that can resolve a code the catalogue does not know - an
     * artist's label scanned at a store, say. Return the catalogue product it
     * has made available, or null.
     */
    onLookup(handler: (code: string) => Promise<TillLookup | TillHandled | null>): Unsubscribe;
    /** The till's side: ask the modules about an unknown code. First answer wins. */
    lookup(code: string): Promise<TillLookup | TillHandled | null>;
    /**
     * A module that put lines with a `ref` on sales: say what each of its refs
     * stands for now, keyed by `ref.id`. Called with this module's refs only.
     * Leave out what is unknown or erased. Absent on older shells, so call it guarded.
     */
    describeLines?(handler: (refs: { kind: string; id: string }[]) => Promise<Record<string, SaleLineDetail>>): Unsubscribe;
    /** The readers' side (History, a receipt): what the modules say about these lines, by index; null where nothing. Absent on older shells. */
    lineDetails?(items: { ref?: SaleLineRef }[]): Promise<(SaleLineDetail | null)[]>;
    /** What the sale comes to right now, as charged; null when no till is open. Absent on older shells, so call it guarded. */
    total?(): TillTotal | null;
    /** The till's side: say what the sale comes to. Only one till listens at a time. */
    onTotal?(handler: () => TillTotal): Unsubscribe;
  };

  /**
   * Test mode: this device sells into the account's test event, and what it
   * does there - sales, receipts, commissions - is logged as a test, never as
   * takings. `state` is reactive, so a computed or template that reads
   * `state.on` follows it. A module that keeps records of its own (a
   * commission, say) marks those made while `on()` as tests too. Absent on
   * older shells, so call it guarded.
   */
  testMode?: {
    readonly state: { readonly on: boolean };
    on(): boolean;
    start(): Promise<void>;
    /** Ends the run: its sales stop taking stock and changed counts and claims are put back. */
    stop(): Promise<{ restored: number }>;
    /** Removes every test sale on every device. */
    clear(): Promise<void>;
    /** The test event, once made. */
    event(): SalesEvent | null;
    /** Test sales, most recent first. */
    sales(): Transaction[];
  };

  /** Uploads this device's diagnostic log (console errors, breadcrumbs) to the server for support. */
  diagnostics: { sendLog(reason?: string): Promise<void> };

  /**
   * Today's market exchange rate: 1 `from` = rate `to`. Falls back to the
   * last rate this device fetched when offline (`at` says when that was);
   * null when no rate was ever fetched. Never an event's own pricing rate.
   */
  fx: {
    latest(from: string, to: string): Promise<{ rate: number; at: number } | null>;
    /** Market rates for past days (ISO dates): 1 `from` = rate `to`. A day without a rate is left out. Absent on older shells. */
    on?(from: string, to: string, dates: string[]): Promise<Record<string, number>>;
  };

  /** Per-module, per-account key/value config. Small values only; synced settings live in core. */
  config: {
    get<T = unknown>(key: string): Promise<T | undefined>;
    set(key: string, value: unknown): Promise<void>;
    remove(key: string): Promise<void>;
  };
}

// ── Module definition ───────────────────────────────────────────────────────

export interface ModuleDefinition {
  /** Stable, lowercase, URL-safe. Also the mount path and DB namespace. */
  id: string;
  /** The module's own semver. */
  version: string;
  /** Host SDK range this module was built against, e.g. '^0.1.0'. */
  sdk: string;
  title: string;
  description?: string;
  /** Module ids that must also be loaded. The loader refuses to mount otherwise. */
  requires?: string[];
  /** Minimum role that may load the module at all. Defaults to 'member'. */
  minRole?: Role;
  setup(sdk: Sdk): void | Promise<void>;
  /** Called before unload. Release timers, sockets and subscriptions here. */
  teardown?(): void | Promise<void>;
}
