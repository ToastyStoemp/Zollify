<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import type { Signup } from '@zollify/shared';
import { SIGNUP_REF_KIND, fmtPrice, isStore } from '@zollify/shared';
import { errorText, today } from '../api';
import { sdk } from '../runtime';
import { workshopTillLine } from '../line-people';
import { loadTillWorkshops, sellPlace, type TillWorkshopRow } from '../till-workshops';
import { copyAge } from '../lib/till-places';

/**
 * Over the till: take payment for a workshop. Pick someone who is booked and
 * has not paid, or sell a place to someone at the counter; their places go
 * in the cart like any item, and once the sale is through the sign-up list
 * shows them paid. A refund at the till un-pays them again.
 *
 * A place sold to someone at the counter is booked by the server when the
 * sale syncs, so it sells without a connection too - from the workshops as
 * this device last saw them, said plainly to be maybe out of date. People
 * booked ahead are listed only with a connection.
 */
const emit = defineEmits<{ close: [] }>();

type Row = TillWorkshopRow;
const store = computed(() => sdk().data.events.active());
const rows = ref<Row[] | null>(null);
const live = ref(true);
const copiedAt = ref<number | null>(null);
const error = ref<string | null>(null);

/** Paid on this device but maybe not synced yet - never offered twice. */
const paidHere = computed(() => {
  const ids = new Set<string>();
  for (const tx of sdk().data.transactions.recent()) {
    if (tx.revertedAt) continue;
    for (const item of tx.items) if (item.ref?.kind === SIGNUP_REF_KIND) ids.add(item.ref.id);
  }
  return ids;
});

async function refresh(): Promise<void> {
  if (!store.value || !isStore(store.value)) return;
  try {
    const view = await loadTillWorkshops(store.value.id);
    if (!view) {
      error.value = 'No connection, and this till has not seen the workshops yet. Open Workshop once with a connection - after that, places sell without one.';
      return;
    }
    rows.value = view.rows;
    live.value = view.live;
    copiedAt.value = view.at;
  } catch (err) {
    error.value = errorText(err, 'Could not load workshops.');
  }
}
onMounted(refresh);

const now = today();
const fmtDay = (d: string): string => (d === now ? 'Today' : new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }));
const unpaid = (w: Row): Signup[] => w.unpaid.filter((s) => !paidHere.value.has(s.id));

function charge(w: Row, s: Signup): void {
  // The sale says what was sold and refers to the booking; who it is for is the seller's to see only.
  const added = sdk().till.addLine(workshopTillLine(w, s));
  if (added) emit('close');
}

// -- Someone at the counter ---------------------------------------------------
const walkInFor = ref<string | null>(null);
const walkIn = reactive({ name: '', email: '', seats: '1' });
const seatsWanted = computed(() => Math.max(1, Math.floor(Number(walkIn.seats) || 1)));
const busy = ref(false);
async function sell(w: Row): Promise<void> {
  if (!walkIn.name.trim()) return;
  if (seatsWanted.value > w.left) {
    error.value = `Only ${w.left} place${w.left === 1 ? '' : 's'} left${live.value ? '' : ' when last checked'}.`;
    return;
  }
  busy.value = true;
  error.value = null;
  try {
    // Charged now, booked by the server when the sale syncs - with a connection or without.
    if (await sellPlace(w, { name: walkIn.name.trim(), email: walkIn.email.trim(), seats: seatsWanted.value })) emit('close');
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="till-workshops">
    <p v-if="!store || !isStore(store)" class="hint">Open a store's till to take payment for its workshops.</p>
    <template v-else>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
      <p v-if="rows && !live" class="stale" role="status">
        No connection - these are the workshops as this till last saw them ({{ copyAge(copiedAt ?? 0) }}). Places left may be out of date. A place you sell now is booked once the sale syncs.
      </p>
      <p v-if="!rows && !error" class="hint">Loading…</p>
      <p v-else-if="rows && !rows.length" class="hint">No workshops at {{ store.name }}.</p>
      <article v-for="w in rows ?? []" :key="w.id" class="ws">
        <header>
          <strong>{{ w.title }}</strong>
          <span class="hint">{{ fmtDay(w.date) }} · {{ w.time }} · {{ w.price ? `${fmtPrice(w.price, w.currency)} a place` : 'free' }} · {{ w.booked }}/{{ w.capacity }} booked</span>
          <span v-if="w.price > 0" class="hint left">{{ w.left }} place{{ w.left === 1 ? '' : 's' }} left<template v-if="!live"> when last checked - may be out of date</template></span>
        </header>
        <template v-if="w.price > 0">
          <p v-if="!live" class="hint">People who booked ahead show here once connected.</p>
          <p v-else-if="!unpaid(w).length" class="hint">Everyone booked has paid.</p>
          <button v-for="s in unpaid(w)" :key="s.id" type="button" class="person" @click="charge(w, s)">
            <span>{{ s.name }}<template v-if="s.seats > 1"> × {{ s.seats }}</template></span>
            <strong>{{ fmtPrice(w.price * s.seats, w.currency) }}</strong>
          </button>
          <div v-if="walkInFor === w.id" class="walkin">
            <input v-model="walkIn.name" type="text" placeholder="Name" aria-label="Name" />
            <input v-model="walkIn.email" type="email" placeholder="Email (optional)" aria-label="Email" />
            <input v-model="walkIn.seats" type="number" min="1" step="1" inputmode="numeric" aria-label="Places" class="seats" />
            <button type="button" class="primary" :disabled="busy || !walkIn.name.trim()" @click="sell(w)">Add to sale</button>
          </div>
          <button v-else-if="w.left > 0" type="button" class="quiet" @click="walkInFor = w.id; Object.assign(walkIn, { name: '', email: '', seats: '1' })">+ Sell a place to someone here</button>
          <p v-else-if="w.waiting > 0" class="hint">Full - people are on the waitlist.</p>
          <p v-else class="hint">Full<template v-if="!live"> when last checked</template>.</p>
        </template>
      </article>
    </template>
  </div>
</template>

<style scoped>
.till-workshops { display: flex; flex-direction: column; gap: .8rem; }
.hint { margin: 0; color: var(--zfy-muted, #5a6472); font-size: .84rem; }
.error { margin: 0; color: var(--zfy-danger, #c6512f); }
.stale { margin: 0; padding: .55rem .7rem; border-radius: 10px; background: var(--zfy-warn-soft, #fdf1d8); color: var(--zfy-ink, #1a2230); font-size: .86rem; }
.ws { display: flex; flex-direction: column; gap: .4rem; padding-bottom: .7rem; border-bottom: 1px solid var(--zfy-line, #d6dde4); }
.ws:last-child { border-bottom: 0; }
.ws header { display: flex; flex-direction: column; gap: .1rem; }
.person { display: flex; justify-content: space-between; align-items: center; gap: .6rem; width: 100%; min-height: 2.8rem; padding: .4rem .8rem; text-align: left; font-weight: 400; }
.walkin { display: flex; gap: .4rem; flex-wrap: wrap; }
.walkin input { flex: 1 1 8rem; }
.walkin .seats { flex: 0 0 4.5rem; }
</style>
