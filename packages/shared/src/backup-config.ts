/**
 * A module's device-local settings (`sdk.config`) in a backup: only the keys
 * the module lists, never the whole store - the same store also holds what
 * must not travel (a payment provider's key, copies of the server's data,
 * the camera or printer this phone paired with).
 *
 * Restoring fills what is missing here and leaves the rest: config rows carry
 * no time, so a value already on this device is taken to be the newer one -
 * on a replacement phone nothing is set yet, and everything comes back.
 */

/** A key/value store such as `sdk.config`. */
export interface ConfigStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}

export interface ConfigBackupRow {
  key: string;
  value: unknown;
}

/** The listed keys that hold a value, as rows for `BackupWriter.rows`. */
export async function exportConfigKeys(store: ConfigStore, keys: readonly string[]): Promise<ConfigBackupRow[]> {
  const rows: ConfigBackupRow[] = [];
  for (const key of keys) {
    const value = await store.get(key);
    if (value !== undefined && value !== null) rows.push({ key, value: JSON.parse(JSON.stringify(value)) as unknown });
  }
  return rows;
}

/**
 * Writes rows back for keys on the list that are not set here yet; any other
 * key in the file is ignored, whatever it says. Resolves to how many it set.
 */
export async function restoreConfigKeys(store: ConfigStore, rows: readonly unknown[], keys: readonly string[]): Promise<number> {
  const allowed = new Set(keys);
  let set = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const { key, value } = row as Partial<ConfigBackupRow>;
    if (typeof key !== 'string' || !allowed.has(key) || value === undefined || value === null) continue;
    const here = await store.get(key);
    if (here !== undefined && here !== null) continue;
    await store.set(key, value);
    set++;
  }
  return set;
}
