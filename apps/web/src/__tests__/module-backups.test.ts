import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountSnapshot, ModuleDefinition, ShellUi } from '@zollify/sdk';

/**
 * The modules as they ship, each set up on a real module host: what each one
 * declares for a backup goes into the zip and comes back on a new phone, and
 * what it must not carry (a paired printer) stays out.
 */

let account: AccountSnapshot | null = null;
vi.mock('../../../../packages/platform/src/session', async (real) => ({
  ...(await real<Record<string, unknown>>()),
  getAccount: () => account,
  onAccountChange: () => () => {},
  authFetch: async () => {
    throw Object.assign(new Error('offline'), { status: 0 });
  },
}));

const platform = await import('@zollify/platform');
const { resetBackupParts } = await import('../../../../packages/platform/src/core/backup-parts');

const OWNER: AccountSnapshot = {
  accountId: 'acct-web-1',
  accountName: 'Fox Prints',
  userId: 'u-1',
  email: 'owner@example.com',
  role: 'owner',
  allowedEventIds: null,
  profile: { setupCompletedAt: 1, artist: { companyName: '', fullName: '', street: '', street2: '', postCodeCity: '', countryOfOrigin: '', phone: '', email: '', vatId: '', eori: '' }, defaultCurrency: 'CHF' },
};

const ui = new Proxy({}, { get: () => () => undefined }) as unknown as ShellUi;

async function mount(def: ModuleDefinition) {
  const host = platform.createModuleHost(def.id, { contributions: new platform.ContributionRegistry(), events: new platform.PlatformEventBus(), ui });
  await def.setup(host.sdk);
  return host;
}

const MODULES: { id: string; load: () => Promise<{ default: ModuleDefinition }>; set: Record<string, unknown>; deviceOnly?: Record<string, unknown> }[] = [
  { id: 'label-printer', load: () => import('@zollify/label-printer'), set: { labelSize: { w: 50, h: 30 }, speed: 3, showArtist: false }, deviceOnly: { printerDeviceId: 'AA:BB:CC:DD' } },
  { id: 'price-cards', load: () => import('@zollify/price-cards'), set: { cardSize: 'large', showSku: true } },
  { id: 'customs-ch', load: () => import('@zollify/customs-ch'), set: { declarant: { companyName: 'Fox Prints', eori: 'CH123' } } },
  { id: 'customs-de', load: () => import('@zollify/customs-de'), set: { declarant: { companyName: 'Fox Prints', eori: 'DE123' } } },
  { id: 'customs-fr', load: () => import('@zollify/customs-fr'), set: { declarant: { companyName: 'Fox Prints', eori: 'FR123' } } },
];

beforeEach(() => {
  account = OWNER;
  resetBackupParts();
});

describe('module settings in a backup', () => {
  for (const m of MODULES) {
    it(`${m.id}: its settings come back on a new phone, nothing paired to this one goes`, async () => {
      const { default: def } = await m.load();
      account = { ...OWNER, accountId: `acct-${def.id}-a` };
      const host = await mount(def);
      for (const [k, v] of Object.entries({ ...m.set, ...m.deviceOnly })) await host.sdk.config.set(k, v);
      const { blob, backup } = await platform.createBackupZip();
      expect(backup.modules?.[def.id]?.config?.map((r) => r.key).sort()).toEqual(Object.keys(m.set).sort());
      for (const key of Object.keys(m.deviceOnly ?? {})) expect(JSON.stringify(backup)).not.toContain(key);
      await host.dispose();

      // A new phone, the same account (a new id stands in for a fresh device's empty databases).
      resetBackupParts();
      const fresh = { ...OWNER, accountId: `acct-${def.id}-b` };
      account = fresh;
      const again = await mount(def);
      const loaded = await platform.readBackupFile(blob);
      (loaded.raw as { accountId: string }).accountId = fresh.accountId;
      const result = await platform.restoreBackup(loaded.raw, loaded.files);
      expect(result.modules.find((r) => r.moduleId === def.id)).toMatchObject({ status: 'restored', restored: Object.keys(m.set).length });
      for (const [k, v] of Object.entries(m.set)) expect(await again.sdk.config.get(k)).toEqual(v);
      for (const k of Object.keys(m.deviceOnly ?? {})) expect(await again.sdk.config.get(k)).toBeUndefined();
      await again.dispose();
    });
  }
});
