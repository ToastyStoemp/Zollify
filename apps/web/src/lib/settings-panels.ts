import type { Component } from 'vue';
import type { Role } from '@zollify/sdk';

/**
 * The Settings index: core's own panels and the groups every panel is filed
 * under. Shared by Settings and the "Go to…" search, so a panel is found by
 * the same name in both.
 */

export interface Panel {
  id: string;
  label: string;
  group: string;
  minRole?: Role;
  component: () => Promise<Component | { default: Component }>;
  /** On this phone only: the panel needs a server, and opening it says so. */
  needsSync?: boolean;
}

/**
 * Core's own panels, listed before module contributions.
 *
 * Core is not a module, so it has nothing to register through the SDK - but its
 * settings belong in the same index, not a separate screen.
 */
export const CORE_PANELS: Omit<Panel, 'group'>[] = [
  {
    id: 'core.profile',
    label: 'Business profile',
    minRole: 'admin',
    component: () => import('../views/ProfileSettings.vue'),
  },
  {
    id: 'core.vat',
    label: 'VAT',
    minRole: 'admin',
    component: () => import('../views/VatSettings.vue'),
  },
  {
    id: 'core.data',
    label: 'Backup & restore',
    // The export holds every sale with its amount, and restore overwrites the
    // business - not for staff, who may not even see the day's totals.
    minRole: 'admin',
    component: () => import('../views/DataSettings.vue'),
  },
  {
    id: 'core.security',
    label: 'Account & security',
    component: () => import('../views/SecuritySettings.vue'),
  },
  {
    id: 'core.team',
    label: 'Team',
    minRole: 'admin',
    component: () => import('../views/TeamSettings.vue'),
  },
  {
    id: 'core.webhooks',
    label: 'Webhooks',
    minRole: 'admin',
    component: () => import('../views/WebhooksSettings.vue'),
  },
  {
    id: 'core.problems',
    label: 'Problems',
    minRole: 'admin',
    component: () => import('../views/ProblemsSettings.vue'),
  },
  {
    id: 'core.modules',
    label: 'Modules',
    minRole: 'admin',
    component: () => import('../views/ModulesView.vue'),
  },
  {
    id: 'core.admin',
    label: 'Server admin',
    minRole: 'owner',
    component: () => import('../views/AdminSettings.vue'),
  },
  {
    id: 'core.device',
    label: 'This device',
    component: () => import('../views/DeviceSettings.vue'),
  },
];

/**
 * Settings in the groups a seller looks for them in, not core-versus-module.
 * A module panel lands by its module; one this list does not know goes under
 * More, so a new module never disappears.
 */
export const GROUPS = ['Business', 'Selling', 'Books & paperwork', 'Connections', 'Data & devices', 'Advanced', 'More'];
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
export const groupOf = (id: string): string => GROUP_OF.find(([re]) => re.test(id))?.[1] ?? 'More';

