import { defineModule, type Sdk } from '@zollify/sdk';
import { clearSdk, setSdk } from './runtime';

/**
 * Customs hub - one entry point in front of customs-ch, customs-de and customs-fr.
 *
 * The country modules keep their own routes and storage (different legal
 * forms, different data). This module adds a single "Customs" nav entry, a
 * picker view that routes into whichever country modules are installed, and
 * the one customs declarant they all use (Settings -> Customs declarant,
 * stored by customs-core's CUSTOMS_DECLARANT_KEY).
 */
export default defineModule({
  id: 'customs-hub',
  version: '0.1.5',
  sdk: '^0.1.0',
  title: 'Customs',
  description: 'One place to pick Swiss, German or French customs paperwork and set the one customs declarant they all use.',
  requires: ['catalog'],
  minRole: 'admin',

  setup(sdk: Sdk) {
    setSdk(sdk);
    sdk.routes.add({
      path: '',
      name: 'index',
      title: 'Customs',
      component: () => import('./views/HubView.vue'),
    });

    sdk.settings.panel({
      id: 'declarant',
      label: 'Customs declarant',
      component: () => import('./views/DeclarantSettings.vue'),
      order: 121,
    });

    sdk.nav.add({ routeName: 'index', group: 'events', label: 'Customs', icon: 'file-text', order: 120 });

    sdk.log.info('customs-hub module ready');
  },

  teardown() {
    clearSdk();
  },
});
