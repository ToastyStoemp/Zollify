<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { emptyProfile } from '@zollify/shared';
import { DeclarantForm } from '@zollify/ui';
import { DECLARANT_KEY, defaultStoredDeclarant, type StoredDeclarant } from './declarant';
import { sdk } from '../runtime';

/**
 * Declarant details used on every generated document, plus the two facts
 * that belong to the company rather than any one event - EORI number and the
 * customs office where the export is declared - so neither has to be retyped per event. Stored
 * through the SDK's per-module config, separate from the customs-ch
 * declarant, so the two countries' paperwork can name different people.
 */
const form = ref<StoredDeclarant>(defaultStoredDeclarant());
const saved = ref(false);
const error = ref<string | null>(null);

onMounted(async () => {
  const stored = await sdk().config.get<Partial<StoredDeclarant>>(DECLARANT_KEY);
  form.value = { ...defaultStoredDeclarant(), ...(stored ?? {}) };
});

const profile = sdk().account()?.profile.artist ?? emptyProfile().artist;

async function save(): Promise<void> {
  error.value = null;
  try {
    await sdk().config.set(DECLARANT_KEY, { ...form.value });
    saved.value = true;
    setTimeout(() => (saved.value = false), 2500);
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not save the declarant.';
  }
}
</script>

<template>
  <DeclarantForm
    title="Customs declarant (France)"
    hint="Who is declaring the goods, on the packing lists and proforma invoice this module prepares for your customs broker. Your business profile is used by default - fill in a field here only when the declarant differs from it."
    :model="form"
    :profile="profile"
    country-placeholder="France"
    postcode-placeholder="69002 Lyon"
    :saved="saved"
    :error="error"
    @save="save"
  >
    <template #extra>
      <label>
        <span>EORI number</span>
        <input v-model="form.eori" type="text" class="mono" :placeholder="profile.eori || 'FR + SIREN'" />
      </label>
      <label>
        <span>DECO number (relation de dédouanement)</span>
        <input v-model="form.deco" type="text" class="mono" />
      </label>
      <label class="wide">
        <span>Export office (bureau de douane)</span>
        <input v-model="form.exportOffice" type="text" placeholder="Lyon Port Edouard Herriot" />
      </label>
    </template>
    <template #after-hint>
      <p class="hint">
        The export is declared at the customs office where your business is established - look it up once at
        <a href="https://www.douane.gouv.fr" target="_blank" rel="noopener">douane.gouv.fr</a> and save it here.
        Your EORI is FR followed by your SIREN (France moved EORI from SIRET to SIREN in 2026). The DECO number is your
        clearance relationship with that office, the first field of every DELTA IE declaration - your customs office gives
        it to you once; ask its advisory cell (PAE) if you don't have one yet.
      </p>
    </template>
  </DeclarantForm>
</template>

<style scoped>
.hint { color: var(--zfy-muted, #5a6472); margin: 0; font-size: .875rem; }
.mono { font-family: ui-monospace, monospace; font-size: .85rem; }
</style>
