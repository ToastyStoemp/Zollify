import { defineModule, type Sdk } from '@zollify/sdk';
import { clearSdk, setSdk } from './runtime';

/**
 * Invoices for Belgian and German businesses: invoices and credit notes in
 * Peppol BIS Billing 3.0, as Belgian businesses must send them from 2026,
 * checked against the seller country's rules. The id stays 'peppol-be', as it
 * was when the module was Belgian only, so nobody's invoices move. Numbered by
 * the server in one gap-free sequence, frozen once issued, sent through the
 * business's Peppol access point or downloaded as UBL. A till sale can
 * become an invoice for a business customer.
 */
export default defineModule({
  id: 'peppol-be',
  version: '0.2.0',
  sdk: '^0.1.0',
  title: 'Invoices',
  description: 'Issue invoices and credit notes by the Belgian or German rules, keep your customers, send over Peppol through your access point or download the UBL.',
  minRole: 'admin',

  setup(sdk: Sdk) {
    setSdk(sdk);
    sdk.routes.add({ path: '', name: 'index', title: 'Invoices', component: () => import('./views/InvoicesView.vue'), minRole: 'admin' });
    sdk.nav.add({ routeName: 'index', group: 'books', label: 'Invoices', icon: 'file-text', order: 220, minRole: 'admin' });
    sdk.settings.panel({ id: 'peppol', label: 'Invoices', component: () => import('./views/PeppolSettings.vue'), minRole: 'admin', order: 120 });
  },

  teardown() {
    clearSdk();
  },
});
