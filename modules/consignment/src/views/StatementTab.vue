<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import type { BooksSettings, ConsignmentFee, ConsignmentLine, Consignor, ConsignorStatement, ReportPeriod } from '@zollify/shared';
import { FEE_REASONS, fmtPrice, csvCell, localDay, localIsoDay, vatSplit } from '@zollify/shared';
import { Icon, ModalShell } from '@zollify/ui';
import { addPayout, deletePayout, deliveryText, errorText, loadReports, loadStatement, today, waiveFee, type Statement } from '../api';
import { sdk } from '../runtime';
import { statementHtml } from '../statement-print';
import FeeDialog from './FeeDialog.vue';

/**
 * What each artist sold, per store, and what is still owed. The balance runs
 * across all stores - one owner pays a shared artist once - and payouts are
 * recorded here; the money itself moves however you pay artists.
 */
const emit = defineEmits<{ error: [message: string | null] }>();

const data = ref<Statement | null>(null);
const showArchived = ref(false);
/** The report settings and the period now running, for the printable statement. */
const books = ref<{ settings: BooksSettings; period: ReportPeriod } | null>(null);
async function refresh(): Promise<void> {
  emit('error', null);
  try {
    data.value = await loadStatement();
  } catch (err) {
    emit('error', errorText(err, 'Could not load the statement.'));
  }
}
onMounted(async () => {
  await refresh();
  try {
    const { settings, periods } = await loadReports();
    if (periods[0]) books.value = { settings, period: periods[0] };
  } catch {
    // Printing is just unavailable until the reports load; the statement itself still shows.
  }
});

const venueName = (id: string): string => data.value?.venues.find((v) => v.id === id)?.name ?? 'Removed event';
const consignorName = (id: string): string => data.value?.consignors.find((c) => c.id === id)?.name ?? 'Removed artist';
const fmtDate = (ms: number): string => new Date(ms).toLocaleDateString();

const cards = computed(() => {
  if (!data.value) return [];
  const byId = new Map(data.value.statements.map((s) => [s.consignorId, s]));
  return data.value.consignors
    .filter((c) => showArchived.value || !c.archived)
    .map((c) => ({ consignor: c, statement: byId.get(c.id) ?? ({ consignorId: c.id, byStore: [], totals: [] } as ConsignorStatement) }))
    .sort((a, b) => a.consignor.name.localeCompare(b.consignor.name));
});
const payoutsOf = (id: string) => data.value?.payouts.filter((p) => p.consignorId === id) ?? [];
const linesOf = (id: string): ConsignmentLine[] => data.value?.lines.filter((l) => l.consignorId === id) ?? [];
const open = ref<Record<string, boolean>>({});

// ── VAT in a registered artist's share ──────────────────────────────────────
// Every figure above is VAT-inclusive (commission is taken from what the
// customer paid). A VAT-registered artist's statement has to show the net
// and VAT in their share - it is their invoice, written by the store.
const vatOf = (c: Consignor, currency: string) => (c.vatRegistered ? vatSplit(linesOf(c.id).filter((l) => l.currency === currency), (l) => l.artistShare) : []);

// ── Print ───────────────────────────────────────────────────────────────────
/** A provisional statement for one artist, any day: the running period so far and what is owed now. */
async function print(c: Consignor, s: ConsignorStatement): Promise<void> {
  if (!books.value || !data.value) return;
  const { settings, period } = books.value;
  const account = sdk().account();
  const artist = account?.profile.artist;
  const inPeriod = (ms: number): boolean => {
    const day = localDay(ms, settings.timeZone);
    return day >= period.from && day <= period.to;
  };
  const html = statementHtml({
    store: {
      name: artist?.companyName || artist?.fullName || account?.accountName || 'Store',
      address: [artist?.street ?? '', artist?.street2 ?? '', artist?.postCodeCity ?? '', artist?.countryOfOrigin ?? ''],
      vatId: artist?.vatId ?? '',
    },
    artist: c,
    period,
    lines: linesOf(c.id).filter((l) => inPeriod(l.at)),
    payouts: payoutsOf(c.id),
    totals: s.totals,
    storeName: venueName,
  });
  if (!(await sdk().ui.openDocument(`statement-${c.name.replace(/[^\w-]+/g, '_')}-${today()}.html`, html))) {
    emit('error', 'The statement was blocked by the browser - allow pop-ups and try again.');
  }
}

// ── Fees ────────────────────────────────────────────────────────────────────
const feesOf = (id: string): ConsignmentFee[] => data.value?.fees?.filter((f) => f.consignorId === id) ?? [];
const disputed = (id: string): number => feesOf(id).filter((f) => f.dispute && f.status === 'charged').length;
const charging = ref<string | null>(null);
async function waive(f: ConsignmentFee): Promise<void> {
  const name = consignorName(f.consignorId);
  if (!(await sdk().ui.confirm(`${fmtPrice(f.amount, f.currency)} goes back onto what you owe ${name}, and they are told.`, 'Waive fee?'))) return;
  try {
    const { delivery } = await waiveFee(f.id, '');
    sdk().ui.toast(`Fee waived. ${deliveryText(name, delivery)}`, { kind: 'success' });
    await refresh();
  } catch (err) {
    emit('error', errorText(err, 'Could not waive the fee.'));
  }
}

// ── Payouts ─────────────────────────────────────────────────────────────────
const paying = ref<string | null>(null);
const payError = ref<string | null>(null);
const pay = reactive({ amount: '', currency: 'CHF', storeId: '', date: today(), note: '' });
function openPay(consignorId: string): void {
  const st = data.value?.statements.find((s) => s.consignorId === consignorId);
  const owed = st?.totals.find((t) => t.balance > 0);
  Object.assign(pay, {
    amount: owed ? owed.balance.toFixed(2) : '',
    currency: owed?.currency ?? sdk().account()?.profile.defaultCurrency ?? 'CHF',
    storeId: '',
    date: today(),
    note: '',
  });
  payError.value = null;
  paying.value = consignorId;
}
async function savePayout(): Promise<void> {
  const amount = parseFloat(pay.amount);
  if (!(amount > 0)) return void (payError.value = 'Enter the amount paid.');
  try {
    await addPayout({ consignorId: paying.value!, amount, currency: pay.currency, storeId: pay.storeId || null, date: pay.date, note: pay.note.trim() });
    paying.value = null;
    await refresh();
  } catch (err) {
    payError.value = errorText(err, 'Could not record the payout.');
  }
}
async function removePayout(id: string): Promise<void> {
  if (!(await sdk().ui.confirm('The payout is removed from the statement and the balance goes back up.', 'Delete payout?'))) return;
  try {
    await deletePayout(id);
    await refresh();
  } catch (err) {
    emit('error', errorText(err, 'Could not delete the payout.'));
  }
}

// ── Export ──────────────────────────────────────────────────────────────────
async function exportCsv(): Promise<void> {
  if (!data.value) return;
  const head = ['Date', 'Artist', 'Sold at', 'Item', 'Qty', 'Currency', 'Gross incl. VAT', 'VAT rate %', 'Commission %', 'Commission incl. VAT', 'Artist share incl. VAT'];
  const rows = data.value.lines.map((l) => [
    localIsoDay(l.at),
    consignorName(l.consignorId),
    venueName(l.storeId),
    l.variantLabel ? `${l.title} · ${l.variantLabel}` : l.title,
    l.qty,
    l.currency,
    l.gross.toFixed(2),
    l.taxRate ?? '',
    l.commissionPct,
    l.commission.toFixed(2),
    l.artistShare.toFixed(2),
  ]);
  const csv = [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\n');
  await sdk().ui.saveFile(`consignment-${today()}.csv`, csv, 'text/csv');
}
</script>

<template>
  <div class="tab">
    <div class="bar">
      <p class="hint">All amounts include VAT: commission is taken from what the customer paid for each item, discounts included. Reverted sales are left out. Space rent comes off once each month has started (Shelf rental), and so do fees you charge.</p>
      <label class="check"><input v-model="showArchived" type="checkbox" /> Show archived</label>
      <button type="button" @click="refresh"><Icon name="refresh-cw" :size="14" /> Refresh</button>
      <button type="button" :disabled="!data?.lines.length" @click="exportCsv"><Icon name="download" :size="14" /> Export sales</button>
    </div>

    <p v-if="!data" class="hint">Loading…</p>
    <p v-else-if="!cards.length" class="empty">No artists yet.</p>

    <article v-for="{ consignor: c, statement: s } in cards" :key="c.id" class="card">
      <header>
        <strong>{{ c.name }}</strong>
        <span v-if="disputed(c.id)" class="flag">Objects to {{ disputed(c.id) === 1 ? 'a fee' : `${disputed(c.id)} fees` }}</span>
        <span class="grow" />
        <button type="button" :disabled="!books" :title="books ? 'A provisional statement for the running period - not the invoice, which is issued when the period closes (Reports)' : 'Loading…'" @click="print(c, s)"><Icon name="printer" :size="14" /> Statement (print)</button>
        <button type="button" @click="charging = c.id"><Icon name="alert-triangle" :size="14" /> Charge a fee</button>
        <button type="button" class="primary" @click="openPay(c.id)"><Icon name="banknote" :size="14" /> Record payout</button>
      </header>

      <p v-if="!s.totals.length" class="hint">Nothing sold or paid yet.</p>
      <div v-for="t in s.totals" :key="t.currency" class="totals">
        <div><span>Sold</span><strong>{{ t.units }}</strong></div>
        <div><span>Sales incl. VAT</span><strong>{{ fmtPrice(t.gross, t.currency) }}</strong></div>
        <div><span>Commission incl. VAT</span><strong>{{ fmtPrice(t.commission, t.currency) }}</strong></div>
        <div><span>Artist's share incl. VAT</span><strong>{{ fmtPrice(t.artistShare, t.currency) }}</strong></div>
        <div v-if="t.cardFees"><span>Card costs</span><strong>{{ fmtPrice(t.cardFees, t.currency) }}</strong></div>
        <div v-if="t.rent"><span>Space rent</span><strong>{{ fmtPrice(t.rent, t.currency) }}</strong></div>
        <div v-if="t.fees"><span>Fees</span><strong>{{ fmtPrice(t.fees, t.currency) }}</strong></div>
        <div><span>Paid</span><strong>{{ fmtPrice(t.paid, t.currency) }}</strong></div>
        <div :class="['owed', { due: t.balance > 0 }]"><span>{{ t.balance >= 0 ? 'Owed' : 'They owe' }}</span><strong>{{ fmtPrice(Math.abs(t.balance), t.currency) }}</strong></div>
      </div>

      <div class="table-scroll"><table v-if="s.byStore.length">
        <thead><tr><th>Sold at</th><th class="num">Units</th><th class="num">Sales<small>incl. VAT</small></th><th class="num">Commission<small>incl. VAT</small></th><th class="num">Artist's share<small>incl. VAT</small></th></tr></thead>
        <tbody>
          <tr v-for="r in s.byStore" :key="`${r.storeId}|${r.currency}`">
            <td>{{ venueName(r.storeId) }}</td>
            <td class="num">{{ r.units }}</td>
            <td class="num">{{ fmtPrice(r.gross, r.currency) }}</td>
            <td class="num">{{ fmtPrice(r.commission, r.currency) }}</td>
            <td class="num">{{ fmtPrice(r.artistShare, r.currency) }}</td>
          </tr>
        </tbody>
      </table></div>

      <template v-for="t in s.totals" :key="`vat|${t.currency}`">
        <div v-if="vatOf(c, t.currency).length" class="vat">
          <p class="hint"><strong>{{ c.name }} is VAT-registered</strong><template v-if="c.vatId"> ({{ c.vatId }})</template>: their share split into net and the VAT each item sold at, for the self-billing invoice. Commission is the store's VAT-inclusive fee.</p>
          <div class="table-scroll"><table>
            <thead><tr><th>Rate</th><th class="num">Net</th><th class="num">VAT</th><th class="num">Share incl. VAT</th></tr></thead>
            <tbody>
              <tr v-for="r in vatOf(c, t.currency)" :key="String(r.rate)">
                <td>{{ r.rate == null ? 'No VAT' : `${r.rate}%` }}</td>
                <td class="num">{{ fmtPrice(r.net, t.currency) }}</td>
                <td class="num">{{ fmtPrice(r.vat, t.currency) }}</td>
                <td class="num">{{ fmtPrice(r.gross, t.currency) }}</td>
              </tr>
            </tbody>
          </table></div>
        </div>
      </template>

      <details v-if="feesOf(c.id).length" :open="disputed(c.id) > 0">
        <summary>Fees ({{ feesOf(c.id).length }})</summary>
        <ul class="payouts">
          <li v-for="f in feesOf(c.id)" :key="f.id" :class="{ waived: f.status === 'waived' }">
            <span>{{ f.date }}</span>
            <strong>{{ fmtPrice(f.amount, f.currency) }}</strong>
            <span class="hint">{{ FEE_REASONS[f.reason] }}<template v-if="f.note"> · {{ f.note }}</template><template v-if="f.status === 'waived'"> · waived</template></span>
            <button v-if="f.status === 'charged'" type="button" class="quiet" @click="waive(f)">Waive</button>
            <p v-if="f.dispute" class="dispute">{{ c.name }} objects: “{{ f.dispute }}”</p>
          </li>
        </ul>
      </details>

      <details v-if="payoutsOf(c.id).length">
        <summary>Payouts ({{ payoutsOf(c.id).length }})</summary>
        <ul class="payouts">
          <li v-for="p in payoutsOf(c.id)" :key="p.id">
            <span>{{ p.date }}</span>
            <strong>{{ fmtPrice(p.amount, p.currency) }}</strong>
            <span class="hint">{{ p.storeId ? venueName(p.storeId) : 'All stores' }}<template v-if="p.note"> · {{ p.note }}</template></span>
            <button type="button" class="quiet" :aria-label="`Delete payout of ${p.date}`" @click="removePayout(p.id)"><Icon name="x" :size="14" /></button>
          </li>
        </ul>
      </details>

      <details v-if="linesOf(c.id).length" :open="open[c.id]" @toggle="open[c.id] = ($event.target as HTMLDetailsElement).open">
        <summary>Sales ({{ linesOf(c.id).length }})</summary>
        <div class="table-scroll"><table v-if="open[c.id]">
          <tbody>
            <tr v-for="l in linesOf(c.id)" :key="`${l.txId}:${l.productId}:${l.variantId}`">
              <td>{{ fmtDate(l.at) }}</td>
              <td>{{ l.title }}<template v-if="l.variantLabel"> · {{ l.variantLabel }}</template><template v-if="l.qty > 1"> × {{ l.qty }}</template></td>
              <td class="hint">{{ venueName(l.storeId) }}</td>
              <td class="num">{{ fmtPrice(l.gross, l.currency) }}</td>
              <td class="num">{{ fmtPrice(l.artistShare, l.currency) }}</td>
            </tr>
          </tbody>
        </table></div>
      </details>
    </article>

    <FeeDialog v-if="charging" :consignor-id="charging" :name="consignorName(charging)" @close="charging = null" @done="refresh" />

    <ModalShell v-if="paying" :title="`Payout to ${consignorName(paying)}`" @close="paying = null">
      <div class="form">
        <p v-if="payError" class="error" role="alert">{{ payError }}</p>
        <div class="two">
          <label><span>Amount</span><input v-model="pay.amount" type="number" min="0" step="0.01" inputmode="decimal" /></label>
          <label><span>Currency</span><input v-model="pay.currency" type="text" maxlength="3" /></label>
        </div>
        <label><span>Date</span><input v-model="pay.date" type="date" /></label>
        <label>
          <span>For store</span>
          <select v-model="pay.storeId">
            <option value="">All stores</option>
            <option v-for="v in data?.venues.filter((v) => v.kind === 'store') ?? []" :key="v.id" :value="v.id">{{ v.name }}</option>
          </select>
        </label>
        <label><span>Note</span><input v-model="pay.note" type="text" placeholder="Bank transfer, cash…" /></label>
      </div>
      <template #footer>
        <div class="footer">
          <button type="button" @click="paying = null">Cancel</button>
          <button type="button" class="primary" @click="savePayout">Record</button>
        </div>
      </template>
    </ModalShell>
  </div>
</template>

<style scoped>
.tab { display: flex; flex-direction: column; gap: .8rem; }
.bar { display: flex; align-items: center; gap: .6rem; flex-wrap: wrap; }
.bar .hint { flex: 1 1 20rem; }
.bar button, header button { min-height: 2.2rem; display: inline-flex; align-items: center; gap: .35rem; font-size: .8rem; }
.hint { color: var(--zfy-muted, #5a6472); margin: 0; font-size: .82rem; }
.error { color: var(--zfy-danger, #c6512f); margin: 0; }
.empty { color: var(--zfy-muted, #5a6472); margin: 0; padding: 1.5rem; text-align: center; border: 1px dashed var(--zfy-line, #d6dde4); border-radius: 12px; }
label.check { display: flex; align-items: center; gap: .4rem; font-size: .85rem; }
.card { display: flex; flex-direction: column; gap: .6rem; padding: .9rem 1rem; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 12px; background: var(--zfy-surface, #fff); }
.card header { display: flex; align-items: center; gap: .6rem; }
.grow { flex: 1; }
.totals { display: grid; grid-template-columns: repeat(auto-fit, minmax(7.5rem, 1fr)); gap: .5rem; }
.totals div { display: flex; flex-direction: column; gap: .1rem; padding: .45rem .6rem; border-radius: 8px; background: var(--zfy-bg, #f1f4f6); }
.totals span { font-size: .7rem; text-transform: uppercase; letter-spacing: .06em; color: var(--zfy-muted, #5a6472); }
.totals strong { font-variant-numeric: tabular-nums; }
.totals .owed.due { background: var(--zfy-accent-soft, #deeee9); color: var(--zfy-accent-ink, #0a5a4a); }
table { width: 100%; border-collapse: collapse; font-size: .84rem; }
th, td { padding: .35rem .5rem; border-bottom: 1px solid var(--zfy-line, #d6dde4); text-align: left; }
th { font-size: .7rem; text-transform: uppercase; letter-spacing: .06em; color: var(--zfy-muted, #5a6472); font-weight: 600; }
th small { display: block; font-weight: 400; text-transform: none; letter-spacing: 0; font-size: .64rem; }
.vat { display: flex; flex-direction: column; gap: .3rem; padding: .5rem .7rem; border-radius: 8px; background: var(--zfy-bg, #f1f4f6); }
.vat table { max-width: 32rem; }
tbody tr:last-child td { border-bottom: 0; }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
summary { cursor: pointer; font-size: .85rem; font-weight: 600; }
.payouts { list-style: none; margin: .4rem 0 0; padding: 0; display: flex; flex-direction: column; gap: .25rem; }
.payouts li { display: flex; align-items: center; gap: .6rem; font-size: .85rem; flex-wrap: wrap; }
.payouts .hint { flex: 1; }
.payouts li.waived strong { text-decoration: line-through; color: var(--zfy-muted, #5a6472); }
.dispute { flex-basis: 100%; margin: 0; padding: .35rem .6rem; border-radius: 8px; background: var(--zfy-signal-soft, #f6e5df); font-size: .82rem; }
.flag { font-size: .72rem; font-weight: 600; padding: .1rem .5rem; border-radius: 999px; background: var(--zfy-signal-soft, #f6e5df); color: var(--zfy-warning-ink, #8a5a1e); }
.form { display: flex; flex-direction: column; gap: .7rem; }
.form label { display: flex; flex-direction: column; gap: .25rem; font-size: .875rem; }
.two { display: grid; grid-template-columns: 2fr 1fr; gap: .6rem; }
.footer { display: flex; justify-content: flex-end; gap: .5rem; }
</style>
