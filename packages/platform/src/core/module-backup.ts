import type { BackupReader, BackupRestoreResult, BackupWriter, ModuleBackup } from '@zollify/sdk';
import { strFromU8 } from 'fflate';
import { backupPart, backupParts } from './backup-parts';
import { logDiagnostic } from './diagnostics';

/**
 * The modules' own parts of a backup (Sdk.backup), beside core's data.
 *
 * In the zip each module has a folder, `modules/<id>/`: its rows as JSON
 * files, one per chunk it handed over (`<table>.<n>.json`), and its binary
 * files under `files/` - a receipt photo is a file of its own, never base64
 * in the JSON. The data file lists what each module wrote (ModulePartEntry),
 * so a restore reads only what was listed and a module only ever reads its
 * own folder.
 *
 * A module whose export fails is left out and the backup goes on - losing
 * core's data over one module would be the worse trade; the entry says why,
 * and the restore preview shows it. A cancelled backup stops at once, even in
 * the middle of a module: every write checks first, and a module that does
 * not come back is not waited for.
 */

/** What a backup's data file records about one module's part. */
export interface ModulePartEntry {
  /** The module's own words for it (ModuleBackupHook.label). */
  label: string;
  /** ModuleBackup.version when it was written. */
  version: number;
  /** Each table's chunk files, in the order they were written. */
  tables: Record<string, string[]>;
  rows: number;
  /** Every binary file it wrote, as paths in the zip. */
  files: string[];
  /** Set when the part could not be written: nothing of it restores. */
  failed?: string;
}

/** How the zip is written to: a JSON entry (compressed) and a binary one (stored as it is). */
export interface PartSink {
  json(path: string, text: string): void;
  file(path: string, data: Blob | Uint8Array): Promise<void>;
}

export interface PartControl {
  signal?: AbortSignal;
  /** Awaited before every write: lets the till answer between two chunks. */
  yieldBetween?: () => Promise<void>;
}

const aborted = (): DOMException => new DOMException('The backup was cancelled.', 'AbortError');
const isAbort = (err: unknown): boolean => err instanceof DOMException && err.name === 'AbortError';
const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Settles with `work`, or rejects as soon as the backup is cancelled - a module that hangs does not hold it. */
function orCancelled<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(aborted());
    signal.addEventListener('abort', stop, { once: true });
    work.then(
      (v) => {
        signal.removeEventListener('abort', stop);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', stop);
        reject(e instanceof Error || e instanceof DOMException ? e : new Error(String(e)));
      },
    );
  });
}

const tableName = (name: string): string => {
  const clean = String(name).replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 40);
  if (!clean) throw new Error('A backup table needs a name.');
  return clean;
};

const fileName = (name: string): string =>
  String(name)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|-+$/g, '')
    .slice(0, 80) || 'file';

/** Rows are plain JSON: bytes in a row would come out as `{"0":12,...}` and never restore. */
function rowsJson(rows: unknown[]): string {
  return JSON.stringify(rows, (_key, value: unknown) => {
    if (value instanceof Blob || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      throw new Error('A backup row holds bytes - hand those over with file(), not in a row.');
    }
    return value;
  });
}

async function writeOne(id: string, part: ModuleBackup, label: string, sink: PartSink, control: PartControl): Promise<ModulePartEntry> {
  const entry: ModulePartEntry = { label, version: part.version, tables: {}, rows: 0, files: [] };
  const root = `modules/${id}`;
  const usedNames = new Set<string>();
  let closed = false;
  const step = async (): Promise<void> => {
    if (closed || control.signal?.aborted) throw aborted();
    if (control.yieldBetween) await control.yieldBetween();
    if (closed || control.signal?.aborted) throw aborted();
  };
  const writer: BackupWriter = {
    async rows(table, rows) {
      await step();
      if (!Array.isArray(rows)) throw new Error('Backup rows come as an array.');
      if (!rows.length) return;
      const name = tableName(table);
      const chunks = (entry.tables[name] ??= []);
      const path = `${root}/${name}.${chunks.length}.json`;
      sink.json(path, rowsJson(rows));
      chunks.push(path);
      entry.rows += rows.length;
    },
    async file(name, data) {
      await step();
      let base = fileName(name);
      while (usedNames.has(base)) base = `1-${base}`;
      usedNames.add(base);
      const path = `${root}/files/${base}`;
      await sink.file(path, data);
      entry.files.push(path);
      return path;
    },
    checkpoint: step,
  };
  try {
    await orCancelled(part.export(writer), control.signal);
    return entry;
  } finally {
    // Whatever the module still does in the background after a cancel or a failure writes nothing more.
    closed = true;
  }
}

/**
 * Asks every module that takes part for its data, one after the other, and
 * writes it into the zip. Throws an AbortError when cancelled; a module that
 * fails is recorded as failed.
 */
export async function writeModuleParts(sink: PartSink, control: PartControl = {}): Promise<Record<string, ModulePartEntry>> {
  const out: Record<string, ModulePartEntry> = {};
  for (const [id, hook] of backupParts()) {
    if (control.signal?.aborted) throw aborted();
    if (control.yieldBetween) await control.yieldBetween();
    try {
      const part = await orCancelled(hook.load(), control.signal);
      out[id] = await writeOne(id, part, hook.label, sink, control);
    } catch (err) {
      if (isAbort(err) || control.signal?.aborted) throw aborted();
      logDiagnostic(`backup: module ${id} left out: ${message(err)}`);
      out[id] = { label: hook.label, version: 0, tables: {}, rows: 0, files: [], failed: message(err) };
    }
  }
  return out;
}

/** What one module's part came to on a restore. */
export interface ModuleRestoreReport {
  moduleId: string;
  label: string;
  /**
   * restored: written back. not-loaded: the module is not on this device - turn it on and restore again.
   * newer: made by a newer version of the module - update it first. missing: the backup could not include it.
   * failed: the module's restore threw.
   */
  status: 'restored' | 'not-loaded' | 'newer' | 'missing' | 'failed';
  restored: number;
  skipped: number;
  note?: string;
}

/** A module's folder in the zip, as BackupReader: only the paths its entry lists. */
export function partReader(entry: ModulePartEntry, files: Record<string, Uint8Array>): BackupReader {
  const own = new Set(entry.files);
  const cache = new Map<string, unknown[]>();
  return {
    rows<T>(table: string): T[] {
      const name = tableName(table);
      if (!cache.has(name)) {
        const rows: unknown[] = [];
        for (const path of entry.tables?.[name] ?? []) {
          const bytes = files[path];
          if (!bytes) continue;
          const parsed = JSON.parse(strFromU8(bytes)) as unknown;
          if (Array.isArray(parsed)) rows.push(...(parsed as unknown[]));
        }
        cache.set(name, rows);
      }
      return cache.get(name) as T[];
    },
    file(path: string): Uint8Array | null {
      return own.has(path) ? (files[path] ?? null) : null;
    },
  };
}

const isEntry = (v: unknown): v is ModulePartEntry =>
  !!v && typeof v === 'object' && typeof (v as ModulePartEntry).version === 'number' && typeof (v as ModulePartEntry).tables === 'object';

/** Hands each module its part back. Never throws for one module: each gets its own report. */
export async function restoreModuleParts(
  parts: Record<string, unknown> | undefined,
  files: Record<string, Uint8Array>,
  ctx: { sameAccount: boolean; exportedAt: string },
): Promise<ModuleRestoreReport[]> {
  const reports: ModuleRestoreReport[] = [];
  for (const [moduleId, raw] of Object.entries(parts ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (!isEntry(raw)) continue;
    const label = String(raw.label ?? moduleId);
    const report = (status: ModuleRestoreReport['status'], r: Partial<BackupRestoreResult> = {}): void => {
      reports.push({ moduleId, label, status, restored: r.restored ?? 0, skipped: r.skipped ?? 0, ...(r.note ? { note: r.note } : {}) });
    };
    if (raw.failed) {
      report('missing', { note: raw.failed });
      continue;
    }
    const hook = backupPart(moduleId);
    if (!hook) {
      report('not-loaded');
      continue;
    }
    try {
      const part = await hook.load();
      if (raw.version > part.version) {
        report('newer');
        continue;
      }
      const result = await part.restore(partReader(raw, files), { version: raw.version, sameAccount: ctx.sameAccount, exportedAt: ctx.exportedAt });
      report('restored', result);
    } catch (err) {
      logDiagnostic(`restore: module ${moduleId} failed: ${message(err)}`);
      report('failed', { note: message(err) });
    }
  }
  return reports;
}
