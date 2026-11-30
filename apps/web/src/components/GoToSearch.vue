<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { useRouter, type RouteLocationRaw } from 'vue-router';
import { roleAtLeast } from '@zollify/sdk';
import { currentAccount } from '@zollify/platform';
import { Icon, ModalShell } from '@zollify/ui';
import { contributions } from '../boot';
import { matchesQuery, type NavSection } from '../lib/nav';
import { CORE_PANELS } from '../lib/settings-panels';

/**
 * "Go to…": type a few letters, land on any page or settings panel. With no
 * query it lists every page by section - the whole map of the app at once,
 * for when you know what you want but not where it lives.
 */
const props = defineProps<{ sections: NavSection[] }>();
const emit = defineEmits<{ close: [] }>();
const router = useRouter();

interface Target { key: string; label: string; where: string; icon: string; to: RouteLocationRaw }

const pages = computed<Target[]>(() => [
  { key: 'home', label: 'Home', where: '', icon: 'home', to: { name: 'home' } },
  ...props.sections.flatMap((sec) =>
    sec.pages.map((p) => ({ key: p.routeName, label: p.label, where: sec.pages.length > 1 && sec.title !== p.label ? sec.title : '', icon: p.icon || sec.icon, to: { name: p.routeName } })),
  ),
]);

const panels = computed<Target[]>(() => {
  const role = currentAccount.value?.role;
  if (!role) return [];
  const core = CORE_PANELS.filter((p) => !p.minRole || roleAtLeast(role, p.minRole));
  return [...core, ...contributions.settingsFor(role)].map((p) => ({ key: `settings:${p.id}`, label: p.label, where: 'Settings', icon: 'settings', to: { name: 'settings', query: { panel: p.id } } }));
});

const query = ref('');
const results = computed<Target[]>(() => {
  const q = query.value.trim();
  if (!q) return pages.value;
  const all = [...pages.value, { key: 'settings', label: 'Settings', where: '', icon: 'settings', to: { name: 'settings' } }, ...panels.value];
  const lower = q.toLowerCase();
  // Pages whose own name starts with the query first, then any other match.
  const rank = (t: Target): number => (t.label.toLowerCase().startsWith(lower) ? 0 : t.label.toLowerCase().includes(lower) ? 1 : 2);
  return all.filter((t) => matchesQuery(`${t.label} ${t.where}`, q)).sort((a, b) => rank(a) - rank(b));
});

const active = ref(0);
watch(results, () => (active.value = 0));
const list = ref<HTMLElement | null>(null);
function move(by: number): void {
  const n = results.value.length;
  if (!n) return;
  active.value = (active.value + by + n) % n;
  void nextTick(() => list.value?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }));
}
async function go(t: Target | undefined): Promise<void> {
  if (!t) return;
  emit('close');
  await router.push(t.to);
}
</script>

<template>
  <ModalShell title="Go to" @close="emit('close')">
    <div class="goto">
      <label class="field">
        <Icon name="search" :size="16" />
        <input
          v-model="query"
          type="search"
          placeholder="Page or setting…"
          aria-label="Go to a page or setting"
          aria-controls="goto-results"
          :aria-activedescendant="results[active] ? `goto-${results[active]!.key}` : undefined"
          autocomplete="off"
          @keydown.down.prevent="move(1)"
          @keydown.up.prevent="move(-1)"
          @keydown.enter.prevent="go(results[active])"
        />
      </label>
      <ul id="goto-results" ref="list" role="listbox" aria-label="Pages">
        <li
          v-for="(t, i) in results"
          :id="`goto-${t.key}`"
          :key="t.key"
          role="option"
          :aria-selected="i === active"
          :class="{ on: i === active }"
          @click="go(t)"
          @mousemove="active = i"
        >
          <Icon :name="t.icon || 'chevron-right'" :size="16" />
          <span class="label">{{ t.label }}</span>
          <small v-if="t.where">{{ t.where }}</small>
        </li>
        <li v-if="!results.length" class="none">Nothing called that. Try another word.</li>
      </ul>
      <p class="hint"><kbd>↑</kbd> <kbd>↓</kbd> to pick, <kbd>Enter</kbd> to open. <kbd>Ctrl</kbd> <kbd>K</kbd> opens this from anywhere.</p>
    </div>
  </ModalShell>
</template>

<style scoped>
.goto { display: flex; flex-direction: column; gap: .6rem; min-width: min(28rem, 100%); }
.field { position: relative; display: flex; align-items: center; }
.field .zfy-icon { position: absolute; left: .65rem; color: var(--zfy-muted, #5a6472); pointer-events: none; }
.field input { width: 100%; padding-left: 2.1rem; min-height: 2.6rem; font-size: 1rem; }
ul { list-style: none; margin: 0; padding: 0; max-height: min(24rem, 55vh); overflow-y: auto; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 10px; }
li { display: flex; align-items: center; gap: .6rem; padding: .55rem .75rem; cursor: pointer; font-size: .9rem; }
li + li { border-top: 1px solid var(--zfy-line, #d6dde4); }
li.on { background: var(--zfy-accent-soft, #deeee9); color: var(--zfy-accent-ink, #0a5a4a); }
li .zfy-icon { color: var(--zfy-muted, #5a6472); flex-shrink: 0; }
li.on .zfy-icon { color: inherit; }
.label { flex: 1; min-width: 0; }
li small { color: var(--zfy-muted, #5a6472); font-size: .76rem; }
li.none { cursor: default; color: var(--zfy-muted, #5a6472); }
.hint { margin: 0; font-size: .76rem; color: var(--zfy-muted, #5a6472); }
kbd { font: inherit; font-size: .72rem; padding: .05rem .3rem; border: 1px solid var(--zfy-line, #d6dde4); border-radius: 4px; background: var(--zfy-bg, #f1f4f6); }
@media (pointer: coarse) {
  .hint { display: none; }
}
</style>
