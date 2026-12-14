import { defineModule, type Sdk } from '@zollify/sdk';
import { CUSTOMS_BUNDLE_REQUEST, type CustomsBundleRequest } from '@zollify/customs-core';
import { frenchBundleProvider } from './bundle';
import { DECLARANT_KEY } from './views/declarant';
import { clearSdk, setSdk } from './runtime';

/** What a backup carries: the declarant, with its EORI and export office, typed in once on this device. Events, products and their customs data are core's. */
export const BACKUP_CONFIG_KEYS: readonly string[] = [DECLARANT_KEY];

/**
 * Customs (France) - export/re-import paperwork for a booth leaving France
 * for a fair outside the EU (Switzerland), independent of customs-de and
 * customs-ch so a booth from one country never needs another's module.
 *
 * Scope is deliberately limited: this generates preparation documents
 * (packing lists, a proforma, a DTI filing sheet) for the declarant to fill
 * in DELTA IE's web form on douane.gouv.fr, or for a customs broker. It does
 * not generate or submit a DELTA IE declaration itself - nobody on this team
 * has DELTA IE test access, and a confidently wrong customs declaration is
 * worse than no automation at all. Research and sources:
 * docs/france-customs.md.
 */
export default defineModule({
  id: 'customs-fr',
  version: '0.1.0',
  sdk: '^0.1.0',
  title: 'Customs (France)',
  description: 'DELTA IE export/re-import preparation: packing lists, proforma and a DTI filing sheet.',
  requires: ['catalog', 'customs-hub'],
  minRole: 'admin',

  setup(sdk: Sdk) {
    setSdk(sdk);
    sdk.routes.addAll([
      {
        path: '',
        name: 'index',
        title: 'Customs (France)',
        component: () => import('./views/CustomsFrView.vue'),
      },
      {
        path: 'documents/:eventId',
        name: 'documents',
        title: 'Customs (France) documents',
        component: () => import('./views/DocumentsView.vue'),
      },
    ]);

    sdk.settings.panel({
      id: 'declarant',
      label: 'Customs declarant (France)',
      component: () => import('./views/DeclarantSettings.vue'),
      order: 121,
    });

    // The customs hub's "export all documents" buttons ask each country module for its documents.
    sdk.events.on(CUSTOMS_BUNDLE_REQUEST, (req) => (req as CustomsBundleRequest).providers.push(frenchBundleProvider));

    // Its settings go into every backup, by name (BACKUP_CONFIG_KEYS).
    sdk.backup?.({ label: 'declarant details', config: BACKUP_CONFIG_KEYS });
    sdk.log.info('customs-fr module ready');
  },

  teardown() {
    clearSdk();
  },
});
