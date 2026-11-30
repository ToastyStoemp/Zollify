<script setup lang="ts">
import { computed } from 'vue';
import { useRoute } from 'vue-router';
import { NEEDS_SYNC_ACCOUNT, SERVER_ONLY_MODULES, SERVER_ONLY_PANELS, SERVER_ONLY_ROUTES, SYNC_ACCOUNT_ADDS } from '../lib/local-gating';

/**
 * What a phone-only shop sees where a server feature would be: the plain
 * reason, and what a sync account adds. One screen for every such place
 * (lib/local-gating.ts), so the wording never drifts.
 */
const route = useRoute();
const what = computed(() => {
  const panel = typeof route.query.panel === 'string' ? route.query.panel : '';
  const from = typeof route.query.for === 'string' ? route.query.for : '';
  return SERVER_ONLY_PANELS[panel] ?? SERVER_ONLY_ROUTES[from] ?? null;
});
const modules = Object.values(SERVER_ONLY_MODULES).sort((a, b) => a.localeCompare(b));
</script>

<template>
  <section class="needs-sync">
    <h2>{{ what ? `${what}: ${NEEDS_SYNC_ACCOUNT.toLowerCase()}` : 'Sync account' }}</h2>
    <p class="lede">
      This shop runs on this phone only. Everything you sell, your products, events, stock and cash-ups are on this phone and nowhere else.
      <template v-if="what">This part of Zollify keeps its data on a server, so it {{ NEEDS_SYNC_ACCOUNT.toLowerCase() }}.</template>
    </p>

    <h3>What a sync account adds</h3>
    <ul class="adds">
      <li v-for="line in SYNC_ACCOUNT_ADDS" :key="line">{{ line }}</li>
    </ul>

    <h3>Modules that need a sync account</h3>
    <p class="hint">{{ modules.join(', ') }}.</p>

    <h3>Moving to a sync account</h3>
    <p class="hint">
      This shop, with its sales, can move into a new, empty sync account on zollify.app or your own server:
      <RouterLink :to="{ name: 'settings', query: { panel: 'core.move' } }">Settings, Move to a sync account</RouterLink>. Until you do, nothing leaves this phone -
      keep the automatic backups on (Settings → Backup &amp; restore), so a lost or broken phone does not take the shop with it.
    </p>
  </section>
</template>

<style scoped>
.needs-sync { display: flex; flex-direction: column; gap: .6rem; max-width: 40rem; }
h2 { margin: 0; font-size: 1.15rem; }
h3 { margin: .6rem 0 0; font-size: .95rem; }
.lede { margin: 0; }
.hint { margin: 0; color: var(--zfy-muted, #5a6472); font-size: .9rem; }
.adds { margin: 0; padding-left: 1.2rem; display: flex; flex-direction: column; gap: .25rem; }
</style>
