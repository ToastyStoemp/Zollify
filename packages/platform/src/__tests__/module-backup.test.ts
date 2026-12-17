import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import type { AccountSnapshot, BackupRestoreContext, ModuleBackup } from '@zollify/sdk';

/**
 * Modules' own data in a backup (Sdk.backup): written beside core's, one
 * module and one chunk at a time, binary files as entries of their own;
 * read back only for the module that wrote it; never anything a module did
 * not declare, never this device's own rows; and a cancelled backup stops
 * in the middle of a module.
 */

let account: AccountSnapshot | null = null;
vi.mock('../session', () => ({
  getAccount: () => account,
  onAccountChange: () => () => {},
  authFetch: async () => ({}),
}));

const OWNER: AccountSnapshot = {
  accountId: 'acct-1',
  accountName: 'Test Booth',
  userId: 'u-1',
  email: 'owner@example.com',
  role: 'owner',
  allowedEventIds: null,
  profile: { setupCompletedAt: 1, artist: { companyName: '', fullName: '', street: '', street2: '', postCodeCity: '', countryOfOrigin: '', phone: '', email: '', vatId: '', eori: '' }, defaultCurrency: 'CHF' },
};
const OTHER: AccountSnapshot = { ...OWNER, accountId: 'acct-2', accountName: 'Other Booth' };

const { deleteCoreDb, openCoreDb } = await import('../core/db');
const { createBackupZip, readBackupFile, restoreBackup, inspectBackup, BACKUP_DATA_FILE } = await import('../core/backup');
const { registerBackupPart, resetBackupParts } = await import('../core/backup-parts');
const { openModuleDb, deleteModuleDb, openModuleConfigDb } = await import('../module-db');
const { KEY_KEY, STATE_KEY } = await import('../auto-backup/keys');

/** A module keeping rows and receipts in memory, as a real one keeps them in its database. */
function fakeModule(version = 1) {
  const state = {
    rows: [] as { id: string; note: string; receipt?: string }[],
    receipts: new Map<string, Uint8Array>(),
    restoredWith: null as BackupRestoreContext | null,
  };
  const part: ModuleBackup = {
    version,
    async export(out) {
      for (const row of state.rows) {
        const bytes = row.receipt ? state.receipts.get(row.receipt) : undefined;
        const file = bytes ? await out.file(`${row.id}.jpg`, bytes) : null;
        await out.rows('items', [{ id: row.id, note: row.note, file }]);
      }
    },
    async restore(input, ctx) {
      state.restoredWith = ctx;
      let restored = 0;
      for (const r of input.rows<{ id: string; note: string; file: string | null }>('items')) {
        if (state.rows.some((x) => x.id === r.id)) continue;
        const bytes = r.file ? input.file(r.file) : null;
        if (bytes) state.receipts.set(r.id, bytes);
        state.rows.push({ id: r.id, note: r.note, ...(bytes ? { receipt: r.id } : {}) });
        restored++;
      }
      return { restored };
    },
  };
  return { state, part };
}

const zipOf = async (blob: Blob): Promise<Record<string, Uint8Array>> => unzipSync(new Uint8Array(await blob.arrayBuffer()));
const dataOf = (files: Record<string, Uint8Array>): Record<string, unknown> => JSON.parse(strFromU8(files[BACKUP_DATA_FILE]!)) as Record<string, unknown>;

beforeEach(async () => {
  account = OWNER;
  resetBackupParts();
  await deleteCoreDb(OWNER.accountId);
  await deleteCoreDb(OTHER.accountId);
  await openCoreDb(OWNER.accountId).products.put({ id: 'p1', title: 'Pin', forSale: true, unlisted: false, updatedAt: 1 } as never);
});

describe('a module part', () => {
  it('round-trips rows and a binary file, the file as an entry of its own', async () => {
    const tax = fakeModule();
    const photo = new Uint8Array(300_000).map((_, i) => i % 251);
    tax.state.rows.push({ id: 'e1', note: 'Parking', receipt: 'e1' }, { id: 'e2', note: 'Pretzels' });
    tax.state.receipts.set('e1', photo);
    registerBackupPart('tax', { label: 'quick expenses', load: async () => tax.part });

    const { blob, backup } = await createBackupZip();
    const files = await zipOf(blob);
    expect(Object.keys(files)).toEqual(expect.arrayContaining(['modules/tax/files/e1.jpg', 'modules/tax/items.0.json', 'modules/tax/items.1.json']));
    expect(files['modules/tax/files/e1.jpg']).toEqual(photo);
    // Not base64 in the JSON: the data file stays small.
    expect(files[BACKUP_DATA_FILE]!.length).toBeLessThan(10_000);
    expect(backup.modules?.tax).toMatchObject({ label: 'quick expenses', version: 1, rows: 2, files: ['modules/tax/files/e1.jpg'] });

    // A new phone: the module has nothing yet.
    const fresh = fakeModule();
    resetBackupParts();
    registerBackupPart('tax', { label: 'quick expenses', load: async () => fresh.part });
    const loaded = await readBackupFile(blob);
    expect(inspectBackup(loaded.raw).modules).toEqual([{ moduleId: 'tax', label: 'quick expenses', rows: 2, files: 1 }]);
    const result = await restoreBackup(loaded.raw, loaded.files);
    expect(result.modules).toEqual([{ moduleId: 'tax', label: 'quick expenses', status: 'restored', restored: 2, skipped: 0 }]);
    expect(fresh.state.rows.map((r) => r.id)).toEqual(['e1', 'e2']);
    expect(fresh.state.receipts.get('e1')).toEqual(photo);
    expect(fresh.state.restoredWith).toMatchObject({ version: 1, sameAccount: true });
  });

  it('a module reads only its own files', async () => {
    const a = fakeModule();
    a.state.rows.push({ id: 'x', note: 'secret receipt', receipt: 'x' });
    a.state.receipts.set('x', new Uint8Array([1, 2, 3]));
    registerBackupPart('a', { label: 'a', load: async () => a.part });
    let peeked: Uint8Array | null | undefined;
    let crossRows: unknown[] | undefined;
    registerBackupPart('b', {
      label: 'b',
      load: async () => ({
        version: 1,
        export: async () => undefined,
        restore: async (input) => {
          peeked = input.file('modules/a/files/x.jpg') ?? input.file(BACKUP_DATA_FILE);
          crossRows = input.rows('t');
          return { restored: 0 };
        },
      }),
    });
    const { blob } = await createBackupZip();
    const loaded = await readBackupFile(blob);
    // b wrote nothing, so it has no entry and is not asked; give it one by hand that points into a's folder.
    (loaded.raw as { modules: Record<string, unknown> }).modules.b = { label: 'b', version: 1, tables: { t: ['modules/a/items.0.json'] }, rows: 0, files: ['modules/a/files/x.jpg'] };
    await restoreBackup(loaded.raw, loaded.files);
    expect(peeked).toBeNull();
    expect(crossRows).toEqual([]);
  });

  it('rows holding bytes are refused: the module is left out, the backup goes on', async () => {
    registerBackupPart('bad', {
      label: 'bad',
      load: async () => ({ version: 1, export: async (out) => out.rows('t', [{ bytes: new Uint8Array(4) }]), restore: async () => ({ restored: 0 }) }),
    });
    const { blob, backup } = await createBackupZip();
    expect(backup.modules?.bad?.failed).toMatch(/file\(\)/);
    expect(backup.products).toHaveLength(1);
    const loaded = await readBackupFile(blob);
    expect(inspectBackup(loaded.raw).modules[0]).toMatchObject({ moduleId: 'bad', failed: expect.stringMatching(/bytes/) });
    expect((await restoreBackup(loaded.raw, loaded.files)).modules[0]).toMatchObject({ status: 'missing' });
  });

  it('a module not on this device, or a part from a newer version of it, is reported and not restored', async () => {
    const newer = fakeModule(3);
    newer.state.rows.push({ id: 'n', note: 'new shape' });
    registerBackupPart('tax', { label: 'expenses', load: async () => newer.part });
    registerBackupPart('costs', { label: 'batches', load: async () => ({ ...fakeModule().part, export: async (out) => out.rows('b', [{ id: 1 }]) }) });
    const { blob } = await createBackupZip();
    const loaded = await readBackupFile(blob);

    resetBackupParts();
    const older = fakeModule(2);
    registerBackupPart('tax', { label: 'expenses', load: async () => older.part });
    const result = await restoreBackup(loaded.raw, loaded.files);
    expect(result.modules.map((m) => [m.moduleId, m.status])).toEqual([
      ['costs', 'not-loaded'],
      ['tax', 'newer'],
    ]);
    expect(older.state.rows).toEqual([]);
  });

  it('a backup narrowed to some events, or with modules unchecked, has no module parts', async () => {
    registerBackupPart('tax', { label: 'x', load: async () => fakeModule().part });
    expect((await createBackupZip({ eventIds: ['ev1'] })).backup.modules).toBeUndefined();
    expect((await createBackupZip({ modules: false })).backup.modules).toBeUndefined();
    expect((await createBackupZip()).backup.modules).toBeDefined();
  });
});

describe("a module's settings by name", () => {
  it('carries only the listed keys, and a restore sets only listed keys not set here', async () => {
    const config = openModuleConfigDb(OWNER.accountId, 'pos').table('config');
    await config.bulkPut([
      { key: 'receipt.footerText', value: 'Thanks!' },
      { key: 'receipt.autoPrint', value: true },
      { key: 'sumup.affiliateKey', value: 'sup_sk_TOPSECRET' },
    ]);
    const hook = { label: 'receipt', config: ['receipt.footerText', 'receipt.autoPrint', 'receipt.logoSize'] };
    registerBackupPart('pos', hook);
    const { blob, backup } = await createBackupZip();
    expect(backup.modules?.pos).toMatchObject({ rows: 2, config: [{ key: 'receipt.footerText', value: 'Thanks!' }, { key: 'receipt.autoPrint', value: true }] });
    expect(JSON.stringify(backup)).not.toContain('TOPSECRET');

    // Here since: the footer changed; a file that also tries to set the key.
    await config.clear();
    await config.put({ key: 'receipt.footerText', value: 'Newer' });
    const loaded = await readBackupFile(blob);
    (loaded.raw as { modules: { pos: { config: unknown[] } } }).modules.pos.config.push({ key: 'sumup.affiliateKey', value: 'planted' });
    const result = await restoreBackup(loaded.raw, loaded.files);
    expect(result.modules).toEqual([{ moduleId: 'pos', label: 'receipt', status: 'restored', restored: 1, skipped: 0 }]);
    expect((await config.get('receipt.footerText'))?.value).toBe('Newer');
    expect((await config.get('receipt.autoPrint'))?.value).toBe(true);
    expect(await config.get('sumup.affiliateKey')).toBeUndefined();
    await deleteModuleDb(OWNER.accountId, 'pos-config');
  });
});

describe('what never goes into a backup', () => {
  it("a module that declares nothing is not dumped, and this device's own rows stay out", async () => {
    // A module database and config holding a key, as a payment module might.
    const db = openModuleDb(OWNER.accountId, 'pay', { config: 'key' });
    await db.table('config').put({ key: 'apiKey', value: 'sk_live_TOPSECRET' });
    const cfg = openModuleDb(OWNER.accountId, 'pay-config', { config: 'key' });
    await cfg.table('config').put({ key: 'token', value: 'tok_TOPSECRET' });
    const core = openCoreDb(OWNER.accountId);
    await core.settings.bulkPut([
      { key: 'core.deviceId', value: 'dev-TOPSECRET' },
      { key: 'sync.cursor', value: 42 },
      { key: STATE_KEY, value: { folder: { name: 'Backups' } } },
      { key: KEY_KEY, value: { key: 'KEY-TOPSECRET' } },
      { key: 'checklist.template', value: ['tape', 'banner'], updatedAt: 5 },
    ]);

    const { blob, backup } = await createBackupZip();
    const files = await zipOf(blob);
    const everything = Object.values(files).map((b) => new TextDecoder('latin1').decode(b)).join('\n');
    expect(everything).not.toContain('TOPSECRET');
    expect(Object.keys(files).some((p) => p.startsWith('modules/'))).toBe(false);
    // Only the setting that syncs.
    expect(backup.settings).toEqual([{ key: 'checklist.template', value: ['tape', 'banner'], updatedAt: 5 }]);
    await deleteModuleDb(OWNER.accountId, 'pay');
    await deleteModuleDb(OWNER.accountId, 'pay-config');
  });

  it("a file cannot write this device's own settings on restore", async () => {
    const raw = {
      format: 'zollify-backup',
      version: 2,
      exportedAt: '2026-01-01T00:00:00.000Z',
      accountId: OWNER.accountId,
      accountName: OWNER.accountName,
      products: [],
      events: [],
      inventory: [],
      eventStock: [],
      transactions: [],
      settings: [
        { key: 'core.deviceId', value: 'stolen', updatedAt: 9e15 },
        { key: 'sync.cursor', value: 0, updatedAt: 9e15 },
        { key: 'stories.p1', value: 'A fox', updatedAt: 3 },
      ],
    };
    const result = await restoreBackup(raw);
    expect(result.settings).toBe(1);
    const settings = openCoreDb(OWNER.accountId).settings;
    expect(await settings.get('core.deviceId')).toBeUndefined();
    expect(await settings.get('sync.cursor')).toBeUndefined();
    expect((await settings.get('stories.p1'))?.value).toBe('A fox');
  });
});

describe('synced settings', () => {
  it('come back last-write-wins, and go out to the other devices with their own time', async () => {
    const settings = openCoreDb(OWNER.accountId).settings;
    await settings.bulkPut([
      { key: 'checklist.template', value: ['old'], updatedAt: 10 },
      { key: 'storage.loc.a', value: { name: 'Garage' }, updatedAt: 10 },
    ]);
    const { blob } = await createBackupZip();
    // Since the backup: one changed here, one lost.
    await settings.put({ key: 'checklist.template', value: ['newer'], updatedAt: 20 });
    await settings.delete('storage.loc.a');
    const loaded = await readBackupFile(blob);
    const ops = await openCoreDb(OWNER.accountId).ops.toArray();
    const before = ops.length;
    const result = await restoreBackup(loaded.raw, loaded.files);
    expect(result.settings).toBe(1);
    expect((await settings.get('checklist.template'))?.value).toEqual(['newer']);
    expect((await settings.get('storage.loc.a'))?.value).toEqual({ name: 'Garage' });
    const queued = (await openCoreDb(OWNER.accountId).ops.toArray()).slice(before).filter((o) => o.type === 'setting.upsert');
    expect(queued.map((o) => o.payload)).toEqual([{ key: 'storage.loc.a', value: { name: 'Garage' }, updatedAt: 10 }]);
  });
});

describe('cancelling', () => {
  it('stops in the middle of a module that does not come back, and writes nothing more for it', async () => {
    const controller = new AbortController();
    let wroteAfter = false;
    let outRef: { rows(t: string, r: unknown[]): Promise<void> } | null = null;
    registerBackupPart('slow', {
      label: 'slow',
      load: async () => ({
        version: 1,
        async export(out) {
          outRef = out;
          await out.rows('t', [{ n: 1 }]);
          controller.abort();
          await new Promise(() => undefined); // never comes back
        },
        restore: async () => ({ restored: 0 }),
      }),
    });
    await expect(createBackupZip(undefined, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    // Whatever it still tries afterwards is refused.
    await outRef!.rows('t', [{ n: 2 }]).then(
      () => (wroteAfter = true),
      () => undefined,
    );
    expect(wroteAfter).toBe(false);
  });

  it('stops between two chunks of a module', async () => {
    const controller = new AbortController();
    let chunks = 0;
    let caught: unknown = null;
    registerBackupPart('big', {
      label: 'big',
      load: async () => ({
        version: 1,
        async export(out) {
          try {
            for (let i = 0; i < 100; i++) {
              await out.rows('t', [{ i }]);
              chunks++;
            }
          } catch (err) {
            caught = err;
            throw err;
          }
        },
        restore: async () => ({ restored: 0 }),
      }),
    });
    let steps = 0;
    const yieldBetween = async (): Promise<void> => {
      if (++steps === 4) controller.abort();
    };
    await expect(createBackupZip(undefined, { signal: controller.signal, yieldBetween })).rejects.toMatchObject({ name: 'AbortError' });
    expect(chunks).toBeLessThan(5);
    expect((caught as DOMException).name).toBe('AbortError');
  });
});

describe('another account', () => {
  it("the module hears so, and core's data still comes in as before", async () => {
    const tax = fakeModule();
    tax.state.rows.push({ id: 'e1', note: 'Parking' });
    registerBackupPart('tax', { label: 'expenses', load: async () => tax.part });
    const { blob } = await createBackupZip();

    account = OTHER;
    const here = fakeModule();
    resetBackupParts();
    registerBackupPart('tax', { label: 'expenses', load: async () => here.part });
    const loaded = await readBackupFile(blob);
    expect(inspectBackup(loaded.raw).sameAccount).toBe(false);
    const result = await restoreBackup(loaded.raw, loaded.files);
    expect(result.products).toBe(1);
    expect(here.state.restoredWith).toMatchObject({ sameAccount: false });
  });
});

describe('older backups', () => {
  it('a version-2 zip from before module data restores as it always did', async () => {
    const tax = fakeModule();
    registerBackupPart('tax', { label: 'expenses', load: async () => tax.part });
    const old = {
      format: 'zollify-backup',
      version: 2,
      exportedAt: '2026-01-01T00:00:00.000Z',
      accountId: OWNER.accountId,
      accountName: OWNER.accountName,
      products: [{ id: 'p-old', title: 'Old print', forSale: true, unlisted: false, updatedAt: 1 }],
      events: [],
      inventory: [],
      eventStock: [],
      transactions: [],
      discounts: [],
      images: [],
    };
    const blob = new Blob([zipSync({ [BACKUP_DATA_FILE]: strToU8(JSON.stringify(old)) }) as BlobPart]);
    const loaded = await readBackupFile(blob);
    expect(inspectBackup(loaded.raw)).toMatchObject({ settings: 0, modules: [] });
    const result = await restoreBackup(loaded.raw, loaded.files);
    expect(result).toMatchObject({ products: 1, settings: 0, modules: [] });
    expect(await openCoreDb(OWNER.accountId).products.get('p-old')).toBeTruthy();
    expect(tax.state.restoredWith).toBeNull();
  });

  it('a version-1 JSON file still restores', async () => {
    const v1 = { format: 'zollify-backup', version: 1, exportedAt: 'x', accountId: OWNER.accountId, accountName: 'x', products: [{ id: 'p-v1', title: 'V1', forSale: true, unlisted: false, updatedAt: 1 }], events: [], inventory: [], eventStock: [], transactions: [] };
    const loaded = await readBackupFile(new Blob([JSON.stringify(v1)]));
    expect((await restoreBackup(loaded.raw, loaded.files)).products).toBe(1);
  });
});

describe('the data file', () => {
  it('lists each part and its chunks, for the restore to read', async () => {
    const m = fakeModule();
    m.state.rows.push({ id: 'a', note: '1' });
    registerBackupPart('m', { label: 'm', load: async () => m.part });
    const files = await zipOf((await createBackupZip()).blob);
    expect((dataOf(files).modules as Record<string, unknown>).m).toEqual({ label: 'm', version: 1, tables: { items: ['modules/m/items.0.json'] }, rows: 1, files: [] });
  });
});
