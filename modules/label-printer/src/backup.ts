import type { ModuleBackup } from '@zollify/sdk';
import { exportConfigKeys, restoreConfigKeys } from '@zollify/shared';
import { sdk } from './runtime';

/**
 * Label printer's part of a backup: the label size and print settings set
 * here. Not `printerDeviceId`: the Bluetooth printer this phone paired
 * with, which a new phone finds and pairs itself.
 * Restoring fills only what is not set on this device yet.
 */
export const BACKUP_KEYS: readonly string[] = ['labelSize', 'speed', 'density', 'printMode', 'titleScale', 'showSkuText', 'showArtist'];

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
