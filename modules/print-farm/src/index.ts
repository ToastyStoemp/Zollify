import { defineModule, type Sdk } from '@zollify/sdk';
import { clearSdk, setSdk } from './runtime';

/**
 * Print Farm - the desktop app that runs the 3D printers (apps/print-farm), seen and steered from
 * any device: which desks are on, what each printer is doing, the plates queued, the targets every
 * desk shares, and requests to set the copies wanted, fill them, plan plates or start one.
 * Starting a print on request only happens on a desk that allows it.
 */
export default defineModule({
  id: 'print-farm',
  version: '0.1.0',
  sdk: '^0.1.0',
  title: 'Print Farm',
  description: 'See your 3D printers from any device: what each one prints, the time left, the plates queued. Set targets every desk shares, send the copies wanted, and start the next plate.',
  requires: ['catalog'],
  // Anyone may watch; changing settings and sending requests is for owners and admins (the server checks).
  minRole: 'member',

  setup(sdk: Sdk) {
    setSdk(sdk);
    sdk.routes.add({ path: '', name: 'index', title: 'Print Farm', component: () => import('./views/PrintFarmView.vue') });
    sdk.nav.add({ routeName: 'index', group: 'stock', label: 'Print Farm', icon: 'layers', order: 170 });
  },

  teardown() {
    clearSdk();
  },
});
