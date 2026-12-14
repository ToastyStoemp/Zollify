import { loadCustomsDeclarant } from '@zollify/customs-core';
import { sdk } from '../runtime';
import type { CustomsArtist } from '../engine/model';
/** Module config key the declarant was kept under before the customs hub held one for every country; read once to copy it over.
 * Was: the key holding the declarant (the "artist" party on every document). */
export const DECLARANT_KEY = 'declarant';

/** The account's customs declarant (Settings -> Customs declarant), with this country's own fields. */
export function loadDeclarant(): Promise<Partial<CustomsArtist>> {
  return loadCustomsDeclarant(sdk(), 'ch') as Promise<Partial<CustomsArtist>>;
}
