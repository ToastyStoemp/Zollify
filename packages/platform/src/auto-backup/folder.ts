import type { FolderFile } from './retention';
import { PLUGIN } from './keys';

/**
 * The folder automatic backups go to, through the BackupFolder plugin in the
 * Android app (BackupFolderPlugin.kt). In a browser, and in an app from
 * before the plugin, there is none: backups are exported by hand there, and
 * the reminder still says when one is due.
 */

export interface FolderStatus {
  configured: boolean;
  reachable: boolean;
  writable: boolean;
  name: string;
  freeBytes: number | null;
  powerSave: boolean;
}

export interface BackupFolder {
  pick(): Promise<{ picked: boolean; name: string }>;
  status(): Promise<FolderStatus>;
  list(): Promise<FolderFile[]>;
  /** Writes the file in pieces; a write stopped by `signal` or failing leaves no file behind. */
  write(name: string, blob: Blob, signal?: AbortSignal): Promise<{ size: number }>;
  /** Size, first 16 and last `tail` bytes. */
  peek(name: string, tail?: number): Promise<{ size: number; head: Uint8Array; tail: Uint8Array }>;
  rename(from: string, to: string): Promise<void>;
  remove(name: string): Promise<void>;
  read(name: string, signal?: AbortSignal): Promise<Blob>;
  /** Gives the folder permission back and forgets it. The files stay. */
  forget(): Promise<void>;
}

/** The plugin as the bridge exposes it. */
export interface BackupFolderPlugin {
  pickFolder(): Promise<{ picked: boolean; name?: string }>;
  folderStatus(): Promise<{ configured: boolean; reachable?: boolean; writable?: boolean; name?: string; freeBytes?: number; powerSave?: boolean }>;
  listFiles(): Promise<{ files: FolderFile[] }>;
  beginWrite(o: { name: string }): Promise<{ handle: number }>;
  writeChunk(o: { handle: number; data: string }): Promise<void>;
  endWrite(o: { handle: number }): Promise<{ size: number }>;
  abortWrite(o: { handle: number }): Promise<void>;
  renameFile(o: { from: string; to: string }): Promise<void>;
  deleteFile(o: { name: string }): Promise<{ deleted: boolean }>;
  peekFile(o: { name: string; tail: number }): Promise<{ size: number; head: string; tail: string }>;
  beginRead(o: { name: string }): Promise<{ handle: number; size: number }>;
  readChunk(o: { handle: number; length: number }): Promise<{ data: string }>;
  endRead(o: { handle: number }): Promise<void>;
  forgetFolder(): Promise<void>;
}

/** Bytes per bridge call: a multiple of 3, so each base64 piece decodes on its own. */
export const WRITE_CHUNK = 3 * 256 * 1024;
const READ_CHUNK = 768 * 1024;

const aborted = (): DOMException => new DOMException('The backup was cancelled.', 'AbortError');

export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
export const base64ToBytes = (text: string): Uint8Array => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** A short pause that lets the page draw and the till answer between two pieces. */
export const breathe = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

export function pluginFolder(plugin: BackupFolderPlugin): BackupFolder {
  return {
    async pick() {
      const r = await plugin.pickFolder();
      return { picked: !!r.picked, name: r.name ?? '' };
    },
    async status() {
      const s = await plugin.folderStatus();
      return {
        configured: !!s.configured,
        reachable: !!s.reachable,
        writable: !!s.writable,
        name: s.name ?? '',
        freeBytes: typeof s.freeBytes === 'number' ? s.freeBytes : null,
        powerSave: !!s.powerSave,
      };
    },
    async list() {
      return (await plugin.listFiles()).files ?? [];
    },
    async write(name, blob, signal) {
      if (signal?.aborted) throw aborted();
      const { handle } = await plugin.beginWrite({ name });
      try {
        for (let at = 0; at < blob.size; at += WRITE_CHUNK) {
          if (signal?.aborted) throw aborted();
          await plugin.writeChunk({ handle, data: await blobToBase64(blob.slice(at, at + WRITE_CHUNK)) });
          await breathe();
        }
        if (signal?.aborted) throw aborted();
        return await plugin.endWrite({ handle });
      } catch (err) {
        await plugin.abortWrite({ handle }).catch(() => undefined);
        throw err;
      }
    },
    async peek(name, tail = 22) {
      const r = await plugin.peekFile({ name, tail });
      return { size: r.size, head: base64ToBytes(r.head), tail: base64ToBytes(r.tail) };
    },
    async rename(from, to) {
      await plugin.renameFile({ from, to });
    },
    async remove(name) {
      await plugin.deleteFile({ name });
    },
    async read(name, signal) {
      const { handle, size } = await plugin.beginRead({ name });
      const parts: BlobPart[] = [];
      let got = 0;
      try {
        for (;;) {
          if (signal?.aborted) throw aborted();
          const { data } = await plugin.readChunk({ handle, length: READ_CHUNK });
          if (!data) break;
          const bytes = base64ToBytes(data);
          parts.push(bytes as BlobPart);
          got += bytes.length;
        }
      } finally {
        await plugin.endRead({ handle }).catch(() => undefined);
      }
      if (got !== size) throw new Error('The backup file could not be read whole.');
      return new Blob(parts);
    },
    async forget() {
      await plugin.forgetFolder();
    },
  };
}

interface CapacitorGlobal {
  Capacitor?: { isNativePlatform?: () => boolean; isPluginAvailable?: (name: string) => boolean; Plugins?: Record<string, unknown> };
}

/**
 * The device's folder, or null where there is none (a browser, an app from
 * before 6.0). Only the plugin's presence counts: Capacitor registers it in
 * the app and nowhere else.
 */
export function deviceFolder(): BackupFolder | null {
  const c = (globalThis as CapacitorGlobal).Capacitor;
  if (!c) return null;
  if (typeof c.isPluginAvailable === 'function' && !c.isPluginAvailable(PLUGIN)) return null;
  const plugin = c.Plugins?.[PLUGIN] as BackupFolderPlugin | undefined;
  return plugin ? pluginFolder(plugin) : null;
}

/** Whether this device can back up to a folder by itself. */
export const folderSupported = (): boolean => deviceFolder() !== null;
