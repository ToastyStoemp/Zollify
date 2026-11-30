<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import type { SalesPeriod, SalesTally } from '@zollify/shared';
import { addTally, csvCell, editionLabelOf, emptyTally, fmtDayRange, fmtRevenue, groupThousands, localIsoDay } from '@zollify/shared';
import { Icon, ZSegmented, typeColor, type ChoiceOption } from '@zollify/ui';
import { allProducts, recentTransactions, refreshSalesRates, salesBase, salesInBase, saveFile } from '@zollify/platform';
import ProductThumb from '../components/ProductThumb.vue';

/**
 * Analytics: what sold, per type and per product, at a convention, this
 * year or all time. Real sales only - reverted and test sales never count -
 * and every amount is in the account's base currency: each sale at its day's
 * market rate, as History's base view and the books count it.
 * Products removed from the catalogue since still count, under their own
 * name, so a total here matches the sales in History.
 */

const route = useRoute();

const PERIOD_KEY = 'zfy.analytics.period';
const readPeriod = (): SalesPeriod => {
  try {
    const v = localStorage.getItem(PERIOD_KEY);
    return v === 'year' || v === 'all' ? v : 'last';
  } catch {
    return 'last';
  }
};
const period = ref<SalesPeriod>(readPeriod());
watch(period, (v) => {
  try {
    localStorage.setItem(PERIOD_KEY, v);
  } catch {
    /* private window: the pick lasts this visit */
  }
});
/** The convention "Con" shows; null = the one sold at most recently. */
const conId = ref<string | null>(null);

const stats = computed(() => salesInBase(conId.value));
// Sales in another currency with no rate of their own need the day's rate looked up.
onMounted(() => void refreshSalesRates());
watch([() => recentTransactions.value.length, salesBase], () => void refreshSalesRates());
const conName = (e: { name: string; edition?: string; dateStart?: string; dateEnd?: string }): string => [e.name, editionLabelOf(e)].filter(Boolean).join(' ');
const con = computed(() => stats.value.lastEvent);
const PERIODS = computed<ChoiceOption<SalesPeriod>[]>(() => [
  { value: 'last', label: 'Con', disabled: !con.value },
  { value: 'year', label: String(stats.value.year) },
  { value: 'all', label: 'All time' },
]);
/** "Con" with nothing to show falls back to the year; picking sets what is remembered. */
const shown = computed<SalesPeriod>({
  get: () => (period.value === 'last' && !con.value ? 'year' : period.value),
  set: (v) => (period.value = v),
});

const search = ref(typeof route.query.q === 'string' ? route.query.q : '');
const typeFilter = ref<string | null>(null);
const sortBy = ref<'units' | 'takings'>('units');

const REMOVED = 'Removed products';

interface VariantRow { key: string; label: string; tally: SalesTally }
interface ProductRow { pid: string; title: string; type: string; imageId?: string; tally: SalesTally; variants: VariantRow[] }

/** One row per product sold in the window, its variants beneath it. */
const productRows = computed<ProductRow[]>(() => {
  const products = new Map(allProducts.value.map((p) => [p.id, p]));
  const rows = new Map<string, ProductRow>();
  for (const [key, tally] of stats.value.byKey[shown.value]) {
    if (!tally.units) continue;
    const cut = key.lastIndexOf(':');
    const pid = key.slice(0, cut);
    const vid = key.slice(cut + 1);
    const p = products.get(pid);
    const sold = stats.value.titles.get(key);
    let row = rows.get(pid);
    if (!row) {
      row = { pid, title: p?.title || sold?.title || '(untitled)', type: p ? p.type?.trim() || 'Other' : REMOVED, imageId: p?.imageId, tally: emptyTally(), variants: [] };
      rows.set(pid, row);
    }
    addTally(row.tally, tally);
    if (vid || p?.variants.length) {
      const label = vid ? (p?.variants.find((v) => v.id === vid)?.name ?? sold?.variantLabel ?? 'Removed variant') : 'Before it had variants';
      row.variants.push({ key, label, tally });
    }
  }
  for (const r of rows.values()) r.variants.sort((a, b) => b.tally.units - a.tally.units || a.label.localeCompare(b.label));
  return [...rows.values()];
});

const measure = (t: SalesTally): number => (sortBy.value === 'units' ? t.units : (t.revenue[salesBase.value] ?? 0));

const total = computed(() => {
  const t = emptyTally();
  for (const r of productRows.value) addTally(t, r.tally);
  return t;
});

const typeRows = computed(() => {
  const map = new Map<string, { type: string; tally: SalesTally; products: number }>();
  for (const r of productRows.value) {
    const row = map.get(r.type) ?? map.set(r.type, { type: r.type, tally: emptyTally(), products: 0 }).get(r.type)!;
    addTally(row.tally, r.tally);
    row.products += 1;
  }
  return [...map.values()].sort((a, b) => measure(b.tally) - measure(a.tally) || a.type.localeCompare(b.type));
});
const typeMax = computed(() => Math.max(1, ...typeRows.value.map((t) => measure(t.tally))));

const listed = computed(() => {
  const q = search.value.trim().toLowerCase();
  return productRows.value
    .filter((r) => !typeFilter.value || r.type === typeFilter.value)
    .filter((r) => !q || [r.title, r.type, ...r.variants.map((v) => v.label)].join(' ').toLowerCase().includes(q))
    .sort((a, b) => measure(b.tally) - measure(a.tally) || a.title.localeCompare(b.title));
});
const productMax = computed(() => Math.max(1, ...listed.value.map((r) => measure(r.tally))));
const best = computed(() => [...productRows.value].sort((a, b) => b.tally.units - a.tally.units)[0]);

const open = ref<Set<string>>(new Set());
function toggle(pid: string): void {
  const s = new Set(open.value);
  if (s.has(pid)) s.delete(pid);
  else s.add(pid);
  open.value = s;
}
/** A count as people read it: 12,480 rather than 12480. */
const count = (n: number): string => groupThousands(n, 0);
const pct = (n: number, max: number): string => `${Math.max(2, Math.round((n / max) * 100))}%`;

const emptyText = computed(() => (shown.value === 'year' ? `No sales in ${stats.value.year} yet.` : shown.value === 'all' ? 'No sales yet.' : 'No sales at this convention.'));

function exportCsv(): void {
  const base = salesBase.value;
  const rows = [['Type', 'Product', 'Variant', 'Units', `Takings ${base}`]];
  const money = (t: SalesTally) => [(t.revenue[base] ?? 0).toFixed(2)];
  for (const r of listed.value) {
    if (r.variants.length) for (const v of r.variants) rows.push([r.type, r.title, v.label, String(v.tally.units), ...money(v.tally)]);
    else rows.push([r.type, r.title, '', String(r.tally.units), ...money(r.tally)]);
  }
  const slug = shown.value === 'last' && con.value ? conName(con.value).replace(/[^\w-]+/g, '-').toLowerCase() : shown.value === 'year' ? String(stats.value.year) : 'all-time';
  void saveFile(`sales_${slug}_${localIsoDay()}.csv`, rows.map((r) => r.map(csvCell).join(',')).join('\r\n'), 'text/csv;charset=utf-8');
}
</script>

<template>
  <section class="page analytics">
    <header>
      <h1>Analytics</h1>
      <div class="tools">
        <ZSegmented v-model="shown" :options="PERIODS" label="Sales over" />
        <select v-if="shown === 'last' && stats.conventions.length > 1" :value="con?.id" aria-label="Convention" @change="conId = ($event.target as HTMLSelectElement).value">
          <option v-for="e in stats.conventions" :key="e.id" :value="e.id">{{ conName(e) }}</option>
        </select>
      </div>
    </header>

    <p v-if="shown === 'last' && con" class="hint">
      {{ conName(con) }}<template v-if="fmtDayRange(con.dateStart, con.dateEnd)"> · {{ fmtDayRange(con.dateStart, con.dateEnd) }}</template>
      <template v-if="!conId && stats.conventions.length"> - the convention you last sold at</template>
    </p>

    <p v-if="stats.unconverted" class="warn" role="status">{{ stats.unconverted }} sale{{ stats.unconverted === 1 ? '' : 's' }} in another currency could not be converted yet (no exchange rate - offline?), so {{ stats.unconverted === 1 ? 'it counts' : 'they count' }} at the catalogue price.</p>
    <p v-if="!productRows.length" class="empty">{{ emptyText }}</p>

    <template v-else>
      <div class="tiles">
        <div class="tile"><span>Units sold</span><strong>{{ count(total.units) }}</strong></div>
        <div class="tile"><span>Takings</span><strong class="money">{{ fmtRevenue(total) || '-' }}</strong></div>
        <div class="tile"><span>Products sold</span><strong>{{ productRows.length }}</strong></div>
        <div v-if="best" class="tile"><span>Best seller</span><strong class="name">{{ best.title }}</strong><small>{{ count(best.tally.units) }} sold</small></div>
      </div>

      <section class="block">
        <div class="bhead">
          <h2>By type</h2>
          <ZSegmented v-model="sortBy" :options="[{ value: 'units', label: 'Units' }, { value: 'takings', label: 'Takings' }]" label="Measure by" />
        </div>
        <ul class="types">
          <li v-for="t in typeRows" :key="t.type">
            <button type="button" class="trow" :class="{ on: typeFilter === t.type }" :aria-pressed="typeFilter === t.type" @click="typeFilter = typeFilter === t.type ? null : t.type">
              <span class="tname"><span class="swatch" :style="{ background: typeColor(t.type) }"></span>{{ t.type }}<small>{{ t.products }}</small></span>
              <span class="bar"><i :style="{ width: pct(measure(t.tally), typeMax), background: typeColor(t.type) }"></i></span>
              <span class="fig"><strong>{{ count(t.tally.units) }}</strong><small>{{ fmtRevenue(t.tally) }}</small></span>
            </button>
          </li>
        </ul>
        <p class="hint">Tap a type to list only its products.</p>
      </section>

      <section class="block">
        <div class="bhead">
          <h2>By product<small v-if="typeFilter"> · {{ typeFilter }} <button type="button" class="quiet clear" aria-label="Show every type" @click="typeFilter = null"><Icon name="x" :size="12" /></button></small></h2>
          <div class="ptools">
            <input v-model="search" type="search" placeholder="Search…" aria-label="Search products" />
            <button type="button" class="quiet" :disabled="!listed.length" @click="exportCsv"><Icon name="download" :size="14" /> CSV</button>
          </div>
        </div>
        <p v-if="!listed.length" class="empty">Nothing matches.</p>
        <ol v-else class="products">
          <li v-for="(r, i) in listed" :key="r.pid">
            <button type="button" class="prow" :disabled="!r.variants.length" :aria-expanded="r.variants.length ? open.has(r.pid) : undefined" @click="toggle(r.pid)">
              <span class="rank">{{ i + 1 }}</span>
              <ProductThumb :image-id="r.imageId" :alt="r.title" :size="36" />
              <span class="main">
                <span class="title">{{ r.title }}</span>
                <span class="sub"><span :style="{ color: typeColor(r.type) }">{{ r.type }}</span><template v-if="r.variants.length"> · {{ r.variants.length }} variant{{ r.variants.length === 1 ? '' : 's' }} <Icon :name="open.has(r.pid) ? 'chevron-up' : 'chevron-down'" :size="12" /></template></span>
                <span class="bar"><i :style="{ width: pct(measure(r.tally), productMax), background: typeColor(r.type) }"></i></span>
              </span>
              <span class="fig"><strong>{{ count(r.tally.units) }}</strong><small>{{ fmtRevenue(r.tally) }}</small></span>
            </button>
            <ul v-if="open.has(r.pid)" class="variants">
              <li v-for="v in r.variants" :key="v.key"><span>{{ v.label }}</span><span class="fig"><strong>{{ count(v.tally.units) }}</strong><small>{{ fmtRevenue(v.tally) }}</small></span></li>
            </ul>
          </li>
        </ol>
      </section>
      <p class="hint">Takings in {{ salesBase }}, each sale at its day's exchange rate. Reverted and test sales are left out.</p>
    </template>
  </section>
</template>

<style scoped>
.analytics { display: flex; flex-direction: column; gap: 1rem; }
.tools { display: flex; align-items: center; gap: .5rem; flex-wrap: wrap; }
.tools select { max-width: 16rem; }
.hint { color: var(--zfy-muted, #5a6472); margin: 0; font-size: .82rem; }
.warn { color: var(--zfy-warning-ink, #8a5a1e); margin: 0; font-size: .82rem; }
.empty { color: var(--zfy-muted, #5a6472); margin: 0; padding: 1.5rem; text-align: center; border: 1px dashed var(--zfy-line, #d6dde4); border-radius: 12px; }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(9rem, 1fr)); gap: .6rem; }
.tile { display: flex; flex-direction: column; gap: .15rem; padding: .7rem .9rem; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 12px; background: var(--zfy-surface, #fff); min-width: 0; }
.tile span { font-size: .72rem; text-transform: uppercase; letter-spacing: .05em; color: var(--zfy-muted, #5a6472); }
.tile strong { font-size: 1.35rem; font-variant-numeric: tabular-nums; }
.tile strong.money { font-size: 1rem; }
.tile strong.name { font-size: .95rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tile small { color: var(--zfy-muted, #5a6472); font-size: .76rem; }
.block { display: flex; flex-direction: column; gap: .5rem; }
.bhead { display: flex; align-items: center; justify-content: space-between; gap: .6rem; flex-wrap: wrap; }
.bhead h2 { margin: 0; font-size: .95rem; display: flex; align-items: center; gap: .2rem; }
.bhead h2 small { font-weight: 400; color: var(--zfy-muted, #5a6472); display: inline-flex; align-items: center; gap: .2rem; }
.clear { min-height: 1.6rem; padding: 0 .3rem; }
.ptools { display: flex; align-items: center; gap: .4rem; }
.ptools input { width: 12rem; max-width: 50vw; }
.ptools button { display: inline-flex; align-items: center; gap: .3rem; font-size: .8rem; min-height: 2.2rem; }
.types, .products { list-style: none; margin: 0; padding: 0; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 12px; background: var(--zfy-surface, #fff); overflow: hidden; }
.types li + li, .products > li + li { border-top: 1px solid var(--zfy-line, #d6dde4); }
.trow, .prow { width: 100%; display: grid; align-items: center; gap: .75rem; padding: .55rem .9rem; text-align: left; border: 0; border-radius: 0; background: none; color: inherit; font: inherit; }
.trow { grid-template-columns: minmax(7rem, 12rem) 1fr auto; }
.trow:hover, .prow:not(:disabled):hover { background: var(--zfy-bg, #f1f4f6); }
.trow.on { background: var(--zfy-accent-soft, #deeee9); }
.prow { grid-template-columns: 1.6rem auto 1fr auto; }
.prow:disabled { cursor: default; opacity: 1; }
.tname { display: flex; align-items: center; gap: .45rem; font-weight: 600; font-size: .88rem; min-width: 0; }
.tname small { color: var(--zfy-muted, #5a6472); font-weight: 400; }
.swatch { width: .35rem; height: 1rem; border-radius: 999px; flex-shrink: 0; }
.bar { display: block; height: .4rem; border-radius: 999px; background: var(--zfy-bg, #f1f4f6); overflow: hidden; }
.bar i { display: block; height: 100%; border-radius: 999px; opacity: .85; }
.fig { display: flex; flex-direction: column; align-items: flex-end; font-variant-numeric: tabular-nums; min-width: 4rem; }
.fig small { color: var(--zfy-muted, #5a6472); font-size: .74rem; white-space: nowrap; }
.rank { color: var(--zfy-muted, #5a6472); font-size: .78rem; text-align: right; font-variant-numeric: tabular-nums; }
.main { min-width: 0; display: flex; flex-direction: column; gap: .2rem; }
.title { font-weight: 600; font-size: .9rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sub { font-size: .75rem; color: var(--zfy-muted, #5a6472); display: inline-flex; align-items: center; gap: .2rem; flex-wrap: wrap; }
.variants { list-style: none; margin: 0; padding: .2rem .9rem .5rem 4.9rem; display: flex; flex-direction: column; gap: .3rem; }
.variants li { display: flex; align-items: center; justify-content: space-between; gap: .6rem; font-size: .84rem; }
@media (max-width: 640px) {
  .trow { grid-template-columns: 1fr auto; }
  .trow .bar { grid-column: 1 / -1; grid-row: 2; }
  .prow { grid-template-columns: 1.3rem auto 1fr auto; gap: .5rem; padding: .5rem .7rem; }
  .variants { padding-left: 3.5rem; }
  .ptools { width: 100%; }
  .ptools input { flex: 1; width: auto; max-width: none; }
}
</style>
