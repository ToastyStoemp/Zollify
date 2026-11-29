import { ref, watch } from 'vue';
import type { EventBus } from '@zollify/sdk';
import { activeEvent } from '../core/sales-events';
import { getAccount } from '../session';
import { noteTillSale, noteUserInput } from './activity';
import { deviceFolder } from './folder';
import { forgetState } from './state';
import type { BackupReason, Reminder } from './schedule';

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

export const loadAutoBackup = () => import('./runner');

const START_DELAY_MS = 30_000;
const EVERY_MS = 60 * 60_000;

let timers: ReturnType<typeof setTimeout>[] = [];
let stopWatch: (() => void) | null = null;
let offSale: (() => void) | null = null;
let started = false;

/** Asks for a backup; the runner decides whether one is due and waits for a quiet till. */
export function requestAutoBackup(reason: BackupReason): void {
  if (!getAccount() || !deviceFolder()) {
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
  void import('./runner').then((m) => m.stopScheduler()).catch(() => undefined);
}

/**
 * Signing out, or the device removed: this device forgets the folder (its
 * permission is given back) and the settings and password key. The backup
 * files in the folder are the owner's and stay where they are.
 */
export async function forgetAutoBackup(accountId: string): Promise<void> {
  stopAutoBackups();
  await forgetState(accountId).catch(() => undefined);
  await deviceFolder()
    ?.forget()
    .catch(() => undefined);
}
