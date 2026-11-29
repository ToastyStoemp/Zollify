import { reactive } from 'vue';
import { receiptLink } from '@zollify/shared';
import { openCoreDb } from './db';
import { getAccount, getApiBase } from '../session';
import { isLocalMode } from '../local-mode';

/**
 * What this screen shows once a sale is paid: a thank-you, a QR code to the
 * customer's online receipt, both or neither.
 *
 * Kept in core's device-local settings and never synced: a register facing
 * the seller and a customer display on the same account usually want
 * different answers, and each device decides only for itself.
 */

export interface AfterSalePrefs {
  thankYou: boolean;
  receiptQr: boolean;
}

const KEY = 'core.afterSale';
const DEFAULTS: AfterSalePrefs = { thankYou: true, receiptQr: true };

export const afterSalePrefs = reactive<AfterSalePrefs>({ ...DEFAULTS });

function requireAccountId(): string {
  const account = getAccount();
  if (!account) throw new Error('After-sale settings were used while signed out.');
  return account.accountId;
}

export async function loadAfterSalePrefs(): Promise<AfterSalePrefs> {
  const row = await openCoreDb(requireAccountId()).settings.get(KEY);
  const stored = (row?.value ?? {}) as Partial<AfterSalePrefs>;
  Object.assign(afterSalePrefs, DEFAULTS, {
    ...(typeof stored.thankYou === 'boolean' ? { thankYou: stored.thankYou } : {}),
    ...(typeof stored.receiptQr === 'boolean' ? { receiptQr: stored.receiptQr } : {}),
  });
  // An online receipt lives on a server: on this phone only there is none to point to.
  if (isLocalMode()) afterSalePrefs.receiptQr = false;
  return { ...afterSalePrefs };
}

export async function setAfterSalePrefs(patch: Partial<AfterSalePrefs>): Promise<void> {
  Object.assign(afterSalePrefs, patch);
  await openCoreDb(requireAccountId()).settings.put({ key: KEY, value: { ...afterSalePrefs } });
}

/**
 * The customer-facing link for a receipt token. Built from the server this
 * app syncs with - on the web that is the page's own origin, in the Android
 * shell the configured server - since that server is what answers it.
 */
export function receiptUrlFor(token: string): string {
  // No server, no online receipt: '' means none, and no QR code is made (POS checks for it).
  if (isLocalMode()) return '';
  return receiptLink(serverRoot(), token);
}

/** A public page of that same server, from its path (`/p/...`). */
export function publicUrlFor(path: string): string {
  if (isLocalMode()) return '';
  return `${serverRoot()}${path.startsWith('/') ? path : `/${path}`}`;
}

function serverRoot(): string {
  const api = new URL(getApiBase() || '/api', typeof location !== 'undefined' ? location.href : 'http://localhost/');
  return `${api.origin}${api.pathname.replace(/\/api\/?$/, '')}`.replace(/\/+$/, '');
}
