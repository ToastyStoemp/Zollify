<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { PeppolPartySchema, type PeppolParty } from '@zollify/shared';
import { ModalShell } from '@zollify/ui';
import { deleteCustomer, errorText, loadCustomers, loadWholesaleCustomers, saveCustomer, type Customer } from '../api';
import { sdk } from '../runtime';
import PartyFields from './PartyFields.vue';

/**
 * Saved customers: the buyers invoices are made out to, kept to pick again.
 * Find one, add or change one, or copy a trade customer from the wholesale
 * module. An invoice keeps the details it was made with, whatever changes here.
 */
const props = defineProps<{ customers: Customer[]; country: string }>();
const emit = defineEmits<{ close: []; changed: [customers: Customer[]] }>();

const query = ref('');
const shown = computed(() => {
  const q = query.value.trim().toLowerCase();
  return q ? props.customers.filter((c) => [c.name, c.city, c.vatNumber, c.companyId, c.email].some((v) => v.toLowerCase().includes(q))) : props.customers;
});

const editing = ref<{ id: string; party: PeppolParty } | null>(null);
const blank = (): PeppolParty => PeppolPartySchema.parse({ country: props.country, peppolScheme: props.country === 'DE' ? '9930' : '0208' });
const add = (party: PeppolParty = blank()): void => void (editing.value = { id: crypto.randomUUID(), party: { ...party } });
function edit(c: Customer): void {
  const { id, ...party } = c;
  editing.value = { id, party: { ...party } };
}

const reload = async (): Promise<void> => emit('changed', await loadCustomers());
async function save(): Promise<void> {
  const e = editing.value!;
  if (!e.party.name.trim()) return void sdk().ui.toast('Enter the name.', { kind: 'error' });
  try {
    await saveCustomer(e.id, e.party);
    editing.value = null;
    await reload();
  } catch (err) {
    sdk().ui.toast(errorText(err, 'Could not save the customer.'), { kind: 'error' });
  }
}
async function remove(c: Customer): Promise<void> {
  if (!(await sdk().ui.confirm(`${c.name} is removed from your saved customers. Invoices already made keep their details.`, 'Remove customer?'))) return;
  await deleteCustomer(c.id);
  await reload();
}

/** Trade customers of the wholesale module not saved here yet, by name. */
const trade = ref<PeppolParty[]>([]);
const tradePick = ref('');
const tradeNew = computed(() => trade.value.filter((t) => !props.customers.some((c) => c.name.toLowerCase() === t.name.toLowerCase())));
onMounted(async () => {
  trade.value = await loadWholesaleCustomers().catch(() => []);
});
function copyTrade(): void {
  const t = tradeNew.value.find((x) => x.name === tradePick.value);
  tradePick.value = '';
  if (t) add(t);
}
</script>

<template>
  <ModalShell :title="editing ? (editing.party.name || 'New customer') : 'Customers'" @close="editing ? (editing = null) : emit('close')">
    <template v-if="editing">
      <PartyFields v-model="editing.party" />
    </template>
    <template v-else>
      <div class="bar">
        <input v-model="query" type="search" placeholder="Find a customer" aria-label="Find a customer" />
        <select v-if="tradeNew.length" v-model="tradePick" aria-label="Copy a wholesale customer" @change="copyTrade">
          <option value="">Copy from wholesale…</option>
          <option v-for="t in tradeNew" :key="t.name" :value="t.name">{{ t.name }}</option>
        </select>
        <button type="button" class="primary" @click="add()">New customer</button>
      </div>
      <p v-if="!customers.length" class="hint">No customers yet. Add one here, or save a buyer from an invoice ("Save as customer").</p>
      <p v-else-if="!shown.length" class="hint">No customer matches.</p>
      <ul class="list">
        <li v-for="c in shown" :key="c.id">
          <button type="button" class="who" @click="edit(c)">
            <strong>{{ c.name }}</strong>
            <small>{{ [c.city, c.country, c.vatNumber || c.companyId, c.email].filter(Boolean).join(' · ') }}</small>
          </button>
          <button type="button" class="quiet" @click="remove(c)">Remove</button>
        </li>
      </ul>
    </template>
    <template v-if="editing" #footer>
      <div class="bar end">
        <button type="button" @click="editing = null">Back</button>
        <button type="button" class="primary" @click="save">Save customer</button>
      </div>
    </template>
  </ModalShell>
</template>

<style scoped>
.bar { display: flex; gap: .5rem; flex-wrap: wrap; margin-bottom: .6rem; }
.bar input { flex: 1 1 10rem; }
.bar.end { justify-content: flex-end; width: 100%; margin: 0; }
.hint { margin: 0 0 .5rem; color: var(--zfy-muted, #5a6472); font-size: .84rem; }
.list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: .3rem; max-height: 60vh; overflow-y: auto; }
.list li { display: flex; align-items: center; gap: .5rem; border-radius: 8px; background: var(--zfy-bg, #f1f4f6); }
.who { flex: 1; display: flex; flex-direction: column; align-items: flex-start; gap: .1rem; border: 0; background: none; text-align: left; padding: .45rem .6rem; min-width: 0; }
.who small { color: var(--zfy-muted, #5a6472); font-size: .76rem; }
</style>
