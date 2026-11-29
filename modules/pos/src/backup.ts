import type { ModuleBackup } from '@zollify/sdk';
import { exportConfigKeys, restoreConfigKeys } from '@zollify/shared';
import { sdk } from './runtime';
import { RECEIPT_KEYS } from './receipt';
import { CARD_IN_BASE_KEY } from './cart';
import { LATE_APPROVALS_KEY, loadLateApprovals, type LateApproval } from './lib/late-approvals';
import { GO2_HOST_SETTING, GO2_PORT_SETTING, GO2_TRANSPORT_SETTING } from './payments/mypos-go2';
import { SMARTPOS_TERMINAL_SETTING } from './payments/nexi-smartpos';
import { SUMUP_READER_SETTING } from './payments/sumup-cloud';
import { REMOTE_CARBON_DEVICE_KEY } from './payments/mypos-carbon-remote';

/**
 * The till's part of a backup: what was set up on this device by hand and
 * exists nowhere else - the receipt (logo, footer, what prints), the card
 * terminal and how to reach it, the payment methods added - and the
 * warnings about cards charged without a sale, which must not be lost with
 * the phone.
 *
 * Left out on purpose:
 *   - `sumup.affiliateKey` and `sumup.serverAffiliateKey`: a key, entered
 *     again or fetched from the server;
 *   - `cache.*`, `receipt.server*LogoCache`, `fx.latest.*`: copies of the
 *     server's branding and rates, fetched again by themselves;
 *   - `receipt.printerAddress`/`printerName` and `cameraDeviceId`: the
 *     Bluetooth printer and camera this phone paired with, which a new
 *     phone pairs itself;
 *   - `testMode`: an old copy of core's test mode, read once and removed.
 * Sales, products and events are core's and come back with core's part.
 */

export const POS_BACKUP_KEYS: readonly string[] = [
  'activeProvider',
  'customMethods',
  CARD_IN_BASE_KEY,
  RECEIPT_KEYS.artist,
  RECEIPT_KEYS.logoB64,
  RECEIPT_KEYS.logoScreenB64,
  RECEIPT_KEYS.footerText,
  RECEIPT_KEYS.autoPrint,
  RECEIPT_KEYS.printQr,
  RECEIPT_KEYS.logoSize,
  RECEIPT_KEYS.fields,
  RECEIPT_KEYS.compactPrint,
  GO2_TRANSPORT_SETTING,
  GO2_HOST_SETTING,
  GO2_PORT_SETTING,
  SMARTPOS_TERMINAL_SETTING,
  SUMUP_READER_SETTING,
  REMOTE_CARBON_DEVICE_KEY,
];

const isApproval = (a: unknown): a is LateApproval =>
  !!a && typeof a === 'object' && typeof (a as LateApproval).id === 'string' && typeof (a as LateApproval).amount === 'number' && typeof (a as LateApproval).currency === 'string';

const posBackup: ModuleBackup = {
  version: 1,
  async export(out) {
    await out.rows('config', await exportConfigKeys(sdk().config, POS_BACKUP_KEYS));
    const late = (await sdk().config.get<LateApproval[]>(LATE_APPROVALS_KEY)) ?? [];
    await out.rows('lateApprovals', Array.isArray(late) ? late.filter(isApproval) : []);
  },
  async restore(input) {
    const config = await restoreConfigKeys(sdk().config, input.rows('config'), POS_BACKUP_KEYS);
    // Every warning from the backup that is not here yet: a card charged without a sale is never quietly dropped.
    const here = (await sdk().config.get<LateApproval[]>(LATE_APPROVALS_KEY)) ?? [];
    const known = new Set((Array.isArray(here) ? here : []).map((a) => a.id));
    const back = input.rows('lateApprovals').filter(isApproval).filter((a) => !known.has(a.id));
    if (back.length) {
      await sdk().config.set(LATE_APPROVALS_KEY, [...(Array.isArray(here) ? here : []), ...back].map((a) => ({ ...a })));
      await loadLateApprovals();
    }
    return { restored: config + back.length };
  },
};

export default posBackup;
