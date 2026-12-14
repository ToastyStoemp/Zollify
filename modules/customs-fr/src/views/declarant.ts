import { loadCustomsDeclarant } from '@zollify/customs-core';
import { sdk } from '../runtime';
import { defaultCustomsFrDeclarant, type CustomsFrDeclarant } from '../engine/model';

/** Module config key the declarant was kept under before the customs hub held one for every country; read once to copy it over.
 * Was: the key holding the declarant shown on every generated document. */
export const DECLARANT_KEY = 'declarant';

/**
 * The declarant's identity plus the two facts tied to the company rather than
 * any one event: its EORI number and the customs office responsible for its
 * business address. Both are set once here instead of retyped per event.
 */
export interface StoredDeclarant extends CustomsFrDeclarant {
  eori: string;
  /** DELTA IE clearance relationship number (DECO), issued by the customs office the business is attached to. */
  deco: string;
  exportOffice: string;
}

export function defaultStoredDeclarant(): StoredDeclarant {
  return { ...defaultCustomsFrDeclarant(), eori: '', deco: '', exportOffice: '' };
}

/** The account's customs declarant (Settings -> Customs declarant), with this country's own fields. */
export function loadDeclarant(): Promise<Partial<StoredDeclarant>> {
  return loadCustomsDeclarant(sdk(), 'fr', ['deco', 'exportOffice']) as Promise<Partial<StoredDeclarant>>;
}
