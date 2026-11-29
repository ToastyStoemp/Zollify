import type { ModuleBackupHook } from '@zollify/sdk';

/**
 * Which modules add a part of their own to a backup (Sdk.backup). Only the
 * hook - a label and a loader - is kept here; this file loads at start, the
 * parts themselves and the zip code (backup.ts, module-backup.ts) only when
 * a backup is made or restored.
 */

const hooks = new Map<string, ModuleBackupHook>();

export function registerBackupPart(moduleId: string, hook: ModuleBackupHook): () => void {
  hooks.set(moduleId, hook);
  return () => {
    if (hooks.get(moduleId) === hook) hooks.delete(moduleId);
  };
}

/** The modules that take part right now, in a stable order. */
export function backupParts(): [string, ModuleBackupHook][] {
  return [...hooks.entries()].sort(([a], [b]) => a.localeCompare(b));
}

export function backupPart(moduleId: string): ModuleBackupHook | undefined {
  return hooks.get(moduleId);
}

/** Tests only. */
export function resetBackupParts(): void {
  hooks.clear();
}
