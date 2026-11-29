<script setup lang="ts">
import { computed, onUnmounted, ref, shallowRef, watch, type Component } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { currentAccount, localMode } from '@zollify/platform';
import { LOCAL_PANEL_FOR, NEEDS_SYNC_ACCOUNT, SERVER_ONLY_PANELS } from '../lib/local-gating';
import { roleAtLeast, type Role } from '@zollify/sdk';
import { contributions } from '../boot';
import { Icon } from '@zollify/ui';
import { openProblemErrors } from '../lib/problems';

interface Panel {
  id: string;
  label: string;
  group: string;
  minRole?: Role;
  component: () => Promise<Component | { default: Component }>;
  /** On this phone only: the panel needs a server, and opening it says so. */
  needsSync?: boolean;
}

const account = currentAccount;

/**
 * Core's own panels, listed before module contributions.
 *
 * Core is not a module, so it has nothing to register through the SDK - but its
 * settings belong in the same index, not a separate screen.
 */
const corePanels: Omit<Panel, 'group'>[] = [
  {
    id: 'core.profile',
    label: 'Business profile',
    minRole: 'admin',
    component: () => import('./ProfileSettings.vue'),
  },
  {
    id: 'core.vat',
    label: 'VAT',
    minRole: 'admin',
    component: () => import('./VatSettings.vue'),
  },
  {
    id: 'core.data',
    label: 'Backup & restore',
    // The export holds every sale with its amount, and restore overwrites the
    // business - not for staff, who may not even see the day's totals.
    minRole: 'admin',
    component: () => import('./DataSettings.vue'),
  },
  {
    id: 'core.security',
    label: 'Account & security',
    component: () => import('./SecuritySettings.vue'),
  },
  {
    id: 'core.team',
    label: 'Team',
    minRole: 'admin',
    component: () => import('./TeamSettings.vue'),
  },
  {
    id: 'core.webhooks',
    label: 'Webhooks',
    minRole: 'admin',
    component: () => import('./WebhooksSettings.vue'),
  },
  {
    id: 'core.problems',
    label: 'Problems',
    minRole: 'admin',
    component: () => import('./ProblemsSettings.vue'),
  },
  {
    id: 'core.modules',
    label: 'Modules',
    minRole: 'admin',
    component: () => import('./ModulesView.vue'),
  },
  {
    id: 'core.admin',
    label: 'Server admin',
    minRole: 'owner',
    component: () => import('./AdminSettings.vue'),
  },
  {
    id: 'core.device',
    label: 'This device',
    component: () => import('./DeviceSettings.vue'),
  },
];

/**
 * Settings in the groups a seller looks for them in, not core-versus-module.
 * A module panel lands by its module; one this list does not know goes under
 * More, so a new module never disappears.
 */
const GROUPS = ['Business', 'Selling', 'Books & paperwork', 'Connections', 'Data & devices', 'Advanced', 'More'];
const GROUP_OF: [RegExp, string][] = [
  [/^core\.(profile|team|security|phone|sync-account|move)$/, 'Business'],
  // The Photoshop plugin is a Price cards extra for designers, not a selling setting.
  [/^price-cards\.plugin$/, 'Advanced'],
  [/^core\.vat$|^pos\.|^public-events\.|^label-printer\.|^price-cards\./, 'Selling'],
  [/^(customs-[a-z]+|peppol-be|economic|tax|tax-deadlines|consignment|costs)\./, 'Books & paperwork'],
  [/^core\.webhooks$/, 'Advanced'],
  [/^shopify-sync\./, 'Connections'],
  [/^core\.(data|device)$/, 'Data & devices'],
  [/^core\.(problems|modules|admin)$/, 'Advanced'],
];
const groupOf = (id: string): string => GROUP_OF.find(([re]) => re.test(id))?.[1] ?? 'More';

/** Below the sidebar breakpoint (900, see styles.css): the list and a panel are two screens, not two columns. */
const phoneQuery = typeof matchMedia === 'function' ? matchMedia('(max-width: 900px)') : null;
const phone = ref(phoneQuery?.matches ?? false);
const onPhoneChange = (e: MediaQueryListEvent): void => {
  phone.value = e.matches;
};
phoneQuery?.addEventListener('change', onPhoneChange);
onUnmounted(() => phoneQuery?.removeEventListener('change', onPhoneChange));

const panels = computed<Panel[]>(() => {
  const role = account.value?.role;
  if (!role) return [];

  const core = (localMode.value ? localPanels() : corePanels).filter((p) => !p.minRole || roleAtLeast(role, p.minRole)).map((p) => ({ ...p, group: groupOf(p.id) }));
  const fromModules: Panel[] = contributions.settingsFor(role).map((p) => ({
    id: p.id,
    label: p.label,
    group: groupOf(p.id),
    component: p.component,
  }));

  return [...core, ...fromModules];
});

/**
 * On this phone only (lib/local-gating.ts): a panel with a phone-only stand-in
 * is swapped for it, one that needs a server stays listed but says so when
 * opened, and "Sync account" says what one adds.
 */
const NEEDS_SYNC = (): Promise<Component | { default: Component }> => import('./NeedsSyncAccount.vue');
const LOCAL_STAND_INS: Record<string, Omit<Panel, 'group'>> = {
  'core.phone': { id: 'core.phone', label: 'This phone & app lock', component: () => import('./LocalPhoneSettings.vue') },
};
function localPanels(): Omit<Panel, 'group'>[] {
  const list = corePanels.flatMap((p): Omit<Panel, 'group'>[] => {
    const standIn = LOCAL_PANEL_FOR[p.id];
    if (standIn) return [LOCAL_STAND_INS[standIn]!];
    if (p.id in SERVER_ONLY_PANELS) return [{ ...p, component: NEEDS_SYNC, needsSync: true }];
    return [p];
  });
  return [
    ...list,
    { id: 'core.sync-account', label: 'Sync account', component: NEEDS_SYNC },
    { id: 'core.move', label: 'Move to a sync account', component: () => import('./MoveToServer.vue'), minRole: 'owner' },
  ];
}

const route = useRoute();
const router = useRouter();

/**
 * The open panel lives in the URL (`#/settings?panel=core.team`) so a reload
 * lands on the same panel and the back button steps between them, and so a
 * module can link straight to its own settings.
 */
const selected = computed<string | null>(() => {
  const wanted = typeof route.query.panel === 'string' ? route.query.panel : null;
  if (wanted && panels.value.some((p) => p.id === wanted)) return wanted;
  return phone.value ? null : (panels.value[0]?.id ?? null);
});

function select(id: string): void {
  void router.push({ name: 'settings', query: { panel: id } });
}

const activePanel = computed(() => panels.value.find((p) => p.id === selected.value) ?? null);
const activeComponent = shallowRef<Component | null>(null);

watch(
  activePanel,
  async (panel) => {
    if (!panel) {
      activeComponent.value = null;
      return;
    }
    const loaded = await panel.component();
    activeComponent.value = ((loaded as { default?: Component }).default ?? loaded) as Component;
  },
  { immediate: true },
);

const groups = computed(() => [
  ...GROUPS.map((name) => ({ name, items: panels.value.filter((p) => p.group === name) })),
]);
</script>

<template>
  <section class="settings" :class="{ phone }">
    <h1 v-if="!phone || !activePanel">Settings</h1>
    <router-link v-else :to="{ name: 'settings' }" class="back"><Icon name="arrow-left" :size="14" /> Settings</router-link>

    <div class="layout">
      <nav v-if="!phone || !activePanel" aria-label="Settings sections">
        <template v-for="group in groups" :key="group.name">
          <p v-if="group.items.length" class="group">{{ group.name }}</p>
          <button
            v-for="panel in group.items"
            :key="panel.id"
            type="button"
            :class="{ active: panel.id === selected }"
            :aria-current="panel.id === selected ? 'page' : undefined"
            @click="select(panel.id)"
          >
            {{ panel.label }}<i v-if="panel.id === 'core.problems' && openProblemErrors && !localMode" class="pdot" aria-label="has open errors"></i>
            <small v-if="panel.needsSync" class="needs-sync">{{ NEEDS_SYNC_ACCOUNT }}</small>
          </button>
        </template>
      </nav>

      <div v-if="!phone || activePanel" class="panel">
        <component :is="activeComponent" v-if="activeComponent" />
      </div>
    </div>
  </section>
</template>

<style scoped>
.settings { display: flex; flex-direction: column; gap: 1rem; }
h1 { margin: 0; font-size: 1.35rem; }
.layout { display: grid; grid-template-columns: 13rem 1fr; gap: 1.5rem; align-items: start; }
nav { display: flex; flex-direction: column; gap: .2rem; }
.group { margin: .6rem 0 .1rem; font-size: .7rem; letter-spacing: .1em; text-transform: uppercase; color: var(--zfy-faint, #8a94a2); }
.group:first-child { margin-top: 0; }
nav button { text-align: left; border-color: transparent; background: transparent; justify-content: flex-start; }
nav .pdot { display: inline-block; width: .45rem; height: .45rem; margin-left: .4rem; border-radius: 50%; background: var(--zfy-danger, #c6512f); vertical-align: middle; }
nav .needs-sync { display: block; font-size: .72rem; font-weight: 400; color: var(--zfy-muted, #5a6472); }
nav button.active { background: var(--zfy-accent-soft, #deeee9); color: var(--zfy-accent-ink, #0a5a4a); font-weight: 600; }
/* Each panel is a different component (SecuritySettings, ProfileSettings, …)
   loaded into .panel via <component :is>, so this can't reach its own root
   element without :deep() - scoped styles only tag elements the OWNING
   component's own template renders, and that root belongs to the panel
   component, not this one. Centers whatever max-width a panel sets for
   itself; a panel with no opinion (fills 100%) is unaffected either way. */
.panel > :deep(*) { margin-inline: auto; }
@media (max-width: 900px) {
  .layout { grid-template-columns: 1fr; }
  nav { gap: .35rem; }
  nav button { display: flex; align-items: center; justify-content: space-between; width: 100%; min-height: 2.8rem; border: 1px solid var(--zfy-line, #d6dde4); background: var(--zfy-surface, #fff); }
  nav button::after { content: '\203A'; color: var(--zfy-muted, #5a6472); font-size: 1.1rem; }
  .group { margin: .6rem 0 .1rem; }
  .back { display: inline-flex; align-items: center; gap: .35rem; color: var(--zfy-muted, #5a6472); text-decoration: none; font-size: .9rem; }
}
</style>
