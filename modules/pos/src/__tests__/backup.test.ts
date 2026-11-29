import { beforeEach, describe, expect, it } from 'vitest';
import type { BackupReader, BackupWriter, Sdk } from '@zollify/sdk';

/**
 * The till's part of a backup: the receipt and terminal set up by hand (by
 * name, copied by the shell) and the warnings about cards charged without a
 * sale (backup.ts). Never the SumUp key, copies of the server's branding and
 * rates, or the printer and camera this phone paired with.
 */

const { setSdk } = await import('../runtime');
const { default: posBackup } = await import('../backup');
const { POS_BACKUP_KEYS } = await import('../backup-keys');
const { lateApprovals } = await import('../lib/late-approvals');
const { RECEIPT_KEYS } = await import('../receipt');
const { CARD_IN_BASE_KEY } = await import('../cart');
const go2 = await import('../payments/mypos-go2');
const { SMARTPOS_TERMINAL_SETTING } = await import('../payments/nexi-smartpos');
const { SUMUP_READER_SETTING } = await import('../payments/sumup-cloud');
const { SUMUP_KEY_SETTING } = await import('../payments/sumup');
const { REMOTE_CARBON_DEVICE_KEY } = await import('../payments/mypos-carbon-remote');

function memory() {
  const tables = new Map<string, unknown[]>();
  const writer: BackupWriter = {
    rows: async (t, r) => void tables.set(t, [...(tables.get(t) ?? []), ...(JSON.parse(JSON.stringify(r)) as unknown[])]),
    file: async () => {
      throw new Error('the till writes no files');
    },
    checkpoint: async () => undefined,
  };
  const reader: BackupReader = { rows: <T>(t: string) => (tables.get(t) ?? []) as T[], file: () => null };
  return { writer, reader, tables };
}

let store: Map<string, unknown>;
function useDevice(initial: Record<string, unknown> = {}): void {
  store = new Map(Object.entries(initial));
  setSdk({
    config: {
      get: async (k: string) => store.get(k),
      set: async (k: string, v: unknown) => void store.set(k, JSON.parse(JSON.stringify(v))),
      remove: async (k: string) => void store.delete(k),
    },
  } as unknown as Sdk);
  lateApprovals.value = [];
}

const late = { id: 'late-1', at: 5, terminal: 'GO2', amount: 25, currency: 'EUR', txRef: 'R1' };

beforeEach(() => useDevice());

describe("the till's settings in a backup", () => {
  it('are the receipt and terminal keys as the code names them', () => {
    const { printerAddress: _a, printerName: _n, ...receipt } = RECEIPT_KEYS;
    expect([...POS_BACKUP_KEYS].sort()).toEqual(
      ['activeProvider', 'customMethods', CARD_IN_BASE_KEY, ...Object.values(receipt), go2.GO2_TRANSPORT_SETTING, go2.GO2_HOST_SETTING, go2.GO2_PORT_SETTING, SMARTPOS_TERMINAL_SETTING, SUMUP_READER_SETTING, REMOTE_CARBON_DEVICE_KEY].sort(),
    );
  });

  it('never name a key, a copy of the server, or a paired device', () => {
    for (const key of [SUMUP_KEY_SETTING, 'sumup.serverAffiliateKey', 'cache.branding', 'cache.receiptLinks', 'receipt.serverLogoCache', 'receipt.serverPrintLogoCache', RECEIPT_KEYS.printerAddress, RECEIPT_KEYS.printerName, 'cameraDeviceId', 'testMode', 'payments.lateApprovals']) {
      expect(POS_BACKUP_KEYS).not.toContain(key);
    }
    expect(POS_BACKUP_KEYS.some((k) => k.startsWith('fx.') || k.startsWith('cache.'))).toBe(false);
  });
});

describe('the late-card warnings', () => {
  it('round-trip onto a new phone and show at once', async () => {
    useDevice({ 'payments.lateApprovals': [late], 'sumup.affiliateKey': 'sup_sk_SECRET' });
    const m = memory();
    await posBackup.export(m.writer);
    expect(JSON.stringify([...m.tables.values()])).not.toContain('SECRET');

    useDevice();
    expect(await posBackup.restore(m.reader, { version: 1, sameAccount: true, exportedAt: 'x' })).toEqual({ restored: 1 });
    expect(store.get('payments.lateApprovals')).toEqual([late]);
    expect(lateApprovals.value.map((a) => a.id)).toEqual(['late-1']);
  });

  it('are added to those here, never replacing one', async () => {
    const m = memory();
    await m.writer.rows('lateApprovals', [late, { ...late, id: 'late-2' }, { junk: true }]);
    useDevice({ 'payments.lateApprovals': [late] });
    expect(await posBackup.restore(m.reader, { version: 1, sameAccount: false, exportedAt: 'x' })).toEqual({ restored: 1 });
    expect((store.get('payments.lateApprovals') as { id: string }[]).map((a) => a.id)).toEqual(['late-1', 'late-2']);
  });
});
