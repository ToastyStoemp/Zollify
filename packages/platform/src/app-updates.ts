import { computed, reactive } from 'vue';
import { checkForUpdate, currentAppVersion, deviceRefusal, downloadUpdate, installDownloadedUpdate, updateDownload, updateRefusal, type UpdateCheck } from './updates';
import { checkShellUpdate, dropQueuedShellUpdateAfterAppUpdate, holdQueuedShellUpdate, queueShellUpdate, reloadShellNow, shellUpdateQueued, type ShellUpdateCheck } from './shell-updates';
import { compareBuildVersions, planUpdates, updateNoticeStep, type ApkOffer, type NoticeSnooze, type UpdatePlan } from './update-plan';
import { tillBusy } from './auto-backup/activity';
import { syncNow, syncState } from './core/sync';
import { pendingCount } from './core/outbox';
import { logDiagnostic } from './core/diagnostics';
import { isLocalMode, updateServer } from './local-mode';
import { getServerUrl } from './native';

/**
 * Both Android update paths, app first (update-plan.ts says why): one check
 * that looks at the APK and the content bundle together, downloads the APK
 * when it brings the content too, and falls back to the content bundle only
 * when the APK cannot be used here or the bundle is newer. Its result is the
 * update banner at the top of the screen (UpdateBanner.vue in the web app)
 * and the summary under Settings -> This device.
 *
 * Phone-only mode asks updateServer() like everything here; with its updates
 * switch off that is '' and nothing is asked at all.
 */

export const appUpdate = reactive({
  /** The last APK check; null when there is no self-update here (carbon, the web, switched off). */
  apk: null as UpdateCheck | null,
  /** The last content check. */
  shell: null as ShellUpdateCheck | null,
  plan: null as UpdatePlan | null,
  /** Content downloaded and queued that no app update covers: "Reload now". '' when none. */
  contentReady: '',
  checking: false,
  checkedAt: 0,
  /** Why the last check could not be made, in words. */
  error: '',
  /** syncing: letting unsent sales reach the server first. opening: Android's installer is being opened. */
  installing: '' as '' | 'syncing' | 'opening',
  /** Something to say about the install: changes still waiting, or why it did not open. */
  installNote: '',
  /** No sale in progress and not put off with "Later" - the banner may show. */
  quiet: true,
});

/** What the banner offers right now, before the till's state is considered. */
export const updateOffer = computed<{ kind: 'install'; version: string } | { kind: 'reload'; version: string } | null>(() => {
  if (updateDownload.ready) return { kind: 'install', version: updateDownload.versionName };
  if (appUpdate.contentReady) return { kind: 'reload', version: appUpdate.contentReady };
  return null;
});

/** The banner itself: an offer, and a quiet moment to make it. */
export const updateBanner = computed(() => (appUpdate.quiet ? updateOffer.value : null));

function apkOffer(check: UpdateCheck | null): ApkOffer {
  if (!check?.available) return { kind: 'none' };
  const refused = updateRefusal(check, updateServer(getServerUrl)) ?? deviceRefusal(check);
  if (refused) return { kind: 'blocked', versionName: check.versionName, reason: refused };
  return { kind: 'available', versionName: check.versionName, webVersion: check.webVersion || null };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A failed download is tried once more after a pause; failing twice, the content bundle carries the update instead. */
async function downloadApk(check: UpdateCheck, retryDelayMs: number): Promise<boolean> {
  await downloadUpdate(check);
  if (updateDownload.ready && updateDownload.versionName === check.versionName) return true;
  await sleep(retryDelayMs);
  await downloadUpdate(check);
  return updateDownload.ready && updateDownload.versionName === check.versionName;
}

/** The background check runs at most this often; the server only changes on a redeploy. */
const CHECK_EVERY_MS = 30 * 60_000;
let lastRun = 0;
let inFlight: Promise<UpdatePlan | null> | null = null;

export interface UpdateCheckOptions {
  /** Check now even if the last check was a moment ago (Settings' button, the start of the app). */
  force?: boolean;
  /** Pause before trying a failed APK download again. */
  retryDelayMs?: number;
}

/**
 * Checks both paths and acts on the plan. Never throws: the result is in
 * appUpdate. Concurrent callers share one run.
 */
export function runUpdateCheck(opts: UpdateCheckOptions = {}): Promise<UpdatePlan | null> {
  if (inFlight) return inFlight;
  if (!opts.force && Date.now() - lastRun < CHECK_EVERY_MS) return Promise.resolve(appUpdate.plan);
  lastRun = Date.now();
  inFlight = check(opts.retryDelayMs ?? 10_000).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function check(retryDelayMs: number): Promise<UpdatePlan | null> {
  appUpdate.checking = true;
  appUpdate.error = '';
  try {
    const [apk, shell] = await Promise.all([
      checkForUpdate().catch((err: unknown) => {
        appUpdate.error = err instanceof Error ? err.message : 'Could not check for app updates.';
        return null;
      }),
      checkShellUpdate().catch((err: unknown) => {
        appUpdate.error ||= err instanceof Error ? err.message : 'Could not check for content updates.';
        return null;
      }),
    ]);
    appUpdate.apk = apk;
    appUpdate.shell = shell;
    const content = shell ? { latestVersion: shell.latestVersion, available: shell.available } : null;
    const queued = shell?.available && (await shellUpdateQueued(shell.latestVersion)) ? shell.latestVersion : null;
    let plan = planUpdates(apkOffer(apk), content, queued);
    if (plan.downloadApk && apk && !(await downloadApk(apk, retryDelayMs))) {
      // The APK will not come: the content bundle is the way this device gets the update.
      plan = planUpdates({ kind: 'blocked', versionName: apk.versionName, reason: updateDownload.error || 'the download failed' }, content, queued);
    }
    if (plan.content === 'queue' && shell) {
      if (!queued) await queueShellUpdate(shell);
      appUpdate.contentReady = shell.latestVersion;
    } else {
      appUpdate.contentReady = queued && !plan.queuedSuperseded ? queued : '';
    }
    appUpdate.plan = plan;
    if (plan.downloadApk || plan.content !== 'none') logDiagnostic(`updates: ${plan.why}`);
    return plan;
  } catch (err) {
    appUpdate.error = err instanceof Error ? err.message : 'Could not check for updates.';
    return appUpdate.plan;
  } finally {
    appUpdate.checking = false;
    appUpdate.checkedAt = Date.now();
  }
}

/**
 * The "Install update" button. Sales are never at risk from an APK update -
 * the outbox is in the app's own data, which an update keeps, and an op only
 * counts as sent once the server confirmed it - but a sync that is running
 * is given a moment to finish, and waiting sales a chance to go now, so
 * nobody wonders where they went while the app restarts. Offline that
 * returns at once; it never waits longer than syncWaitMs.
 */
export async function installAppUpdate(opts: { syncWaitMs?: number } = {}): Promise<void> {
  if (!updateDownload.ready || appUpdate.installing) return;
  appUpdate.installNote = '';
  try {
    if (!isLocalMode() && (syncState.value === 'syncing' || pendingCount.value > 0)) {
      appUpdate.installing = 'syncing';
      await Promise.race([syncNow().catch(() => undefined), sleep(opts.syncWaitMs ?? 20_000)]);
      const left = pendingCount.value;
      if (left > 0) appUpdate.installNote = `${left} change${left === 1 ? '' : 's'} not sent yet - kept on this device and sent after the update.`;
    }
    appUpdate.installing = 'opening';
    await holdQueuedShellUpdate();
    await installDownloadedUpdate();
  } catch (err) {
    appUpdate.installNote = err instanceof Error ? err.message : 'Could not open the installer.';
    logDiagnostic(`updates: install did not open: ${appUpdate.installNote}`);
  } finally {
    appUpdate.installing = '';
  }
}

/** The "Reload now" button. */
export async function reloadAppContent(): Promise<void> {
  appUpdate.installNote = '';
  try {
    await reloadShellNow();
  } catch (err) {
    appUpdate.contentReady = '';
    appUpdate.installNote = err instanceof Error ? err.message : 'Could not reload.';
  }
}

// ── The banner's quiet moments ───────────────────────────────────────────────
let snooze: NoticeSnooze | null = null;
let noticeTimer: ReturnType<typeof setInterval> | null = null;

/** Recomputes appUpdate.quiet now; the timer does this every couple of seconds. */
export function refreshUpdateNotice(now = Date.now()): void {
  const step = updateNoticeStep(tillBusy(now), snooze, now);
  snooze = step.snooze;
  appUpdate.quiet = step.show;
}

/** "Later": away until the next quiet moment after a sale, half an hour, or the next start. */
export function snoozeUpdateNotice(now = Date.now()): void {
  snooze = { at: now, sawBusy: false };
  refreshUpdateNotice(now);
}

/** Starts following the till; harmless to call again. */
export function watchUpdateNotice(everyMs = 2000): void {
  if (noticeTimer || typeof window === 'undefined') return;
  refreshUpdateNotice();
  noticeTimer = setInterval(() => refreshUpdateNotice(), everyMs);
}

/** Tests only. */
export function resetAppUpdates(): void {
  if (noticeTimer) clearInterval(noticeTimer);
  noticeTimer = null;
  snooze = null;
  lastRun = 0;
  inFlight = null;
  Object.assign(appUpdate, { apk: null, shell: null, plan: null, contentReady: '', checking: false, checkedAt: 0, error: '', installing: '', installNote: '', quiet: true });
}

// ── After an app update ──────────────────────────────────────────────────────
const APP_VERSION_KEY = 'zollify.appVersionCode';

/**
 * At start: when the APK changed since the last start, the content queued
 * under the old one is forgotten (our note), and a bundle still queued that
 * is not newer than the new APK's own content is dropped - the new APK runs
 * the content it was built with. True when the APK changed.
 */
export async function reconcileAfterAppUpdate(): Promise<boolean> {
  const app = await currentAppVersion().catch(() => null);
  if (!app) return false;
  let before: string | null;
  try {
    before = localStorage.getItem(APP_VERSION_KEY);
    localStorage.setItem(APP_VERSION_KEY, String(app.versionCode));
  } catch {
    return false;
  }
  if (!before || before === String(app.versionCode)) return false;
  const carried = app.versionName.replace(/-dirty$/, '');
  // Cannot be compared: kept - the plugin's own reset has already dropped it in any case.
  await dropQueuedShellUpdateAfterAppUpdate((version) => (compareBuildVersions(version, carried) ?? 1) > 0);
  logDiagnostic(`updates: the app was updated (${before} -> ${app.versionCode}, ${app.versionName})`);
  return true;
}

/** How long after start the content may still be put in place without asking. */
export const FINISH_APP_UPDATE_WITHIN_MS = 60_000;

/**
 * Right after an APK update: when the server has content newer than what
 * the new APK carries, put it in place at once instead of offering
 * "Reload now". The person has just installed an update and watched the app
 * restart for it; asking for a second restart moments later reads as the
 * update not having worked. APKs are only rebuilt when native code changes
 * (.github/workflows/android.yml), while content is published on every
 * deploy, so the APK's own content is usually some builds behind.
 *
 * Only while the till is quiet - no cart, no sale just now, no tap in the
 * last moments - and only within a minute of the start: past that the
 * person is working and the banner asks as usual. True when it reloaded.
 */
export async function finishAppUpdate(startedAt: number, now: () => number = Date.now): Promise<boolean> {
  const version = appUpdate.contentReady;
  if (!version || updateOffer.value?.kind !== 'reload') return false;
  if (now() - startedAt > FINISH_APP_UPDATE_WITHIN_MS || tillBusy(now()) !== false) return false;
  logDiagnostic(`updates: content ${version} put in place right after the app update`);
  try {
    await reloadShellNow();
    return true;
  } catch (err) {
    logDiagnostic(`updates: content ${version} after the app update did not apply: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

