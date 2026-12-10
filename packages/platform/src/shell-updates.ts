import { getServerUrl, isNative } from './native';
import { updateServer } from './local-mode';
import { logDiagnostic } from './core/diagnostics';
import { compareBuildVersions } from './update-plan';

/**
 * Content-only self-update of the Android shell, through @capgo/capacitor-updater
 * (self-hosted, manual mode - see capacitor.config.ts's CapacitorUpdater
 * block and packages/server-core/src/routes/shell-updates.ts).
 *
 * Unlike updates.ts's full-APK flow, this swaps only the WebView's own JS/HTML/
 * CSS, needs no "install unknown app" dialog, and is available on every
 * flavour including carbon - a myPOS Carbon terminal takes its APK through
 * myPOS's own channel, but this never looks like an app update to begin with,
 * just the app fetching content over HTTPS the way it already fetches API data.
 *
 * A native change (new plugin, permission, manifest edit) still needs a real
 * APK build - this can only ever replace what already runs inside one.
 */

interface BundleInfo {
  id: string;
  version: string;
}

interface CapacitorUpdaterPlugin {
  notifyAppReady(): Promise<{ bundle: BundleInfo }>;
  current(): Promise<{ bundle: BundleInfo; native: boolean }>;
  download(opts: { url: string; version: string; checksum: string }): Promise<BundleInfo>;
  next(opts: { id: string }): Promise<BundleInfo>;
  /** The bundle next() queued, or null when none is - the plugin's own record, unlike our localStorage note. */
  getNextBundle?(): Promise<BundleInfo | null>;
  set(opts: { id: string }): Promise<void>;
  list(): Promise<{ bundles: (BundleInfo & { status?: string })[] }>;
  /** Applies whatever next() queued right now instead of waiting for the app's own next cold start. */
  reload(): Promise<void>;
  /** Holds a queued bundle back until a condition is met; `kill`: until the app has been closed and started again. */
  setMultiDelay?(opts: { delayConditions: { kind: 'background' | 'kill' | 'nativeVersion' | 'date'; value?: string }[] }): Promise<void>;
}

function updater(): CapacitorUpdaterPlugin | null {
  const cap = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean; isPluginAvailable?: (n: string) => boolean; Plugins?: Record<string, unknown> } }).Capacitor;
  if (!isNative() || !cap) return null;
  if (typeof cap.isPluginAvailable === 'function' && !cap.isPluginAvailable('CapacitorUpdater')) return null;
  return (cap.Plugins?.CapacitorUpdater as CapacitorUpdaterPlugin | undefined) ?? null;
}

/**
 * Confirms this boot loaded correctly. Must run once per successful start -
 * the plugin auto-rolls back to the previous bundle if it never hears this,
 * on the assumption a bundle that never reports ready crashed on load.
 */
export async function notifyShellUpdateReady(): Promise<void> {
  try {
    await updater()?.notifyAppReady();
  } catch (err) {
    // Logged, not thrown: the app must start either way, but a silent failure here hid why updates never worked.
    logDiagnostic(`content updates: notifyAppReady failed: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
}

interface ShellManifest {
  version: string;
  url: string;
  integrity: string;
  sizeBytes: number;
}

/**
 * Whether content updates work on this install, and if not, why - in words
 * a person can send back. "Unavailable" alone left a Carbon on a build that
 * should have had the updater with no way to tell what was wrong: the plugin
 * missing from the build, present but unreachable, or failing when called.
 */
export async function shellUpdaterStatus(): Promise<{ version: string } | { reason: string }> {
  const cap = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean; isPluginAvailable?: (n: string) => boolean; Plugins?: Record<string, unknown>; PluginHeaders?: { name: string }[] } }).Capacitor;
  const report = (reason: string): { reason: string } => {
    logDiagnostic(`content updates unavailable: ${reason}`);
    return { reason };
  };
  if (!isNative() || !cap) return { reason: 'Not running inside the app.' };
  if (typeof cap.isPluginAvailable === 'function' && !cap.isPluginAvailable('CapacitorUpdater')) {
    const names = cap.PluginHeaders?.map((h) => h.name).join(', ');
    return report(`the updater plugin is not loaded in this app build${names ? ` (native plugins: ${names})` : ''}.`);
  }
  const plugin = cap.Plugins?.CapacitorUpdater as CapacitorUpdaterPlugin | undefined;
  if (!plugin) return report('the updater plugin is registered but not reachable from the page.');
  try {
    const current = await plugin.current();
    if (current?.bundle?.version) return { version: current.bundle.version };
    return report(`the updater answered without a version: ${JSON.stringify(current).slice(0, 200)}`);
  } catch (err) {
    return report(`the updater failed when asked for its version: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Just what's active right now, for a settings screen to show even before checking anything. Null outside the native app. */
export async function currentShellVersion(): Promise<string | null> {
  const current = await updater()?.current();
  return current?.bundle.version ?? null;
}

export interface ShellUpdateCheck {
  currentVersion: string;
  latestVersion: string;
  available: boolean;
  url: string;
  /** SHA-256 hex of bundle.zip - the plugin's own download() rejects outright with "Checksum required" if this is missing, before even attempting the request. */
  integrity: string;
}

/**
 * Read-only half of the flow, for a "Check for updates" button that wants to
 * show a result either way (a settings screen), unlike the silent
 * background check below. Null when there's nothing to report at all: not
 * native, offline, or the server has never published a bundle.
 */
/**
 * The version downloaded and queued with next(), until a restart activates it.
 * current() keeps reporting the old bundle until then, so without this every
 * later check saw "update available" and downloaded the whole bundle again -
 * on every reconnect, all shift long, on a terminal nobody restarts.
 * Persisted so a reload of the page (not of the bundle) remembers too.
 */
const QUEUED_KEY = 'zollify.shellQueued';
function queuedVersion(): string | null {
  try {
    return localStorage.getItem(QUEUED_KEY);
  } catch {
    return null;
  }
}
function rememberQueued(version: string | null): void {
  try {
    if (version) localStorage.setItem(QUEUED_KEY, version);
    else localStorage.removeItem(QUEUED_KEY);
  } catch {
    /* no storage - the in-memory throttle still limits checks */
  }
}

/** The content version our note says is queued, or null. */
export function queuedShellNote(): string | null {
  return queuedVersion();
}

/** Forgets our note of a queued bundle (the plugin's own queue is left alone). */
export function forgetQueuedShellNote(): void {
  rememberQueued(null);
}

/**
 * Keeps a queued content bundle from being applied while the APK installs.
 * The plugin applies next() whenever the app goes to the background - and
 * Android's installer dialog sends it there, so without this the screen would
 * reload into the bundle in the middle of the install. Held until the app
 * has been closed and started again; by then the new APK has started and the
 * plugin has dropped the bundle (resetWhenUpdate, capacitor.config.ts).
 * If the install is cancelled, the bundle simply waits for the next start.
 */
export async function holdQueuedShellUpdate(): Promise<boolean> {
  const plugin = updater();
  if (!plugin?.setMultiDelay) return false;
  try {
    const next = plugin.getNextBundle ? await plugin.getNextBundle() : queuedVersion() ? { id: '', version: queuedVersion() ?? '' } : null;
    if (!next) return false;
    await plugin.setMultiDelay({ delayConditions: [{ kind: 'kill' }] });
    return true;
  } catch (err) {
    logDiagnostic(`content updates: could not hold the queued bundle before an app update: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/**
 * After the APK changed: our note of a queued bundle belongs to the old app,
 * and a bundle still queued that is not newer than the new APK's own content
 * must not be applied on top of it. The plugin already drops it
 * (resetWhenUpdate, default true and set explicitly in capacitor.config.ts);
 * this covers a plugin that did not. `isNewer` says whether a version is newer
 * than the content the new APK carries.
 */
export async function dropQueuedShellUpdateAfterAppUpdate(isNewer: (version: string) => boolean): Promise<void> {
  rememberQueued(null);
  const plugin = updater();
  if (!plugin?.getNextBundle) return;
  try {
    const next = await plugin.getNextBundle();
    if (!next || isNewer(next.version)) return;
    // Re-pointing the queue at what runs now is the plugin's way of "nothing queued": it skips a next() equal to the current bundle.
    const current = await plugin.current();
    await plugin.next({ id: current.bundle.id });
    logDiagnostic(`content updates: dropped queued ${next.version} - the app update carries newer content`);
  } catch (err) {
    logDiagnostic(`content updates: could not check the queue after an app update: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Whether the server's content is an update for what runs here: only when it
 * is newer, never a step back. A server can briefly offer older content than
 * a freshly installed APK carries (its APKs published before its own image
 * caught up), and "different" used to count as an update - a downgrade, put
 * in place right after the install. Versions that cannot be read (builds
 * from before the MAJOR.MINOR.PATCH stamp) fall back to "different".
 */
export function contentIsNewer(latest: string, running: string): boolean {
  if (latest === running) return false;
  const cmp = compareBuildVersions(latest, running);
  return cmp === null ? true : cmp > 0;
}

export async function checkShellUpdate(): Promise<ShellUpdateCheck | null> {
  const plugin = updater();
  const server = updateServer(getServerUrl);
  if (!plugin || !server) return null;
  const current = await plugin.current();
  const res = await fetch(`${server}/api/shell/latest`);
  if (!res.ok) return null;
  const latest = (await res.json()) as ShellManifest;
  if (!latest.version) return null;
  // Running what was queued: the restart happened, nothing is pending any more.
  if (queuedVersion() === current.bundle.version) rememberQueued(null);
  return { currentVersion: current.bundle.version, latestVersion: latest.version, available: contentIsNewer(latest.version, current.bundle.version), url: latest.url, integrity: latest.integrity };
}

/**
 * Downloads and queues (next(), not set()) the update a checkShellUpdate()
 * call found - same "never mid-sale" reasoning as checkAndQueueShellUpdate().
 *
 * checksum is required, not optional: the plugin's manual download() throws
 * "Checksum required" and never even starts the HTTP request without one -
 * confirmed live, this was missing and every attempt failed before it left
 * the device, which looked exactly like a network/download failure
 * ("Failed to download from: <url>", the plugin's own generic wrapper
 * around whatever it threw) with no indication it was actually a
 * pre-flight validation error. Server already computes this SHA-256 for
 * its own manifest.json - same algorithm the plugin's own
 * CryptoCipher.calcChecksum() uses, so no separate computation is needed here.
 */
/**
 * Why a content update must not be fetched, or null when it may. The plugin
 * itself refuses a missing checksum and compares the one given (verified in
 * @capgo/capacitor-updater's CapgoUpdater.java) - but the checksum comes
 * from the same answer as the address, so it only means something over
 * https, and the address must be a path on this device's own server rather
 * than wherever an answer points.
 */
export function shellUpdateRefusal(check: Pick<ShellUpdateCheck, 'url' | 'integrity'>, server: string): string | null {
  if (!server.startsWith('https://')) return 'content updates are fetched only over https';
  if (!/^\/(?![/\\])/.test(check.url) || /[\s]/.test(check.url)) return 'the bundle address is not a path on this server';
  if (!/^[0-9a-f]{64}$/i.test(check.integrity)) return 'the bundle has no valid checksum';
  return null;
}

export async function queueShellUpdate(check: ShellUpdateCheck): Promise<void> {
  const plugin = updater();
  const server = updateServer(getServerUrl);
  if (!plugin || !server) return;
  const refused = shellUpdateRefusal(check, server);
  if (refused) {
    logDiagnostic(`content update ${check.latestVersion} refused: ${refused}`);
    throw new Error(`Update refused: ${refused}.`);
  }
  const downloaded = await plugin.download({ url: `${server}${check.url}`, version: check.latestVersion, checksum: check.integrity });
  await plugin.next({ id: downloaded.id });
  rememberQueued(check.latestVersion);
}

/**
 * True when this exact version is downloaded and the plugin really has it
 * queued. Our localStorage note alone is not enough: if the app restarted into
 * the bundle and it never reported ready the plugin rolls back and forgets the
 * queue, but the note stays - every check then said "downloaded, ready" about
 * an update that was gone, and "Reload now" reloaded the old bundle forever.
 */
export async function shellUpdateQueued(version: string): Promise<boolean> {
  if (queuedVersion() !== version) return false;
  const plugin = updater();
  if (!plugin?.getNextBundle) return true;
  try {
    const next = await plugin.getNextBundle();
    if (next?.version === version) return true;
  } catch {
    return true; // cannot tell - keep the old behaviour rather than re-download every time
  }
  rememberQueued(null);
  return false;
}

/**
 * Applies a queued update right now instead of waiting for the app's next
 * cold start - for a "Reload now" toast action, so a cashier can pick a
 * moment between customers rather than the update landing silently whenever
 * the terminal next happens to restart (which, left running all shift, might
 * be days). No-op outside the native app.
 */
export async function reloadShellNow(): Promise<void> {
  const plugin = updater();
  if (!plugin) return;
  const queued = queuedVersion();
  // Nothing queued means reload() would just restart the bundle already running.
  if (plugin.getNextBundle) {
    const next = await plugin.getNextBundle();
    if (!next) {
      rememberQueued(null);
      throw new Error('The update is no longer queued - check for updates again.');
    }
  }
  const before = (await plugin.current()).bundle.version;
  await plugin.reload();
  // A successful reload tears this page down. Still here a moment later: it did not apply.
  await new Promise((r) => setTimeout(r, 4000));
  const after = (await plugin.current()).bundle.version;
  if (after === before) {
    rememberQueued(null);
    throw new Error(`Could not switch to ${queued ?? 'the new content'}${after ? ` - still on ${after}` : ''}. Check for updates to download it again.`);
  }
}

/**
 * Background convenience only, same as checkForUpdate() in updates.ts: never
 * throws somewhere the caller has to notice, and does nothing at all outside
 * the native app. Downloads a newer bundle and queues it with next() rather
 * than set(), so it activates on the app's next cold start instead of
 * reloading out from under whatever the till is doing right now.
 *
 * Returns the queued version so the caller can tell the user, or null when
 * there was nothing to queue (already current, offline, not native, or the
 * check/download itself failed).
 */
/** Background checks at most this often; the server only changes on a redeploy. */
const CHECK_EVERY_MS = 30 * 60_000;
let lastBackgroundCheck = 0;

export async function checkAndQueueShellUpdate(): Promise<string | null> {
  if (Date.now() - lastBackgroundCheck < CHECK_EVERY_MS) return null;
  lastBackgroundCheck = Date.now();
  try {
    const check = await checkShellUpdate();
    if (!check?.available || (await shellUpdateQueued(check.latestVersion))) return null;
    await queueShellUpdate(check);
    return check.latestVersion;
  } catch {
    /* background convenience, never an error the user has to see */
    return null;
  }
}

/**
 * The background check on the WS shell.update doorbell (the server sends it
 * once per connection, since the shell store only changes on a redeploy - see
 * ws.ts) and at start: app first, then content (app-updates.ts), with the
 * result on the update banner rather than a toast. Loaded on demand: the
 * realtime client imports this file, and the coordinator imports sync.
 */
export async function announceShellUpdate(): Promise<void> {
  try {
    const { runUpdateCheck } = await import('./app-updates');
    await runUpdateCheck();
  } catch {
    /* background convenience, never an error the user has to see */
  }
}
