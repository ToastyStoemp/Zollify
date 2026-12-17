import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { unzipSync, strFromU8 } from 'fflate';
import type { AccountSnapshot } from '@zollify/sdk';
import { fakeBackupFolder, installFakeCapacitor, type FakeFolder } from './helpers/fake-backup-folder';

const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
const latin = (b: Uint8Array): string => new TextDecoder('latin1').decode(b);
const contains = (hay: Uint8Array, needle: Uint8Array): boolean => latin(hay).includes(latin(needle));


let account: AccountSnapshot | null = null;
vi.mock('../session', () => ({
  getAccount: () => account,
  onAccountChange: () => () => {},
}));

const OWNER: AccountSnapshot = {
  accountId: 'acct-1',
  accountName: 'Anna',
  userId: 'u-1',
  email: 'owner@example.com',
  role: 'owner',
  allowedEventIds: null,
  profile: { setupCompletedAt: 1, artist: { companyName: '', fullName: '', street: '', street2: '', postCodeCity: '', countryOfOrigin: '', phone: '', email: '', vatId: '', eori: '' }, defaultCurrency: 'CHF' },
};

const { deleteCoreDb, openCoreDb } = await import('../core/db');
const { pluginFolder } = await import('../auto-backup/folder');
const runner = await import('../auto-backup/runner');
const { loadState, saveState, saveKey, loadKey } = await import('../auto-backup/state');
const { freshState, DAY_MS } = await import('../auto-backup/schedule');
const { deriveBackupKey, decryptBlob, isEncryptedBackup } = await import('../auto-backup/crypto');
const { autoBackupName, partialName } = await import('../auto-backup/retention');
const { forgetAutoBackup, backupNotice } = await import('../auto-backup/start');
const { wipeAccountFromDevice } = await import('../device-wipe');

let fake: FakeFolder;
let seq = 0;
const quiet = { busy: () => false as const, battery: async () => null };

async function change(ts = Date.now()): Promise<void> {
  await openCoreDb(OWNER.accountId).ops.add({ opId: `op-${++seq}`, deviceId: 'd', ts, type: 'product.upsert', payload: {}, synced: 0 } as never);
}

async function pickFolder(patch: Partial<ReturnType<typeof freshState>> = {}): Promise<void> {
  await saveState(OWNER.accountId, { ...freshState(Date.now() - 10 * DAY_MS), folder: { name: 'Backups', pickedAt: 1, slug: 'anna' }, ...patch });
}

const run = (reason: Parameters<typeof runner.runBackup>[0], extra: Parameters<typeof runner.runBackup>[1] = {}) =>
  runner.runBackup(reason, { folder: pluginFolder(fake.plugin), conditions: quiet, ...extra });

const own = (): string[] => [...fake.files.keys()].filter((n) => n.startsWith('zollify-auto-anna-')).sort();

beforeEach(async () => {
  account = OWNER;
  await deleteCoreDb(OWNER.accountId);
  fake = fakeBackupFolder();
  const db = openCoreDb(OWNER.accountId);
  await db.products.put({ id: 'p1', title: 'Fox print', forSale: true, unlisted: false, updatedAt: 1 } as never);
  await db.transactions.put({ id: 'tx1', eventId: 'ev1', deviceId: 'd', timestamp: 1, method: 'cash', payments: [], items: [], discounts: [], total: 10, currency: 'CHF', customer: { email: 'c@example.com' } } as never);
  await change();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('one automatic backup', () => {
  it('writes the zip under a temporary name, checks it, then renames it', async () => {
    await pickFolder();
    const outcome = await run('day-end');
    expect(outcome.kind).toBe('done');
    const name = (outcome as { name: string }).name;
    expect(name).toMatch(/^zollify-auto-anna-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.zip$/);
    expect(fake.log.filter((l) => !l.startsWith('delete'))).toEqual([`begin:${partialName(name)}`, `end:${partialName(name)}`, `rename:${partialName(name)}->${name}`]);
    expect(own()).toEqual([name]);
    // A real backup: the data file with the sale (and its customer) in it.
    const files = unzipSync(fake.files.get(name)!.bytes);
    const data = JSON.parse(strFromU8(files['zollify-backup.json']!));
    expect(data.transactions).toHaveLength(1);
    expect((await loadState(OWNER.accountId)).last).toMatchObject({ name, seq, size: fake.files.get(name)!.bytes.length });
  });

  it('skips when nothing changed since the last one', async () => {
    await pickFolder();
    expect((await run('day-end')).kind).toBe('done');
    expect(await run('day-end')).toEqual({ kind: 'skipped', why: 'unchanged' });
    await change();
    vi.useFakeTimers({ now: Date.now() + 2000, toFake: ['Date'] });
    expect((await run('day-end')).kind).toBe('done');
  });

  it('a write that fails halfway leaves no file that looks like a backup', async () => {
    await pickFolder();
    fake.opts.failOnChunk = 1;
    const outcome = await run('day-end');
    expect(outcome).toMatchObject({ kind: 'failed', message: 'disk full' });
    expect(own()).toEqual([]);
    expect((await loadState(OWNER.accountId)).failure?.message).toBe('disk full');
  });

  it('a file the folder cut short is not renamed, and is removed', async () => {
    await pickFolder();
    fake.opts.truncateBy = 10;
    const outcome = await run('day-end');
    expect(outcome.kind).toBe('failed');
    expect((outcome as { message: string }).message).toMatch(/did not check out/);
    expect(own()).toEqual([]);
    expect(fake.log.some((l) => l.startsWith('rename:'))).toBe(false);
  });

  it('a backup cancelled mid-way (someone started selling) leaves nothing', async () => {
    await pickFolder();
    const controller = new AbortController();
    const slow = { ...fake.plugin, beginWrite: async (o: { name: string }) => { const r = await fake.plugin.beginWrite(o); controller.abort(); return r; } };
    const outcome = await runner.runBackup('day-end', { folder: pluginFolder(slow), conditions: quiet, signal: controller.signal });
    expect(outcome).toEqual({ kind: 'cancelled' });
    expect(own()).toEqual([]);
  });

  it("a sale in the middle of a module's part stops the backup there, and leaves nothing", async () => {
    const { registerBackupPart, resetBackupParts } = await import('../core/backup-parts');
    const controller = new AbortController();
    registerBackupPart('costs', {
      label: 'cost batches',
      load: async () => ({
        version: 1,
        async export(out) {
          await out.rows('batches', [{ id: 'b1' }]);
          controller.abort(); // someone started selling
          await out.rows('batches', [{ id: 'b2' }]);
        },
        restore: async () => ({ restored: 0 }),
      }),
    });
    try {
      await pickFolder();
      const outcome = await runner.runBackup('day-end', { folder: pluginFolder(fake.plugin), conditions: quiet, signal: controller.signal });
      expect(outcome).toEqual({ kind: 'cancelled' });
      expect(own()).toEqual([]);
      expect(fake.log.some((l) => l.startsWith('begin:'))).toBe(false);
    } finally {
      resetBackupParts();
    }
  });

  it('waits for a quiet till, and skips on battery saver', async () => {
    await pickFolder();
    expect(await run('day-end', { conditions: { busy: () => 'cart', battery: async () => null } })).toEqual({ kind: 'skipped', why: 'cart' });
    fake.opts.powerSave = true;
    expect(await run('start')).toEqual({ kind: 'skipped', why: 'power-save' });
    expect(own()).toEqual([]);
    // "Back up now" was asked for.
    expect((await run('manual')).kind).toBe('done');
  });

  it('a folder that is gone is said plainly, and the reminder says it too', async () => {
    await pickFolder();
    fake.opts.reachable = false;
    expect(await run('day-end')).toEqual({ kind: 'failed', message: 'The backup folder is no longer reachable - pick it again.' });
    expect((await loadState(OWNER.accountId)).failure?.unreachable).toBe(true);
    const undo = installFakeCapacitor(fake);
    try {
      expect((await runner.refreshReminder())?.kind).toBe('unreachable');
      expect(backupNotice.value?.message).toBe('The backup folder is no longer reachable - pick it again.');
    } finally {
      undo();
    }
  });

  it('refuses when the folder has no room', async () => {
    await pickFolder();
    fake.opts.freeBytes = 1000;
    expect(await run('manual')).toEqual({ kind: 'failed', message: 'Not enough free space in the backup folder.' });
  });
});

describe('retention in the folder', () => {
  it('keeps the newest seven of its own and never touches anything else', async () => {
    const foreign = ['holiday.jpg', 'zollify-anna-2026-01-01_10-00-00.zip', autoBackupName('ben', new Date(2026, 0, 1), false)];
    const olds = Array.from({ length: 9 }, (_, i) => autoBackupName('anna', new Date(2026, 0, 10, 8 + i), false));
    fake = fakeBackupFolder(Object.fromEntries([...foreign, ...olds].map((n) => [n, new Uint8Array([1, 2, 3])])));
    await pickFolder();
    expect((await run('day-end')).kind).toBe('done');
    for (const name of foreign) expect(fake.files.has(name)).toBe(true);
    // Newest seven: the new one and six from Jan 10th; plus nothing else (one day only).
    expect(own()).toHaveLength(7);
    expect(own()).not.toContain(olds[0]);
    expect(own()).not.toContain(olds[2]);
    expect(own()).toContain(olds[8]);
  });
});

describe('with a password', () => {
  it('writes a locked file that only the password opens, and restores it on this device without asking', async () => {
    const key = await deriveBackupKey('s3cret-booth', undefined, 100_000);
    await saveKey(OWNER.accountId, key);
    await pickFolder({ encrypted: true });
    const outcome = await run('day-end');
    expect(outcome.kind).toBe('done');
    const name = (outcome as { name: string }).name;
    expect(name.endsWith('.zip.enc')).toBe(true);
    const bytes = fake.files.get(name)!.bytes;
    expect(isEncryptedBackup(bytes.subarray(0, 8))).toBe(true);
    expect(contains(bytes, new TextEncoder().encode('c@example.com'))).toBe(false);
    const zip = new Uint8Array(await (await decryptBlob(new Blob([bytes as BlobPart]), 's3cret-booth')).arrayBuffer());
    expect(JSON.parse(strFromU8(unzipSync(zip)['zollify-backup.json']!)).transactions).toHaveLength(1);

    const undo = installFakeCapacitor(fake);
    try {
      const loaded = await runner.loadFolderBackup(name);
      expect((loaded.raw as { transactions: unknown[] }).transactions).toHaveLength(1);
      // Another device (no stored key) has to give the password.
      await saveKey(OWNER.accountId, null);
      await expect(runner.loadFolderBackup(name)).rejects.toBeInstanceOf(runner.PasswordNeededError);
      await expect(runner.loadFolderBackup(name, 'wrong')).rejects.toThrow(/does not open/);
      expect((await runner.loadFolderBackup(name, 's3cret-booth')).raw).toBeTruthy();
    } finally {
      undo();
    }
  });

  it("locks a larger zip with the modules' files in it the same way, and it opens whole", async () => {
    const { registerBackupPart, resetBackupParts } = await import('../core/backup-parts');
    // A receipt of 2.5 MB: several of the lock's 1 MB pieces.
    const receipt = new Uint8Array(2_500_000).map((_, i) => (i * 7) % 256);
    const off = registerBackupPart('tax', {
      label: 'quick expenses',
      load: async () => ({
        version: 1,
        export: async (out) => out.rows('outbox', [{ id: 'e1', file: await out.file('e1.jpg', receipt) }]),
        restore: async () => ({ restored: 0 }),
      }),
    });
    try {
      const key = await deriveBackupKey('s3cret-booth', undefined, 100_000);
      await saveKey(OWNER.accountId, key);
      await pickFolder({ encrypted: true });
      const outcome = await run('day-end');
      expect(outcome.kind).toBe('done');
      const name = (outcome as { name: string }).name;
      const stored = fake.files.get(name)!.bytes;
      expect(stored.length).toBeGreaterThan(receipt.length);
      const zip = unzipSync(new Uint8Array(await (await decryptBlob(new Blob([stored as BlobPart]), 's3cret-booth')).arrayBuffer()));
      expect(same(zip['modules/tax/files/e1.jpg']!, receipt)).toBe(true);
      expect(JSON.parse(strFromU8(zip['zollify-backup.json']!)).modules.tax.files).toEqual(['modules/tax/files/e1.jpg']);
    } finally {
      off();
      resetBackupParts();
    }
  });

  it('the password is stored nowhere: only a key that cannot be exported', async () => {
    const undo = installFakeCapacitor(fake);
    try {
      await pickFolder();
      await runner.setBackupPassword('s3cret-booth');
      const rows = await openCoreDb(OWNER.accountId).settings.toArray();
      expect(JSON.stringify(rows)).not.toContain('s3cret-booth');
      const stored = await loadKey(OWNER.accountId);
      expect(stored?.key.extractable).toBe(false);
      expect((await loadState(OWNER.accountId)).encrypted).toBe(true);
      await runner.setBackupPassword(null);
      expect(await loadKey(OWNER.accountId)).toBeNull();
    } finally {
      undo();
    }
  });

  it('a locked setting without its key fails plainly instead of writing an open file', async () => {
    await pickFolder({ encrypted: true });
    expect(await run('day-end')).toEqual({ kind: 'failed', message: 'The backup password is missing on this device - set it again.' });
    expect(own()).toEqual([]);
  });
});

describe('signing out', () => {
  it('forgets the folder permission and the settings, and keeps the files', async () => {
    await pickFolder();
    expect((await run('day-end')).kind).toBe('done');
    const before = own();
    const undo = installFakeCapacitor(fake);
    try {
      await forgetAutoBackup(OWNER.accountId);
    } finally {
      undo();
    }
    expect(fake.picked.forgotten).toBe(true);
    expect(fake.log).toContain('forget');
    expect(own()).toEqual(before);
    expect((await loadState(OWNER.accountId)).folder).toBeNull();
  });

  it('a device wipe forgets it too, also when unsynced changes keep the data', async () => {
    await pickFolder();
    await saveKey(OWNER.accountId, await deriveBackupKey('pw', undefined, 100_000));
    const undo = installFakeCapacitor(fake);
    try {
      const outcome = await wipeAccountFromDevice(OWNER.accountId, OWNER.accountName);
      expect(outcome.wiped).toBe(false); // the op seeded above has not reached a server
    } finally {
      undo();
    }
    expect(fake.picked.forgotten).toBe(true);
    expect((await loadState(OWNER.accountId)).folder).toBeNull();
    expect(await loadKey(OWNER.accountId)).toBeNull();
  });
});

describe('the folder bridge', () => {
  it('sends a large file in pieces of whole base64 groups, and reads it back whole', async () => {
    const calls: number[] = [];
    const counting = { ...fake.plugin, writeChunk: async (o: { handle: number; data: string }) => { calls.push(o.data.length); return fake.plugin.writeChunk(o); } };
    const folder = pluginFolder(counting);
    const bytes = new Uint8Array(2 * 1024 * 1024 + 5).map((_, i) => i & 0xff);
    const name = autoBackupName('anna', new Date(2026, 0, 1), false);
    expect(await folder.write(name, new Blob([bytes as BlobPart]))).toEqual({ size: bytes.length });
    expect(calls).toHaveLength(3);
    expect(calls.every((n) => n % 4 === 0 && n <= 1024 * 1024)).toBe(true);
    const back = new Uint8Array(await (await folder.read(name)).arrayBuffer());
    expect(same(back, bytes)).toBe(true);
  });

  it('refuses names that are not its own, as the device does', async () => {
    await expect(pluginFolder(fake.plugin).remove('holiday.jpg')).rejects.toThrow(/Not a Zollify backup/);
  });
});

describe('manual exports and the reminder', () => {
  it('an export by hand quiets the reminder in a browser', async () => {
    await saveState(OWNER.accountId, freshState(Date.now() - 10 * DAY_MS));
    expect((await runner.refreshReminder())?.kind).toBe('stale');
    await runner.noteManualBackup();
    expect(await runner.refreshReminder()).toBeNull();
  });
});
