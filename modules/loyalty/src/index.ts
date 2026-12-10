import { defineModule, type Sdk } from '@zollify/sdk';
import { LOYALTY_MEMBER_REF_KIND, LOYALTY_MODULE_ID, memberCodeIn } from '@zollify/shared';
import { scanCard, serverIsBack } from './card-read';
import { clearKnownCards, forgetMember as forgetKnownCard } from './lib/known-cards';
import { clearSdk, sdk as currentSdk, setSdk } from './runtime';
import { describeMemberLines, forgetMember } from './line-people';

/**
 * Loyalty - a stamp card or points on the customer's phone.
 *
 * The customer joins from a QR on the table and gets a card: a code on a
 * web page, and a Google Wallet pass when the account has an issuer. At the
 * till the card is scanned (or typed) and the sale carries a zero-price line
 * that refers to the member by id - never by name, a sale cannot be erased;
 * the server counts stamps from the synced sales and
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
    // History and the cart show whose card it was while the member exists; the sale never says.
    sdk.till.describeLines?.(describeMemberLines);
    // A sync went through, so the server answers again: stop skipping it.
    sdk.events.on('sync:completed', serverIsBack);
    // A member erased on another device reaches this one as a redaction of the sales they were on:
    // their card goes from this till's copy of read cards then, not only once the server refuses it.
    sdk.events.on('sale:lines-redacted', ({ refs }) => {
      for (const ref of refs) {
        if (ref.moduleId !== LOYALTY_MODULE_ID || ref.kind !== LOYALTY_MEMBER_REF_KIND) continue;
        forgetMember(ref.id);
        void forgetKnownCard(sdk.config, ref.id);
      }
    });
    sdk.log.info('loyalty module ready');
  },

  // Signing out and switching the module off both end here: the device's copy of read cards goes too.
  async teardown() {
    await clearKnownCards(currentSdk().config);
    clearSdk();
  },
});
