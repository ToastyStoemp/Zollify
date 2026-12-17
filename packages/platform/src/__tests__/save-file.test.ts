import { afterEach, describe, expect, it } from 'vitest';
import { openFileSink, saveFile } from '../native';

/** A large file goes to Android in pieces, never as one base64 string the app may not have room for. */
const calls: { name: string; arg?: unknown }[] = [];
function fakeApp(methods: Record<string, (arg?: unknown) => Promise<unknown>>): void {
  (globalThis as { Capacitor?: unknown }).Capacitor = {
    isNativePlatform: () => true,
    isPluginAvailable: () => true,
    Plugins: { FileShare: Object.fromEntries(Object.entries(methods).map(([k, fn]) => [k, (arg?: unknown) => (calls.push({ name: k, arg }), fn(arg))])) },
  };
}
afterEach(() => {
  delete (globalThis as { Capacitor?: unknown }).Capacitor;
  calls.length = 0;
});

describe('saving a file in the app', () => {
  const big = new Blob([new Uint8Array(2 * 1024 * 1024 + 5).fill(7)], { type: 'application/zip' });

  it('writes a large file in chunks that decode back to the same bytes', async () => {
    const written: Uint8Array[] = [];
    fakeApp({
      beginSave: async () => ({ opened: true }),
      writeChunk: async (arg) => void written.push(Uint8Array.from(atob((arg as { data: string }).data), (c) => c.charCodeAt(0))),
      endSave: async () => ({ saved: true }),
      saveToDevice: async () => ({}),
    });
    await saveFile('b.zip', big, 'application/zip');
    expect(calls.map((c) => c.name).filter((n) => n !== 'writeChunk')).toEqual(['beginSave', 'endSave']);
    expect(written.length).toBeGreaterThan(1);
    const total = written.reduce((n, w) => n + w.length, 0);
    expect(total).toBe(big.size);
    expect(written.every((w) => w.every((b) => b === 7))).toBe(true);
  });

  it('does nothing more when the save dialog is cancelled', async () => {
    fakeApp({ beginSave: async () => ({ opened: false, cancelled: true }), saveToDevice: async () => ({}) });
    await saveFile('b.zip', big, 'application/zip');
    expect(calls.map((c) => c.name)).toEqual(['beginSave']);
  });

  it('falls back to the one-piece save on an app without chunked saving', async () => {
    fakeApp({ beginSave: async () => Promise.reject(new Error('not implemented')), saveToDevice: async () => ({ saved: true }) });
    await saveFile('b.zip', big, 'application/zip');
    expect(calls.map((c) => c.name)).toEqual(['beginSave', 'saveToDevice']);
  });
});

/** A download saved while it arrives (the account export): the app never holds the whole file. */
describe('saving a download as it arrives', () => {
  const piece = (n: number, fill: number): Uint8Array => new Uint8Array(n).fill(fill);

  it('writes the pieces to the picked file in order and ends the save', async () => {
    const written: number[] = [];
    fakeApp({
      beginSave: async () => ({ opened: true }),
      writeChunk: async (arg) => {
        for (const c of atob((arg as { data: string }).data)) written.push(c.charCodeAt(0));
      },
      endSave: async () => ({ saved: true }),
    });
    const sink = (await openFileSink('export.zip', 'application/zip'))!;
    await sink.write(piece(500_000, 1));
    await sink.write(piece(500_000, 2));
    expect(written.length).toBeGreaterThan(0); // already on its way before the download ends
    await sink.write(piece(10, 3));
    await sink.close();
    expect(written.length).toBe(1_000_010);
    expect([written[0], written[499_999], written[500_000], written.at(-1)]).toEqual([1, 1, 2, 3]);
    expect(calls.at(-1)!.name).toBe('endSave');
  });

  it('leaves no half file when the download breaks off', async () => {
    fakeApp({ beginSave: async () => ({ opened: true }), writeChunk: async () => ({}), endSave: async () => ({}), abortSave: async () => ({}) });
    const sink = (await openFileSink('export.zip', 'application/zip'))!;
    await sink.write(piece(10, 1));
    await sink.abort();
    expect(calls.map((c) => c.name)).toEqual(['beginSave', 'abortSave']);
  });

  it('is nothing when the save dialog is cancelled', async () => {
    fakeApp({ beginSave: async () => ({ opened: false }), writeChunk: async () => ({}), endSave: async () => ({}) });
    expect(await openFileSink('export.zip', 'application/zip')).toBeNull();
  });
});

/** The iOS shell has no FileShare plugin, and WKWebView ignores <a download>: the file goes to the share sheet. */
describe('saving a file in an app without the FileShare plugin', () => {
  it('hands the file to the share sheet', async () => {
    (globalThis as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true, isPluginAvailable: () => false, Plugins: {} };
    const shared: File[] = [];
    const nav = globalThis.navigator as Navigator & { share?: unknown; canShare?: unknown };
    const before = { share: nav.share, canShare: nav.canShare };
    Object.assign(nav, { canShare: () => true, share: async (d: { files: File[] }) => void shared.push(...d.files) });
    try {
      await saveFile('report.csv', 'a,b', 'text/csv');
    } finally {
      Object.assign(nav, before);
    }
    expect(shared.map((f) => f.name)).toEqual(['report.csv']);
  });
});
