import type { CapacitorConfig } from '@capacitor/cli';

/**
 * The Android shell around the web app. Three flavours are built from one
 * project (android/app/build.gradle): "carbon" runs on a myPOS Carbon
 * terminal, "compat" installs on Android 7 tablets without the SumUp SDK,
 * "full" carries SumUp and myPOS Glass. The web assets are identical; the
 * app asks for the server address on its first sign-in.
 *
 * The iOS shell (ios/, docs/ios.md) wraps the same assets. Of the Android
 * project's own plugins it has Swift ports of SecureStore and DeviceLock only;
 * payments, FileShare, backups and self-update stay off there. Its pages are served from Capacitor's
 * default capacitor://localhost: like androidScheme below, that origin owns
 * the device's data, so never set ios.scheme.
 */
const config: CapacitorConfig = {
  appId: 'com.phuongninjin.zollify',
  appName: 'Zollify',
  webDir: 'apps/web/dist',
  android: {
    buildOptions: { releaseType: 'APK' },
  },
  server: {
    // Never change this. It is not a network connection - the WebView's
    // pages are served from inside the APK - but it IS the origin that owns
    // every device's IndexedDB and localStorage: the catalogue, the outbox of
    // unsynced sales, the session. A different scheme is a different origin,
    // so every installed till would start empty and its unsynced sales would
    // be stranded where the app can no longer read them. Traffic to the
    // server is https regardless (res/xml/network_security_config.xml).
    androidScheme: 'http',
  },
  plugins: {
    // The app UI is always dark - light system-bar icons regardless of device theme.
    SystemBars: { style: 'DARK' },
    // Manual mode: this app drives its own check/download/apply against its
    // own server (see packages/platform/src/shell-updates.ts) rather than
    // Capgo's hosted channel API - autoUpdate: true would try to talk to
    // Capgo Cloud, which this deploy doesn't use. statsUrl '' stops the
    // plugin reporting this device's id and version to Capgo Cloud as well:
    // it did so regardless, and on a weak signal every failed report landed
    // in the device log ("Failed to send stats batch").
    //
    // resetWhenUpdate: when a new APK starts for the first time, the plugin
    // goes back to the content built into it and deletes every downloaded
    // bundle, including one queued with next(). That is the default in the
    // installed version (8.51), set here so a change of default cannot make a
    // new APK start on older downloaded content. The check is on versionCode.
    // Read by the native side: it takes effect from the APK built with it.
    CapacitorUpdater: { autoUpdate: false, statsUrl: '', resetWhenUpdate: true },
  },
};

// Dev-only live reload: CAP_SERVER_URL=http://<pc-lan-ip>:5180 npx cap sync android
if (process.env.CAP_SERVER_URL) {
  config.server = { ...config.server, url: process.env.CAP_SERVER_URL, cleartext: true };
}

export default config;
