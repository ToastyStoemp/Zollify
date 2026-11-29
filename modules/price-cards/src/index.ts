import { defineModule, type Sdk } from '@zollify/sdk';
import { clearSdk, setSdk } from './runtime';

/** The settings a backup carries. The sheet's order is the browser's own (localStorage) and stays out. */
export const BACKUP_CONFIG_KEYS: readonly string[] = ['cardSize', 'showSku'];

/**
 * Price Cards - printable price tags for the table.
 *
 * Reads the catalogue through the SDK and owns nothing of its own beyond
 * layout preferences, so prices on the table can never disagree with prices at
 * the till.
 */
export default defineModule({
  id: 'price-cards',
  version: '0.1.0',
  sdk: '^0.1.0',
  title: 'Price Cards',
  description: 'Printable price cards, straight from the catalogue.',
  requires: ['catalog'],
  minRole: 'member',

  setup(sdk: Sdk) {
    setSdk(sdk);
    sdk.routes.addAll([
      { path: '', name: 'index', title: 'Price sheet', component: () => import('./views/PriceSheetView.vue') },
      { path: 'cards', name: 'cards', title: 'Price cards', component: () => import('./views/PriceCardsView.vue') },
    ]);
    sdk.nav.add({ routeName: 'index', group: 'stock', label: 'Price sheet', icon: 'tag', order: 140 });
    sdk.nav.add({ routeName: 'cards', group: 'stock', label: 'Price cards', icon: 'tag', order: 141 });
    sdk.settings.panel({ id: 'plugin', label: 'Photoshop plugin', minRole: 'admin', component: () => import('./views/PluginSettings.vue') });
    // Its settings go into every backup, by name (BACKUP_CONFIG_KEYS).
    sdk.backup?.({ label: 'price card size and layout', config: BACKUP_CONFIG_KEYS });
    sdk.log.info('price-cards module ready');
  },

  teardown() {
    clearSdk();
  },
});
