<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { accountExportsMade, accountRetention, downloadAccountExport, type RetentionVerdict } from '@zollify/platform';

/**
 * "Download everything (for your records)": the server's complete export of
 * the account, saved as one zip.
 *
 * With `guard` it stands in front of an erasure (wiping the data, deleting
 * the account): it asks the server whether bookkeeping records still have to
 * be downloaded first, says so in the server's words, and offers the download
 * right there. Once the download is saved it asks again, and the erasure can
 * go on. The server enforces all of it; this only explains.
 */
const props = defineProps<{ guard?: 'wipe' | 'delete' }>();
const emit = defineEmits<{ verdict: [verdict: RetentionVerdict | null] }>();

const busy = ref(false);
const received = ref(0);
const error = ref<string | null>(null);
const saved = ref(false);
const verdict = ref<RetentionVerdict | null>(null);

/** Held back: there are records to download before the erasure may go on. */
const needed = computed(() => !!verdict.value && !verdict.value.allowed);
const megabytes = computed(() => (received.value / 1_048_576).toFixed(1));

async function ask(): Promise<void> {
  if (!props.guard) return;
  try {
    verdict.value = await accountRetention(props.guard);
  } catch {
    // Offline or refused: the server still decides when the erasure is asked for.
    verdict.value = null;
  }
  emit('verdict', verdict.value);
}

async function download(): Promise<void> {
  busy.value = true;
  error.value = null;
  saved.value = false;
  received.value = 0;
  try {
    saved.value = await downloadAccountExport((bytes) => (received.value = bytes));
  } catch (err) {
    error.value = `The download did not finish: ${err instanceof Error ? err.message : 'the connection broke off'}. Nothing was saved - try again.`;
  } finally {
    busy.value = false;
  }
}

onMounted(ask);
// A download finished here or elsewhere on the page: the server may now answer differently.
watch(accountExportsMade, ask);
defineExpose({ ask });
</script>

<template>
  <div class="records">
    <template v-if="guard">
      <div v-if="needed" class="notice" role="alert">
        <p>{{ verdict!.message }}</p>
        <p v-if="verdict!.changed.length" class="small">Changed since your last download: {{ verdict!.changed.map((c) => c.holds).join('; ') }}.</p>
      </div>
      <p v-else-if="verdict?.reason === 'exported'" class="ok" role="status">Your last download holds every bookkeeping record. Keep that file safe.</p>
    </template>
    <template v-if="!guard || needed">
      <button type="button" class="download" :disabled="busy" @click="download">
        {{ busy ? `Downloading… ${megabytes} MB` : 'Download everything (for your records)' }}
      </button>
      <p v-if="!guard" class="hint">
        One file with every record the server holds for this account: sales, invoices you issued, expenses with their receipts,
        payouts - as spreadsheets and documents your accountant can open without Zollify. Keep it for as long as you have to keep your books.
        It contains personal data: store it safely.
      </p>
    </template>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-else-if="saved && !guard" class="ok" role="status">Saved. Keep this file somewhere safe.</p>
  </div>
</template>

<style scoped>
.records { display: flex; flex-direction: column; gap: .5rem; align-items: flex-start; width: 100%; }
.notice { border: 1px solid var(--zfy-line, #d6dde4); border-left: 3px solid var(--zfy-danger, #c6512f); border-radius: 8px; padding: .6rem .8rem; display: flex; flex-direction: column; gap: .35rem; font-size: .875rem; width: 100%; box-sizing: border-box; }
.notice p { margin: 0; }
.small { color: var(--zfy-muted, #5a6472); }
.hint { color: var(--zfy-muted, #5a6472); margin: 0; font-size: .875rem; }
.error { color: var(--zfy-danger, #c6512f); margin: 0; font-size: .875rem; }
.ok { color: var(--zfy-accent-ink, #0a5a4a); margin: 0; font-size: .875rem; }
</style>
