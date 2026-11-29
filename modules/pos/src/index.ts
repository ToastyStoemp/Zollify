import { defineModule, type Sdk } from '@zollify/sdk';
import { clearSdk, setSdk } from './runtime';
import { refreshReceiptCopies } from './lib/branding';
import { listenForRemotePayments } from './payments/satellite';
import { loadLateApprovals } from './lib/late-approvals';
import { POS_BACKUP_KEYS } from './backup-keys';
import { allProviders, onActiveProviderChanged, defaultProviderId, setActiveProvider } from './payments/registry';

/**
 * POS - taking money at the booth.
 *
 * Zollify never touches the sale itself: myPOS and SumUp terminals take the
 * card and settle to the vendor's bank. This module orchestrates the checkout,
 * records the result and prints the receipt, which is what keeps PCI scope out
 * of the platform entirely.
 *
 * Payment providers are a nested plugin layer inside this module - adding a new
 * terminal means adding a provider here, and the platform never learns it
 * exists.
 */
export default defineModule({
  id: 'pos',
  version: '0.1.14',
  sdk: '^0.1.0',
  title: 'POS',
  description: 'Cart, checkout and receipts, with pluggable payment terminals.',
  requires: ['catalog'],
  minRole: 'member',

  setup(sdk: Sdk) {
    setSdk(sdk);

    sdk.routes.addAll([
      { path: '', name: 'index', title: 'Sell', component: () => import('./views/PosView.vue') },
      {
        path: 'receipt/:saleId',
        name: 'receipt',
        title: 'Receipt',
        component: () => import('./views/ReceiptView.vue'),
      },
    ]);

    sdk.nav.add({ routeName: 'index', group: 'selling', label: 'Sell', icon: 'shopping-cart', order: 100 });

    sdk.settings.panel({
      id: 'receipts',
      label: 'Receipts',
      component: () => import('./views/ReceiptSettings.vue'),
      minRole: 'admin',
      order: 101,
    });

    // First-run setup asks how the seller takes card payments; the full list stays under Settings → Card terminal.
    sdk.setup.step({
      id: 'payments',
      title: 'Card payments',
      component: () => import('./views/PaymentSetup.vue'),
      minRole: 'admin',
      order: 100,
    });

    sdk.settings.panel({
      id: 'payments',
      label: 'Card terminal',
      component: () => import('./views/PaymentSettings.vue'),
      // Which terminal the till talks to is an account-level decision, not
      // something a helper working one event should be changing mid-shift.
      minRole: 'admin',
      order: 100,
    });

    // Its receipt and terminal set-up (by name, backup-keys.ts) and the late-card warnings (backup.ts, loaded only then) go into every backup.
    sdk.backup?.({ label: 'receipt and card terminal settings, late card warnings', config: POS_BACKUP_KEYS, load: () => import('./backup').then((m) => m.default) });

    // A card charged without a sale stays on the till's screen across reloads until someone deals with it.
    void loadLateApprovals().catch(() => undefined);

    // A Carbon answers remote payment triggers from any screen; the subscription is released with the module.
    listenForRemotePayments();

    void sdk.config.get<string>('activeProvider').then(async (id) => {
      // A terminal that no longer exists (ZollBridge) falls back to recording cards by hand, visibly.
      if (id && !allProviders().some((p) => p.id === id)) {
        await sdk.config.set('activeProvider', 'manual');
        sdk.ui.toast('ZollBridge is no longer supported - pick a card terminal under Settings → Card terminal.', { kind: 'warning', timeoutMs: 8000 });
        return;
      }
      if (id) return onActiveProviderChanged(id as never);
      // Never chosen: a Carbon starts on its own card reader rather than manual entry.
      const fallback = defaultProviderId();
      if (fallback !== 'manual') await setActiveProvider(fallback);
    });

    // Receipt branding set on another device: fetched while this one is online, so the till has it when it is not.
    void refreshReceiptCopies();
    sdk.events.on('sync:completed', () => void refreshReceiptCopies());

    sdk.log.info('pos module ready');
  },

  teardown() {
    clearSdk();
  },
});
