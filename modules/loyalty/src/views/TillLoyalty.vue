<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue';
import { LOYALTY_MEMBER_LINE_KEY, LOYALTY_REWARD_LINE_KEY, LOYALTY_REWARD_REF_KIND, fmtPrice, loyaltyUnit, memberCodeIn, rewardAmount, rewardLabel } from '@zollify/shared';
import { api, errorText, type Lookup } from '../api';
import { putOnSale, readCard } from '../card-read';
import type { KnownCard } from '../lib/known-cards';
import { sdk } from '../runtime';

/**
 * Over the till: scan or type a customer's card, put the sale on it (a
 * zero-price line naming the member, so the synced sale earns), and use a
 * reward when they have one - a negative line worked out from what is in
 * the cart. A scanned QR in the till's own search box does the attaching
 * without opening this. The server is asked for a moment only: with no
 * answer, a card this till has read before can still take the sale (its
 * stamps are counted when the sale syncs), while the balance and rewards
 * say they need a connection instead of keeping the customer waiting.
 */
const emit = defineEmits<{ close: [] }>();
const input = ref<HTMLInputElement | null>(null);
const code = ref('');
const found = ref<Lookup | null>(null);
/** No answer from the server, but this till knows the card: the sale can go on it, nothing more. */
const remembered = ref<KnownCard | null>(null);
const busy = ref(false);
const error = ref<string | null>(null);
const itemPrice = ref('');
/** Setting the card to a balance (an old paper card brought over): open when allowed. */
const setting = ref(false);
const setTo = ref('');
const currency = computed(() => sdk().data.events.active()?.currency ?? sdk().account()?.profile.defaultCurrency ?? 'EUR');
const money = (n: number) => fmtPrice(n, currency.value);
const onSale = computed(() => sdk().till.findLine(LOYALTY_MEMBER_LINE_KEY));
const rewardOnSale = computed(() => sdk().till.findLine(LOYALTY_REWARD_LINE_KEY));
/** What the sale comes to now, for pricing the reward; null on an older shell that cannot say. */
const cartTotal = computed(() => sdk().till.total?.()?.total ?? null);
const settings = computed(() => found.value?.settings ?? null);
const standing = computed(() => found.value?.member.standing ?? null);
const unit = (n: number) => (settings.value ? loyaltyUnit(settings.value, n) : 'stamps');
const needsPrice = computed(() => settings.value?.reward.kind === 'item');
const rewardValue = computed(() => {
  if (!settings.value) return 0;
  // The reward comes off what is in the cart before it: with one in already, the rest of the cart.
  const base = (cartTotal.value ?? 0) + Math.abs(rewardOnSale.value?.unitPrice ?? 0);
  return rewardAmount(settings.value, base, Number(String(itemPrice.value).replace(',', '.')) || 0);
});

onMounted(async () => {
  await nextTick();
  input.value?.focus();
});

async function look(): Promise<void> {
  const c = memberCodeIn(code.value);
  if (!c) return void (error.value = 'That is not a card code - it reads LY-… on the card.');
  busy.value = true;
  error.value = null;
  found.value = null;
  remembered.value = null;
  const read = await readCard(c);
  // A scan in the till's search took over meanwhile: that one's answer is the one shown there.
  if (read.kind === 'superseded') return void (busy.value = false);
  if (read.kind === 'live') found.value = read.found;
  else if (read.kind === 'remembered') remembered.value = read.card;
  else error.value = read.kind === 'no-card' ? read.message : 'No connection - this card has not been read on this till before, so it cannot be checked now. Carry on with the sale.';
  busy.value = false;
}

/** The sale on a card known from before, with no connection: stamps follow when the sale syncs. */
function attachRemembered(): void {
  if (!remembered.value) return;
  const label = remembered.value.firstName || 'Card';
  if (!putOnSale('', { id: remembered.value.memberId, label: remembered.value.firstName || code.value.trim().slice(-4) })) return void (error.value = 'Open the till with an active event first.');
  sdk().ui.toast(`${label} is on this sale.`, { kind: 'success' });
}

async function setBalance(): Promise<void> {
  if (!found.value) return;
  const n = Math.round(Number(setTo.value));
  if (!(n >= 0)) return void (error.value = 'What should the balance be?');
  busy.value = true;
  error.value = null;
  try {
    const res = await api.setBalance(found.value.member.id, n, 'old card brought over');
    found.value = { ...found.value, member: res.member };
    setting.value = false;
    sdk().ui.toast(`Set to ${n} ${unit(n)}.`, { kind: 'success' });
  } catch (err) {
    error.value = errorText(err, 'Could not set the balance.');
  } finally {
    busy.value = false;
  }
}

function attach(): void {
  if (!found.value) return;
  const m = found.value.member;
  const ok = putOnSale(found.value.settings.programme, { id: m.id, label: m.name || m.code.slice(-4) });
  if (!ok) return void (error.value = 'Open the till with an active event first.');
  sdk().ui.toast(`${m.name || 'The card'} is on this sale.`, { kind: 'success' });
}

function useReward(): void {
  if (!found.value || !settings.value || !standing.value) return;
  if (standing.value.rewards < 1) return void (error.value = `Not enough ${unit(2)} yet.`);
  if (cartTotal.value == null && settings.value.reward.kind !== 'amount') return void (error.value = 'This till cannot say what the sale comes to - update the app to use a percentage or item reward.');
  const amount = rewardValue.value;
  if (!(amount > 0)) return void (error.value = needsPrice.value ? 'Enter the price of the item they are getting.' : 'Put the items in the cart first - the reward comes off them.');
  attach();
  const line = { key: LOYALTY_REWARD_LINE_KEY, name: `Reward · ${rewardLabel(settings.value, money).split(' = ')[1] ?? 'reward'}`, qty: 1, unitPrice: -amount };
  const ok = rewardOnSale.value ? sdk().till.replaceLine(line) : sdk().till.addLine({ ...line, ref: { kind: LOYALTY_REWARD_REF_KIND, id: found.value.member.id } });
  if (!ok) return void (error.value = 'Could not put the reward in the cart.');
  sdk().ui.toast(`${money(amount)} off as the reward.`, { kind: 'success' });
  emit('close');
}
</script>

<template>
  <div class="loyalty">
    <form class="row" @submit.prevent="look">
      <input ref="input" v-model="code" type="text" placeholder="Scan or type the card code (LY-…)" aria-label="Card code" autocomplete="off" spellcheck="false" />
      <button type="submit" class="primary" :disabled="busy">{{ busy ? '…' : 'Look up' }}</button>
    </form>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="onSale && !found" class="hint">{{ onSale.name }} is on this sale.</p>
    <div v-if="remembered" class="member offline">
      <strong>{{ remembered.firstName || 'Card holder' }}</strong>
      <span class="muted">Known from an earlier scan on this till</span>
      <p class="hint" role="status">No connection - the balance and rewards need one. The sale can still go on the card: its {{ unit(2) }} are counted when the till syncs.</p>
      <button type="button" class="primary" :disabled="!!onSale" @click="attachRemembered">{{ onSale ? 'On this sale' : 'Put this sale on the card' }}</button>
    </div>

    <template v-if="found && standing && settings">
      <div class="member">
        <strong>{{ found.member.name || 'Card holder' }}</strong>
        <span class="muted">{{ found.member.code }}</span>
        <p class="big">{{ standing.balance }} <small>{{ unit(standing.balance) }}</small></p>
        <p class="hint">{{ standing.rewards > 0 ? `${standing.rewards} reward${standing.rewards === 1 ? '' : 's'} to use` : `${standing.toNext} more ${unit(standing.toNext)} to the next reward` }} · {{ rewardLabel(settings, money) }}</p>
      </div>
      <div class="actions">
        <button type="button" :disabled="!!onSale && onSale.name.includes(found.member.name || found.member.code.slice(-4))" @click="attach">{{ onSale ? 'On this sale' : 'Put this sale on the card' }}</button>
        <template v-if="standing.rewards > 0">
          <label v-if="needsPrice" class="price"><span>Price of the free item</span><input v-model="itemPrice" type="text" inputmode="decimal" placeholder="0.00" /></label>
          <button type="button" class="primary" @click="useReward">Use a reward{{ rewardValue > 0 ? ` · ${money(rewardValue)} off` : '' }}</button>
        </template>
        <template v-if="found.maySet">
          <button v-if="!setting" type="button" class="quiet" @click="setting = true; setTo = String(standing.balance)">Set the balance (old card brought over)</button>
          <form v-else class="setrow" @submit.prevent="setBalance">
            <input v-model="setTo" type="number" min="0" step="1" aria-label="New balance" />
            <button type="submit" class="primary" :disabled="busy">Set to {{ setTo || 0 }} {{ unit(Number(setTo) || 0) }}</button>
            <button type="button" class="quiet" @click="setting = false">Cancel</button>
          </form>
          <p class="hint">Logged with your name; an admin sees and can change it.</p>
        </template>
      </div>
    </template>
    <p v-else-if="!remembered" class="hint">The customer's card is the QR on their phone or the code under it. Scanning the QR into the till's search box puts the sale on the card too.</p>
  </div>
</template>

<style scoped>
.loyalty { display: flex; flex-direction: column; gap: .8rem; min-width: min(28rem, 90vw); }
.row { display: flex; gap: .4rem; }
.row input { flex: 1; min-width: 0; font-family: ui-monospace, Menlo, monospace; }
.error { margin: 0; color: var(--zfy-danger, #c6512f); font-size: .9rem; }
.hint, .muted { margin: 0; color: var(--zfy-muted, #5a6472); font-size: .85rem; }
.member { display: flex; flex-direction: column; gap: .15rem; padding: .8rem 1rem; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 12px; background: var(--zfy-surface, #fff); }
.member.offline { border-style: dashed; gap: .4rem; }
.big { margin: .2rem 0 0; font-size: 2rem; font-weight: 800; color: var(--zfy-accent-ink, #0a5a4a); line-height: 1.1; }
.big small { font-size: 1rem; font-weight: 600; }
.actions { display: flex; flex-direction: column; gap: .5rem; }
.actions button { min-height: 2.8rem; }
.price { display: flex; flex-direction: column; gap: .2rem; font-size: .85rem; }
.setrow { display: grid; grid-template-columns: 6rem 1fr auto; gap: .4rem; align-items: center; }
.setrow input { min-width: 0; }
</style>
