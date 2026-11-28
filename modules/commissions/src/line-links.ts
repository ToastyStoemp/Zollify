import type { SaleLineDetail } from '@zollify/sdk';
import { api } from './api';

/**
 * The tracking page of a commission paid for on a sale, for the receipt.
 *
 * The page's address holds the commission's token - whoever has it sees the
 * customer's page. A sale is copied to every device of the account and can
 * never be erased, so the token is not put in it: the sale refers to the
 * commission by id, and the address is read here, through this module's own
 * signed-in route, at the moment a receipt is shown or printed.
 */

const seen = new Map<string, string>();
const LABEL = 'Follow your commission';

/** A commission was just charged at this till: its receipt can carry the page offline too. */
export function rememberTrackingPage(c: { id: string; publicPath: string }): void {
  seen.set(c.id, c.publicPath);
}

/** The SDK's `describeLines` handler. */
export async function describeCommissionLines(refs: { kind: string; id: string }[]): Promise<Record<string, SaleLineDetail>> {
  const ids = new Set(refs.map((r) => r.id));
  const paths = await api.list().then(
    (res) => new Map(res.commissions.map((c) => [c.id, c.publicPath] as const)),
    () => seen,
  );
  return Object.fromEntries([...ids].flatMap((id) => (paths.get(id) ? [[id, { link: { label: LABEL, path: paths.get(id)! } }]] : [])));
}
