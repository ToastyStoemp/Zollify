import { defineModule, type Sdk } from '@zollify/sdk';
import { memberCodeIn } from '@zollify/shared';
import { scanCard, serverIsBack } from './card-read';
import { clearKnownCards } from './lib/known-cards';
import { clearSdk, sdk as currentSdk, setSdk } from './runtime';

/**
 * Loyalty - a stamp card or points on the customer's phone.
 *
 * The customer joins from a QR on the table and gets a card: a code on a
 * web page, and a Google Wallet pass when the account has an issuer. At the
 * till the card is scanned (or typed) and the sale carries a zero-price line
 * naming the member; the server counts stamps from the synced sales and
 * keeps the pass up to date. A reward comes off the sale as a negative line.
 * Reading a card never holds the till: with no answer from the server the
 * sale still goes on a card this till has read before (card-read.ts).
 * The records live on the server half; this is the till's and the owner's
 * side of them.
 */
export default defineModule({
  id: 'loyalty',
  version: '0.1.0',
  sdk: '^0.1.0',
  title: 'Loyalty',
  description: 'A stamp card or points on the customer\'s phone (Google Wallet), earned at the till and spent as a reward.',
  requires: ['events'],
  // Staff read cards at the till; the programme and the members are the admins'.
  minRole: 'member',

  setup(sdk: Sdk) {
    setSdk(sdk);
    sdk.routes.add({ path: '', name: 'index', title: 'Loyalty', minRole: 'admin', component: () => import('./views/MembersView.vue') });
    sdk.nav.add({ routeName: 'index', group: 'selling', label: 'Loyalty', icon: 'gift', order: 130, minRole: 'admin' });
    sdk.settings.panel({ id: 'setup', label: 'Loyalty card', component: () => import('./views/LoyaltySettings.vue'), minRole: 'admin', order: 230 });
    sdk.till.action({ id: 'card', label: 'Loyalty card', icon: 'gift', tile: true, order: 60, component: () => import('./views/TillLoyalty.vue') });
    // A card's QR scanned into the till's search: attach the member to the sale right there.
    sdk.till.onLookup(async (code) => {
      const member = memberCodeIn(code);
      return member ? scanCard(member) : null;
    });
    // A sync went through, so the server answers again: stop skipping it.
    sdk.events.on('sync:completed', serverIsBack);
    sdk.log.info('loyalty module ready');
  },

  // Signing out and switching the module off both end here: the device's copy of read cards goes too.
  async teardown() {
    await clearKnownCards(currentSdk().config);
    clearSdk();
  },
});
