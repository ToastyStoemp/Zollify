<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import { Icon } from '@zollify/ui';

/**
 * A row of tags with a field to add one. Typing a tag the account already
 * uses takes its spelling ("a3" becomes "A3"), so one tag is never two.
 */
const model = defineModel<string[] | undefined>();
const props = defineProps<{ options: string[]; label: string }>();

const draft = ref('');
const listId = useId();
const tags = computed(() => model.value ?? []);
const open = computed(() => props.options.filter((o) => !tags.value.includes(o)));

function add(): void {
  const typed = draft.value.replace(/,/g, ' ').trim();
  draft.value = '';
  if (!typed) return;
  const name = props.options.find((o) => o.toLowerCase() === typed.toLowerCase()) ?? typed;
  if (!tags.value.includes(name)) model.value = [...tags.value, name];
}
function remove(tag: string): void {
  model.value = tags.value.filter((t) => t !== tag);
}
</script>

<template>
  <span class="tagchips">
    <span v-for="t in tags" :key="t" class="chip">
      {{ t }}
      <button type="button" :aria-label="`Remove tag ${t}`" @click="remove(t)"><Icon name="x" :size="10" /></button>
    </span>
    <input v-model="draft" type="text" :list="listId" placeholder="Add tag" :aria-label="label" @keydown.enter.prevent="add" @keydown.,.prevent="add" @change="add" />
    <datalist :id="listId"><option v-for="o in open" :key="o" :value="o" /></datalist>
  </span>
</template>

<style scoped>
.tagchips { display: flex; flex-wrap: wrap; align-items: center; gap: .3rem; }
.chip { display: inline-flex; align-items: center; gap: .2rem; padding: .1rem .2rem .1rem .5rem; border-radius: 999px; background: var(--zfy-accent-soft, #deeee9); color: var(--zfy-accent-ink, #0a5a4a); font-size: .78rem; font-weight: 600; }
.chip button { display: grid; place-items: center; width: 1.3rem; height: 1.3rem; min-height: 0; padding: 0; border: 0; border-radius: 999px; background: none; color: inherit; }
.chip button:hover { background: var(--zfy-surface, #fff); }
input { flex: 1; min-width: 6rem; max-width: 10rem; min-height: 2rem; padding: .1rem .5rem; font-size: .8rem; }
</style>
