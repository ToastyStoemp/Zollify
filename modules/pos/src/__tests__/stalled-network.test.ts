import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import type { SalesEvent } from '@zollify/shared';
import type { SaleEvent, Sdk } from '@zollify/sdk';
import type { PaymentProvider, PaymentProviderId } from '../payments/provider';

/**
 * The till on a STALLED connection: connected, and nothing gets through. In a
 * convention hall that is the usual state, and it is worse than offline - a
 * request does not fail, it hangs. Here every way out to the network (fetch,
 * the module's own server calls, the shell's exchange-rate lookup) is replaced
 * by one that never answers, and every kind of payment is rung up.
 *
 * The rule under test: from the tap on a pay button to the sale being handed
 * to the books, NOTHING waits on the network unless the network is the payment
 * (an online card terminal) - and even then cash and "Complete by hand" stay
 * one tap away. A case below that needs more than BOUND_MS has found a new
 * await on the way to a sale.
 *
 * Adding a payment kind: add a row to KINDS. A new terminal provider is picked
 * up by itself (the last table walks the registry).
 */

/** What a sale may take when nothing it needs is on the network. Fake-clock time: only timers count, the code itself is free. */
const BOUND_MS = 250;

// ── A network that never answers ────────────────────────────────────────────
const never = <T>(): Promise<T> => new Promise<T>(() => {});
const net = { calls: [] as string[] };
const stalledCall = (what: string) => (path?: unknown): Promise<never> => {
  net.calls.push(`${what} ${String(path ?? '')}`.trim());
  return never();
};

// ── A card terminal on the device: no network, answers at once ─────────────
const h = vi.hoisted(() => ({ requests: [] as { amount: number; currency: string }[] }));
const deviceTerminal: PaymentProvider = {
  id: 'mypos-go2',
  label: 'Device terminal',
  isAvailable: async () => true,
  getStatus: async () => ({ connected: true }),
  startPayment: async (req) => {
    h.requests.push({ amount: req.amount, currency: req.currency });
    return { approved: true, provider: 'mypos-go2', txRef: 'T-1' };
  },
  cancel: async () => undefined,
};
const DEVICE = 'device-terminal';
vi.mock('../payments/registry', async (original) => {
  const real = await original<typeof import('../payments/registry')>();
  return { ...real, getProvider: (id: string) => (id === 'device-terminal' ? deviceTerminal : real.getProvider(id as never)) };
});

const { setSdk } = await import('../runtime');
const cartModule = await import('../cart');
const { addMisc, cart, cardFx, checkout, cancelCheckout, clear, setCartEvent, setCustomDiscount, testMode, GIVEN_AWAY, CARD_IN_BASE_KEY } = cartModule;
const { usePaymentFlow } = await import('../composables/usePaymentFlow');
const { allProviders } = await import('../payments/registry');
const { SUMUP_READER_SETTING } = await import('../payments/sumup-cloud');
const { SMARTPOS_TERMINAL_SETTING } = await import('../payments/nexi-smartpos');
const { REMOTE_CARBON_DEVICE_KEY } = await import('../payments/mypos-carbon-remote');

// ── The shell, with its storage working and its network stalled ────────────
const store: Record<string, unknown> = {};
const sales: SaleEvent[] = [];
const empty = (): unknown => new Proxy(() => [], { get: (_t, k) => (k === 'then' ? undefined : empty()), apply: () => [] });
function shell(options: { shellTestMode?: boolean } = {}): Sdk {
  return new Proxy(
    {
      data: new Proxy({ events: { sellLock: () => null, list: () => [], get: () => undefined } } as Record<string, unknown>, { get: (t, k: string) => (k in t ? t[k] : empty()) }),
      // Core records the sale from this event, on the device (recordSale -> IndexedDB): emitted is as good as stored.
      events: { emit: (_name: string, sale: SaleEvent) => sales.push(sale), on: () => () => {} },
      ui: { toast: () => undefined },
      // Local: this module's own settings, in the device's database.
      config: { get: async (key: string) => store[key], set: async (key: string, value: unknown) => void (store[key] = value), remove: async (key: string) => void delete store[key] },
      // Network, all of it stalled.
      http: { get: stalledCall('GET'), post: stalledCall('POST'), put: stalledCall('PUT'), del: stalledCall('DELETE') },
      fx: { latest: stalledCall('fx.latest'), on: stalledCall('fx.on') },
      diagnostics: { sendLog: stalledCall('sendLog') },
      // The live channel still looks open on a stalled connection; what is sent gets no answer.
      realtime: { connected: () => true, deviceId: async () => 'this-device', devices: stalledCall('devices'), sendPayment: () => true, onPayment: () => () => {} },
      account: () => ({ accountId: 'a1', userId: 'u1', email: 'o@example.test', role: 'owner', profile: { defaultCurrency: 'EUR' } }),
      ...(options.shellTestMode ? { testMode: { on: () => true, start: async () => undefined, stop: async () => ({ restored: 0 }), sales: () => [], event: () => null } } : {}),
    } as Record<string, unknown>,
    { get: (t, k: string) => (k in t ? t[k] : k === 'testMode' ? undefined : empty()) },
  ) as unknown as Sdk;
}

const plain = { id: 'con', name: 'Con', venue: {}, currency: 'EUR', status: 'active', updatedAt: 1 } as SalesEvent;
/** Priced in SEK, booked in EUR: the event where "charge cards in the base currency" applies. */
const converting = { ...plain, id: 'gbg', name: 'Göteborg', localCurrency: 'SEK', exchangeRate: 11.5 } as SalesEvent;

type Till = ReturnType<typeof till>;
function till(options: { event: SalesEvent; terminal?: string }) {
  const toasts: string[] = [];
  const paid: SaleEvent[] = [];
  const flow = usePaymentFlow({
    toast: (text) => void toasts.push(text),
    activeEvent: ref(options.event),
    sellBlocked: ref(false),
    lockedBy: ref(''),
    provider: ref(options.terminal ? cartModule.testMode.value ? deviceTerminal : (allProviders().find((p) => p.id === options.terminal) ?? deviceTerminal) : deviceTerminal),
    providerId: ref(options.terminal ?? 'manual'),
    hasTerminal: ref(Boolean(options.terminal)),
    refreshTerminalStatus: async () => undefined,
    onPaid: (sale) => {
      // The till's finish() closes the sheet first.
      flow.payment.phase = 'idle';
      paid.push(sale);
    },
  });
  return { ...flow, toasts, paid };
}

/** What a case sets up before the seller taps anything. */
interface Setup {
  event?: SalesEvent;
  /** "Charge cards in the base currency" is on. */
  cardInBase?: boolean;
  /** The rate this device already has; none: it never had one. */
  rate?: { rate: number; at: number } | null;
  terminal?: string;
  testMode?: 'shell' | 'older-shell';
  /** A 100% discount, for a give-away. */
  free?: boolean;
}

async function open(setup: Setup): Promise<Till> {
  setSdk(shell({ shellTestMode: setup.testMode === 'shell' }));
  testMode.value = Boolean(setup.testMode);
  store[CARD_IN_BASE_KEY] = Boolean(setup.cardInBase);
  setCartEvent(setup.event ?? plain, 'EUR');
  Object.assign(cardFx, { enabled: Boolean(setup.cardInBase), rate: setup.rate?.rate ?? null, at: setup.rate?.at ?? 0 });
  addMisc('Print', 20, 1);
  addMisc('Sticker', 2.5, 2);
  if (setup.free) setCustomDiscount({ type: 'percent', value: 100, name: 'Gift' });
  return till({ event: setup.event ?? plain, terminal: setup.terminal });
}

const TODAY = { rate: 11.13, at: Date.now() };
const TEST_TERMINAL_MS = 1500;

interface Kind {
  name: string;
  setup: Setup;
  /** The seller's taps. */
  pay: (t: Till) => Promise<void> | void;
  /** Time the payment itself needs, on top of BOUND_MS (the pretend terminal "reads the card" for a moment). */
  inherentMs?: number;
  check?: (sale: SaleEvent, t: Till) => void;
}

/** Tap the method, then Confirm - the way cash, a custom method and a card by hand are rung up. */
const confirm = (method: string, fill?: (t: Till) => void) => async (t: Till): Promise<void> => {
  t.startPayment(method);
  fill?.(t);
  await t.confirmPayment();
};
/** Tap Card with a terminal set up. When the sheet asks for it (no rate to charge at), confirm by hand. */
const card = async (t: Till): Promise<void> => {
  t.startPayment('card');
  await vi.advanceTimersByTimeAsync(10);
  if (t.payment.phase === 'confirm') await t.confirmPayment();
};

const KINDS: Kind[] = [
  { name: 'cash', setup: {}, pay: confirm('cash') },
  { name: 'cash, at a converting event', setup: { event: converting, cardInBase: true, rate: null }, pay: confirm('cash') },
  { name: 'card by hand', setup: {}, pay: confirm('card') },
  {
    name: 'card by hand, charged in the base currency at the kept rate',
    setup: { event: converting, cardInBase: true, rate: TODAY },
    pay: confirm('card'),
    check: (sale) => expect(sale.payment.settled).toMatchObject({ currency: 'EUR', rate: 11.13 }),
  },
  {
    name: 'card by hand, base currency wanted but no rate was ever loaded',
    setup: { event: converting, cardInBase: true, rate: null },
    pay: confirm('card'),
    // Nothing is claimed about what the card was charged: no rate, no settlement figure.
    check: (sale) => {
      expect(sale.payment.settled).toBeUndefined();
      expect(sale.payment.rateSource).toBe('none');
    },
  },
  { name: 'card on a device terminal', setup: { terminal: DEVICE }, pay: card, check: () => expect(h.requests).toEqual([{ amount: 25, currency: 'EUR' }]) },
  {
    name: 'card on a device terminal, charged in the base currency at the kept rate',
    setup: { event: converting, cardInBase: true, rate: TODAY, terminal: DEVICE },
    pay: card,
    check: (sale) => {
      expect(h.requests).toEqual([{ amount: sale.payment.settled!.amount, currency: 'EUR' }]);
      expect(sale.payment.settled).toMatchObject({ rate: 11.13, rateAt: TODAY.at });
      expect(sale.payment.rateSource).toBe('market');
    },
  },
  {
    name: 'card on a device terminal, base currency wanted but no rate was ever loaded',
    setup: { event: converting, cardInBase: true, rate: null, terminal: DEVICE },
    pay: card,
    // Charged in the event's currency, the price as shown - never at a guessed rate; the seller is told in one line.
    check: (sale, t) => {
      expect(h.requests).toEqual([{ amount: sale.total, currency: 'SEK' }]);
      expect(sale.payment.settled).toBeUndefined();
      expect(sale.payment.rateSource).toBe('none');
      expect(t.toasts.join(' ')).toMatch(/No EUR\/SEK rate on this device yet - the card is charged in SEK/);
    },
  },
  { name: 'split, both parts by hand', setup: {}, pay: confirm('split', (t) => Object.assign(t.payment, { splitCash: '10', splitCard: '15' })) },
  {
    name: 'split, card part on a device terminal at the kept rate',
    setup: { event: converting, cardInBase: true, rate: TODAY, terminal: DEVICE },
    pay: confirm('split', (t) => Object.assign(t.payment, { splitCash: '10', splitCard: '15' })),
    check: () => expect(h.requests).toHaveLength(1),
  },
  {
    name: 'split, card part with a terminal but no rate was ever loaded',
    setup: { event: converting, cardInBase: true, rate: null, terminal: DEVICE },
    pay: confirm('split', (t) => Object.assign(t.payment, { splitCash: '10', splitCard: '15' })),
    check: () => expect(h.requests).toEqual([{ amount: 15, currency: 'SEK' }]),
  },
  { name: 'a custom method (TWINT)', setup: {}, pay: confirm('TWINT') },
  { name: 'give-away', setup: { free: true }, pay: confirm(GIVEN_AWAY) },
  { name: 'test mode, cash', setup: { testMode: 'shell' }, pay: confirm('cash') },
  { name: 'test mode on an older shell, cash (shown, not recorded)', setup: { testMode: 'older-shell' }, pay: confirm('cash') },
  { name: 'test mode, card on the pretend terminal', setup: { testMode: 'shell', terminal: 'sumup-cloud' }, pay: card, inherentMs: TEST_TERMINAL_MS },
  {
    name: 'test mode, card on the pretend terminal in the base currency, no rate ever loaded',
    setup: { testMode: 'shell', event: converting, cardInBase: true, rate: null, terminal: 'sumup-cloud' },
    pay: card,
    inherentMs: TEST_TERMINAL_MS,
  },
];

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(stalledCall('fetch')));
  for (const key of Object.keys(store)) delete store[key];
  sales.length = 0;
  net.calls.length = 0;
  h.requests.length = 0;
  setSdk(shell());
  await cancelCheckout();
  // A case that hung holds the cart for good; it must fail alone, not take the cases after it down too.
  cart.busy = false;
  (cartModule as { resetCheckout?: () => void }).resetCheckout?.();
  clear();
  // Absent on the code this guard was first run against; there is nothing to forget there.
  await import('../lib/day-rate').then((m) => m.resetDayRates(), () => undefined);
});
afterEach(() => {
  testMode.value = false;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('a sale on a stalled connection never waits for the network', () => {
  it.each(KINDS)('$name: on the books within the bound', async (kind) => {
    const t = await open(kind.setup);
    // What opening the till starts in the background (the rate refresh) is under way and unanswered.
    void cartModule.loadCardFx();
    await vi.advanceTimersByTimeAsync(0);
    Object.assign(cardFx, { enabled: Boolean(kind.setup.cardInBase), rate: kind.setup.rate?.rate ?? null, at: kind.setup.rate?.at ?? 0 });

    const started = Date.now();
    void kind.pay(t);
    await vi.advanceTimersByTimeAsync(BOUND_MS + (kind.inherentMs ?? 0));

    expect(t.paid, `not finished ${Date.now() - started} ms after the tap - still waiting on: ${net.calls.join(', ') || 'nothing on the network'}`).toHaveLength(1);
    // Announced to the books - except test mode on an older shell, which shows the sale and records nothing.
    expect(sales).toHaveLength(kind.setup.testMode === 'older-shell' ? 0 : 1);
    expect(t.payment.phase).toBe('idle');
    expect(cart.lines).toHaveLength(0);
    expect(cart.busy).toBe(false);
    kind.check?.(t.paid[0]!, t);
  });
});

describe('checkout() itself answers within the bound, whatever it is asked', () => {
  const direct: { name: string; setup: Setup; pay: Parameters<typeof checkout>[1]; approved: boolean }[] = [
    { name: 'cash', setup: {}, pay: { method: 'cash' }, approved: true },
    { name: 'card by hand with no rate ever loaded', setup: { event: converting, cardInBase: true, rate: null }, pay: { method: 'card' }, approved: true },
    { name: 'a custom method', setup: { event: converting, cardInBase: true, rate: null }, pay: { method: 'TWINT' }, approved: true },
    // Charged in the event's own currency at once - no rate is waited for, none is guessed.
    { name: 'card on a terminal with no rate ever loaded', setup: { event: converting, cardInBase: true, rate: null }, pay: { method: 'card', terminal: { providerId: DEVICE } }, approved: true },
    { name: 'card on a terminal at the kept rate', setup: { event: converting, cardInBase: true, rate: TODAY }, pay: { method: 'card', terminal: { providerId: DEVICE } }, approved: true },
  ];
  it.each(direct)('$name', async ({ setup, pay, approved }) => {
    await open(setup);
    let outcome: Awaited<ReturnType<typeof checkout>> | null = null;
    void checkout('s1', pay).then((o) => (outcome = o));
    await vi.advanceTimersByTimeAsync(BOUND_MS);
    expect(outcome, `checkout still waiting on: ${net.calls.join(', ')}`).not.toBeNull();
    expect(outcome!.approved).toBe(approved);
    expect(sales).toHaveLength(approved ? 1 : 0);
    expect(cart.busy).toBe(false);
  });
});

/**
 * An online terminal IS a network request, so on a stalled connection its
 * payment cannot finish - that is the terminal's business. The till's is that
 * giving up on it never costs the sale: "Complete by hand" and cash are there
 * at once, without waiting for the terminal to answer or to hear of the cancel.
 */
describe('with a card request stuck on a terminal, the sale still goes through another way', () => {
  const settings: Record<string, unknown> = {
    [SUMUP_READER_SETTING]: { id: 'r1', name: 'Solo' },
    [SMARTPOS_TERMINAL_SETTING]: { storeId: 's1', deviceId: 'd1', name: 'N950' },
    [REMOTE_CARBON_DEVICE_KEY]: 'carbon-1',
  };
  /** A terminal whose request never answers and which never confirms a cancel either. */
  const stuck: PaymentProvider = { ...deviceTerminal, id: 'stuck' as PaymentProviderId, label: 'Stuck terminal', startPayment: () => never(), cancel: () => never() };
  const terminals = [...allProviders().filter((p) => p.id !== 'manual'), stuck];

  async function stuckOnTerminal(provider: PaymentProvider): Promise<Till> {
    Object.assign(store, settings);
    const real = allProviders().includes(provider);
    if (!real) deviceTerminal.startPayment = stuck.startPayment;
    if (!real) deviceTerminal.cancel = stuck.cancel;
    const t = await open({ terminal: real ? provider.id : DEVICE });
    t.startPayment('card');
    // Long enough for the request to be well and truly out.
    await vi.advanceTimersByTimeAsync(3000);
    return t;
  }
  const approve = deviceTerminal.startPayment;
  const cancel = deviceTerminal.cancel;
  afterEach(() => Object.assign(deviceTerminal, { startPayment: approve, cancel }));

  it.each(terminals.map((p) => ({ id: p.id, provider: p })))('$id: Complete by hand records the sale within the bound', async ({ provider }) => {
    const t = await stuckOnTerminal(provider);
    void t.completeByHand();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.payment.phase).toBe('confirm');
    void t.confirmPayment();
    await vi.advanceTimersByTimeAsync(BOUND_MS);
    expect(t.paid, `by hand still waiting on: ${net.calls.join(', ')}`).toHaveLength(1);
    expect(sales[0]!.payment).toMatchObject({ method: 'card', provider: 'manual' });
  });

  it('a retried card waits its turn - the terminal never has two requests at once', async () => {
    const answers: ((approved: boolean) => void)[] = [];
    deviceTerminal.startPayment = () => new Promise((resolve) => answers.push((approved) => resolve({ approved, provider: 'mypos-go2' })));
    const t = await open({ terminal: DEVICE });
    t.startPayment('card');
    await vi.advanceTimersByTimeAsync(10);
    void t.retryCard();
    await vi.advanceTimersByTimeAsync(BOUND_MS);
    // The first request has not answered: the retry is held back, not sent on top of it.
    expect(answers).toHaveLength(1);
    answers[0]!(false);
    await vi.advanceTimersByTimeAsync(10);
    expect(answers).toHaveLength(2);
    answers[1]!(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(t.paid).toHaveLength(1);
    expect(sales).toHaveLength(1);
  });

  it.each(terminals.map((p) => ({ id: p.id, provider: p })))('$id: Cancel, then cash, records the sale within the bound', async ({ provider }) => {
    const t = await stuckOnTerminal(provider);
    void t.cancelPayment();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.payment.phase).toBe('idle');
    await confirm('cash')(t);
    await vi.advanceTimersByTimeAsync(BOUND_MS);
    expect(t.paid, `cash still waiting on: ${net.calls.join(', ')}`).toHaveLength(1);
    expect(sales[0]!.payment.method).toBe('cash');
  });
});
