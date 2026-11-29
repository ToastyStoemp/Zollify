<script setup lang="ts">
import { onMounted, ref } from 'vue';
import type { TradeCustomer, TradeDetails, WholesaleOrder } from '@zollify/shared';
import { api, errorText } from '../api';
import { syncClaims } from '../stock';
import OrdersTab from './OrdersTab.vue';
import CustomersTab from './CustomersTab.vue';
import ProductsTab from './ProductsTab.vue';
import CatalogueTab from './CatalogueTab.vue';
import { ZTabList, ZTabPanel, ZTabs, type ChoiceOption } from '@zollify/ui';

/**
 * Wholesale: orders from draft to paid, the trade customers, what each
 * product is to the trade, and the catalogue. One load, shared by the tabs.
 */
type Tab = 'orders' | 'customers' | 'products' | 'catalogue';
const tab = ref<Tab>('orders');
const TABS: ChoiceOption<Tab>[] = [
  { value: 'orders', label: 'Orders' },
  { value: 'customers', label: 'Customers' },
  { value: 'products', label: 'Trade prices' },
  { value: 'catalogue', label: 'Catalogue' },
];
/** The count after a tab's name: open orders, and customers not archived. */
const tabCount = (t: string): number | null =>
  t === 'orders' ? orders.value.filter((o) => o.status !== 'paid' && o.status !== 'cancelled').length : t === 'customers' ? customers.value.filter((c) => !c.archived).length : null;
const orders = ref<WholesaleOrder[]>([]);
const customers = ref<TradeCustomer[]>([]);
const details = ref<Record<string, TradeDetails>>({});
const loaded = ref(false);
const error = ref<string | null>(null);

async function load(): Promise<void> {
  error.value = null;
  try {
    const [o, c, d] = await Promise.all([api.orders(), api.customers(), api.details()]);
    orders.value = o.orders;
    customers.value = c.customers;
    details.value = d.details;
    // Open orders keep their units set aside on the Wholesale store.
    await syncClaims(orders.value).catch(() => {});
  } catch (err) {
    error.value = errorText(err, 'Could not load - this needs a connection.');
  } finally {
    loaded.value = true;
  }
}
onMounted(load);
</script>

<template>
  <ZTabs v-model="tab">
  <div class="wholesale">
    <header class="top">
      <div>
        <h1>Wholesale</h1>
        <p class="lede">Shops that buy outright. An open order sets its units aside on the Wholesale store; shipping records it as a sale there.</p>
      </div>
    </header>
    <ZTabList look="chips" class="tabs" :tabs="TABS" label="View">
      <template #tab="{ tab: t }">{{ t.label }} <small v-if="tabCount(t.value) !== null">{{ tabCount(t.value) }}</small></template>
    </ZTabList>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="!loaded" class="hint">Loading…</p>
    <template v-else>
      <ZTabPanel value="orders" class="tabpanel"><OrdersTab :orders="orders" :customers="customers" :details="details" @changed="load" /></ZTabPanel>
      <ZTabPanel value="customers" class="tabpanel"><CustomersTab :customers="customers" :orders="orders" @changed="load" /></ZTabPanel>
      <ZTabPanel value="products" class="tabpanel"><ProductsTab :details="details" @changed="load" /></ZTabPanel>
      <ZTabPanel value="catalogue" class="tabpanel"><CatalogueTab :details="details" :customers="customers" /></ZTabPanel>
    </template>
  </div>
  </ZTabs>
</template>

<style scoped>
.wholesale { display: flex; flex-direction: column; gap: .8rem; }
.top { display: flex; align-items: center; justify-content: space-between; gap: .6rem; flex-wrap: wrap; }
h1 { margin: 0; font-size: 1.35rem; }
.lede, .hint { margin: 0; color: var(--zfy-muted, #5a6472); font-size: .9rem; max-width: 70ch; }
.error { margin: 0; color: var(--zfy-danger, #c6512f); }
.chips { display: flex; gap: .3rem; flex-wrap: wrap; }
.tabpanel { display: flex; flex-direction: column; gap: .8rem; min-width: 0; }
/* The tabs are drawn by ZTabList, a level below this file's scope: hence :deep. */
.chips :deep(.chip) { font-size: .78rem; padding: .2rem .6rem; border-radius: 999px; min-height: 0; }
.chips :deep(.chip.on) { background: var(--zfy-accent, #0e7c66); color: #fff; }
.chips :deep(.chip small) { opacity: .7; }
</style>
