<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { emptyProfile } from '@zollify/shared';
import { DeclarantForm } from '@zollify/ui';
import { CUSTOMS_DECLARANT_KEY, DECLARANT_IDENTITY_FIELDS, type DeclarantIdentity, type StoredCustomsDeclarant } from '@zollify/customs-core';
import { sdk } from '../runtime';

/**
 * The one customs declarant every country module uses, with a section for
 * each installed country that needs more (Germany: Hauptzollamt; France:
 * DECO number and export office). Saved as a synced account setting.
 */
const identity = ref<DeclarantIdentity>(Object.fromEntries(DECLARANT_IDENTITY_FIELDS.map((k) => [k, ''])) as DeclarantIdentity);
const de = ref({ precheckOffice: '' });
const fr = ref({ deco: '', exportOffice: '' });
let stored: StoredCustomsDeclarant = {};
const saved = ref(false);
const error = ref<string | null>(null);

const router = useRouter();
const hasDe = router.hasRoute('customs-de:index');
const hasFr = router.hasRoute('customs-fr:index');

onMounted(async () => {
  stored = (await sdk().data.settings.get<StoredCustomsDeclarant>(CUSTOMS_DECLARANT_KEY)) ?? {};
  for (const k of DECLARANT_IDENTITY_FIELDS) identity.value[k] = stored[k] ?? '';
  de.value = { ...de.value, ...stored.countries?.de };
  fr.value = { ...fr.value, ...stored.countries?.fr };
});

const profile = sdk().account()?.profile.artist ?? emptyProfile().artist;

async function save(): Promise<void> {
  error.value = null;
  try {
    stored = { ...stored, ...identity.value, countries: { ...stored.countries, de: { ...de.value }, fr: { ...fr.value } } };
    await sdk().data.settings.set(CUSTOMS_DECLARANT_KEY, stored);
    saved.value = true;
    setTimeout(() => (saved.value = false), 2500);
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Could not save the declarant.';
  }
}
</script>

<template>
  <DeclarantForm
    title="Customs declarant"
    hint="Who is declaring the goods, on the paperwork of every customs country. Your business profile is used by default - fill in a field here only when the declarant differs from it."
    :model="identity"
    :profile="profile"
    :saved="saved"
    :error="error"
    @save="save"
  >
    <template #extra>
      <label>
        <span>EORI number</span>
        <input v-model="identity.eori" type="text" class="mono" :placeholder="profile.eori" />
      </label>
    </template>
    <template #after-hint>
      <fieldset v-if="hasDe">
        <legend>🇩🇪 Germany</legend>
        <label>
          <span>Precheck office (Hauptzollamt)</span>
          <input v-model="de.precheckOffice" type="text" placeholder="Hauptzollamt Berlin" />
        </label>
        <p class="hint">
          The Hauptzollamt responsible for your business address, not a free choice. Look it up once at
          <a href="https://www.zoll.de" target="_blank" rel="noopener">zoll.de</a>.
        </p>
      </fieldset>
      <fieldset v-if="hasFr">
        <legend>🇫🇷 France</legend>
        <div class="grid">
          <label>
            <span>DECO number</span>
            <input v-model="fr.deco" type="text" class="mono" />
          </label>
          <label>
            <span>Export office (bureau de douane)</span>
            <input v-model="fr.exportOffice" type="text" placeholder="Lyon Saint-Exupéry" />
          </label>
        </div>
        <p class="hint">
          The DECO (numéro de relation de dédouanement) opens every DELTA IE declaration. Your customs office
          gives it to you; ask its advice unit (PAE). See
          <a href="https://www.douane.gouv.fr" target="_blank" rel="noopener">douane.gouv.fr</a>.
        </p>
      </fieldset>
    </template>
  </DeclarantForm>
</template>

<style scoped>
fieldset { border: 1px solid var(--zfy-border, #d8dde3); border-radius: .5rem; padding: .75rem; display: flex; flex-direction: column; gap: .5rem; margin: 0; }
legend { font-weight: 600; padding: 0 .25rem; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); gap: .75rem; }
label { display: flex; flex-direction: column; gap: .25rem; font-size: .875rem; }
.hint { color: var(--zfy-muted, #5a6472); margin: 0; font-size: .875rem; }
.mono { font-family: ui-monospace, monospace; font-size: .85rem; }
</style>
