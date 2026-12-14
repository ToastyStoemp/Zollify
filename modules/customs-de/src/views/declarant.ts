import { loadCustomsDeclarant } from '@zollify/customs-core';
import { sdk } from '../runtime';
import { defaultCustomsDeDeclarant, type CustomsDeDeclarant } from '../engine/model';

/** Module config key the declarant was kept under before the customs hub held one for every country; read once to copy it over.
 * Was: the key holding the declarant shown on every generated document. */
export const DECLARANT_KEY = 'declarant';

/**
 * The declarant's identity plus the two facts tied to the company rather than
 * any one event: its EORI number and the Hauptzollamt responsible for its
 * business address. Both are set once here instead of retyped per event.
 */
export interface StoredDeclarant extends CustomsDeDeclarant {
  eori: string;
  precheckOffice: string;
}

export function defaultStoredDeclarant(): StoredDeclarant {
  return { ...defaultCustomsDeDeclarant(), eori: '', precheckOffice: '' };
}

/** The account's customs declarant (Settings -> Customs declarant), with this country's own fields. */
export function loadDeclarant(): Promise<Partial<StoredDeclarant>> {
  return loadCustomsDeclarant(sdk(), 'de', ['precheckOffice']) as Promise<Partial<StoredDeclarant>>;
}
