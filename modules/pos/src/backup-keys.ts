/**
 * The till's settings a backup carries, by name (Sdk.backup's `config`):
 * what was set up on this device by hand and exists nowhere else - the
 * receipt (logo, footer, what prints), the card terminal and how to reach
 * it, the payment methods added. Written out as strings so the start-up
 * code does not pull in the receipt and cart code for them; backup.test.ts
 * checks they match the constants they stand for.
 *
 * Left out on purpose:
 *   - `sumup.affiliateKey` and `sumup.serverAffiliateKey`: a key, entered
 *     again or fetched from the server;
 *   - `cache.*`, `receipt.server*LogoCache`, `fx.latest.*`: copies of the
 *     server's branding and rates, fetched again by themselves;
 *   - `receipt.printerAddress`/`printerName` and `cameraDeviceId`: the
 *     Bluetooth printer and camera this phone paired with, which a new
 *     phone pairs itself;
 *   - `testMode`: an old copy of core's test mode, read once and removed;
 *   - `payments.lateApprovals`: merged by backup.ts instead, so a warning
 *     already on this device is never what keeps one from the backup out.
 */
export const POS_BACKUP_KEYS: readonly string[] = [
  'activeProvider',
  'customMethods',
  'cardInBaseCurrency',
  'customs.artistDefaults',
  'receipt.logoB64',
  'receipt.logoScreenB64',
  'receipt.footerText',
  'receipt.autoPrint',
  'receipt.printQr',
  'receipt.logoSize',
  'receipt.fields',
  'receipt.compactPrint',
  'mypos.go2.transport',
  'mypos.go2.host',
  'mypos.go2.port',
  'smartpos.terminal',
  'sumup.cloudReader',
  'payments.remoteCarbonDeviceId',
];
