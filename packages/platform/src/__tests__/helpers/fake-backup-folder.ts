import type { BackupFolderPlugin } from '../../auto-backup/folder';
import { OWN_NAME } from '../../auto-backup/retention';

/**
 * The BackupFolder plugin (BackupFolderPlugin.kt) in memory: the same calls,
 * the same refusal of names that are not the app's own, a file that exists
 * from beginWrite on (as on a device), and knobs for the failures a real
 * folder has - a write that dies halfway, a provider that cuts files short,
 * one that cannot rename, an SD card taken out.
 */
export interface FakeFolder {
  plugin: BackupFolderPlugin;
  files: Map<string, { bytes: Uint8Array; modified: number }>;
  /** Every call, in order: `begin:<name>`, `rename:<from>-><to>`, `delete:<name>`… */
  log: string[];
  opts: {
    configured: boolean;
    reachable: boolean;
    freeBytes: number | null;
    powerSave: boolean;
    /** Throw on the nth writeChunk (1-based). */
    failOnChunk?: number;
    /** Drop this many bytes from the end of every write. */
    truncateBy?: number;
    /** Renaming throws as if the provider could not. */
    renameFails?: boolean;
  };
  picked: { forgotten: boolean };
}

const b64 = (bytes: Uint8Array): string => {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};
const unb64 = (text: string): Uint8Array => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

export function fakeBackupFolder(initial: Record<string, Uint8Array> = {}): FakeFolder {
  const files = new Map<string, { bytes: Uint8Array; modified: number }>();
  for (const [name, bytes] of Object.entries(initial)) files.set(name, { bytes, modified: 1 });
  const log: string[] = [];
  const opts: FakeFolder['opts'] = { configured: true, reachable: true, freeBytes: 10 * 1024 * 1024 * 1024, powerSave: false };
  const picked = { forgotten: false };
  const writes = new Map<number, { name: string; parts: Uint8Array[]; chunks: number }>();
  const reads = new Map<number, { bytes: Uint8Array; at: number }>();
  let next = 1;

  const own = (name: string): void => {
    if (!OWN_NAME.test(name)) throw new Error('Not a Zollify backup file name');
  };
  const gone = (): void => {
    if (!opts.reachable) throw Object.assign(new Error('The backup folder is no longer reachable'), { code: 'UNREACHABLE' });
  };
  const store = (name: string, parts: Uint8Array[]): void => {
    const total = parts.reduce((n, p) => n + p.length, 0);
    const bytes = new Uint8Array(total);
    let at = 0;
    for (const p of parts) {
      bytes.set(p, at);
      at += p.length;
    }
    files.set(name, { bytes: opts.truncateBy ? bytes.subarray(0, Math.max(0, total - opts.truncateBy)) : bytes, modified: Date.now() });
  };

  const plugin: BackupFolderPlugin = {
    async pickFolder() {
      log.push('pick');
      opts.configured = true;
      picked.forgotten = false;
      return { picked: true, name: 'Backups' };
    },
    async folderStatus() {
      if (!opts.configured) return { configured: false, powerSave: opts.powerSave };
      return { configured: true, reachable: opts.reachable, writable: opts.reachable, name: 'Backups', ...(opts.freeBytes != null ? { freeBytes: opts.freeBytes } : {}), powerSave: opts.powerSave };
    },
    async listFiles() {
      gone();
      return { files: [...files].filter(([name]) => OWN_NAME.test(name)).map(([name, f]) => ({ name, size: f.bytes.length, modified: f.modified })) };
    },
    async beginWrite({ name }) {
      gone();
      own(name);
      if (files.has(name)) throw new Error('A file of that name is already there');
      log.push(`begin:${name}`);
      const handle = next++;
      writes.set(handle, { name, parts: [], chunks: 0 });
      files.set(name, { bytes: new Uint8Array(0), modified: Date.now() });
      return { handle };
    },
    async writeChunk({ handle, data }) {
      const w = writes.get(handle);
      if (!w) throw new Error('No such write');
      w.chunks++;
      if (opts.failOnChunk && w.chunks === opts.failOnChunk) {
        writes.delete(handle);
        files.delete(w.name);
        throw new Error('disk full');
      }
      w.parts.push(unb64(data));
      store(w.name, w.parts);
    },
    async endWrite({ handle }) {
      const w = writes.get(handle);
      if (!w) throw new Error('No such write');
      writes.delete(handle);
      store(w.name, w.parts);
      log.push(`end:${w.name}`);
      return { size: w.parts.reduce((n, p) => n + p.length, 0) };
    },
    async abortWrite({ handle }) {
      const w = writes.get(handle);
      if (!w) return;
      writes.delete(handle);
      files.delete(w.name);
      log.push(`abort:${w.name}`);
    },
    async renameFile({ from, to }) {
      gone();
      own(from);
      own(to);
      if (opts.renameFails) throw new Error('rename not supported');
      const f = files.get(from);
      if (!f) throw new Error('File not found');
      if (files.has(to)) throw new Error('A file of that name is already there');
      files.delete(from);
      files.set(to, f);
      log.push(`rename:${from}->${to}`);
    },
    async deleteFile({ name }) {
      gone();
      own(name);
      log.push(`delete:${name}`);
      return { deleted: files.delete(name) };
    },
    async peekFile({ name, tail }) {
      own(name);
      const f = files.get(name);
      if (!f) throw new Error('File not found');
      const size = f.bytes.length;
      return { size, head: b64(f.bytes.subarray(0, Math.min(16, size))), tail: b64(f.bytes.subarray(Math.max(0, size - tail))) };
    },
    async beginRead({ name }) {
      own(name);
      const f = files.get(name);
      if (!f) throw new Error('File not found');
      const handle = next++;
      reads.set(handle, { bytes: f.bytes, at: 0 });
      return { handle, size: f.bytes.length };
    },
    async readChunk({ handle, length }) {
      const r = reads.get(handle);
      if (!r) throw new Error('No such read');
      const piece = r.bytes.subarray(r.at, r.at + length);
      r.at += piece.length;
      return { data: piece.length ? b64(piece) : '' };
    },
    async endRead({ handle }) {
      reads.delete(handle);
    },
    async forgetFolder() {
      log.push('forget');
      opts.configured = false;
      picked.forgotten = true;
    },
  };
  return { plugin, files, log, opts, picked };
}

/** Installs the fake as the Capacitor plugin the web layer looks for; returns the undo. */
export function installFakeCapacitor(fake: FakeFolder): () => void {
  const g = globalThis as { Capacitor?: unknown };
  const before = g.Capacitor;
  g.Capacitor = { isNativePlatform: () => true, isPluginAvailable: (n: string) => n === 'BackupFolder', Plugins: { BackupFolder: fake.plugin } };
  return () => {
    g.Capacitor = before;
  };
}
