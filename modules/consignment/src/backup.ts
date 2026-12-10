import type { ModuleBackup } from '@zollify/sdk';
import { DETAILS_KEY, readPending, type PendingDetail } from './lib/till-places';
import { sendDetails } from './till-workshops';
import { sdk } from './runtime';

/**
 * Consignment's part of a backup: who the workshop places sold at this till
 * are for, while the server does not have the names yet (lib/till-places.ts).
 * The sale carries only the booking; without these the place stays booked
 * for nobody.
 *
 * Only places whose sale went through: a name still in an unpaid cart was
 * never sold. Each keeps the time it was taken, so it is still dropped 30
 * days on, as on the till. Artists, items, rents and workshops are the
 * server's; the till's copy of the workshop list (`tillWorkshops:*`) is
 * fetched again and stays out.
 *
 * Not from another account's backup: those bookings are on its server, and
 * the names would wait here for bookings this account does not have.
 */

const isDetail = (d: unknown): d is PendingDetail =>
  !!d && typeof d === 'object' && typeof (d as PendingDetail).id === 'string' && typeof (d as PendingDetail).name === 'string' && typeof (d as PendingDetail).at === 'number';

const consignmentBackup: ModuleBackup = {
  version: 1,
  async export(out) {
    const sold = (await readPending(sdk().config)).filter((d) => d.sold);
    await out.rows('placeDetails', sold.map(({ id, name, email, sold: s, at }) => ({ id, name, email, sold: s, at })));
  },
  async restore(input, ctx) {
    const rows = input.rows('placeDetails').filter(isDetail);
    if (!ctx.sameAccount) {
      return rows.length ? { restored: 0, skipped: rows.length, note: 'Names for workshop places sold in the other account were left out: the bookings are there.' } : { restored: 0 };
    }
    const here = await readPending(sdk().config);
    const known = new Set(here.map((d) => d.id));
    const back = rows.filter((d) => d.sold && !known.has(d.id)).map((d) => ({ id: d.id, name: d.name, email: typeof d.email === 'string' ? d.email : '', sold: true, at: d.at }));
    if (!back.length) return { restored: 0, skipped: rows.length };
    // Read back through readPending, which drops any older than the till keeps them - and kept as it reads.
    await sdk().config.set(DETAILS_KEY, [...here, ...back]);
    const fresh = await readPending(sdk().config);
    if (fresh.length) await sdk().config.set(DETAILS_KEY, fresh);
    else await sdk().config.remove(DETAILS_KEY);
    const kept = fresh.filter((d) => back.some((b) => b.id === d.id)).length;
    if (kept) void sendDetails();
    return { restored: kept, skipped: rows.length - kept };
  },
};

export default consignmentBackup;
