import type Dexie from 'dexie';
import { isReceiptLineLink, type DeviceSummary } from '@zollify/shared';
import {
  SDK_VERSION,
  type AccountSnapshot,
  type HttpClient,
  type Logger,
  type NavItem,
  type RouteDef,
  type SaleLineRef,
  type Sdk,
  type SettingsPanel,
  type SetupStep,
  type ShellUi,
  type StoreSchema,
  type TillLine,
  type TillLineAccess,
  type TillHandled,
  type TillLookup,
  type Unsubscribe,
} from '@zollify/sdk';
import type { ContributionRegistry } from './contributions';
import type { PlatformEventBus } from './events';
import { closeModuleDb, openModuleDb } from './module-db';
import { authFetch, getAccount, getApiBase, onAccountChange } from './session';
import { canLockTill, lockTill, switchByBadge } from './till-lock';
import { askLookups } from './till-lookup';
import { onSyncCompleted } from './core/sync';
import { onLinesRedacted } from './core/redactions';
import {
  allProducts,
  deleteProduct,
  forSaleProducts,
  getProduct,
  upsertProduct,
} from './core/catalog';
import { getTransaction, importTransactions, recentTransactions, revertTransaction, testTransactions, totalsFor } from './core/transactions';
import { clearTestData, startTestMode, stopTestMode, testState } from './core/test-mode';
import { imageUrl, importProductImage } from './core/images';
import { onPaymentMessage, realtimeConnected, sendDisplayCart, sendPaymentMessage } from './core/realtime';
import { noteTillCart } from './auto-backup/activity';
import { deviceId } from './core/device';
import { forgetLineDetails, lineDetails, registerLineDescriber } from './core/line-details';
import { registerSignOutGuard } from './core/sign-out-guards';
import { registerBackupPart } from './core/backup-parts';
import { fetchHistoricalRates, fetchLatestRate } from './core/exchange-rate';
import { loadAfterSalePrefs, publicUrlFor, receiptUrlFor } from './core/after-sale';
import { logDiagnostic, sendDiagnosticLog } from './core/diagnostics';
import { canForceSell, forceSell, sellLockFor } from './core/sell-lock';
import {
  availabilityFor,
  clearClaim,
  onHandFor,
  remainingFor,
  inStockFor,
  countedAt,
  setClaim,
  setOnHand,
} from './core/inventory';
import {
  activeDiscounts,
  allDiscounts,
  deleteDiscount,
  getDiscount,
  upsertDiscount,
} from './core/discounts';
import {
  activeEvent,
  deleteSalesEvent,
  getSalesEvent,
  setActiveEvent,
  setStock,
  stockForEvent,
  upsertSalesEvent,
  visibleEvents,
  testEvent,
} from './core/sales-events';
import { getSyncedSetting, listSyncedSettings, setSyncedSetting } from './core/synced-settings';

export interface HostServices {
  contributions: ContributionRegistry;
  events: PlatformEventBus;
  ui: ShellUi;
}

/**
 * A module's live handle on the platform, plus everything needed to take it
 * back. Every subscription a module makes is recorded here so unloading is
 * complete - an orphaned event handler in a "disabled" module is a bug that
 * would be almost impossible to find later.
 */
export interface ModuleHost {
  sdk: Sdk;
  dispose(): Promise<void>;
}

function makeLogger(moduleId: string): Logger {
  const tag = `[zollify:${moduleId}]`;
  return {
    debug: (...a) => console.debug(tag, ...a),
    info: (...a) => {
      logDiagnostic([tag, ...a].map(String).join(' '));
      console.info(tag, ...a);
    },
    warn: (...a) => console.warn(tag, ...a),
    error: (...a) => console.error(tag, ...a),
  };
}

/** Stands in for the page's origin when the API base is a bare path; only the resolved path is compared. */
const RESOLVE_ORIGIN = 'http://zollify.invalid';
/** A `.` or `..` segment with a dot written as `%2e`: nothing honest writes one, and parsers treat it as the real thing. */
const ENCODED_DOT_SEGMENT = /^(\.|%2e){1,2}$/i;
const isEncodedDotSegment = (segment: string): boolean => segment.includes('%') && ENCODED_DOT_SEGMENT.test(segment);

/**
 * The path a module's request goes to, under `/m/<moduleId>/` and nowhere
 * else. A module's requests carry the user's token, so a path that climbs out
 * of its namespace could reach any route the user can - the account wipe
 * included.
 *
 * Filtering `..` out of the text is not enough: the URL parser also folds
 * `%2e%2e`, backslashes and stray tabs into dot segments. So the URL is built
 * and resolved exactly as fetch will resolve it, and refused unless it still
 * lies under the module's root; the resolved form is what gets sent.
 */
export function moduleRequestPath(moduleId: string, path: string): string {
  const refuse = (): never => {
    throw new Error(`Module "${moduleId}" may only call its own server routes, not "${path}".`);
  };
  const route = path.split(/[?#]/, 1)[0]!;
  // Refused outright, wherever they would lead: a backslash is a slash to the URL parser.
  if (route.includes('\\') || route.split('/').some(isEncodedDotSegment)) refuse();

  const apiRoot = new URL(`${getApiBase()}/`, RESOLVE_ORIGIN);
  const moduleRoot = `${apiRoot.pathname}m/${moduleId}`;
  const resolved = new URL(`${getApiBase()}/m/${moduleId}/${path.replace(/^\/+/, '')}`, RESOLVE_ORIGIN);
  const inside = resolved.origin === apiRoot.origin && resolved.pathname.startsWith(`${moduleRoot}/`);
  if (!inside) refuse();

  // Relative to the API base again, which authFetch puts back in front. Empty
  // segments and a trailing slash go, as they always have here.
  const tidy = resolved.pathname.slice(apiRoot.pathname.length - 1).replace(/\/{2,}/g, '/').replace(/\/$/, '');
  return `${tidy}${resolved.search}`;
}

function makeHttp(moduleId: string): HttpClient {
  const url = (path: string): string => moduleRequestPath(moduleId, path);

  const body = (value: unknown): string | undefined =>
    value === undefined ? undefined : JSON.stringify(value);

  return {
    get: <T>(path: string, init?: RequestInit) =>
      authFetch(url(path), { ...init, method: 'GET' }) as Promise<T>,
    post: <T>(path: string, data?: unknown, init?: RequestInit) =>
      authFetch(url(path), { ...init, method: 'POST', body: body(data) }) as Promise<T>,
    put: <T>(path: string, data?: unknown, init?: RequestInit) =>
      authFetch(url(path), { ...init, method: 'PUT', body: body(data) }) as Promise<T>,
    del: <T>(path: string, init?: RequestInit) =>
      authFetch(url(path), { ...init, method: 'DELETE' }) as Promise<T>,
  };
}

/**
 * Read-only view of core's domain, handed to every module.
 *
 * Arrays are copied on the way out: a module holding a live reference to core's
 * reactive state could mutate the catalogue without going through core, and the
 * sync outbox would never hear about it.
 */
const coreData: import('@zollify/sdk').DataApi = {
  products: {
    list: () => [...allProducts.value],
    forSale: () => [...forSaleProducts.value],
    get: (id) => getProduct(id),
    upsert: (product) => upsertProduct(product),
    remove: (id) => deleteProduct(id),
  },
  events: {
    list: () => [...visibleEvents.value],
    get: (id) => getSalesEvent(id),
    active: () => activeEvent.value,
    setActive: (id) => setActiveEvent(id),
    stock: (eventId) => stockForEvent(eventId),
    upsert: (event) => upsertSalesEvent(event),
    remove: (id) => deleteSalesEvent(id),
    setStock: (entry) => setStock(entry),
    sellLock: (eventId) => {
      const lock = sellLockFor(eventId);
      return lock ? { by: lock.by.map((e) => ({ id: e.id, name: e.name })), forced: lock.forced, canForce: canForceSell() } : null;
    },
    forceSell: (eventId, on) => forceSell(eventId, on),
  },
  inventory: {
    availability: (eventId) => availabilityFor(eventId),
    availableFor: (eventId, productId, variantId) =>
      availabilityFor(eventId).find(
        (r) => r.productId === productId && r.variantId === (variantId ?? ''),
      )?.available ?? 0,
    onHand: (productId, variantId) => onHandFor(productId, variantId ?? ''),
    remaining: (productId, variantId) => remainingFor(productId, variantId ?? ''),
    inStock: (productId, variantId) => inStockFor(productId, variantId ?? ''),
    counted: (productId, variantId) => countedAt(productId, variantId ?? '') > 0,
    setOnHand: (productId, variantId, qty) => setOnHand(productId, variantId, qty),
    claim: (eventId, productId, variantId, qty) => setClaim(eventId, productId, variantId, qty),
    clearClaim: (eventId, productId, variantId) => clearClaim(eventId, productId, variantId),
  },
  images: {
    url: (imageId, kind) => imageUrl(imageId, kind ?? 'thumb'),
    put: (image) => importProductImage(image),
  },
  transactions: {
    recent: () => [...recentTransactions.value],
    get: (id) => getTransaction(id),
    revert: (id) => revertTransaction(id),
    restore: (rows) => importTransactions(rows),
    totals: (eventId) => totalsFor(eventId),
  },
  discounts: {
    list: () => [...allDiscounts.value],
    active: () => [...activeDiscounts.value],
    get: (id) => getDiscount(id),
    upsert: (rule) => upsertDiscount(rule),
    remove: (id) => deleteDiscount(id),
  },
  settings: {
    get: (key) => getSyncedSetting(key),
    set: (key, value) => setSyncedSetting(key, value),
    list: (prefix) => listSyncedSettings(prefix),
  },
};

const CONFIG_STORE = 'config';
const CONFIG_SCHEMA: StoreSchema = { [CONFIG_STORE]: 'key' };

/** The open till, when there is one - the module that sells registers here. */
let tillReceiver: ((line: Omit<TillLine, 'ref'> & { ref?: SaleLineRef }) => boolean) | null = null;
/** The open till's running total, for a module pricing a reward or a settlement. */
let tillTotal: (() => { total: number; currency: string }) | null = null;
/** Modules that can resolve a code the catalogue does not know. */
let tillLines: TillLineAccess | null = null;
// What modules said about customers on sale lines never outlives the sign-in it was asked under.
onAccountChange(() => forgetLineDetails());
const tillLookups = new Set<(code: string) => Promise<TillLookup | TillHandled | null>>();

/**
 * Every finished sync is announced to the modules as `sync:completed` - how
 * one that stopped asking a server that did not answer learns it is back -
 * and every sale line taken out for an erased person as `sale:lines-redacted`.
 * Wired once, to the one bus all module hosts share.
 */
let syncsAnnounced = false;
function announceSyncs(events: PlatformEventBus): void {
  if (syncsAnnounced) return;
  syncsAnnounced = true;
  onSyncCompleted((done) => events.emit('sync:completed', done));
  onLinesRedacted((refs) => events.emit('sale:lines-redacted', { refs }));
}

export function createModuleHost(moduleId: string, services: HostServices): ModuleHost {
  announceSyncs(services.events);
  const subscriptions: Unsubscribe[] = [];
  let ownDb: Dexie | null = null;
  let configDb: Dexie | null = null;
  let disposed = false;

  const requireAccount = (): AccountSnapshot => {
    const account = getAccount();
    if (!account) {
      throw new Error(`Module "${moduleId}" used per-account storage while signed out.`);
    }
    return account;
  };

  const configTable = (): Dexie => {
    const account = requireAccount();
    configDb ??= openModuleDb(account.accountId, `${moduleId}-config`, CONFIG_SCHEMA);
    return configDb;
  };

  const guard = (): void => {
    if (disposed) throw new Error(`Module "${moduleId}" used its SDK after being unloaded.`);
  };

  const sdk: Sdk = {
    moduleId,
    sdkVersion: SDK_VERSION,

    routes: {
      add(route: RouteDef) {
        guard();
        services.contributions.addRoute(moduleId, route);
      },
      addAll(routes: RouteDef[]) {
        guard();
        for (const route of routes) services.contributions.addRoute(moduleId, route);
      },
    },

    nav: {
      add(item: NavItem) {
        guard();
        services.contributions.addNav(moduleId, item);
      },
    },

    settings: {
      panel(panel: SettingsPanel) {
        guard();
        services.contributions.addSettingsPanel(moduleId, panel);
      },
    },

    setup: {
      step(step: SetupStep) {
        guard();
        services.contributions.addSetupStep(moduleId, step);
      },
    },

    calendar: {
      source(source) {
        guard();
        services.contributions.addCalendarSource(moduleId, source);
      },
    },

    home: {
      card(card) {
        guard();
        services.contributions.addHomeCard(moduleId, card);
      },
    },

    catalog: {
      consignors(source) {
        guard();
        services.contributions.addConsignorSource(moduleId, source);
      },
    },

    events: {
      on(name, handler) {
        guard();
        const off = services.events.on(name, handler);
        subscriptions.push(off);
        return off;
      },
      once(name, handler) {
        guard();
        const off = services.events.once(name, handler);
        subscriptions.push(off);
        return off;
      },
      emit(name, payload) {
        guard();
        services.events.emit(name, payload);
      },
    },

    http: makeHttp(moduleId),
    ui: services.ui,
    log: makeLogger(moduleId),

    db(schema: StoreSchema, version = 1): Dexie {
      guard();
      const account = requireAccount();
      ownDb ??= openModuleDb(account.accountId, moduleId, schema, version);
      return ownDb;
    },

    data: coreData,

    account: () => getAccount(),
    lock: { available: () => canLockTill(), lock: () => lockTill(), badge: (code) => switchByBadge(code) },

    onAccountChange(handler) {
      guard();
      const off = onAccountChange(handler);
      subscriptions.push(off);
      return off;
    },
    beforeSignOut(signOutGuard) {
      guard();
      const off = registerSignOutGuard(moduleId, signOutGuard);
      subscriptions.push(off);
      return off;
    },
    backup(hook) {
      guard();
      const off = registerBackupPart(moduleId, hook);
      subscriptions.push(off);
      return off;
    },

    display: {
      publish: (cart) => {
        // The till's cart, as it stands: an automatic backup waits while there is one (auto-backup/activity.ts).
        noteTillCart(cart.lines.length, !!cart.paid);
        sendDisplayCart(cart);
      },
      afterSale: () => loadAfterSalePrefs(),
      receiptUrl: (token) => receiptUrlFor(token),
      publicUrl: (path) => publicUrlFor(path),
    },
    realtime: {
      connected: () => realtimeConnected.value,
      deviceId: () => deviceId(),
      devices: () => authFetch('/devices') as Promise<DeviceSummary[]>,
      sendPayment: (msg) => sendPaymentMessage(msg),
      onPayment: (handler) => {
        const off = onPaymentMessage(handler);
        subscriptions.push(off);
        return off;
      },
    },
    till: {
      action(action) {
        guard();
        services.contributions.addTillAction(moduleId, action);
      },
      actions: () => [...services.contributions.tillActions].sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.label.localeCompare(b.label)),
      addLine(line) {
        guard();
        if (!tillReceiver) return false;
        // The ref names the module that added the line - never one it chose.
        // A link the receipt could not print is dropped here, not at print time.
        const { ref, link, ...rest } = line;
        return tillReceiver({
          ...rest,
          ...(ref ? { ref: { moduleId, kind: ref.kind, id: ref.id } } : {}),
          ...(isReceiptLineLink(link) ? { link: { label: link.label.trim(), path: link.path } } : {}),
        });
      },
      findLine(key) {
        guard();
        const found = tillLines?.find(key);
        // A module sees and changes only the lines it added itself.
        if (!found || found.ref?.moduleId !== moduleId) return null;
        return { key: found.key, name: found.name, qty: found.qty, unitPrice: found.unitPrice };
      },
      replaceLine(line) {
        guard();
        if (!tillLines || tillLines.find(line.key)?.ref?.moduleId !== moduleId) return false;
        return tillLines.replace(line);
      },
      onLineAccess(access) {
        guard();
        tillLines = access;
        const off = () => {
          if (tillLines === access) tillLines = null;
        };
        subscriptions.push(off);
        return off;
      },
      onAddLine(handler) {
        guard();
        tillReceiver = handler;
        const off = () => {
          if (tillReceiver === handler) tillReceiver = null;
        };
        subscriptions.push(off);
        return off;
      },
      total() {
        guard();
        return tillTotal ? tillTotal() : null;
      },
      onTotal(handler) {
        guard();
        tillTotal = handler;
        const off = () => {
          if (tillTotal === handler) tillTotal = null;
        };
        subscriptions.push(off);
        return off;
      },
      describeLines(handler) {
        guard();
        const off = registerLineDescriber(moduleId, handler);
        subscriptions.push(off);
        return off;
      },
      lineDetails(items) {
        guard();
        return lineDetails(items);
      },
      onLookup(handler) {
        guard();
        tillLookups.add(handler);
        const off = () => void tillLookups.delete(handler);
        subscriptions.push(off);
        return off;
      },
      // Bounded: a module waiting on a stalled connection must not hold the till's search (see till-lookup.ts).
      lookup: (code) => askLookups([...tillLookups], code),
    },
    testMode: {
      state: testState,
      on: () => testState.on,
      start: async () => {
        await startTestMode();
      },
      stop: () => stopTestMode(),
      clear: () => clearTestData(),
      event: () => testEvent.value,
      sales: () => [...testTransactions.value],
    },
    diagnostics: { sendLog: (reason) => sendDiagnosticLog(reason) },
    fx: {
      latest: (from, to) => fetchLatestRate(from, to),
      on: async (from, to, dates) => Object.fromEntries(await fetchHistoricalRates(from, to, dates)),
    },

    config: {
      async get<T>(key: string): Promise<T | undefined> {
        const row = await configTable()
          .table<{ key: string; value: unknown }>(CONFIG_STORE)
          .get(key);
        return row?.value as T | undefined;
      },
      async set(key: string, value: unknown): Promise<void> {
        await configTable().table(CONFIG_STORE).put({ key, value });
      },
      async remove(key: string): Promise<void> {
        await configTable().table(CONFIG_STORE).delete(key);
      },
    },
  };

  return {
    sdk,
    async dispose() {
      if (disposed) return;
      disposed = true;
      services.events.removeAll(subscriptions);
      subscriptions.length = 0;
      services.contributions.removeModule(moduleId);
      const account = getAccount();
      if (account) {
        // Close, never delete: disabling a module must not destroy its data.
        // Only an explicit uninstall calls deleteModuleDb.
        if (ownDb) closeModuleDb(account.accountId, moduleId);
        if (configDb) closeModuleDb(account.accountId, `${moduleId}-config`);
      }
      ownDb = null;
      configDb = null;
    },
  };
}
