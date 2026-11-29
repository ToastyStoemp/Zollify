<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { CURRENCY_COINS, WAITING_CASH_EVENT, denominationsFor, fmtPrice, readWaitingCash, round2, seesSalesTotals, waitingCashKey, type WaitingCashExpense } from '@zollify/shared';
import {
  activeEventId,
  authFetch,
  requestAutoBackup,
  currentAccount,
  getSalesEvent,
  transactionsOfEvent,
  testEvent,
  visibleEvents,
} from '@zollify/platform';
import { cashOutItems, cashSpentFor, expectedInBox, isProvisional, loadCashSpent, type CashSpent } from '../lib/cash-spent';

/**
 * Cash up.
 *
 * The question at the end of a convention is narrow: how much cash should be
 * in the box, how much actually is, and what is the difference. Card takings
 * are shown for completeness but never counted - the terminal's own settlement
 * is the authority there, not this screen.
 *
 * With staff on separate accounts each person counts their own drawer: staff
 * see only their own sales here, owners and admins can pick anyone or all.
 */

const eventId = ref<string>(activeEventId.value ?? visibleEvents.value[0]?.id ?? '');
const counted = ref<Map<number, number>>(new Map());
const float = ref(0);

// The float is remembered per event on this device: it is set once in the
// morning and must still be there at the evening count.
const floatKey = (id: string) => `zollify.cashup.float.${id}`;
function loadFloat(id: string): number {
  try {
    return Number(localStorage.getItem(floatKey(id))) || 0;
  } catch {
    return 0;
  }
}
watch(
  float,
  (v) => {
    if (!eventId.value) return;
    try {
      localStorage.setItem(floatKey(eventId.value), String(v || 0));
    } catch {
      /* no storage */
    }
  },
);

const isStaff = computed(() => currentAccount.value?.role === 'member');
/**
 * Without the owner's leave to see totals, staff cash up blind: they count
 * the box and hand over the figure, and only the owner sees what it should
 * have been.
 */
const blind = computed(() => !seesSalesTotals(currentAccount.value));
/** '' = everyone; otherwise a user id. Staff are always themselves. */
const seller = ref<string>(isStaff.value ? (currentAccount.value?.userId ?? '') : '');
// On a shared till the person changes under this screen: staff always see their own.
watch(
  () => currentAccount.value?.userId,
  () => (seller.value = isStaff.value ? (currentAccount.value?.userId ?? '') : ''),
);
const sellers = computed(() => {
  const seen = new Map<string, string>();
  for (const tx of eventSales.value) if (tx.soldBy) seen.set(tx.soldBy.userId, tx.soldBy.email ?? 'Unknown');
  return [...seen.entries()].map(([id, email]) => ({ id, email })).sort((a, b) => a.email.localeCompare(b.email));
});
const bySeller = (tx: { soldBy?: { userId: string } }): boolean => !seller.value || tx.soldBy?.userId === seller.value;
/** The event's sales - its test sales when it is the test event, so a till in test mode can practise the count too. */
const eventSales = computed(() => (eventId.value ? transactionsOfEvent(eventId.value) : []));

const sales = computed(() =>
  eventSales.value.filter((tx) => !tx.revertedAt && bySeller(tx)),
);

const currency = computed(
  () => sales.value[0]?.currency ?? getSalesEvent(eventId.value)?.currency ?? currentAccount.value?.profile.defaultCurrency ?? 'CHF',
);

/** Notes and coins for the event's currency, largest first. */
const denominations = computed(() => denominationsFor(currency.value));

/** Nothing typed yet: the difference is not a finding, just arithmetic. */
const hasCounted = computed(() => counted.value.size > 0 || float.value > 0);

const takings = computed(() => {
  let cash = 0;
  let card = 0;
  /** What the terminal settled, per currency, for cards charged in another currency than the sale (cards in base). */
  const settled = new Map<string, number>();
  for (const tx of sales.value) {
    for (const leg of tx.payments) {
      if (leg.kind === 'cash') cash += leg.amount;
      else card += leg.amount;
      if (leg.kind !== 'cash' && leg.settled) settled.set(leg.settled.currency, (settled.get(leg.settled.currency) ?? 0) + leg.settled.amount);
    }
  }
  return {
    cash: round2(cash),
    card: round2(card),
    total: round2(cash + card),
    settled: [...settled].map(([cur, amount]) => fmtPrice(round2(amount), cur)).join(' + '),
  };
});

const reverted = computed(() =>
  round2(
    eventSales.value
      .filter((tx) => tx.revertedAt && bySeller(tx))
      .reduce((n, tx) => n + tx.total, 0),
  ),
);

const countedTotal = computed(() =>
  round2([...counted.value.entries()].reduce((sum, [value, qty]) => sum + value * qty, 0)),
);

/**
 * Cash paid out of this event's box for expenses (the ledger's, through the tax module, when it is
 * on): what the box should hold is less that. A helper sees only the cash they paid; the owner
 * sees all of it, or the one whose drawer is being counted.
 */
const spent = ref<CashSpent | null>(null);
async function readSpent(id: string): Promise<void> {
  const accountId = currentAccount.value?.accountId;
  const next: CashSpent = id && accountId ? await loadCashSpent(authFetch, accountId, id) : { kind: 'off' };
  // Switching events while this loads must not leave the last event's expenses on this one.
  if (id === eventId.value) spent.value = next;
}
watch(
  eventId,
  (id) => {
    spent.value = null;
    void readSpent(id);
  },
  { immediate: true },
);
/**
 * Cash this device paid out and has not sent yet (a quick expense typed in offline), or sent a
 * moment ago: counted as it will be once the server has it. It changes as the queue sends; the
 * server's figure is read again then, quietly, without clearing what is on screen.
 */
const local = ref<WaitingCashExpense[]>([]);
const readLocal = (): void => {
  const accountId = currentAccount.value?.accountId;
  local.value = accountId ? readWaitingCash(accountId) : [];
};
readLocal();
watch(() => currentAccount.value?.accountId, readLocal);
const onLocalChange = (): void => {
  readLocal();
  if (eventId.value) void readSpent(eventId.value);
};
const onStorage = (e: StorageEvent): void => {
  const accountId = currentAccount.value?.accountId;
  if (accountId && e.key === waitingCashKey(accountId)) onLocalChange();
};
window.addEventListener(WAITING_CASH_EVENT, onLocalChange);
window.addEventListener('storage', onStorage);
onBeforeUnmount(() => {
  // Counted the box and left: the event day is over - an automatic backup follows once the till is quiet.
  if (hasCounted.value) requestAutoBackup('day-end');
  window.removeEventListener(WAITING_CASH_EVENT, onLocalChange);
  window.removeEventListener('storage', onStorage);
});
const cashSpent = computed(() => cashSpentFor(cashOutItems(spent.value ?? { kind: 'unknown' }, local.value, eventId.value), seller.value, currency.value));
const spentLine = (e: { vendor: string; category: string; amount: number; waiting: boolean }): string => `${e.vendor || e.category} ${fmtPrice(e.amount, currency.value)}${e.waiting ? ' (waiting to sync)' : ''}`;
/** The expected amount rests on an old expense figure, or on none: shown as provisional, never as a firm number. */
const provisional = computed(() => spent.value === null || isProvisional(spent.value));
const spentAsOf = computed(() => (spent.value?.kind === 'stale' ? new Date(spent.value.at).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : ''));

/** What should be in the box: the float you started with, plus the cash taken, less the cash paid out for expenses. */
const expected = computed(() => expectedInBox(float.value, takings.value.cash, cashSpent.value.total));

const variance = computed(() => round2(countedTotal.value - expected.value));

// Counting is per event, so switching events must not carry a count across.
watch(
  eventId,
  (id) => {
    counted.value = new Map();
    float.value = id ? loadFloat(id) : 0;
  },
  { immediate: true },
);

function setCount(value: number, qty: number): void {
  const next = new Map(counted.value);
  if (qty > 0) next.set(value, Math.floor(qty));
  else next.delete(value);
  counted.value = next;
}

function label(value: number): string {
  return value < 1 ? `${Math.round(value * 100)}c` : String(value);
}

function isCoin(value: number): boolean {
  return CURRENCY_COINS[currency.value]?.includes(value) ?? false;
}
</script>

<template>
  <section class="cashup">
    <header>
      <h1>Cash up</h1>
      <label class="scope">
        <span>Event</span>
        <select v-model="eventId">
          <option value="">Pick an event</option>
          <option v-for="event in visibleEvents" :key="event.id" :value="event.id">
            {{ event.name }}{{ event.id === activeEventId ? ' (active)' : '' }}
          </option>
          <option v-if="testEvent" :value="testEvent.id">{{ testEvent.name }} (test)</option>
        </select>
      </label>
      <label v-if="!isStaff && sellers.length" class="scope">
        <span>Sold by</span>
        <select v-model="seller">
          <option value="">Everyone</option>
          <option v-for="s in sellers" :key="s.id" :value="s.id">{{ s.email }}</option>
        </select>
      </label>
      <p v-else-if="isStaff" class="hint">Your sales only - {{ currentAccount?.email }}.</p>
    </header>

    <p v-if="!eventId" class="empty">Pick an event to cash up.</p>

    <template v-else>
      <p v-if="blind" class="hint">Count the box and give the counted total to the owner - takings and the expected amount are kept for them.</p>
      <ul v-if="!blind" class="totals">
        <li>
          <span class="label">Cash taken</span>
          <strong>{{ fmtPrice(takings.cash, currency) }}</strong>
        </li>
        <li>
          <span class="label">Card taken</span>
          <strong>{{ fmtPrice(takings.card, currency) }}</strong>
          <span class="sub">{{ takings.settled ? `the terminal settled ${takings.settled} - compare with its end-of-day slip` : 'settled by the terminal' }}</span>
        </li>
        <li>
          <span class="label">Total</span>
          <strong>{{ fmtPrice(takings.total, currency) }}</strong>
          <span class="sub">{{ sales.length }} sale{{ sales.length === 1 ? '' : 's' }}</span>
        </li>
        <li v-if="reverted > 0">
          <span class="label">Reverted</span>
          <strong class="bad">{{ fmtPrice(reverted, currency) }}</strong>
        </li>
        <li v-if="spent === null && !cashSpent.items.length">
          <span class="label">Cash spent on expenses</span>
          <strong class="pending">Checking…</strong>
        </li>
        <li v-else-if="spent === null || spent.kind === 'unknown'" class="provisional">
          <span class="label">Cash spent on expenses</span>
          <strong v-if="cashSpent.items.length" class="bad">−{{ fmtPrice(cashSpent.total, currency) }}</strong>
          <strong v-else class="pending">Unknown</strong>
          <span v-if="cashSpent.items.length" class="sub">{{ cashSpent.items.map(spentLine).join(' · ') }}</span>
          <span class="sub">{{ cashSpent.items.length ? 'what this device paid out - anything else is unknown without a connection' : 'unknown without a connection - not taken off the expected amount' }}</span>
        </li>
        <li v-else-if="cashSpent.items.length || spent.kind === 'stale'" :class="{ provisional: spent.kind === 'stale' }">
          <span class="label">Cash spent on expenses</span>
          <strong class="bad">−{{ fmtPrice(cashSpent.total, currency) }}</strong>
          <span class="sub">{{ cashSpent.items.map(spentLine).join(' · ') }}<template v-if="cashSpent.otherCurrency"> · {{ cashSpent.otherCurrency }} in another currency not taken off</template></span>
          <span v-if="spent.kind === 'stale'" class="sub stale">as of {{ spentAsOf }} - not updated, no connection</span>
        </li>
      </ul>

      <div class="count">
        <h2>Count the box</h2>
        <label class="float">
          <span>Opening float</span>
          <input v-model.number="float" type="number" min="0" step="0.01" />
        </label>

        <div class="denoms">
          <label v-for="value in denominations" :key="value" :class="{ coin: isCoin(value) }">
            <span>{{ label(value) }}</span>
            <input
              type="number"
              min="0"
              :value="counted.get(value) ?? 0"
              :aria-label="`Count of ${label(value)}`"
              @input="setCount(value, Number(($event.target as HTMLInputElement).value))"
            />
          </label>
        </div>

        <dl class="result">
          <dt>Counted</dt>
          <dd>{{ fmtPrice(countedTotal, currency) }}</dd>

          <template v-if="!blind">
          <dt>Expected</dt>
          <dd :class="{ provisional }">{{ fmtPrice(expected, currency) }}<template v-if="provisional && spent !== null"> · provisional - cash spent {{ spent.kind === 'unknown' ? 'unknown' : `as of ${spentAsOf}` }}</template></dd>

          <dt>Difference</dt>
          <!-- Shown signed, never as an absolute: over and short are different
               problems and reading them the same way hides one of them. -->
          <dd v-if="!hasCounted" class="pending">Count the box to compare.</dd>
          <dd v-else :class="{ bad: variance !== 0, good: variance === 0 }">
            {{ variance > 0 ? '+' : '' }}{{ fmtPrice(variance, currency) }}
            <template v-if="variance === 0"> · balanced</template>
            <template v-else-if="variance > 0"> · over</template>
            <template v-else> · short</template>
            <template v-if="provisional"> (provisional)</template>
          </dd>
          </template>
        </dl>
      </div>
    </template>
  </section>
</template>

<style scoped>
.cashup { display: flex; flex-direction: column; gap: 1rem; }
header { display: flex; align-items: center; justify-content: space-between; gap: 1rem; flex-wrap: wrap; }
h1 { margin: 0; font-size: 1.35rem; }
h2 { margin: 0; font-size: 1.05rem; }
.scope { display: flex; align-items: center; gap: .5rem; font-size: .875rem; }
.hint { margin: 0; color: var(--zfy-muted, #5a6472); font-size: .82rem; }
.empty { color: var(--zfy-muted, #5a6472); margin: 0; }
.totals { list-style: none; margin: 0; padding: 0; display: flex; gap: .75rem; flex-wrap: wrap; }
.totals li { border: 1px solid var(--zfy-line, #d6dde4); border-radius: 10px; padding: .6rem .9rem; background: var(--zfy-surface, #fff); display: flex; flex-direction: column; min-width: 9rem; }
.totals .label { font-size: .75rem; letter-spacing: .06em; color: var(--zfy-muted, #5a6472); }
.totals strong { font-size: 1.2rem; font-variant-numeric: tabular-nums; }
.totals .sub { font-size: .75rem; color: var(--zfy-muted, #5a6472); }
.count { border: 1px solid var(--zfy-line, #d6dde4); border-radius: 12px; padding: 1rem; background: var(--zfy-surface, #fff); display: flex; flex-direction: column; gap: .75rem; max-width: 34rem; }
.float { display: flex; align-items: center; gap: .5rem; font-size: .875rem; }
.float input { width: 8rem; }
.denoms { display: grid; grid-template-columns: repeat(auto-fill, minmax(7.5rem, 1fr)); gap: .4rem; }
.denoms label { display: flex; align-items: center; gap: .4rem; font-size: .875rem; }
.denoms label > span { min-width: 2.4rem; font-variant-numeric: tabular-nums; }
.denoms label.coin > span { color: var(--zfy-muted); }
.pending { color: var(--zfy-muted); font-weight: 400; }
.denoms input { width: 100%; text-align: right; }
.result { display: grid; grid-template-columns: 8rem 1fr; gap: .3rem 1rem; margin: 0; border-top: 1px solid var(--zfy-line, #d6dde4); padding-top: .75rem; font-variant-numeric: tabular-nums; }
.result dt { color: var(--zfy-muted, #5a6472); font-size: .875rem; }
.result dd { margin: 0; font-weight: 600; }
.bad { color: var(--zfy-danger, #c6512f); }
.good { color: var(--zfy-accent-ink, #0a5a4a); }
.totals li.provisional { border-style: dashed; }
.totals .stale, dd.provisional { color: var(--zfy-warning-ink, #8a5a00); }
</style>
