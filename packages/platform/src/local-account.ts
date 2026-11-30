import type { AccountSnapshot } from '@zollify/sdk';
import { ProfileUpdateSchema, VatProfileSchema, cleanArtistUpdate, cleanProfileLinks, emptyProfile, type AccountProfile, type ProfileUpdate } from '@zollify/shared';
import { openCoreDb } from './core/db';

/**
 * The business profile of a phone-only shop (local-mode.ts), changed on the
 * phone with the rules the server applies to `PUT /api/account/profile`
 * (server-core routes/account.ts) - so the same answers are refused in the
 * same words, and the move to a sync account later carries a profile the
 * server would have accepted.
 *
 * Loaded on first use, never at start.
 */

/** A copy in core's device-local settings, so a backup and the later move find it next to the data. */
export const LOCAL_PROFILE_KEY = 'core.localProfile';

export async function localProfileUpdate(current: AccountSnapshot, input: ProfileUpdate): Promise<AccountSnapshot> {
  const parsed = ProfileUpdateSchema.safeParse(input);
  if (!parsed.success) throw new Error('That profile is not valid.');
  const body = parsed.data;
  const was: AccountProfile = { ...emptyProfile(), ...current.profile };
  const artistUpdate = body.artist && cleanArtistUpdate(body.artist);
  const links = body.links ? cleanProfileLinks({ ...was.links, ...body.links }) : was.links;
  const profile: AccountProfile = {
    setupCompletedAt: body.setupCompleted ? (was.setupCompletedAt ?? Date.now()) : was.setupCompletedAt,
    artist: { ...was.artist, ...(artistUpdate ?? {}) },
    defaultCurrency: body.defaultCurrency ?? was.defaultCurrency,
    vat: VatProfileSchema.parse({ ...was.vat, ...(body.vat ?? {}) }),
    staffSeesTotals: body.staffSeesTotals ?? was.staffSeesTotals ?? false,
    ...((body.sells ?? was.sells) ? { sells: body.sells ?? was.sells } : {}),
    ...(links ? { links } : {}),
  };
  const next: AccountSnapshot = { ...current, accountName: body.name ?? current.accountName, profile, localOnly: true };
  // Best effort: the snapshot in localStorage is what the app starts from.
  await openCoreDb(current.accountId)
    .settings.put({ key: LOCAL_PROFILE_KEY, value: { name: next.accountName, profile } })
    .catch(() => undefined);
  return next;
}
