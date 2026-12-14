import type { SalesEvent } from '@zollify/shared';
import { fileSafe, type CustomsBundle, type CustomsBundleProvider, type CustomsPhase } from '@zollify/customs-core';
import { buildCustomsFrState, readCustomsFrBlob } from './engine/adapter';
import { buildPackingListHtml } from './engine/packing-list';
import { buildProformaHtml } from './engine/proforma';
import { defaultCustomsFrDeclarant, type CustomsFrDeclarant, type CustomsFrState } from './engine/model';
import { DECLARANT_KEY, type StoredDeclarant } from './views/declarant';
import { sdk } from './runtime';

function stripEmpty<T extends object>(obj: Partial<T> | undefined): Partial<T> {
  if (!obj) return {};
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== '' && v != null)) as Partial<T>;
}

/**
 * The same state the French documents page builds, from what is saved:
 * business profile, the declarant settings, then this event's own record - the
 * page's own layering and fallbacks, field for field.
 */
export async function storedCustomsFrState(ev: SalesEvent): Promise<CustomsFrState> {
  const blob = readCustomsFrBlob(ev);
  const stored = await sdk().config.get<Partial<StoredDeclarant>>(DECLARANT_KEY);
  const profile = sdk().account()?.profile.artist;
  const declarant: CustomsFrDeclarant = {
    ...defaultCustomsFrDeclarant(),
    ...stripEmpty<CustomsFrDeclarant>(profile),
    ...stripEmpty<CustomsFrDeclarant>(stored ?? undefined),
    ...stripEmpty<CustomsFrDeclarant>(blob.declarant),
  };
  const m = blob.meta;
  const combined = Array.isArray(blob.combinedEventIds) ? blob.combinedEventIds : [];
  const withSaved: SalesEvent = {
    ...ev,
    customsFr: {
      declarant,
      meta: {
        exportOffice: m?.exportOffice || stored?.exportOffice || '',
        eori: m?.eori || stored?.eori || profile?.eori || '',
        deco: m?.deco || stored?.deco || '',
        exportMrn: m?.exportMrn ?? '',
        destinationCountry: m?.destinationCountry || ev.venue?.country || '',
        transportMode: m?.transportMode ?? '3 - Road',
        vehicleReg: m?.vehicleReg ?? '',
        totalPackages: m?.totalPackages ?? 1,
        referenceNumber: m?.referenceNumber ?? '',
        transportNationality: m?.transportNationality ?? 'FR',
        exitOffice: m?.exitOffice ?? '',
        placeOfDeclaration: m?.placeOfDeclaration ?? '',
        incoterms: m?.incoterms ?? '',
      },
    },
  };
  const api = sdk().data;
  const stock = await api.events.stock(ev.id);
  return buildCustomsFrState(withSaved, api.products.list(), stock, api.transactions.recent(), combined, api.events.list());
}

/** Before: the export packing list and proforma invoice. After: the re-import packing list and the sold goods list. */
export function frenchDocuments(state: CustomsFrState, phase: CustomsPhase, fileBase: string): CustomsBundle {
  const bundle: CustomsBundle = {
    country: 'France',
    currency: state.meta.currency || 'EUR',
    fileBase,
    docs: [],
    files: [],
    links: [],
    notes: [],
  };
  if (phase === 'before') {
    bundle.docs.push({ title: 'Packing list (export)', html: buildPackingListHtml(state, 'export', 'detailed') });
    bundle.docs.push({ title: 'Proforma invoice', html: buildProformaHtml(state) });
  } else {
    bundle.docs.push({ title: 'Packing list (re-import)', html: buildPackingListHtml(state, 'reimport', 'detailed') });
    bundle.docs.push({ title: 'Sold goods list', html: buildPackingListHtml(state, 'sold', 'detailed') });
  }
  return bundle;
}

export const frenchBundleProvider: CustomsBundleProvider = {
  country: 'fr',
  label: 'France',
  async build(eventId, phase) {
    const ev = sdk().data.events.get(eventId);
    if (!ev) return null;
    return frenchDocuments(await storedCustomsFrState(ev), phase, fileSafe(ev.name));
  },
};
