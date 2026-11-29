/**
 * Setting up "Use on this phone only" spans a reload: the shop is created
 * signed out, the app restarts in local mode, and then the app lock and the
 * backup folder are asked for. This remembers that the second half is still
 * to come, so the router takes the phone there first (router.ts).
 */
const KEY = 'zollify.local.setup';

export function localSetupPending(): boolean {
  try {
    return localStorage.getItem(KEY) === 'protect';
  } catch {
    return false;
  }
}

export function setLocalSetupPending(pending: boolean): void {
  try {
    if (pending) localStorage.setItem(KEY, 'protect');
    else localStorage.removeItem(KEY);
  } catch {
    /* no storage: setup simply does not come back after a reload */
  }
}
