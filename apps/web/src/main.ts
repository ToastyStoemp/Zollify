// First, before anything that might call what it fills in - see compat.ts.
import './compat';
import { createApp } from 'vue';
import {
  applyStoredTheme,
  installDiagnostics,
  configureApiBase,
  createShellUi,
  notifyShellUpdateReady,
  reconcileAfterAppUpdate,
  runUpdateCheck,
  finishAppUpdate,
  watchUpdateNotice,
  getServerUrl,
  isNative,
  storedServerUrlWarning,
  upgradeStoredServerUrl,
  installDeviceWipe,
} from '@zollify/platform';
import '@zollify/ui/tokens.css';
import './styles.css';
import App from './App.vue';
import { router } from './router';
import { bootApp, connectRouter, followTillPerson } from './boot';
import { wireShortcuts } from './shortcuts';

// Before anything renders, so the first frame is already the right theme.
applyStoredTheme();
installDiagnostics();

// The Android shell runs from local assets and talks to the server the user
// named at first launch; on the web the API is same-origin. A stored http://
// address of a public server is moved to https first (see server-url.ts).
upgradeStoredServerUrl();
// The server removing this device takes its credentials, and its data unless sales wait to be sent.
installDeviceWipe();
void storedServerUrlWarning().then((warning) => warning && createShellUi('shell').toast(warning, { kind: 'warning', timeoutMs: 0 }));
configureApiBase(isNative() && getServerUrl() ? `${getServerUrl()}/api` : (import.meta.env.VITE_API_BASE ?? '/api'));

/**
 * Boot order matters: restore the session first, because which modules load
 * depends on the account, and a module's routes must exist before the router
 * resolves the first navigation. The order itself lives in bootApp (boot.ts).
 *
 * The shell mounts straight away and shows a splash; the first navigation
 * waits on this so a module route typed into the address bar still resolves.
 */
/**
 * Android back gesture / button. The WebView's own history is not enough
 * once the router has replaced entries, so it is driven explicitly: step back
 * while there is somewhere to go, otherwise let Android close the app.
 */
async function wireBackButton(): Promise<void> {
  if (!isNative()) return;
  const { App: CapApp } = await import('@capacitor/app');
  await CapApp.addListener('backButton', ({ canGoBack }) => {
    if (canGoBack && window.history.length > 1) router.back();
    else void CapApp.exitApp();
  });
}

async function start(): Promise<void> {
  connectRouter(router);
  followTillPerson(router);
  void wireBackButton();
  const ready = boot();
  void wireShortcuts(router, ready);
  createApp(App).use(router).mount('#app');
  // Tells the start check (public/webview-check.js) the app is on screen. It
  // shows a "did not start" notice when this has not happened by the time the
  // page has loaded, which only holds while mounting stays synchronous and
  // ahead of boot - an await above this line would put that notice on healthy
  // slow devices.
  window.zollifyStartCheck?.mounted();
  // Tells the content updater this bundle started. It has to come now, not
  // after boot: the plugin rolls a new bundle back unless it hears this
  // within 10 seconds, and a first start waits on the network (sign-in,
  // modules), which on a phone at a venue takes longer - so every update was
  // downloaded, started, rolled back to the old one, and fetched again.
  void notifyShellUpdateReady();
  await ready;
}

async function boot(): Promise<void> {
  await bootApp(router);
  void startUpdates();
}

/**
 * Android updates, app first (packages/platform/src/app-updates.ts): one
 * check of both paths, which downloads the APK when it brings the content
 * too and the content bundle only when it has to. The result is the banner
 * at the top of the screen - "Install update" or "Reload now" - shown only
 * while no sale is in progress. The WS shell.update doorbell (realtime.ts)
 * runs the same check, so a terminal left on all shift hears of a redeploy.
 * Carbon terminals take their APK through myPOS: for them only the content
 * half applies.
 */
async function startUpdates(): Promise<void> {
  const startedAt = Date.now();
  // First: after an APK update, content queued under the old one must not come back on top of it.
  const appUpdated = await reconcileAfterAppUpdate().catch(() => false);
  watchUpdateNotice();
  await runUpdateCheck({ force: true });
  // Just installed an APK whose content is already behind the server's: finish the update without a second ask.
  if (appUpdated) await finishAppUpdate(startedAt).catch(() => false);
}

void start();
