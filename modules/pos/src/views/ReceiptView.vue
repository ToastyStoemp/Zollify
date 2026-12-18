<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { fmtPrice, receiptDateTime } from '@zollify/shared';
import { GIVEN_AWAY, GIVEN_AWAY_LABEL } from '../lib/given-away';
import { paymentLabel, receiptAmounts, receiptSeller, receiptVat, vatRateLabel, printReceipt, printableReceipt, printingAvailable } from '../receipt';
import { sdk } from '../runtime';
import { QrCode, receiptUrl as receiptUrlFor, liveSaleLineLinks, type PrintState } from '../lib/after-sale';
import { screenLogo } from '../lib/branding';
import AfterSaleOverlay from '../components/AfterSaleOverlay.vue';

const props = defineProps<{ saleId?: string }>();

/**
 * Looked up live, not once on mount: a sale made on the phone reaches the
 * laptop through sync, and a laptop opened straight onto this page may mount
 * before that sync has landed. History already lists the sale by then; the
 * receipt used to refuse it with "can only be reprinted where the sale was
 * recorded". Any device that has the sale can print its receipt.
 */
const tx = computed(() => (props.saleId ? sdk().data.transactions.get(props.saleId) ?? null : null));
const event = computed(() => (tx.value?.eventId ? sdk().data.events.get(tx.value.eventId) : undefined));
const eventName = computed(() => event.value?.name ?? '');
/** Shown once a sync has had a fair chance; before that the sale may simply not have arrived yet. */
const waited = ref(false);
onMounted(() => window.setTimeout(() => (waited.value = true), 4000));
const canPrintNatively = ref(false);
const message = ref<string | null>(null);
const failed = ref(false);
const router = useRouter();

/** The seller block, as on paper and on the customer's online receipt. */
const seller = ref<{ text: string; heading?: boolean }[]>([]);
watch(
  tx,
  async (sale) => {
    seller.value = sale ? await receiptSeller(sale, event.value?.venue?.country).catch(() => []) : [];
  },
  { immediate: true },
);

/**
 * Opened from History (or the till's last-sale bar), a past sale shows the
 * same card as right after the sale: amount, QR to the online receipt and the
 * print buttons. Closing it goes back where it came from; "Full receipt"
 * stays here on the paper copy.
 */
const showCard = ref(true);
const logo = ref<string | undefined>();
const printState = ref<PrintState>('idle');

/**
 * Rendered from the recorded transaction rather than the cart.
 *
 * The cart is cleared the moment a sale completes, and a receipt reprinted
 * later must show what was actually sold - so the stored row is the only
 * honest source.
 */
onMounted(async () => {
  canPrintNatively.value = await printingAvailable().catch(() => false);
  logo.value = await screenLogo().catch(() => undefined);
});

const lines = computed(() => tx.value?.items ?? []);
/** Lines at the till's price and each discount, in what the customer paid - matches the printed copy. */
const breakdown = computed(() => (tx.value ? receiptAmounts(tx.value) : { lines: [], discounts: [] }));
const subtotal = computed(() => breakdown.value.lines.reduce((s, a) => s + Math.round(a * 100), 0) / 100);
/** VAT per rate, lettered when a sale has more than one - as on the printed copy. */
const vatRows = computed(() => (tx.value ? receiptVat(tx.value) : []));
const letterFor = (i: number): string => {
  if (vatRows.value.length < 2) return '';
  const rate = tx.value?.tax?.rates[i];
  return vatRows.value.find((r) => r.rate === rate)?.letter ?? '';
};
/** The customer's online receipt, for one who asks after the fact. A cancelled sale gets none. */
const receiptUrl = computed(() => (QrCode && !tx.value?.revertedAt && receiptUrlFor(tx.value?.receiptToken)) || '');
/** Pages the sale's lines point the customer to - a commission to follow, say. */
const lineLinks = ref<{ label: string; url: string }[]>([]);
watch(
  () => tx.value,
  async (sale) => {
    lineLinks.value = QrCode && sale ? await liveSaleLineLinks(sale) : [];
  },
  { immediate: true },
);
/**
 * Dates as the country of the sale writes them, as on the printed copy - not
 * the browser's locale, which put US month-first dates on receipts in Europe.
 */
const saleCountry = computed(
  () => tx.value?.tax?.country || event.value?.venue?.country || sdk().account()?.profile.artist?.countryOfOrigin,
);
const stamp = (ts: number): string => {
  const { date, time } = receiptDateTime(ts, saleCountry.value);
  return `${date}, ${time}`;
};
const caption = computed(() => {
  if (!tx.value) return '';
  return [eventName.value, stamp(tx.value.timestamp)].filter(Boolean).join(' · ');
});

function closeCard(): void {
  // Came from somewhere in the app (History, the till): go back there.
  if ((window.history.state as { back?: string | null } | null)?.back) router.back();
  else showCard.value = false;
}

/**
 * "Cash", "Card · Visa", "Cash EUR 20.00, Card EUR 15.00" for a split - the
 * method, never the terminal driver's id. The card brand is the one detail
 * worth a customer's eye; a settlement in another currency is on the printed
 * copy too.
 */
const paidWith = computed(() => {
  const sale = tx.value;
  if (!sale) return '';
  const legs = sale.payments ?? [];
  if (!legs.length && sale.method === GIVEN_AWAY) return GIVEN_AWAY_LABEL;
  return legs
    .map((leg) =>
      [
        legs.length > 1 ? `${paymentLabel(sale, leg)} ${fmtPrice(leg.amount, sale.currency)}` : paymentLabel(sale, leg),
        leg.cardBrand,
        leg.settled ? `charged ${fmtPrice(leg.settled.amount, leg.settled.currency)}` : '',
      ]
        .filter(Boolean)
        .join(' · '),
    )
    .join(', ');
});

/**
 * Prints through the thermal printer when there is one, and falls back to the
 * browser otherwise - a booth on a laptop still needs to hand over a receipt.
 */
async function print(): Promise<void> {
  message.value = null;
  failed.value = false;

  if (!tx.value) return;

  if (!canPrintNatively.value) {
    window.print();
    return;
  }
  if (printState.value === 'printing') return;

  printState.value = 'printing';
  try {
    const receiptLines = await printableReceipt(tx.value, eventName.value, sdk().data.events.get(tx.value.eventId)?.venue?.country);
    const result = await printReceipt(receiptLines);
    failed.value = !result.printed;
    printState.value = result.printed ? 'printed' : 'failed';
    message.value = result.printed ? 'Printed.' : (result.error ?? 'The printer did not respond.');
  } catch (err) {
    failed.value = true;
    printState.value = 'failed';
    message.value = err instanceof Error ? err.message : 'Could not print that receipt.';
  }
}
</script>

<template>
  <section class="receipt">
    <header class="bar">
      <h1>Receipt</h1>
      <div class="bar-actions">
        <button v-if="tx && !showCard" type="button" @click="showCard = true">Show QR</button>
        <button type="button" :disabled="!tx || printState === 'printing'" @click="print">
          {{ canPrintNatively ? 'Print' : 'Print (browser)' }}
        </button>
      </div>
    </header>

    <p v-if="!tx && !waited" class="empty">Looking for this sale…</p>
    <p v-else-if="!tx" class="empty">
      That sale isn't on this device yet. It appears here once a sync has brought it across - any device that
      shows it in History can print its receipt.
    </p>
    <p v-if="message" :class="['result', { bad: failed }]" role="status">{{ message }}</p>

    <article v-if="tx" class="paper">
      <div v-if="seller.length" class="seller">
        <p v-for="(s, i) in seller" :key="i" :class="{ heading: s.heading }">{{ s.text }}</p>
      </div>
      <p class="event">{{ eventName || 'No event' }}</p>
      <p class="when">{{ stamp(tx.timestamp) }}</p>

      <ul class="items">
        <li v-for="(item, i) in lines" :key="i">
          <span class="qty">{{ item.qty }}×</span>
          <span class="title">
            {{ item.title }}
            <template v-if="item.variantLabel"> · {{ item.variantLabel }}</template>
          </span>
          <span class="amount">{{ fmtPrice(breakdown.lines[i] ?? item.lineTotal, tx.currency) }}<template v-if="letterFor(i)"> {{ letterFor(i) }}</template></span>
        </li>
      </ul>

      <p v-if="breakdown.discounts.length" class="row subtotal"><span>Subtotal</span><span>{{ fmtPrice(subtotal, tx.currency) }}</span></p>
      <p v-for="(discount, i) in breakdown.discounts" :key="i" class="row discount">
        <span>{{ discount.name }}</span>
        <span>−{{ fmtPrice(discount.amount, tx.currency) }}</span>
      </p>

      <p class="row total">
        <span>Total</span>
        <strong>{{ fmtPrice(tx.total, tx.currency) }}</strong>
      </p>

      <template v-for="r in vatRows" :key="r.rate">
        <p class="row vat"><span>{{ vatRows.length > 1 ? `${r.letter} ` : '' }}incl. VAT {{ vatRateLabel(r.rate) }}</span><span>{{ fmtPrice(r.vat, tx.currency) }}</span></p>
        <p class="row vat net"><span>net</span><span>{{ fmtPrice(r.net, tx.currency) }}</span></p>
      </template>
      <p v-if="tx.tax?.exempt && tx.tax.note" class="exempt">{{ tx.tax.note }}</p>
      <p v-if="tx.tax?.exempt && tx.tax.exNumber" class="exempt">EX: {{ tx.tax.exNumber }}</p>

      <p class="row paid"><span>Paid</span><span>{{ paidWith }}</span></p>
      <p v-if="tx.testRun" class="reverted">TEST - made in test mode, nothing was paid</p>
      <p v-if="tx.revertedAt" class="reverted">Reverted {{ stamp(tx.revertedAt) }}</p>
      <p class="ref">Receipt {{ tx.receiptNumber ?? tx.id.slice(-8) }}</p>
    </article>

    <div v-if="receiptUrl" class="online">
      <component :is="QrCode" :value="receiptUrl" :size="160" label="QR code for the online receipt" />
      <p>
        Online receipt - the customer scans this to keep a copy. It opens once this sale has synced.
        <a :href="receiptUrl" target="_blank" rel="noopener noreferrer">Open it as the customer sees it</a>
      </p>
    </div>
    <div v-for="link in lineLinks" :key="link.url" class="online follow">
      <component :is="QrCode" :value="link.url" :size="160" :label="`QR code: ${link.label}`" />
      <p><strong>{{ link.label }}</strong><span class="hint"> - printed on the receipt too, and linked from the online one.</span></p>
    </div>

    <AfterSaleOverlay
      v-if="tx && showCard"
      :caption="caption"
      :total="fmtPrice(tx.total, tx.currency)"
      :receipt-url="receiptUrl || undefined"
      :logo="logo"
      :warning="tx.revertedAt ? 'This sale was cancelled' : undefined"
      :can-print="true"
      :print="printState"
      :print-label="canPrintNatively ? 'Print receipt' : 'Print (browser)'"
      secondary-label="Full receipt"
      @print="print"
      @close="closeCard"
      @secondary="showCard = false"
    />
  </section>
</template>

<style scoped>
.receipt { display: flex; flex-direction: column; gap: 1rem; }
.bar { display: flex; align-items: center; justify-content: space-between; gap: 1rem; }
.bar-actions { display: flex; gap: .5rem; }
h1 { font-size: 1.25rem; margin: 0; }
.empty { color: var(--zfy-muted, #5a6472); margin: 0; }
.result { margin: 0; color: var(--zfy-accent-ink, #0a5a4a); }
.result.bad { color: var(--zfy-danger, #c6512f); }

/* Sized to 58mm thermal paper so the on-screen copy matches what prints. */
.paper {
  width: 100%; max-width: 22rem; background: #fff; color: #141a22;
  border: 1px solid var(--zfy-line, #d6dde4); border-radius: 8px;
  padding: 1rem; font-family: ui-monospace, "SFMono-Regular", monospace; font-size: .8rem;
  display: flex; flex-direction: column; gap: .35rem;
}
.seller { text-align: center; padding-bottom: .4rem; border-bottom: 1px dashed #999; }
.seller p { margin: 0; }
.seller .heading { font-weight: 700; font-size: .95rem; }
.event { margin: 0; font-weight: 700; }
.when, .ref { margin: 0; color: #5a6472; font-size: .72rem; }
.ref { word-break: break-all; }
.items { list-style: none; margin: .4rem 0; padding: 0; display: flex; flex-direction: column; gap: .2rem; }
.items li { display: grid; grid-template-columns: 2.2rem 1fr auto; gap: .4rem; }
.amount { text-align: right; font-variant-numeric: tabular-nums; }
.row { display: flex; justify-content: space-between; margin: 0; }
.row.total { border-top: 1px dashed #999; padding-top: .35rem; font-size: .95rem; }
.row.discount { color: #0a5a4a; }
.row.vat { color: #5a6472; font-size: .75rem; }
.row.vat.net { padding-left: 1.2rem; }
.exempt { margin: 0; text-align: center; font-size: .75rem; color: #5a6472; }
.row.subtotal { border-top: 1px dashed #999; padding-top: .35rem; }
.reverted { margin: 0; color: #c6512f; }

.online { display: flex; align-items: center; gap: 1rem; max-width: 22rem; }
.online p { margin: 0; font-size: .8rem; color: var(--zfy-muted, #5a6472); }
.online a { display: block; margin-top: .35rem; }

@media print {
  .bar, .empty, .result { display: none; }
  .online p { display: none; }
  /* On paper the code still needs saying what it is for. */
  .online.follow p { display: block; color: #000; }
  .online .hint { display: none; }
  .paper { border: 0; max-width: none; }
}
</style>
