package com.phuongninjin.zollify;

import android.content.Intent;
import android.os.Bundle;
import android.webkit.WebSettings;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Was left unconditionally on for a debugging pass tracking down why
        // content updates (@capgo/capacitor-updater) weren't applying on a
        // real device (root cause found: the native plugin was never wired
        // into android/capacitor.settings.gradle - fixed separately). Gated
        // back to debug builds only - the carbon flavor goes through myPOS's
        // app validation, which a debuggable release WebView would fail.
        if (BuildConfig.DEBUG) {
            WebView.setWebContentsDebuggingEnabled(true);
        }
        registerPlugin(MyPosPlugin.class);
        registerPlugin(FileSharePlugin.class);
        registerPlugin(ThermalPrinterPlugin.class);
        registerPlugin(UpdaterPlugin.class);
        registerPlugin(WalletPaymentsPlugin.class);
        // Keystore-backed secrets (refresh token, till grants) - see secure-store.ts.
        registerPlugin(SecureStorePlugin.class);
        // The folder automatic backups go to - see auto-backup/ in @zollify/platform.
        registerPlugin(BackupFolderPlugin.class);
        // The phone's own screen lock, for the app lock of a shop on this phone only - see lib/app-lock.ts.
        registerPlugin(DeviceLockPlugin.class);
        // Flavor-specific payment plugins (SumUp + Glass on "full", CarbonPayment on "carbon")
        PaymentSdks.INSTANCE.registerPlugins(this);
        super.onCreate(savedInstanceState);
        lockDownWebView();
    }

    /**
     * The pages come from Capacitor's local server (http://localhost, and
     * content updates through the same server), never from a file:// URL -
     * so a page, or a module running in it, has no business reading the app's
     * private files that way. Android 11+ already defaults to this; 7-10 did
     * not. Debugging stays debug-only (above, and Capacitor's own default),
     * and mixed content stays at Capacitor's default: refused.
     */
    private void lockDownWebView() {
        if (getBridge() == null || getBridge().getWebView() == null) return; // no WebView installed: Capacitor shows its own notice
        WebSettings settings = getBridge().getWebView().getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        // Flavor-provided payment SDKs may launch their own activities against this one.
        if (PaymentSdks.INSTANCE.handleActivityResult(requestCode, resultCode, data)) return;
        super.onActivityResult(requestCode, resultCode, data);
    }
}
