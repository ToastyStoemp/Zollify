<script setup lang="ts">
import { defineAsyncComponent, onMounted, ref } from 'vue';
import type { Scene } from '../electron/shared';
import { api } from './state';

/** A plate or a model in 3D, in a dialog over the page. three.js loads with the first one opened. */
const props = defineProps<{ kind: 'plate' | 'model'; id: string }>();
const emit = defineEmits<{ close: [] }>();
const Viewer3D = defineAsyncComponent(() => import('./Viewer3D.vue'));

const dialog = ref<HTMLDialogElement | null>(null);
const scene = ref<Scene | null>(null);
const error = ref('');

onMounted(async () => {
  dialog.value?.showModal();
  try {
    scene.value = props.kind === 'plate' ? await api.scene.plate(props.id) : await api.scene.model(props.id);
  } catch (err) {
    error.value = (err instanceof Error ? err.message : String(err)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  }
});
</script>

<template>
  <dialog ref="dialog" class="preview" :aria-label="scene?.title ?? '3D preview'" @close="emit('close')" @cancel="emit('close')">
    <header>
      <strong>{{ scene?.title ?? 'Loading…' }}</strong>
      <span v-if="scene" class="muted small">{{ scene.parts.length }} {{ scene.parts.length === 1 ? 'part' : 'parts' }} · bed {{ scene.bed.x }} × {{ scene.bed.y }} mm</span>
      <span class="spacer"></span>
      <button type="button" class="quiet" aria-label="Close" @click="dialog?.close()">×</button>
    </header>
    <p v-if="error" class="error">{{ error }}</p>
    <div v-else class="stage">
      <Viewer3D v-if="scene" :scene="scene" />
      <p v-else class="muted loading">Reading the models…</p>
    </div>
  </dialog>
</template>

<style scoped>
.preview { width: min(72rem, 94vw); height: min(48rem, 88vh); padding: 0; border: 1px solid var(--zfy-line); border-radius: 12px; background: var(--zfy-surface); color: inherit; display: flex; flex-direction: column; }
.preview:not([open]) { display: none; }
.preview::backdrop { background: rgb(0 0 0 / 45%); }
header { display: flex; align-items: center; gap: .8rem; padding: .6rem .8rem; border-bottom: 1px solid var(--zfy-line); }
.spacer { flex: 1; }
.small { font-size: .82rem; }
.stage { position: relative; flex: 1; min-height: 0; }
.loading { padding: 1rem; }
.error { padding: 1rem; margin: 0; }
</style>
