import { computed, reactive, ref } from 'vue';
import type { SaleEvent, SaleLine, SaleLineRef, TillLine, TillLineInfo } from '@zollify/sdk';
import type { CardRateSource, CardSettlement, SalesEvent } from '@zollify/shared';
import { round2, tagsOf, toLocalPrice } from '@zollify/shared';

import { getProvider } from './payments/registry';
import { testTerminalProvider } from './payments/test-terminal';
import type { PaymentProvider, PaymentRequest, PaymentResult } from './payments/provider';
import { reportLateApproval } from './lib/late-approvals';
import { sdk } from './runtime';
import { mintReceiptToken, saleTaxFor } from './lib/after-sale';
import {
  allocateDiscounts,
  computeCartTotals,
  distributeTotal,
  type CartLine as DiscountCartLine,
  type CustomDiscount,
} from './discounts';

import { GIVEN_AWAY } from './lib/given-away';
import { keptRate, onDayRate, refreshRate, type DayRate } from './lib/day-rate';

export { GIVEN_AWAY };

export interface CartLine extends SaleLine {
  lineId: string;
  /** Variant key, or null for the product itself. */
  variantId: string | null;
  variantLabel: string | null;
  /** Product.type - some discount rules target a whole type rather than ids. */
  type?: string;
  /** Added by another module (a workshop place, say): its quantity is not the seller's to change. */
  fixed?: boolean;
  /** That module's key for the line, so the same thing is never added twice. */
  key?: string;
  /**
   * A price the seller typed in the charge currency (a misc item). Charged as
   * typed: converting it to base and back loses cents (25 at 11.3 -> 24.97).
   */
  typed?: { unitPrice: number; currency: string };
  /** Who the line is for, for the seller only (TillLine.person): shown in the cart, never part of the sale. */
  person?: string;
}

interface CartState {
  lines: CartLine[];
  /** What the customer is charged in. Equals baseCurrency unless the event converts. */
  currency: string;
  /** The event's own currency, which the books are kept in. */
  baseCurrency: string;
  /** 1 base = this many of `currency`. null when not converting. */
  exchangeRate: number | null;
  roundingIncrement: number;
  eventId: string | null;
  busy: boolean;
  /** A one-off discount the seller applies by hand, on top of any rules. An amount is in the charge currency. */
  custom: CustomDiscount | null;
  /** Per-event local prices set under Prices, keyed "pid:vid" ('' for the product). */
  priceOverrides: Record<string, number>;
  /** Per-event local bundle totals, keyed "ruleId:tierIndex" or "ruleId:combo". */
  tierOverrides: Record<string, number>;
}

export const cart = reactive<CartState>({
  lines: [],
  currency: 'CHF',
  baseCurrency: 'CHF',
  exchangeRate: null,
  roundingIncrement: 0,
  eventId: null,
  busy: false,
  custom: null,
  priceOverrides: {},
  tierOverrides: {},
});

export const isConverting = computed(
  () => cart.exchangeRate !== null && cart.currency !== cart.baseCurrency,
);

/**
 * "Charge cards in the base currency" (Settings → Card terminal). At an event that
 * prices in a local currency, cards are still taken in the base currency, at
 * today's market rate - a German booth in Switzerland sells a 30 € painting
 * for 30 CHF, and the card is charged 32.15 EUR. Cash stays in the local
 * currency. `rate` is the market rate, 1 base = rate local - never the
 * event's own pricing rate, which can be a deliberate round 1:1.
 */
export const CARD_IN_BASE_KEY = 'cardInBaseCurrency';

/**
 * Test mode: the till sells into the account's test event, cards go to a
 * pretend terminal, and every sale is recorded as a test - in History under
 * the test event, with its receipt and anything a module hangs on it (a
 * commission's deposit), but never in takings, books or exports. Stock moves
 * as for real and is put back when test mode is switched off. Device-local,
 * with a banner on the till for as long as it is on.
 *
 * Kept by the shell (sdk().testMode). On an older shell without it the till
 * falls back to going through the motions and recording nothing.
 */
export const TEST_MODE_KEY = 'testMode';
export const testMode = ref(false);
/** A test account (Settings → Account & security): its cards only ever go to the pretend terminal. */
export const sandboxAccount = (): boolean => sdk().account()?.profile?.sandbox === true;
/** The shell's test mode, or null on a shell that predates it. */
export const shellTestMode = () => sdk().testMode ?? null;
export async function loadTestMode(): Promise<boolean> {
  const shell = shellTestMode();
  const legacy = (await sdk().config.get<boolean>(TEST_MODE_KEY)) ?? false;
  if (shell) {
    // Switched on before the shell kept test mode: carry it over once.
    if (legacy) {
      await sdk().config.remove(TEST_MODE_KEY);
      if (!shell.on()) await shell.start();
    }
    testMode.value = shell.on();
  } else {
    testMode.value = legacy;
  }
  return testMode.value;
}
/** Switches test mode; off returns what it put back of the stock it moved. */
export async function setTestMode(on: boolean): Promise<{ restored: number }> {
  const shell = shellTestMode();
  let restored = 0;
  if (shell) {
    if (on) await shell.start();
    else restored = (await shell.stop()).restored;
    testMode.value = shell.on();
  } else {
    testMode.value = on;
    await sdk().config.set(TEST_MODE_KEY, on);
  }
  return { restored };
}
/**
 * The market rate cards are charged at (1 base = rate local), and when it was
 * fetched. Only ever what this device already has: a sale never waits for a
 * rate (see lib/day-rate.ts), it is refreshed in the background.
 */
export const cardFx = reactive({ enabled: false, rate: null as number | null, at: 0 });
/**
 * The day's market rate for a converted sale (base -> charged), recorded with
 * each sale so its base value is what the money was worth that day. The same
 * rate as the card's; one older than MARKET_RATE_MAX_AGE is not recorded -
 * the sale is then valued at its date's rate later.
 */
export const marketFx = reactive({ rate: null as number | null, at: 0, pair: '' });
const MARKET_RATE_MAX_AGE = 3 * 86400000;
const cartPair = (): string => `${cart.baseCurrency}:${cart.currency}`;

/** Takes a rate for the cart's pair into the till. One for another pair (the till moved on meanwhile) is dropped. */
function adoptRate(from: string, to: string, rate: DayRate | null): void {
  if (!rate || `${from}:${to}` !== cartPair() || !isConverting.value) return;
  Object.assign(cardFx, rate);
  if (marketFx.pair === cartPair()) Object.assign(marketFx, rate);
}
// A background refresh may answer long after anyone waited for it; its rate still counts.
onDayRate(adoptRate);

/** A rate for another currency pair must never be recorded with this one's sales. */
function keepMarketFxOnPair(): void {
  if (marketFx.pair !== cartPair()) Object.assign(marketFx, { rate: null, at: 0, pair: cartPair() });
}

/**
 * Asks the network for today's rate, for the card and for the books alike.
 * Background work: nothing on the way to a sale may wait for this. It gives
 * up after a few seconds, and a request still out is never joined by another.
 */
export async function refreshFx(opts: { force?: boolean } = {}): Promise<void> {
  keepMarketFxOnPair();
  if (!isConverting.value) return;
  const [from, to] = [cart.baseCurrency, cart.currency];
  adoptRate(from, to, await refreshRate(from, to, opts).catch(() => null));
}
/** The day's rate for the books, refreshed. Waits for the (limited) refresh - never call it on the way to a sale. */
export const loadMarketFx = (): Promise<void> => refreshFx({ force: true });

const marketRateNow = (): { rate: number; at: number } | null =>
  marketFx.pair === cartPair() && marketFx.rate && Date.now() - marketFx.at < MARKET_RATE_MAX_AGE
    ? { rate: marketFx.rate, at: marketFx.at }
    : null;
export const cardInBase = computed(() => cardFx.enabled && isConverting.value);
/** Cards are to be charged in the base currency, but this device has never had a rate for the pair. */
/**
 * A kept rate older than this is not used for a card: a tablet that was
 * offline for weeks must not charge at a weeks-old rate. The card is then
 * charged as if the device had no rate at all (see noCardRateText).
 */
export const CARD_RATE_MAX_AGE_MS = 7 * 86_400_000;
/** The kept card rate, when it is recent enough to charge at; null otherwise. */
function usableCardRate(): number | null {
  return cardFx.rate && Date.now() - cardFx.at < CARD_RATE_MAX_AGE_MS ? cardFx.rate : null;
}
/** Cards are to be charged in the base currency, but this device has no rate for the pair recent enough to use. */
export const cardRateMissing = computed(() => cardInBase.value && !usableCardRate());
/**
 * Said when cards are to be charged in the base currency and this device has
 * never had a market rate for the pair. The card is then charged in the
 * event's own currency, the price as shown - exactly what the till does with
 * the setting off. That cannot charge a wrong amount: every terminal is told
 * the currency and either takes it or refuses it (none quietly charges it as
 * another). The event's own rate is never used for a card - it is a pricing
 * convenience, often a round 1:1, and would over- or undercharge.
 */
export const noCardRateText = (): string =>
  cardFx.rate
    ? `The ${cart.baseCurrency}/${cart.currency} rate on this device is from ${new Date(cardFx.at).toLocaleDateString()}, too old to use - the card is charged in ${cart.currency}, the price as shown.`
    : `No ${cart.baseCurrency}/${cart.currency} rate on this device yet - the card is charged in ${cart.currency}, the price as shown.`;

/**
 * Which rate a card was charged at, for the sale record: the market rate this
 * device kept ('market', see the settlement's rate and rateAt), or none at all
 * ('none': charged in the sale's own currency). Absent when cards are not
 * charged in the base currency.
 */
export function cardRateSource(): CardRateSource | undefined {
  if (!cardInBase.value) return undefined;
  return usableCardRate() ? 'market' : 'none';
}

/**
 * Points the cart at the till's event: where its sales are recorded, in which
 * currency, at which rate and local prices. Called when POS opens and again
 * whenever the till moves to another event (Sell at …, the automatic switch),
 * so a sale is never filed under the event the till just left.
 */
export function setCartEvent(event: SalesEvent | null, fallbackCurrency: string): void {
  const base = event?.currency ?? fallbackCurrency;
  const converting = Boolean(event?.localCurrency && event.exchangeRate);
  const currency = converting ? event!.localCurrency! : base;
  // A card rate for another currency pair must not carry over.
  if (currency !== cart.currency || base !== cart.baseCurrency) Object.assign(cardFx, { rate: null, at: 0 });
  cart.eventId = event?.id ?? null;
  cart.baseCurrency = base;
  cart.currency = currency;
  cart.exchangeRate = converting ? (event!.exchangeRate ?? null) : null;
  cart.roundingIncrement = event?.roundingIncrement ?? 0;
  cart.priceOverrides = { ...(event?.localPriceOverrides ?? {}) };
  cart.tierOverrides = { ...(event?.localTierOverrides ?? {}) };
}

/**
 * Reads the setting and the rate this device kept - both from its own storage,
 * so the till has them at once, online or not - then asks for today's rate in
 * the background.
 */
export async function loadCardFx(): Promise<void> {
  cardFx.enabled = (await sdk().config.get<boolean>(CARD_IN_BASE_KEY)) ?? false;
  keepMarketFxOnPair();
  if (!isConverting.value) return;
  const [from, to] = [cart.baseCurrency, cart.currency];
  adoptRate(from, to, await keptRate(from, to));
  void refreshFx();
}

/** What a local-currency amount comes to on the card, in the base currency. Null when not charging cards in base. */
export function cardSettlement(localAmount: number): CardSettlement | null {
  const rate = usableCardRate();
  if (!cardInBase.value || !rate) return null;
  return { amount: round2(localAmount / rate), currency: cart.baseCurrency, rate, rateAt: cardFx.at };
}

/**
 * Converts a base amount into what the customer is actually charged.
 *
 * Rounding happens on the converted figure, not the base one - a booth in
 * Sweden charges round kronor, and rounding before conversion would produce
 * awkward numbers on the terminal.
 */
export function toCharged(baseAmount: number): number {
  if (!isConverting.value || cart.exchangeRate === null) return round2(baseAmount);
  return toLocalPrice(baseAmount, cart.exchangeRate, cart.roundingIncrement);
}

/** What one catalogue line is charged: the event's override when set, else converted and rounded. */
export function localPrice(productId: string, variantId: string | null, basePrice: number): number {
  if (!isConverting.value) return round2(basePrice);
  const override = cart.priceOverrides[`${productId}:${variantId ?? ''}`];
  return override != null ? override : toCharged(basePrice);
}

/**
 * What one unit of a cart line is charged. A price typed in the charge
 * currency stands as typed for as long as the cart still charges in it.
 */
export function chargedUnitPrice(line: Pick<CartLine, 'productId' | 'variantId' | 'unitPrice' | 'typed'>): number {
  if (line.typed && isConverting.value && line.typed.currency === cart.currency) return line.typed.unitPrice;
  return localPrice(line.productId, line.variantId, line.unitPrice);
}

function localTierTotal(ruleId: string, index: number | string, baseTotal: number): number {
  const override = cart.tierOverrides[`${ruleId}:${index}`];
  return override != null ? override : toCharged(baseTotal);
}

/**
 * Lines in the shape the discount engine expects.
 *
 * Line totals are computed in integer minor units and converted back once.
 * Accumulating floats across a basket is how a till ends up a rappen out on a
 * long receipt, and that difference is exactly what gets noticed at cash-up.
 */
const discountLines = computed<DiscountCartLine[]>(() =>
  cart.lines.map((line) => {
    // Read live from the catalogue, so a cart started before an artist's
    // discount began - or before an item was tagged - still gets the rule.
    const product = sdk().data.products.get(line.productId);
    return {
      pid: line.productId,
      vid: line.variantId,
      title: line.name,
      variantLabel: line.variantLabel,
      type: line.type,
      consignorId: product?.consignorId,
      tags: product ? tagsOf(product, line.variantId) : undefined,
      qty: line.qty,
      unitPrice: line.unitPrice,
      lineTotal: (Math.round(line.unitPrice * 100) * line.qty) / 100,
    };
  }),
);

/**
 * Subtotal, rule discounts, manual discount and the amount actually owed.
 *
 * Rules come from core through the SDK, so a rule edited in Settings applies at
 * the next keystroke without POS holding its own copy.
 */
const rate = computed(() => (isConverting.value && cart.exchangeRate ? cart.exchangeRate : 1));

/** The manual discount in base currency - an amount was typed in the charge currency. */
const baseCustom = computed<CustomDiscount | null>(() =>
  cart.custom && cart.custom.type === 'amount' ? { ...cart.custom, value: round2(cart.custom.value / rate.value) } : cart.custom,
);

export const totals = computed(() =>
  computeCartTotals(discountLines.value, sdk().data.discounts.active(), baseCustom.value),
);

/**
 * The charge layer, ported from ZollTool: discounts are computed directly
 * against the local (override-aware) line prices and local bundle totals,
 * not by scaling the base-currency figure - so a bundle price set under
 * Prices lands exactly at checkout instead of drifting through rounding.
 */
const chargeLines = computed<DiscountCartLine[]>(() =>
  cart.lines.map((line, i) => {
    const unitPrice = chargedUnitPrice(line);
    return { ...discountLines.value[i]!, unitPrice, lineTotal: (Math.round(unitPrice * 100) * line.qty) / 100 };
  }),
);
const localRules = computed(() =>
  sdk().data.discounts.active().map((rule) => {
    if (rule.type === 'tiered' && rule.tiers?.length) return { ...rule, tiers: rule.tiers.map((t, i) => ({ ...t, total: localTierTotal(rule.id, i, t.total) })) };
    if (rule.type === 'combo' && rule.comboDiscountAmount != null) return { ...rule, comboDiscountAmount: localTierTotal(rule.id, 'combo', rule.comboDiscountAmount) };
    return rule;
  }),
);
export const chargeTotals = computed(() => (isConverting.value ? computeCartTotals(chargeLines.value, localRules.value, cart.custom) : totals.value));

export const subtotal = computed(() => totals.value.subtotal);
export const discountTotal = computed(
  () => round2(totals.value.ruleDiscountTotal + totals.value.customDiscountAmount),
);
/** Owed in the event's base currency - this is the figure the books use. */
export const baseTotal = computed(() => totals.value.grandTotal);

/** Owed in the currency the customer pays in. */
export const total = computed(() => chargeTotals.value.grandTotal);
/** Rule discounts as charged, in the charge currency. */
export const appliedDiscounts = computed(() => chargeTotals.value.ruleDiscounts);
/** The manual discount as charged. */
export const customDiscountCharged = computed(() => chargeTotals.value.customDiscountAmount);

export const itemCount = computed(() => cart.lines.reduce((n, l) => n + l.qty, 0));
export const isEmpty = computed(() => cart.lines.length === 0);

let lineSeq = 0;

// lineTotal is not asked for: the cart derives it, and only the distributed
// figure computed at checkout is meaningful anyway.
export function addLine(
  line: Omit<SaleLine, 'taxRate' | 'lineTotal'> & {
    taxRate?: number | null;
    variantId?: string | null;
    variantLabel?: string | null;
    type?: string;
  },
): void {
  const variantId = line.variantId ?? null;
  const existing = cart.lines.find(
    (l) => l.productId === line.productId && l.variantId === variantId && l.unitPrice === line.unitPrice,
  );
  if (existing) {
    existing.qty += line.qty;
    return;
  }
  cart.lines.push({
    ...line,
    variantId,
    variantLabel: line.variantLabel ?? null,
    taxRate: line.taxRate ?? null,
    lineTotal: (Math.round(line.unitPrice * 100) * line.qty) / 100,
    lineId: `l${++lineSeq}`,
  });
}

export function setQty(lineId: string, qty: number): void {
  const line = cart.lines.find((l) => l.lineId === lineId);
  if (!line) return;
  if (line.fixed && qty > 0) return;
  if (qty <= 0) {
    removeLine(lineId);
    return;
  }
  line.qty = qty;
}

export function removeLine(lineId: string): void {
  const i = cart.lines.findIndex((l) => l.lineId === lineId);
  if (i >= 0) cart.lines.splice(i, 1);
}

export function setCustomDiscount(discount: CustomDiscount | null): void {
  cart.custom = discount;
}

export function clear(): void {
  cart.lines.length = 0;
  cart.custom = null;
}

export interface CheckoutOutcome {
  approved: boolean;
  error?: string;
  sale?: SaleEvent;
  /** Test mode on an older shell: the sale went through the motions and was not recorded anywhere. */
  test?: boolean;
  /** The seller abandoned this attempt (cancelCheckout) - nothing was recorded, whatever the terminal answered. */
  cancelled?: boolean;
}

export interface CheckoutPayment {
  /** cash · card · split · or a custom method name (TWINT, PayPal QR…). */
  method: string;
  /** Present for a split; otherwise one leg for the whole amount is implied. */
  legs?: { kind: 'cash' | 'card'; amount: number; provider?: string; settled?: CardSettlement }[];
  /** Cash handed over, when counted. */
  cashReceived?: number;
  /** Take the card on the configured terminal rather than recording it by hand. `amount` is a split's card leg; absent, the whole sale goes on the card. */
  terminal?: { providerId: string; amount?: number };
}

// Each checkout is one attempt; cancelCheckout() bumps the counter so an
// attempt whose terminal answers after the seller gave up on it (Cancel,
// "Complete by hand", retry) can no longer record the sale.
let attempt = 0;
let activeProvider: PaymentProvider | null = null;
/** The request the terminal is working on, until it answers. */
let terminalCall: Promise<PaymentResult> | null = null;
/** A request the seller gave up on that the terminal has not answered yet: the next one waits for it. */
let abandonedCall: Promise<PaymentResult> | null = null;

/**
 * Abandons the terminal request in flight, if any. Safe to call when nothing
 * is pending. The cart is handed back at once, before the terminal is told:
 * an online terminal hears of the cancel over the network, and on a stalled
 * connection that would hold "Complete by hand" and cash for as long.
 */
export async function cancelCheckout(): Promise<void> {
  attempt++;
  const provider = activeProvider;
  activeProvider = null;
  if (terminalCall) abandonedCall = terminalCall;
  cart.busy = false;
  if (provider) await provider.cancel().catch(() => {});
}

/** Sends one request to the terminal; a failure comes back as a declined result, never as a throw. */
function askTerminal(provider: PaymentProvider, request: PaymentRequest): Promise<PaymentResult> {
  const call = provider
    .startPayment(request)
    .catch((err: unknown): PaymentResult => ({ approved: false, provider: provider.id, error: err instanceof Error ? err.message : String(err) }));
  terminalCall = call;
  void call.then(() => {
    if (terminalCall === call) terminalCall = null;
    if (abandonedCall === call) abandonedCall = null;
  });
  return call;
}

/** For tests: forget any terminal request still out, as on a fresh start. */
export function resetCheckout(): void {
  attempt++;
  activeProvider = null;
  terminalCall = null;
  abandonedCall = null;
  cart.busy = false;
}

const withRateSource = (): { rateSource?: CardRateSource } => {
  const source = cardRateSource();
  return source ? { rateSource: source } : {};
};

/** The key an item goes by in the till's lookups: "productId:variantId", '' for the product itself. */
export const itemKey = (productId: string, variantId: string | null): string => `${productId}:${variantId ?? ''}`;

/**
 * Units of each item on the ticket, by itemKey. Worked out once per cart
 * change: every tile on the grid asks, and going through the lines for each
 * of them was what made a tap slow on a long catalogue.
 */
export const cartQty = computed(() => {
  const qty = new Map<string, number>();
  for (const l of cart.lines) {
    const key = itemKey(l.productId, l.variantId ?? null);
    qty.set(key, (qty.get(key) ?? 0) + l.qty);
  }
  return qty;
});

/** Units of an item already on the ticket. */
export function inCart(productId: string, variantId: string | null = null): number {
  return cartQty.value.get(itemKey(productId, variantId)) ?? 0;
}

/**
 * A one-off item that is not in the catalogue: no stock, no rule discounts.
 * `price` is what the seller typed, in the charge currency. The books get its
 * base-currency value; the customer is charged the typed figure itself.
 */
export function addMisc(title: string, price: number, qty: number): void {
  const converting = isConverting.value && cart.exchangeRate !== null;
  const unitPrice = round2(converting ? price / cart.exchangeRate! : price);
  cart.lines.push({
    lineId: `l${++lineSeq}`,
    productId: `misc:${crypto.randomUUID()}`,
    variantId: null,
    variantLabel: null,
    sku: null,
    name: title.trim() || 'Misc item',
    qty,
    unitPrice,
    lineTotal: (Math.round(unitPrice * 100) * qty) / 100,
    taxRate: null,
    ...(converting ? { typed: { unitPrice: round2(price), currency: cart.currency } } : {}),
  });
}

/**
 * A line another module put on the till - a workshop place, a booking. Not a
 * catalogue item: no stock, and no rule discounts reach it (they match
 * catalogue products only), though a manual discount still spreads over it.
 * The same key twice keeps one line.
 */
export function addModuleLine(line: Omit<TillLine, 'ref'> & { ref?: SaleLineRef }): boolean {
  if (cart.lines.some((l) => l.key === line.key)) return true;
  cart.lines.push({
    lineId: `l${++lineSeq}`,
    productId: `module:${line.key}`,
    variantId: null,
    variantLabel: null,
    sku: null,
    name: line.name,
    qty: line.qty,
    unitPrice: line.unitPrice,
    lineTotal: (Math.round(line.unitPrice * 100) * line.qty) / 100,
    taxRate: null,
    fixed: true,
    key: line.key,
    ...(line.consignorId ? { consignorId: line.consignorId } : {}),
    ...(typeof line.commissionPct === 'number' ? { commissionPct: line.commissionPct } : {}),
    ...(line.ref ? { ref: line.ref } : {}),
    ...(line.link ? { link: line.link } : {}),
    ...(line.person ? { person: line.person } : {}),
  });
  return true;
}

/** The line a module added under `key`, for that module to read back. */
export function findModuleLine(key: string): (TillLineInfo & { ref?: SaleLineRef }) | null {
  const l = cart.lines.find((x) => x.key === key);
  return l ? { key, name: l.name, qty: l.qty, unitPrice: l.unitPrice, ...(l.ref ? { ref: l.ref } : {}) } : null;
}

/** Changes what a module's line charges, in place. False when the cart has no line under that key. */
export function replaceModuleLine(line: Omit<TillLine, 'ref'>): boolean {
  const l = cart.lines.find((x) => x.key === line.key);
  if (!l) return false;
  l.name = line.name;
  l.qty = line.qty;
  l.unitPrice = line.unitPrice;
  l.lineTotal = (Math.round(line.unitPrice * 100) * line.qty) / 100;
  return true;
}

/**
 * Records the sale and, on approval, announces it.
 *
 * Cash, split and custom methods are the seller's word - confirmed on screen,
 * never through a device. Card goes to the terminal when one is configured;
 * with none, it is the seller's word too.
 *
 * The `sale` event is the entire contract between POS and anything that cares
 * about revenue - core records it, Tax books it, and neither imports this
 * module. The cart is only cleared after the event is emitted, so a subscriber
 * that throws cannot leave a paid-for basket silently discarded.
 */
export async function checkout(saleId: string, pay: CheckoutPayment): Promise<CheckoutOutcome> {
  if (isEmpty.value) return { approved: false, error: 'The cart is empty.' };
  if (cart.busy) return { approved: false, error: 'A payment is already in progress.' };
  // Checked against the event the sale is recorded on, not only the banner's.
  const lock = cart.eventId ? sdk().data.events.sellLock(cart.eventId) : null;
  if (lock && !lock.forced) return { approved: false, error: `Sell 🔒 - ${lock.by.map((e) => e.name).join(', ')} took this event's leftovers.` };

  const charged = total.value;
  const base = baseTotal.value;
  // A sale that comes to nothing (a 100% discount) is given away - nothing
  // to charge, but its items still leave stock and it is on record. Only
  // such a sale can be, so nothing with a price slips out as a gift.
  const free = Math.abs(charged) < 0.005;
  if (charged < 0) return { approved: false, error: 'The total is below zero.' };
  if (free && pay.method !== GIVEN_AWAY) return { approved: false, error: 'The total is zero - complete it with Give away.' };
  if (!free && pay.method === GIVEN_AWAY) return { approved: false, error: 'Only a sale that comes to nothing can be given away.' };

  cart.busy = true;
  const thisAttempt = ++attempt;
  try {
    let providerName = 'manual';
    let txRef: string | undefined;
    let cardBrand: string | undefined;
    // The card's base-currency figure comes from the rate the till already
    // has. Nothing here asks the network for one: the customer is holding
    // out a card, and on a stalled connection that request would not return.
    const settled = pay.method === 'card' ? cardSettlement(charged) : null;
    if (pay.terminal) {
      // A split only puts its card leg on the terminal; that leg's own
      // settlement figure travels in pay.legs, so the sale record stays as is.
      const onCard = pay.terminal.amount ?? charged;
      // No market rate on the device: charged in the sale's currency (see noCardRateText).
      const onCardSettled = cardSettlement(onCard);
      // The terminal takes one request at a time: one the seller gave up on answers first.
      if (abandonedCall) await abandonedCall;
      if (thisAttempt !== attempt) return { approved: false, cancelled: true, error: 'Cancelled' };
      // In test mode, and in a test account, every card goes to the pretend terminal, whatever is configured.
      const provider = testMode.value || sandboxAccount() ? testTerminalProvider : getProvider(pay.terminal.providerId as never);
      activeProvider = provider;
      const request = onCardSettled
        ? { amount: onCardSettled.amount, currency: onCardSettled.currency, reference: saleId }
        : { amount: onCard, currency: cart.currency, reference: saleId };
      const result = await askTerminal(provider, request);
      if (thisAttempt !== attempt) {
        // The card was charged for a sale the seller already gave up on. It is
        // not recorded (a retry may be running), so the seller must be told.
        if (result.approved) void reportLateApproval({ terminal: provider.label, amount: request.amount, currency: request.currency, txRef: result.txRef });
        return { approved: false, cancelled: true, error: 'Cancelled' };
      }
      if (!result.approved) return { approved: false, error: result.error ?? 'The payment was declined.' };
      providerName = result.provider;
      txRef = result.txRef;
      cardBrand = result.cardBrand;
    }

    // Each discount lands on the lines it belongs to - a rule's on the lines
    // it matched, a one-off one on the whole sale - in whole units where the
    // amounts are whole (allocateDiscounts). Line totals stay in the currency
    // the books are kept in; the charged currency's split goes on asCharged.
    const baseShares = allocateDiscounts(discountLines.value, totals.value);
    const chargeShares = allocateDiscounts(chargeLines.value, chargeTotals.value);
    let priced = cart.lines.map((line, i) => ({
      ...line,
      lineTotal: round2((Math.round(line.unitPrice * 100) * line.qty) / 100 - baseShares[i]!),
    }));
    // Safety net: if the split ever disagrees with the total (a discount
    // capped at a line's value, the total floored at zero), fall back to
    // spreading the difference so the lines still add up to what was paid.
    if (Math.abs(priced.reduce((sum, l) => sum + l.lineTotal, 0) - base) > 0.001) priced = distributeTotal(priced, base);

    const tax = saleTaxFor(cart.eventId, priced.map((l) => l.productId));
    const sale: SaleEvent = {
      saleId,
      eventId: cart.eventId,
      at: Date.now(),
      currency: cart.currency,
      total: charged,
      baseCurrency: cart.baseCurrency,
      baseTotal: base,
      exchangeRate: cart.exchangeRate ?? undefined,
      ...(isConverting.value && marketRateNow() ? { marketRate: marketRateNow()! } : {}),
      // Each line carries the VAT rate actually applied (null when exempt or unknown).
      lines: priced.map(({ lineId: _l, variantLabel: _vl, type: _t, fixed: _f, key: _k, typed: _ty, person: _p, ...line }, i) => ({ ...line, taxRate: tax?.rates[i] ?? null })),
      ...(tax ? { tax } : {}),
      // Minted for every sale, whether or not a QR is shown: a receipt can
      // still be handed over later from the sale's receipt screen.
      receiptToken: mintReceiptToken(),
      // What the screen showed, for the receipt: list prices and each
      // discount by name, in the charged currency.
      asCharged: {
        listTotals: chargeLines.value.map((l) => l.lineTotal),
        lineDiscounts: chargeShares,
        discounts: [
          ...chargeTotals.value.ruleDiscounts
            .filter((r) => r.amount > 0)
            .map((r) => ({ name: r.rule.name, amount: r.amount, ruleId: r.rule.id, lines: [...r.lines] })),
          ...(cart.custom && chargeTotals.value.customDiscountAmount > 0
            ? [{ name: cart.custom.name || 'Discount', amount: chargeTotals.value.customDiscountAmount, lines: cart.lines.map((_, i) => i) }]
            : []),
        ],
      },
      payment: {
        provider: pay.method === 'card' ? providerName : pay.method,
        approved: true,
        method: pay.method,
        // Given away: nothing was paid, so no leg - not a cash leg of 0 in the count.
        legs: free ? [] : pay.legs,
        cashReceived: pay.cashReceived,
        txRef,
        cardBrand,
        ...(settled ? { settled } : {}),
        ...(pay.method === 'card' || pay.legs?.some((l) => l.kind === 'card') ? withRateSource() : {}),
      },
    };

    // Test mode on a shell that cannot keep test sales apart: the sale is
    // handed back for the screen and never announced, so nothing records it.
    // With the shell's test mode it is announced like any other, into the
    // test event, and the shell records it as a test.
    if (testMode.value && !shellTestMode()) {
      clear();
      return { approved: true, sale, test: true };
    }
    sdk().events.emit('sale', sale);
    clear();
    return { approved: true, sale };
  } catch (err) {
    return { approved: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    // An attempt the seller gave up on already handed the cart back (cancelCheckout);
    // by now it may belong to the next payment.
    if (thisAttempt === attempt) {
      activeProvider = null;
      cart.busy = false;
    }
  }
}
