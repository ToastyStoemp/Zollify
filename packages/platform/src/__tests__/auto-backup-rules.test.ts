import { afterEach, describe, expect, it } from 'vitest';
import { DAY_MS, decide, freshState, gate, reminder, type AutoBackupState } from '../auto-backup/schedule';
import { accountSlug, autoBackupName, ownBackups, parseOwn, partialName, pickDeletions, type FolderFile } from '../auto-backup/retention';
import { noteTillCart, noteTillSale, noteUserInput, resetTillActivity, tillBusy } from '../auto-backup/activity';

const NOW = new Date(2026, 10, 20, 18, 0, 0).getTime();
const HOUR = 60 * 60 * 1000;

const withFolder = (patch: Partial<AutoBackupState> = {}): AutoBackupState => ({
  ...freshState(NOW - 30 * DAY_MS),
  folder: { name: 'Backups', pickedAt: NOW - 30 * DAY_MS, slug: 'anna' },
  ...patch,
});

describe('decide: whether a backup runs', () => {
  it('never without a folder, not even when asked', () => {
    expect(decide({ now: NOW, reason: 'manual', state: freshState(NOW), change: { seq: 5, ts: NOW } })).toEqual({ run: false, why: 'no-folder' });
  });

  it('"Back up now" runs even with nothing changed', () => {
    const state = withFolder({ last: { at: NOW - HOUR, seq: 5, name: 'x', size: 1 } });
    expect(decide({ now: NOW, reason: 'manual', state, change: { seq: 5, ts: NOW - 2 * HOUR } }).run).toBe(true);
  });

  it('switched off: no automatic run', () => {
    expect(decide({ now: NOW, reason: 'day-end', state: withFolder({ enabled: false }), change: { seq: 5, ts: NOW } })).toEqual({ run: false, why: 'off' });
  });

  it('nothing changed since the last backup: skipped, however old it is', () => {
    const state = withFolder({ last: { at: NOW - 10 * DAY_MS, seq: 5, name: 'x', size: 1 } });
    for (const reason of ['day-end', 'start', 'resume'] as const) {
      expect(decide({ now: NOW, reason, state, change: { seq: 5, ts: NOW - 11 * DAY_MS } })).toEqual({ run: false, why: 'unchanged' });
    }
  });

  it('changes pulled from another device count as changes', () => {
    const state = withFolder({ last: { at: NOW - 2 * DAY_MS, seq: 5, name: 'x', size: 1 }, pulledAt: NOW - DAY_MS });
    expect(decide({ now: NOW, reason: 'start', state, change: { seq: 5, ts: NOW - 3 * DAY_MS } }).run).toBe(true);
  });

  it('the event day ending runs a backup of what changed', () => {
    const state = withFolder({ last: { at: NOW - HOUR, seq: 5, name: 'x', size: 1 } });
    expect(decide({ now: NOW, reason: 'day-end', state, change: { seq: 9, ts: NOW - 60_000 } })).toEqual({ run: true, why: 'day-end' });
  });

  it('at start: the first backup ever, then one a day', () => {
    expect(decide({ now: NOW, reason: 'start', state: withFolder(), change: { seq: 1, ts: NOW } })).toEqual({ run: true, why: 'first' });
    const fresh = withFolder({ last: { at: NOW - 2 * HOUR, seq: 5, name: 'x', size: 1 } });
    expect(decide({ now: NOW, reason: 'resume', state: fresh, change: { seq: 6, ts: NOW - HOUR } })).toEqual({ run: false, why: 'recent' });
    const old = withFolder({ last: { at: NOW - 25 * HOUR, seq: 5, name: 'x', size: 1 } });
    expect(decide({ now: NOW, reason: 'resume', state: old, change: { seq: 6, ts: NOW - HOUR } })).toEqual({ run: true, why: 'old' });
  });

  it('at start the next morning: the day of the last sale is over and no backup has it', () => {
    const morning = new Date(2026, 10, 21, 8, 0, 0).getTime();
    const lastNight = new Date(2026, 10, 20, 19, 0, 0).getTime();
    const state = withFolder({ last: { at: new Date(2026, 10, 20, 12, 0, 0).getTime(), seq: 5, name: 'x', size: 1 } });
    expect(decide({ now: morning, reason: 'start', state, change: { seq: 9, ts: lastNight } })).toEqual({ run: true, why: 'day-over' });
  });
});

describe('gate: a quiet till, power, space', () => {
  const quiet = { busy: false as const, powerSave: false, battery: { level: 0.8, charging: false }, freeBytes: 10e9, lastSize: 5e6 };

  it('waits while the till is busy; "Back up now" does not', () => {
    expect(gate('day-end', { ...quiet, busy: 'cart' })).toEqual({ go: false, wait: true, why: 'cart' });
    expect(gate('manual', { ...quiet, busy: 'cart' })).toEqual({ go: true });
  });

  it('skips on battery saver and a nearly flat battery, unless charging', () => {
    expect(gate('start', { ...quiet, powerSave: true })).toMatchObject({ go: false, why: 'power-save' });
    expect(gate('start', { ...quiet, battery: { level: 0.1, charging: false } })).toMatchObject({ go: false, why: 'battery' });
    expect(gate('start', { ...quiet, battery: { level: 0.1, charging: true } })).toEqual({ go: true });
  });

  it('refuses when the folder lacks room for twice the last backup', () => {
    expect(gate('manual', { ...quiet, freeBytes: 6e6, lastSize: 5e6 })).toMatchObject({ go: false, why: 'storage' });
    expect(gate('start', { ...quiet, freeBytes: null })).toEqual({ go: true });
  });
});

describe('reminder', () => {
  const change = { seq: 9, ts: NOW - HOUR };

  it('says plainly when the folder is gone', () => {
    const r = reminder({ now: NOW, state: withFolder({ last: { at: NOW - HOUR, seq: 9, name: 'x', size: 1 } }), change, folderSupported: true, folderOk: false });
    expect(r).toEqual({ kind: 'unreachable', message: 'The backup folder is no longer reachable - pick it again.' });
  });

  it('nothing while a backup from the last 3 days covers the changes', () => {
    expect(reminder({ now: NOW, state: withFolder({ last: { at: NOW - 2 * DAY_MS, seq: 5, name: 'x', size: 1 } }), change, folderSupported: true, folderOk: true })).toBeNull();
  });

  it('nothing when nothing changed, however old the backup', () => {
    expect(reminder({ now: NOW, state: withFolder({ last: { at: NOW - 30 * DAY_MS, seq: 9, name: 'x', size: 1 } }), change, folderSupported: true, folderOk: true })).toBeNull();
  });

  it('after 3 days with changes since', () => {
    const r = reminder({ now: NOW, state: withFolder({ last: { at: NOW - 4 * DAY_MS, seq: 5, name: 'x', size: 1 } }), change, folderSupported: true, folderOk: true });
    expect(r?.kind).toBe('stale');
    expect(r?.message).toMatch(/No backup in 4 days/);
  });

  it('a manual export counts as a backup', () => {
    const state = { ...freshState(NOW - 30 * DAY_MS), manual: { at: NOW - DAY_MS, seq: 9 } };
    expect(reminder({ now: NOW, state, change, folderSupported: false, folderOk: null })).toBeNull();
  });

  it('in a browser: export by hand; in the app without a folder: pick one', () => {
    const state = freshState(NOW - 5 * DAY_MS);
    expect(reminder({ now: NOW, state, change, folderSupported: false, folderOk: null })?.message).toMatch(/Export a backup/);
    expect(reminder({ now: NOW, state, change, folderSupported: true, folderOk: null })?.kind).toBe('no-folder');
  });

  it('a fresh install is left alone for 3 days', () => {
    expect(reminder({ now: NOW, state: freshState(NOW - DAY_MS), change, folderSupported: false, folderOk: null })).toBeNull();
  });

  it('a failing automatic backup says why', () => {
    const state = withFolder({ last: { at: NOW - 4 * DAY_MS, seq: 5, name: 'x', size: 1 }, failure: { at: NOW - HOUR, message: 'Not enough free space in the backup folder.' } });
    expect(reminder({ now: NOW, state, change, folderSupported: true, folderOk: true })).toMatchObject({ kind: 'failing' });
  });
});

describe('names', () => {
  it('readable, sortable, local time, the account in it', () => {
    expect(autoBackupName('Anna’s Prints & Co.', new Date(2026, 0, 5, 9, 7, 3), false)).toBe('zollify-auto-anna-s-prints-co-2026-01-05_09-07-03.zip');
    expect(autoBackupName('Café Zürich', new Date(2026, 0, 5, 9, 7, 3), true)).toBe('zollify-auto-cafe-zurich-2026-01-05_09-07-03.zip.enc');
    expect(accountSlug('***')).toBe('booth');
  });

  it('only this account’s own automatic backups are recognised', () => {
    const f = (name: string): FolderFile => ({ name, size: 1, modified: 1 });
    expect(parseOwn(f('zollify-auto-anna-2026-01-05_09-07-03.zip'), 'anna')).toMatchObject({ day: '2026-01-05', encrypted: false, partial: false });
    expect(parseOwn(f('zollify-auto-anna-2026-01-05_09-07-03.zip.enc.partial'), 'anna')).toMatchObject({ encrypted: true, partial: true });
    expect(parseOwn(f('zollify-auto-anna-2-2026-01-05_09-07-03.zip'), 'anna')).toBeNull();
    expect(parseOwn(f('zollify-anna-2026-01-05_09-07-03.zip'), 'anna')).toBeNull(); // a manual export
    expect(parseOwn(f('zollify-auto-anna-2026-01-05_09-07-03.zip.bak'), 'anna')).toBeNull();
    expect(parseOwn(f('holiday.jpg'), 'anna')).toBeNull();
  });
});

describe('retention', () => {
  const at = (d: number, h: number): string => autoBackupName('anna', new Date(2026, 10, d, h, 0, 0), false);
  const file = (name: string): FolderFile => ({ name, size: 100, modified: 1 });

  it('keeps the newest N, never anything that is not its own', () => {
    // Twelve backups on one day, and files that are not this account's automatic backups.
    const own = Array.from({ length: 12 }, (_, i) => at(20, i + 8));
    const foreign = ['holiday.jpg', 'zollify-anna-2026-11-01_10-00-00.zip', autoBackupName('ben', new Date(2026, 10, 1), false), 'zollify-auto-anna-notes.txt'];
    const doomed = pickDeletions([...own, ...foreign].map(file), 'anna', 7);
    expect([...doomed].sort()).toEqual(own.slice(0, 5)); // the five oldest
    for (const name of foreign) expect(doomed).not.toContain(name);
  });

  it('also keeps the newest backup of each of the last five days', () => {
    const names = [at(10, 18), at(11, 18), at(12, 18), ...Array.from({ length: 8 }, (_, i) => at(14, i + 8)), at(13, 18)];
    const doomed = pickDeletions(names.map(file), 'anna', 3);
    // Kept: the newest 3 (14th 13:00-15:00), the newest of 14th, 13th, 12th, 11th, 10th.
    expect(doomed.sort()).toEqual([at(14, 8), at(14, 9), at(14, 10), at(14, 11), at(14, 12)].sort());
  });

  it('removes temporary files left by an unfinished write, but not the one being written', () => {
    const names = [at(20, 8), partialName(at(19, 8)), partialName(at(20, 9))];
    expect(pickDeletions(names.map(file), 'anna', 7, undefined, partialName(at(20, 9)))).toEqual([partialName(at(19, 8))]);
  });

  it('never the file just written', () => {
    const names = Array.from({ length: 3 }, (_, i) => at(20, i + 8));
    expect(pickDeletions(names.map(file), 'anna', 1, names[0])).not.toContain(names[0]);
  });

  it('lists finished backups newest first', () => {
    expect(ownBackups([at(1, 8), at(3, 8), partialName(at(4, 8)), at(2, 8)].map(file), 'anna').map((b) => b.name)).toEqual([at(3, 8), at(2, 8), at(1, 8)]);
  });
});

describe('the till being busy', () => {
  afterEach(() => resetTillActivity());

  it('a cart with lines, a sale a moment ago, a tap', () => {
    expect(tillBusy(NOW)).toBe(false);
    noteTillCart(2, false, NOW);
    expect(tillBusy(NOW + 1000)).toBe('cart');
    // The till stopped publishing (closed): its old cart does not hold a backup back for ever.
    expect(tillBusy(NOW + 60_000)).toBe(false);
    noteTillCart(0, true, NOW);
    expect(tillBusy(NOW + 1000)).toBe('sale');
    expect(tillBusy(NOW + 3 * 60_000)).toBe(false);
    resetTillActivity();
    noteTillSale(NOW);
    expect(tillBusy(NOW + 60_000)).toBe('sale');
    resetTillActivity();
    noteUserInput(NOW);
    expect(tillBusy(NOW + 5000)).toBe('input');
    expect(tillBusy(NOW + 30_000)).toBe(false);
  });
});
