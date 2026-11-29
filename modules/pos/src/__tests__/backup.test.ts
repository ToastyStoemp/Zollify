import { beforeEach, describe, expect, it } from 'vitest';
import type { BackupReader, BackupWriter, Sdk } from '@zollify/sdk';

/**
 * The till's part of a backup: the receipt and terminal set up by hand, and
 * the warnings about cards charged without a sale. Never the SumUp key,
 * copies of the server's branding and rates, or the printer and camera
 * this phone paired with.
 */

const { setSdk } = await import('../runtime');
const { default: posBackup, POS_BACKUP_KEYS } = await import('../backup');
const { lateApprovals } = await import('../lib/late-approvals');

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

describe("the till's part", () => {
  it('round-trips the receipt, the terminal and the late-card warnings onto a new phone', async () => {
    useDevice({
      activeProvider: 'mypos-go2',
      customMethods: ['TWINT'],
      'receipt.footerText': 'Thanks!',
      'receipt.logoB64': 'iVBORw0KGgo=',
      'receipt.fields': { address: true },
      'mypos.go2.host': '192.168.1.20',
      'payments.lateApprovals': [late],
    });
    const m = memory();
    await posBackup.export(m.writer);

    useDevice();
    const result = await posBackup.restore(m.reader, { version: 1, sameAccount: true, exportedAt: 'x' });
    expect(result.restored).toBe(7);
    expect(store.get('activeProvider')).toBe('mypos-go2');
    expect(store.get('receipt.footerText')).toBe('Thanks!');
    expect(store.get('mypos.go2.host')).toBe('192.168.1.20');
    expect(store.get('payments.lateApprovals')).toEqual([late]);
    // On the till's screen at once.
    expect(lateApprovals.value.map((a) => a.id)).toEqual(['late-1']);
  });

  it('never carries a key, a copy of the server, or a paired device', async () => {
    useDevice({
      'sumup.affiliateKey': 'sup_sk_SECRET',
      'sumup.serverAffiliateKey': 'sup_sk_SERVER',
      'cache.branding': { logo: 'x', footer: 'y' },
      'cache.receiptLinks': { instagram: 'z' },
      'receipt.serverLogoCache': 'abc',
      'receipt.serverPrintLogoCache': 'abc',
      'fx.latest.EUR-CHF': { rate: 0.9, at: 1 },
      'receipt.printerAddress': 'AA:BB:CC',
      'receipt.printerName': 'Thermal',
      cameraDeviceId: 'cam-1',
      testMode: true,
      'receipt.autoPrint': true,
    });
    const m = memory();
    await posBackup.export(m.writer);
    const written = JSON.stringify([...m.tables.values()]);
    expect(written).not.toMatch(/SECRET|SERVER|AA:BB|cam-1|fx\.latest|cache\.|serverLogo|testMode/);
    expect(m.tables.get('config')).toEqual([{ key: 'receipt.autoPrint', value: true }]);
    for (const key of ['sumup.affiliateKey', 'receipt.printerAddress', 'cameraDeviceId']) expect(POS_BACKUP_KEYS).not.toContain(key);
  });

  it('keeps what is set here, ignores keys it does not list, and adds warnings it does not have', async () => {
    const m = memory();
    await m.writer.rows('config', [
      { key: 'receipt.footerText', value: 'Old footer' },
      { key: 'sumup.affiliateKey', value: 'planted' },
    ]);
    await m.writer.rows('lateApprovals', [late, { ...late, id: 'late-2' }]);
    useDevice({ 'receipt.footerText': 'New footer', 'payments.lateApprovals': [late] });
    const result = await posBackup.restore(m.reader, { version: 1, sameAccount: false, exportedAt: 'x' });
    expect(result.restored).toBe(1);
    expect(store.get('receipt.footerText')).toBe('New footer');
    expect(store.has('sumup.affiliateKey')).toBe(false);
    expect((store.get('payments.lateApprovals') as { id: string }[]).map((a) => a.id)).toEqual(['late-1', 'late-2']);
  });
});
