import { reactive } from 'vue';
import { getServerUrl, isNative } from './native';
import { updateServer } from './local-mode';
import { apiLevelFromUserAgent } from './update-plan';

/**
 * Self-update of the Android app, through the Updater plugin.
 *
 * The server publishes one version and an APK per flavour; the app compares
 * that with its own build, downloads in the background, and installs only
 * when the user taps - the system's "install unknown app" dialog would be
 * disruptive mid-sale otherwise. The carbon flavour never updates from here:
 * a myPOS Carbon terminal takes its apps through myPOS's own channel.
 */

export type Flavor = 'carbon' | 'compat' | 'full';

interface UpdaterPlugin {
  /** `push`: built with a Firebase project, so it can register for push (APKs from 5.0 on). */
  /** `sdkInt`: the device's Android API level (APKs from 6.1 on; older ones leave it out). */
  getCurrentVersion(): Promise<{ versionCode: number; versionName: string; flavor: string; push?: boolean; sdkInt?: number }>;
  /** From 6.0 the plugin checks `sha256` itself; an older one ignores it (and checks nothing). */
  download(opts: { url: string; sha256: string }): Promise<void>;
  install(opts?: { sha256: string }): Promise<void>;
  addListener(event: 'updateDownloadProgress', handler: (e: { bytesWritten: number; totalBytes: number }) => void): Promise<unknown>;
}

function updater(): UpdaterPlugin | null {
  const cap = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean; isPluginAvailable?: (n: string) => boolean; Plugins?: Record<string, unknown> } }).Capacitor;
  if (!isNative() || !cap) return null;
  if (typeof cap.isPluginAvailable === 'function' && !cap.isPluginAvailable('Updater')) return null;
  return (cap.Plugins?.Updater as UpdaterPlugin | undefined) ?? null;
}

export interface UpdateCheck {
  versionCode: number;
  versionName: string;
  currentVersionCode: number;
  currentVersionName: string;
  flavor: Flavor;
  available: boolean;
  downloadUrl: string;
  /** SHA-256 of this flavour's APK as the server publishes it; '' when the server publishes none. */
  sha256: string;
  /** The content build the APK carries, as version.json names it (servers from 6.1); '' when not named. */
  webVersion: string;
  /** The lowest Android API level this flavour's APK installs on; null when the server does not say. */
  minSdk: number | null;
  /** This device's Android API level; null when it cannot be told. */
  sdkInt: number | null;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Why this update must not be downloaded, or null when it may. An APK is
 * code that will run with every permission this app has, so it comes over
 * https, from the server this device signed in to, with a published
 * SHA-256 that the plugin checks before the installer ever sees the file.
 * A server too old to publish one gets no self-update until it is updated -
 * the web layer and the server ship together, so that is one deploy.
 */
export function updateRefusal(check: Pick<UpdateCheck, 'downloadUrl' | 'sha256'>, server: string): string | null {
  if (!check.downloadUrl.startsWith('https://') || !server.startsWith('https://')) return 'App updates are downloaded only over https.';
  if (!check.downloadUrl.startsWith(`${server}/api/updates/download/`)) return 'App updates come only from this device\'s own server.';
  if (!SHA256_HEX.test(check.sha256)) return 'The server does not publish a checksum for this update - update the server first.';
  return null;
}

/**
 * Why this device cannot install the update at all, beyond updateRefusal():
 * an APK built for a newer Android than this device runs (the installer would
 * only say "App not installed"). Null when it can, or when either side is unknown.
 */
export function deviceRefusal(check: Pick<UpdateCheck, 'minSdk' | 'sdkInt' | 'versionName'>): string | null {
  if (check.minSdk == null || check.sdkInt == null) return null;
  return check.sdkInt < check.minSdk ? `App ${check.versionName} needs a newer Android than this device has.` : null;
}

/** True when this install can update itself at all: the app, not the web, and not a Carbon terminal. */
export async function selfUpdates(): Promise<boolean> {
  const plugin = updater();
  if (!plugin) return false;
  const { flavor } = await plugin.getCurrentVersion();
  return flavor !== 'carbon';
}

/**
 * The native package's own identity, for a settings screen - unlike
 * selfUpdates(), this works on Carbon too (the plugin itself is present on
 * every flavour; it's only the self-update UI that's withheld there), so
 * "what am I actually running" is answerable regardless of update path.
 * Null on the web or if the plugin genuinely isn't there.
 */
export async function currentAppVersion(): Promise<{ versionCode: number; versionName: string; flavor: Flavor } | null> {
  const plugin = updater();
  if (!plugin) return null;
  const c = await plugin.getCurrentVersion();
  return { versionCode: Number(c.versionCode), versionName: c.versionName, flavor: c.flavor as Flavor };
}

/** Compares this install against what the server publishes; null when self-update is not possible here. */
export async function checkForUpdate(): Promise<UpdateCheck | null> {
  const plugin = updater();
  const server = updateServer(getServerUrl);
  if (!plugin || !server) return null;
  const current = await plugin.getCurrentVersion();
  const flavor = current.flavor as Flavor;
  if (flavor === 'carbon') return null;
  const res = await fetch(`${server}/api/updates/latest`);
  if (!res.ok) return null;
  const latest = (await res.json()) as { versionCode: number; versionName: string; webVersion?: string; minSdk?: Partial<Record<Flavor, number>>; sha256?: Partial<Record<Flavor, string>> };
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  const sdkInt = typeof current.sdkInt === 'number' ? current.sdkInt : apiLevelFromUserAgent(ua);
  const minSdk = latest.minSdk?.[flavor];
  return {
    versionCode: latest.versionCode,
    versionName: latest.versionName,
    currentVersionCode: Number(current.versionCode),
    currentVersionName: current.versionName,
    flavor,
    available: latest.versionCode > Number(current.versionCode),
    downloadUrl: `${server}/api/updates/download/${flavor}`,
    sha256: String(latest.sha256?.[flavor] ?? '').toLowerCase(),
    webVersion: typeof latest.webVersion === 'string' ? latest.webVersion : '',
    minSdk: typeof minSdk === 'number' ? minSdk : null,
    sdkInt,
  };
}

/** One download state shared by the background check and the settings panel. */
export const updateDownload = reactive({
  active: false,
  /** Downloaded and waiting for the user to install. */
  ready: false,
  bytesWritten: 0,
  /** -1 until the server says. */
  totalBytes: -1,
  error: '',
  /** Which version the downloaded file is, so a newer publish is noticed. */
  versionName: '',
});

let listening = false;
/** The checksum of the APK waiting to be installed: the plugin checks the file against it once more first. */
let readySha256 = '';

/** No-op when a download is already running or this version is already waiting to install. */
export async function downloadUpdate(check: UpdateCheck): Promise<void> {
  const plugin = updater();
  if (!plugin) return;
  if (updateDownload.active || (updateDownload.ready && updateDownload.versionName === check.versionName)) return;
  if (!listening) {
    listening = true;
    void plugin.addListener('updateDownloadProgress', (e) => {
      updateDownload.bytesWritten = e.bytesWritten;
      updateDownload.totalBytes = e.totalBytes;
    });
  }
  const refused = updateRefusal(check, updateServer(getServerUrl)) ?? deviceRefusal(check);
  if (refused) {
    Object.assign(updateDownload, { active: false, ready: false, error: refused, versionName: check.versionName });
    return;
  }
  Object.assign(updateDownload, { active: true, ready: false, error: '', bytesWritten: 0, totalBytes: -1, versionName: check.versionName });
  try {
    await plugin.download({ url: check.downloadUrl, sha256: check.sha256 });
    readySha256 = check.sha256;
    updateDownload.ready = true;
  } catch (err) {
    updateDownload.error = err instanceof Error ? err.message : String(err);
  } finally {
    updateDownload.active = false;
  }
}

/**
 * Opens Android's installer for the downloaded APK. Straight to the plugin:
 * the notice and Settings go through installAppUpdate() (app-updates.ts),
 * which first lets a running sync finish and holds back a queued content bundle.
 */
export async function installDownloadedUpdate(): Promise<void> {
  await updater()?.install(readySha256 ? { sha256: readySha256 } : undefined);
}
