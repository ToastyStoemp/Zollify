import { ref, watch } from 'vue';
import type { EventBus } from '@zollify/sdk';
import { activeEvent } from '../core/sales-events';
import { getAccount } from '../session';
import { openCoreDb } from '../core/db';
import { noteTillSale, noteUserInput } from './activity';
import { KEY_KEY, PLUGIN, STATE_KEY } from './keys';
import type { BackupReason, Reminder } from './schedule';

interface CapacitorGlobal {
  Capacitor?: { isPluginAvailable?: (name: string) => boolean; Plugins?: Record<string, { forgetFolder?: () => Promise<void> } | undefined> };
}

/**
 * The BackupFolder plugin, when this is the app. folder.ts has the whole
 * wrapper; this file loads at start and stays small.
 */
function folderPlugin(): { forgetFolder?: () => Promise<void> } | null {
  const c = (globalThis as CapacitorGlobal).Capacitor;
  if (!c || (typeof c.isPluginAvailable === 'function' && !c.isPluginAvailable(PLUGIN))) return null;
  return c.Plugins?.[PLUGIN] ?? null;
}

/**
 * The part of automatic backups that loads at start: when to ask for one.
 * The backup itself (runner.ts, with the zip and the encryption) loads only
 * when one is due.
 *
 * Asked for:
 *   - when the event day ends: the cash-up was counted (CashUpView), or the
 *     till's event was closed;
 *   - half a minute after the app starts, whenever it comes back to the
 *     front, and every hour - runner.ts then backs up only when a day has
 *     passed, or the last change's day is over, and something changed.
 * It always waits for a quiet till and gives way to a sale.
 */

/** What Home and Settings say about backups; null when all is well. Set by runner.ts. */
export const backupNotice = ref<Reminder>(null);

let loaded: { stopScheduler(): void } | null = null;
/** The backup itself, loaded on first use. */
export const loadAutoBackup = () => import('./runner').then((m) => ((loaded = m), m));

const START_DELAY_MS = 30_000;
const EVERY_MS = 60 * 60_000;

let timers: ReturnType<typeof setTimeout>[] = [];
let stopWatch: (() => void) | null = null;
let offSale: (() => void) | null = null;
let started = false;

/** Asks for a backup; the runner decides whether one is due and waits for a quiet till. */
export function requestAutoBackup(reason: BackupReason): void {
  if (!getAccount() || !folderPlugin()) {
    // No folder here (a browser): only the reminder has something to say.
    if (getAccount()) void loadAutoBackup().then((m) => m.refreshReminder()).catch(() => undefined);
    return;
  }
  void loadAutoBackup()
    .then((m) => m.requestBackup(reason))
    .catch((err) => console.warn('[zollify] automatic backup could not start', err));
}

const onVisible = (): void => {
  if (document.visibilityState !== 'visible') return;
  timers.push(setTimeout(() => requestAutoBackup('resume'), START_DELAY_MS));
};
const onInput = (): void => noteUserInput();

/** Starts the triggers; calling again is harmless. */
export function startAutoBackups(events?: Pick<EventBus, 'on'>): void {
  if (started || typeof window === 'undefined') return;
  started = true;
  timers.push(setTimeout(() => requestAutoBackup('start'), START_DELAY_MS));
  timers.push(setInterval(() => requestAutoBackup('start'), EVERY_MS));
  document.addEventListener('visibilitychange', onVisible);
  for (const ev of ['pointerdown', 'keydown'] as const) window.addEventListener(ev, onInput, { passive: true, capture: true });
  offSale = events?.on('sale', () => noteTillSale()) ?? null;
  // The till's event closed (here or on another device): its day is over.
  stopWatch = watch(
    () => activeEvent.value?.status,
    (status, before) => {
      if (status === 'closed' && before && before !== 'closed') requestAutoBackup('day-end');
    },
  );
}

export function stopAutoBackups(): void {
  if (!started) return;
  started = false;
  for (const t of timers) clearTimeout(t);
  timers = [];
  document.removeEventListener('visibilitychange', onVisible);
  for (const ev of ['pointerdown', 'keydown'] as const) window.removeEventListener(ev, onInput, { capture: true });
  offSale?.();
  offSale = null;
  stopWatch?.();
  stopWatch = null;
  backupNotice.value = null;
  loaded?.stopScheduler();
}

/**
 * Signing out, or the device removed: this device forgets the folder (its
 * permission is given back) and the settings and password key. The backup
 * files in the folder are the owner's and stay where they are.
 */
export async function forgetAutoBackup(accountId: string): Promise<void> {
  stopAutoBackups();
  await openCoreDb(accountId)
    .settings.bulkDelete([STATE_KEY, KEY_KEY])
    .catch(() => undefined);
  await folderPlugin()
    ?.forgetFolder?.()
    .catch(() => undefined);
}
