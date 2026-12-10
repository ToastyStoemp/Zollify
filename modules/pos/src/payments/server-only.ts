import type { PaymentProviderId } from './provider';
import { localOnly } from '../runtime';

/**
 * Terminals that are driven through the server: a Carbon used from another
 * device (the server's live channel), Nexi SmartPOS and SumUp Solo over the
 * cloud (server routes). On this phone only they are not offered, and say
 * "Needs a sync account". Every other terminal runs on the phone itself.
 */
export const SERVER_ONLY_PROVIDERS: ReadonlySet<PaymentProviderId> = new Set<PaymentProviderId>(['mypos-carbon-remote', 'nexi-smartpos', 'sumup-cloud']);

export const serverOnlyHere = (id: PaymentProviderId): boolean => SERVER_ONLY_PROVIDERS.has(id) && localOnly();
