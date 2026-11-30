<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { appUpdate, installAppUpdate, reloadAppContent, snoozeUpdateNotice, updateBanner } from '@zollify/platform';

/**
 * The update offer, at the top of the screen in the page's own flow - it
 * pushes the page down instead of lying over the till's buttons or the cart.
 * Shown only while no sale is in progress (app-updates.ts follows the till);
 * "Later" puts it away until the next quiet moment.
 */
const props = defineProps<{ /** Above the till, whose frame bleeds over the page padding: keep clear of it. */ overTill?: boolean }>();
const offer = updateBanner;

/**
 * The banner's height (with its margin) as --zfy-top-banner, 0 without it, so
 * a page sized to the screen (the till) can take it off its own height
 * instead of pushing its last buttons below the fold.
 */
const root = ref<HTMLElement | null>(null);
const publish = (): void => {
  const el = root.value;
  const h = el ? el.offsetHeight + parseFloat(getComputedStyle(el).marginBottom || '0') : 0;
  document.documentElement.style.setProperty('--zfy-top-banner', `${Math.round(h)}px`);
};
const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(publish);
watch(
  root,
  (el, before) => {
    if (before) observer?.unobserve(before);
    if (el) observer?.observe(el);
    publish();
  },
  { flush: 'post' },
);
watch(() => props.overTill, publish, { flush: 'post' });
onBeforeUnmount(() => {
  observer?.disconnect();
  document.documentElement.style.setProperty('--zfy-top-banner', '0px');
});
const busy = computed(() => appUpdate.installing !== '');
const buttonLabel = computed(() => {
  if (appUpdate.installing === 'syncing') return 'Sending sales first…';
  if (appUpdate.installing === 'opening') return 'Opening…';
  return 'Install update';
});
</script>

<template>
  <div v-if="offer" ref="root" :class="['update-banner', { 'over-till': overTill }]" role="status" aria-live="polite">
    <div class="text">
      <template v-if="offer.kind === 'install'">
        <strong>App update {{ offer.version }} is ready</strong>
        <span>The app restarts to install it - about a minute. Sales and unsent changes are kept.</span>
      </template>
      <template v-else>
        <strong>New version {{ offer.version }} is ready</strong>
        <span>Reloading takes a few seconds. Sales and unsent changes are kept.</span>
      </template>
      <span v-if="appUpdate.installNote" class="note">{{ appUpdate.installNote }}</span>
    </div>
    <div class="actions">
      <button v-if="offer.kind === 'install'" type="button" class="primary" :disabled="busy" @click="installAppUpdate()">{{ buttonLabel }}</button>
      <button v-else type="button" class="primary" @click="reloadAppContent()">Reload now</button>
      <button type="button" class="later" :disabled="busy" @click="snoozeUpdateNotice()">Later</button>
    </div>
  </div>
</template>

<style scoped>
.update-banner {
  display: flex; flex-wrap: wrap; align-items: center; gap: .4rem .75rem;
  margin: 0 0 .75rem; padding: .45rem .6rem .45rem .8rem;
  border: 1px solid var(--zfy-accent, #0e7c66); border-radius: 10px;
  background: var(--zfy-accent-soft, #deeee9); color: var(--zfy-accent-ink, #0a5a4a);
  font-size: .82rem;
}
.update-banner.over-till { margin-bottom: 2.25rem; } /* .75rem + the till's -1.5rem bleed */
@media (max-width: 860px) { .update-banner.over-till { margin-bottom: 1.75rem; } } /* + its -1rem bleed */
.text { display: flex; flex-direction: column; flex: 1 1 14rem; min-width: 0; }
.text strong { font-size: .86rem; }
.text span { color: var(--zfy-ink, inherit); opacity: .85; font-size: .76rem; }
.text .note { color: var(--zfy-warning-ink, #8a5a1e); opacity: 1; }
.actions { display: flex; gap: .4rem; flex: none; }
.actions button { min-height: 2.25rem; padding: .3rem .8rem; border-radius: 8px; font-size: .82rem; font-weight: 600; }
.actions .later { background: transparent; border: 1px solid currentColor; color: inherit; }
</style>
