/**
 * One customs declarant for every country module. The customs hub edits it
 * (Settings -> Customs declarant); each country module reads it here. It is
 * a synced account setting, not module config, so every module can read it.
 *
 * The identity fields are shared. Each country's own extra fields (the
 * German Hauptzollamt, the French DECO number...) sit under `countries`.
 * A field left blank falls back to the business profile, as before.
 */
export const CUSTOMS_DECLARANT_KEY = 'customs.declarant';

export const DECLARANT_IDENTITY_FIELDS = [
  'companyName',
  'fullName',
  'street',
  'street2',
  'postCodeCity',
  'countryOfOrigin',
  'phone',
  'email',
  'vatId',
  'eori',
] as const;

export type DeclarantIdentity = Record<(typeof DECLARANT_IDENTITY_FIELDS)[number], string>;

export interface StoredCustomsDeclarant extends Partial<DeclarantIdentity> {
  /** Per country ('de', 'fr'): the fields only that country's paperwork needs. */
  countries?: Record<string, Record<string, string>>;
  /** Country modules whose old, separate declarant setting was already copied in. */
  migrated?: string[];
}

interface SdkLike {
  data: { settings: { get<T>(key: string): Promise<T | undefined>; set(key: string, value: unknown): Promise<void> } };
  config: { get<T>(key: string): Promise<T | undefined> };
}

/** Module config key each country module kept its own declarant under, before this. */
const LEGACY_KEY = 'declarant';

/**
 * The declarant as one flat record: the shared identity plus `country`'s own
 * `fields`. The first time a country module calls this, its old declarant
 * setting is copied in: identity fields only where still blank, so the first
 * module read wins and no saved value is lost.
 */
export async function loadCustomsDeclarant(
  sdk: SdkLike,
  country: string,
  fields: readonly string[] = [],
): Promise<Partial<Record<string, string>>> {
  let stored = (await sdk.data.settings.get<StoredCustomsDeclarant>(CUSTOMS_DECLARANT_KEY)) ?? {};
  if (!stored.migrated?.includes(country)) {
    // ponytail: copy-once on read; if this device reads before sync brings the
    // shared record, it only fills blanks, so it cannot wipe what is there.
    const legacy = (await sdk.config.get<Record<string, string>>(LEGACY_KEY)) ?? {};
    const next: StoredCustomsDeclarant = { ...stored, countries: { ...stored.countries }, migrated: [...(stored.migrated ?? []), country] };
    for (const k of DECLARANT_IDENTITY_FIELDS) if (!next[k] && legacy[k]) next[k] = legacy[k];
    if (fields.length && !next.countries![country]) next.countries![country] = pick(legacy, fields);
    stored = next;
    // Only admins may write synced settings; staff just read what is there.
    await sdk.data.settings.set(CUSTOMS_DECLARANT_KEY, next).catch(() => undefined);
  }
  return { ...pick(stored as Record<string, string>, DECLARANT_IDENTITY_FIELDS), ...pick(stored.countries?.[country] ?? {}, fields) };
}

/**
 * Only filled-in fields, so defaults are not clobbered by blanks. The second
 * address line goes with its street: a layer that sets its own street keeps
 * its own (even blank, or missing) second line, never the one under
 * another street.
 */
export function stripEmpty<T extends object>(obj: Partial<T> | undefined): Partial<T> {
  if (!obj) return {};
  const o = obj as Record<string, unknown>;
  const out = Object.fromEntries(Object.entries(o).filter(([k, v]) => (v !== '' && v != null) || (k === 'street2' && !!o.street)));
  // A layer saved before the second line existed (an older event's override)
  // has a street but no street2 key at all: it still must not inherit a unit.
  if (o.street && out.street2 == null) out.street2 = '';
  return out as Partial<T>;
}

/**
 * What an event stores for a field that follows an account default (the EORI,
 * a customs office): its own value only when it differs. Blank means "as the
 * default", so a later change to the default still reaches the event.
 */
export function ownOnly(value: string, fallback: string | undefined): string {
  return value.trim() === (fallback ?? '').trim() ? '' : value;
}

function pick(from: Record<string, string>, keys: readonly string[]): Record<string, string> {
  return Object.fromEntries(keys.map((k) => [k, from[k] ?? '']));
}
