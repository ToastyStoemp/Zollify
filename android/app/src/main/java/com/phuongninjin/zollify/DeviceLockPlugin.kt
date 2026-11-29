package com.phuongninjin.zollify

import android.app.Activity
import android.app.KeyguardManager
import android.content.Context
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * The phone's own screen lock, for the app lock of a shop that runs on this
 * phone only (apps/web/src/lib/app-lock.ts): Android asks for the PIN,
 * pattern, password or fingerprint the phone is locked with, and this only
 * hears whether the person passed. The app never sees the credential.
 *
 * KeyguardManager's confirm-credential screen works on every Android this
 * app supports (API 24+) without an extra library; it is deprecated from
 * API 29 in favour of BiometricPrompt, but still offered and still the one
 * screen that also takes a pattern or PIN on every version.
 */
@CapacitorPlugin(name = "DeviceLock")
class DeviceLockPlugin : Plugin() {
    private val keyguard: KeyguardManager?
        get() = context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager

    @PluginMethod
    fun isAvailable(call: PluginCall) {
        call.resolve(JSObject().apply { put("available", keyguard?.isDeviceSecure == true) })
    }

    @PluginMethod
    fun authenticate(call: PluginCall) {
        val km = keyguard
        if (km == null || !km.isDeviceSecure) {
            call.resolve(JSObject().apply { put("ok", false) })
            return
        }
        val title = call.getString("title") ?: "Zollify"
        val description = call.getString("description") ?: ""
        @Suppress("DEPRECATION")
        val intent = km.createConfirmDeviceCredentialIntent(title, description)
        if (intent == null) {
            call.resolve(JSObject().apply { put("ok", false) })
            return
        }
        startActivityForResult(call, intent, "authenticateResult")
    }

    @ActivityCallback
    private fun authenticateResult(call: PluginCall?, result: ActivityResult) {
        val c = call ?: return
        c.resolve(JSObject().apply { put("ok", result.resultCode == Activity.RESULT_OK) })
    }
}
