import type { ModuleBackup } from '@zollify/sdk';
import { exportConfigKeys, restoreConfigKeys } from '@zollify/shared';
import { sdk } from './runtime';

/**
 * Price cards' part of a backup: the card size and whether the SKU shows.
 * The sheet's order is the browser's own (localStorage) and stays out.
 * Restoring fills only what is not set on this device yet.
 */
export const BACKUP_KEYS: readonly string[] = ['cardSize', 'showSku'];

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
