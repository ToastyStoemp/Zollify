import { reactive } from 'vue';
import { isLocalMode } from '@zollify/platform';

/**
 * Whether the app lock of a phone-only shop is on, and whether the app is
 * locked right now. Decided before the first frame, from what the device
 * remembers: a phone that starts locked must never show the till for the
 * moment it takes the lock's own code (app-lock.ts) to load.
 *
 * Only the switch lives here, in plain storage - the PIN check itself is a
 * secret, kept in the Keystore-backed secure store (app-lock.ts).
 */

export const APP_LOCK_SETTINGS_KEY = 'zollify.local.lock.settings';

export interface AppLockSettings {
  enabled: boolean;
  /** 'pin': the app's own PIN. 'system': the phone's screen lock (PIN, pattern, fingerprint), asked by Android. */
  method: 'pin' | 'system';
  /** Lock after this many minutes without a touch; 0 only when the app is reopened. */
  idleMinutes: number;
}

export const APP_LOCK_DEFAULTS: AppLockSettings = { enabled: false, method: 'pin', idleMinutes: 5 };

export function readAppLockSettings(): AppLockSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(APP_LOCK_SETTINGS_KEY) ?? 'null') as Partial<AppLockSettings> | null;
    if (!raw) return { ...APP_LOCK_DEFAULTS };
    return {
      enabled: raw.enabled === true,
      method: raw.method === 'system' ? 'system' : 'pin',
      idleMinutes: typeof raw.idleMinutes === 'number' && raw.idleMinutes >= 0 && raw.idleMinutes <= 240 ? Math.round(raw.idleMinutes) : APP_LOCK_DEFAULTS.idleMinutes,
    };
  } catch {
    return { ...APP_LOCK_DEFAULTS };
  }
}

const startSettings = readAppLockSettings();

export const appLock = reactive({
  settings: startSettings,
  /** Locked at start whenever the lock is on: whoever picks the phone up says who they are first. */
  locked: isLocalMode() && startSettings.enabled,
});
