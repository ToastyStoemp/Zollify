import { computed, reactive, ref, type Ref } from 'vue';
import type { SalesEvent } from '@zollify/shared';
import { cashShortcutAmounts, round2, splitCashPortionAmounts } from '@zollify/shared';
import type { SaleEvent } from '@zollify/sdk';
import { GIVEN_AWAY, cancelCheckout, cardFx, cardRateMissing, cardSettlement, checkout, isConverting, itemCount, noCardRateText, refreshFx, total } from '../cart';
import { singleFlight } from '../lib/single-flight';
import type { PaymentProvider } from '../payments/provider';
import { sdk } from '../runtime';
import { useTillMoney } from './useTillMoney';
import type { Toast } from './useToast';

/** How old the till's rate may get before a payment asks for a newer one (in the background). */
const RATE_REFRESH_AFTER_MS = 3_600_000;

export type Phase = 'idle' | 'confirm' | 'terminal' | 'failed' | 'needsLogin';
export interface PaymentState {
  phase: Phase;
  method: string;
  total: number;
  cashReceived: string;
  splitCash: string;
  splitCard: string;
  error: string;
}

export interface PaymentFlowDeps {
  toast: Toast;
  activeEvent: Readonly<Ref<SalesEvent | null>>;
  /** Sell 🔒 without force: nothing may be rung up at this event. */
  sellBlocked: Readonly<Ref<boolean>>;
  lockedBy: Readonly<Ref<string>>;
  provider: Readonly<Ref<PaymentProvider>>;
  providerId: Readonly<Ref<string>>;
  hasTerminal: Readonly<Ref<boolean>>;
  refreshTerminalStatus: () => Promise<void>;
  /** The sale went through (or, with `test`, went through the motions): the till takes it from here. */
  onPaid: (sale: SaleEvent, message: string, test?: boolean) => void;
}

/**
 * The payment sheet's state machine: idle -> confirm (cash, split, by hand)
 * or -> terminal -> failed / needsLogin, and back to idle when the sale is
 * recorded or cancelled. The sale itself is cart.ts' checkout().
 */
export function usePaymentFlow({ toast, activeEvent, sellBlocked, lockedBy, provider, providerId, hasTerminal, refreshTerminalStatus, onPaid }: PaymentFlowDeps) {
  const { currency } = useTillMoney();
  const payment = reactive<PaymentState>({ phase: 'idle', method: 'cash', total: 0, cashReceived: '', splitCash: '', splitCard: '', error: '' });

  const cashShortcuts = computed(() => (payment.method === 'cash' ? cashShortcutAmounts(payment.total, currency.value) : []));
  const splitCashShortcuts = computed(() => splitCashPortionAmounts(Math.max(0, payment.total - (Number(payment.splitCard) || 0)), currency.value));
  const change = computed(() => round2((Number(payment.cashReceived) || 0) - payment.total));
  const splitState = computed(() => {
    const cash = Number(payment.splitCash) || 0;
    const card = Number(payment.splitCard) || 0;
    const rem = round2(payment.total - cash - card);
    if (rem > 0.001) return { ok: false, label: 'Remaining', amount: rem, cls: 'bad' };
    if (rem < -0.001) return { ok: false, label: 'Over by', amount: -rem, cls: 'warn' };
    return { ok: cash > 0 || card > 0, label: 'Paid', amount: cash + card, cls: 'good' };
  });
  const confirmDisabled = computed(() => {
    if (payment.method === 'cash') return (Number(payment.cashReceived) || 0) < payment.total - 0.001;
    if (payment.method === 'split') return !splitState.value.ok;
    return false;
  });
  const title = computed(() => ({ cash: 'Cash payment', card: 'Card payment', split: 'Split payment', [GIVEN_AWAY]: 'Give away' })[payment.method] ?? `${payment.method} payment`);
  /** A cart that comes to nothing (a 100% discount): there is nothing to pay, so it is given away instead. */
  const givesAway = computed(() => itemCount.value > 0 && Math.abs(total.value) < 0.005);

  function startPayment(method: string): void {
    // A card payment is on its way to the terminal or on it (see cardStart, liveRun).
    if (cardStart.busy || liveRun) return;
    if (!itemCount.value) return;
    if (!activeEvent.value) return toast('Pick an active event first (Events).', 'bad');
    if (sellBlocked.value) return toast(`Sell 🔒 - ${lockedBy.value} took this event's leftovers.`, 'bad');
    payment.method = method;
    payment.total = total.value;
    payment.cashReceived = payment.total.toFixed(2);
    payment.splitCash = '';
    payment.splitCard = '';
    payment.error = '';
    logSent.value = false;
    // Keep the day's rate (the card's, and the one recorded with the sale) current
    // through a long day. In the background: this sale goes ahead on the rate the till has.
    if (isConverting.value && Date.now() - cardFx.at > RATE_REFRESH_AFTER_MS) void refreshFx();
    // No market rate on the device yet: the card goes ahead in the event's currency, and the seller is told.
    if (method === 'card' && cardRateMissing.value) toast(noCardRateText());
    if (method === 'card' && hasTerminal.value) {
      cardStart.run();
      return;
    }
    payment.phase = 'confirm';
  }

  /** A reader that needs an interactive sign-in (SumUp) and isn't signed in gets a connect-or-choose screen instead of a failing terminal call. */
  async function beginCardPayment(): Promise<void> {
    try {
      if (await provider.value.needsLogin?.()) {
        payment.phase = 'needsLogin';
        return;
      }
    } catch {
      /* if the check itself fails, let the terminal report it */
    }
    startTerminalRun();
  }
  // The sign-in check takes a moment and the pay buttons stay on screen for it.
  // A second tap in that gap would send a second request to the terminal, which
  // refuses it, and the screen would say "failed" over a payment still running.
  const cardStart = singleFlight(beginCardPayment);

  // The same holds for as long as the terminal works on it: the run is guarded
  // from its start until it is over or the seller leaves it (Cancel, by hand,
  // retry). Leaving lets go at once, without waiting for a terminal that may
  // never answer, so the next payment can start straight away.
  let liveRun: symbol | null = null;
  function startTerminalRun(): void {
    const run = Symbol('terminal run');
    liveRun = run;
    payment.phase = 'terminal';
    void runTerminal().finally(() => {
      if (liveRun === run) liveRun = null;
    });
  }
  function leaveTerminalRun(): void {
    liveRun = null;
  }
  async function connectReader(): Promise<void> {
    const p = provider.value;
    if (!p.configure) return;
    try {
      await p.configure();
    } catch (err) {
      return toast(err instanceof Error ? err.message : String(err), 'bad');
    }
    if (await p.needsLogin?.()) return toast(`Still not signed in to ${p.label}`, 'bad');
    void refreshTerminalStatus();
    startTerminalRun();
  }

  // ── Support: send the diagnostic log straight from a failed payment ─────────
  const sendingLog = ref(false);
  const logSent = ref(false);
  async function sendLog(): Promise<void> {
    sendingLog.value = true;
    try {
      await sdk().diagnostics.sendLog('payment-failed');
      logSent.value = true;
    } catch (err) {
      toast(`Send failed: ${err instanceof Error ? err.message : String(err)}`, 'bad');
    } finally {
      sendingLog.value = false;
    }
  }

  async function runTerminal(): Promise<void> {
    const outcome = await checkout(crypto.randomUUID(), { method: 'card', terminal: { providerId: providerId.value } });
    if (outcome.cancelled || payment.phase !== 'terminal') return;
    if (outcome.approved) onPaid(outcome.sale!, `Card approved${outcome.sale?.payment.cardBrand ? ` · ${outcome.sale.payment.cardBrand}` : ''}`, outcome.test);
    else {
      payment.error = outcome.error ?? 'Card payment declined';
      payment.phase = 'failed';
    }
  }

  // Leaving a live terminal request behind - for a retry or to record the card
  // by hand - cancels it first, so a late approval can't record a second sale.
  async function retryCard(): Promise<void> {
    leaveTerminalRun();
    await cancelCheckout();
    startTerminalRun();
  }
  // By hand and Cancel give the request up at once (cancelCheckout does that
  // before its first await) and do not wait for the terminal to hear of it:
  // an online terminal is told over the network, and on a stalled connection
  // that would hold the sheet - and the cash sale after it - for half a minute.
  function completeByHand(): void {
    leaveTerminalRun();
    void cancelCheckout();
    payment.phase = 'confirm';
    payment.method = 'card';
  }

  async function confirmPayment(): Promise<void> {
    let legs: { kind: 'cash' | 'card'; amount: number }[] | undefined;
    if (payment.method === 'split') {
      legs = [
        { kind: 'cash' as const, amount: Math.max(0, Number(payment.splitCash) || 0) },
        { kind: 'card' as const, amount: Math.max(0, Number(payment.splitCard) || 0) },
      ]
        .filter((l) => l.amount > 0)
        .map((l) => {
          const settled = l.kind === 'card' ? cardSettlement(l.amount) : null;
          return settled ? { ...l, settled } : l;
        });
    }
    // A split's card leg goes on the terminal when there is one; the Confirm
    // button is disabled while the terminal works (cart.busy) and Cancel aborts it.
    const cardLeg = legs?.find((l) => l.kind === 'card');
    const onTerminal = hasTerminal.value && !!cardLeg;
    const outcome = await checkout(crypto.randomUUID(), {
      method: payment.method,
      legs,
      cashReceived: payment.method === 'cash' ? Number(payment.cashReceived) || undefined : undefined,
      terminal: onTerminal ? { providerId: providerId.value, amount: cardLeg!.amount } : undefined,
    });
    if (outcome.cancelled) return;
    if (!outcome.approved) return toast(outcome.error ?? 'Could not record the sale.', 'bad');
    const count = outcome.sale!.lines.reduce((s, l) => s + l.qty, 0);
    const items = `${count} item${count === 1 ? '' : 's'}`;
    onPaid(outcome.sale!, payment.method === GIVEN_AWAY ? `Given away - ${items}` : `Payment confirmed - ${items} sold`, outcome.test);
  }

  function cancelPayment(): void {
    leaveTerminalRun();
    void cancelCheckout();
    payment.phase = 'idle';
  }

  return {
    payment, cashShortcuts, splitCashShortcuts, change, splitState, confirmDisabled, title, givesAway, sendingLog, logSent,
    startPayment, connectReader, sendLog, retryCard, completeByHand, confirmPayment, cancelPayment,
  };
}
export type PaymentFlow = ReturnType<typeof usePaymentFlow>;
