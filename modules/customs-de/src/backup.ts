import type { ModuleBackup } from '@zollify/sdk';
import { exportConfigKeys, restoreConfigKeys } from '@zollify/shared';
import { DECLARANT_KEY } from './views/declarant';
import { sdk } from './runtime';

/**
 * German customs' part of a backup: the declarant, with its EORI number and
 * Hauptzollamt, typed in once on this device. Events, products and their
 * customs data are core's.
 * Restoring fills only what is not set on this device yet.
 */
export const BACKUP_KEYS: readonly string[] = [DECLARANT_KEY];

const backup: ModuleBackup = {
  version: 1,
  async export(out) {
    await out.rows('config', await exportConfigKeys(sdk().config, BACKUP_KEYS));
  },
  async restore(input) {
    return { restored: await restoreConfigKeys(sdk().config, input.rows('config'), BACKUP_KEYS) };
  },
};

export default backup;
