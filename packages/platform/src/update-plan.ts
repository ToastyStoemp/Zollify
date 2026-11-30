/**
 * App first: which of the two Android update paths to take, as pure functions
 * so every case can be tested without a device.
 *
 * A new APK carries the web content it was built with, so when both an APK
 * and a content bundle are on offer, the APK alone brings both - downloading
 * the bundle as well only costs data, and a bundle applied under the old APK
 * is thrown away the moment the new one starts (capacitor.config.ts,
 * resetWhenUpdate). The content bundle is still fetched when the APK cannot
 * be used here, or when the bundle is newer than what the APK carries.
 *
 * Versions: one build is stamped MAJOR.MINOR.PATCH-<commit> everywhere
 * (scripts/build-version.mjs) - the APK's versionName, the content inside it,
 * and the content bundle. MAJOR.MINOR come from apps/web/package.json and
 * PATCH counts master's commits since that line changed, so for builds of
 * master the three numbers order the builds. The commit only tells two builds
 * of the same number apart (which do not happen on master).
 */

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
}

/** MAJOR.MINOR.PATCH at the start of a build stamp, or null for anything else (an old "8be6ea7-dirty"). */
export function parseBuildVersion(v: string | null | undefined): ParsedVersion | null {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:$|[-+.])/.exec(String(v ?? '').trim());
  return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) } : null;
}

/** <0, 0 or >0 like a sort; null when either side cannot be read, so the caller has to be careful. */
export function compareBuildVersions(a: string | null | undefined, b: string | null | undefined): number | null {
  const pa = parseBuildVersion(a);
  const pb = parseBuildVersion(b);
  if (!pa || !pb) return null;
  return pa.major - pb.major || pa.minor - pb.minor || pa.patch - pb.patch;
}

/**
 * The content build an APK carries. version.json names it (`webVersion`)
 * from 6.1; before that the APK's versionName is the same stamp as the
 * content it was built with (scripts/bump-android-version.mjs), apart from a
 * "-dirty" mark on a local build.
 */
export function contentCarriedBy(apk: { versionName: string; webVersion?: string | null }): string {
  if (apk.webVersion) return apk.webVersion;
  return apk.versionName.replace(/-dirty$/, '');
}

/** Android's API level for an Android version as a user agent states it ("Android 7.1.2" -> 25). */
export function apiLevelFromUserAgent(ua: string): number | null {
  const m = /Android (\d+)(?:\.(\d+))?/.exec(ua);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2] ?? 0);
  if (major >= 13) return major + 20; // 13 -> 33 ... 16 -> 36
  if (major >= 11) return major + 19; // 11 -> 30, 12 -> 31 (12L is 32 but says 12)
  const table: Record<string, number> = { '7.0': 24, '7.1': 25, '8.0': 26, '8.1': 27, '9.0': 28, '10.0': 29 };
  if (major < 7) return 14 + major; // older than anything this app installs on; only "too old" matters
  return table[`${major}.${minor}`] ?? table[`${major}.0`] ?? null;
}

/** What the APK side offers on this device. */
export type ApkOffer =
  /** Nothing to do: up to date, no self-update here (carbon, the web), switched off, or the check failed. */
  | { kind: 'none' }
  /** There is a newer APK but this device cannot use it - the content path has to carry the fix. */
  | { kind: 'blocked'; versionName: string; reason: string }
  /** A newer APK this device can install. */
  | { kind: 'available'; versionName: string; webVersion?: string | null };

export interface ContentOffer {
  /** What the server publishes. */
  latestVersion: string;
  /** The server's version is not what runs now. */
  available: boolean;
}

export interface UpdatePlan {
  /** Fetch the APK (it brings the content with it). */
  downloadApk: boolean;
  /**
   * queue: download the content bundle and queue it (no APK, or the bundle is newer than the APK's).
   * covered: the APK carries this content or newer - do not download it.
   * none: no content update.
   */
  content: 'queue' | 'covered' | 'none';
  /**
   * A bundle that was already queued is not newer than the APK: once the APK
   * is there it must not come back on top of it. (The plugin drops it on a
   * native update; this is for the screens, which then offer the install,
   * not "Reload now".)
   */
  queuedSuperseded: boolean;
  /** Why, in words for Settings and the log. */
  why: string;
}

/**
 * The decision. `queuedVersion` is a content bundle already downloaded and
 * waiting for a restart (null when none).
 *
 * When the versions cannot be compared (an old server and an APK named
 * before the MAJOR.MINOR.PATCH scheme), the content is queued as before: a
 * wasted download is the lesser harm next to a fix that never arrives
 * because the APK waits for a tap that does not come.
 */
export function planUpdates(apk: ApkOffer, content: ContentOffer | null, queuedVersion: string | null = null): UpdatePlan {
  const contentNew = !!content?.available;
  if (apk.kind !== 'available') {
    const why = apk.kind === 'blocked' ? `app update ${apk.versionName} cannot be used here (${apk.reason})` : 'no app update';
    return { downloadApk: false, content: contentNew ? 'queue' : 'none', queuedSuperseded: false, why: contentNew ? `${why} - content update instead` : why };
  }
  const carried = contentCarriedBy(apk);
  const queuedCmp = queuedVersion ? compareBuildVersions(queuedVersion, carried) : null;
  const queuedSuperseded = queuedCmp !== null && queuedCmp <= 0;
  if (!contentNew || !content) return { downloadApk: true, content: 'none', queuedSuperseded, why: `app ${apk.versionName}` };
  const cmp = compareBuildVersions(content.latestVersion, carried);
  if (cmp === null) return { downloadApk: true, content: 'queue', queuedSuperseded, why: `app ${apk.versionName}; content ${content.latestVersion} cannot be compared with it, so fetched as well` };
  if (cmp > 0) return { downloadApk: true, content: 'queue', queuedSuperseded, why: `app ${apk.versionName}; content ${content.latestVersion} is newer than the app's, so fetched as well` };
  return { downloadApk: true, content: 'covered', queuedSuperseded, why: `app ${apk.versionName} includes content ${carried}` };
}

/** Sales in progress keep the update notice away: a cart on the till, or a sale a moment ago. */
export type TillBusy = false | 'cart' | 'sale' | 'input';

/** "Later" on the notice: when, and whether a sale has come and gone since. */
export interface NoticeSnooze {
  at: number;
  sawBusy: boolean;
}

/** A "Later" lasts at most this long even on a quiet day. */
export const SNOOZE_MAX_MS = 30 * 60_000;

/**
 * One step of the notice: shown or not, and the snooze carried on. Hidden
 * while a cart is open or a sale just happened. "Later" hides it until the
 * next quiet moment - after the next sale is over - or half an hour, or the
 * next start of the app (the snooze is not stored). Touches alone do not
 * hide it: the "Install update" tap is one.
 */
export function updateNoticeStep(busy: TillBusy, snooze: NoticeSnooze | null, now: number): { show: boolean; snooze: NoticeSnooze | null } {
  const selling = busy === 'cart' || busy === 'sale';
  let next = snooze;
  if (next && selling && !next.sawBusy) next = { ...next, sawBusy: true };
  if (next && !selling && (next.sawBusy || now - next.at >= SNOOZE_MAX_MS)) next = null;
  return { show: !selling && !next, snooze: next };
}
