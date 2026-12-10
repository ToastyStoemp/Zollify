package com.phuongninjin.zollify

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.security.NetworkSecurityPolicy
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Self-update: reads this install's own version, downloads a newer APK
 * served by the Zollify server (packages/server-core/src/routes/updates.ts) to the app
 * cache with progress events, and separately launches the Android package
 * installer once asked to. Split into download()/install() rather than one
 * call so the download can run in the background (e.g. right after an
 * update-available check) while install stays a deliberate, user-triggered
 * step - Android requires the "install unknown app" consent dialog either
 * way, so this can never be fully silent.
 *
 * An APK is code that runs with every permission this app has, so from 6.0
 * the download is https only, follows no redirects, and must match the
 * SHA-256 the server published - checked again right before install.
 */
@CapacitorPlugin(name = "Updater")
class UpdaterPlugin : Plugin() {
    private val downloading = AtomicBoolean(false)

    /** The SHA-256 the downloaded APK was checked against, so install() can check the file again. */
    @Volatile
    private var verifiedSha256: String? = null

    // A cache subdirectory of its own: file_paths.xml shares only this one and
    // FileShare's, not the whole cache.
    private val updateDir: File
        get() = File(activity.cacheDir, "updates")

    private val apkFile: File
        get() = File(updateDir, "update.apk")

    @PluginMethod
    fun getCurrentVersion(call: PluginCall) {
        val pInfo = activity.packageManager.getPackageInfo(activity.packageName, 0)
        val result = JSObject()
        result.put("versionCode", PackageInfoCompat.getLongVersionCode(pInfo))
        result.put("versionName", pInfo.versionName)
        // Which build this is decides which APK to fetch - and that the carbon
        // build is updated through the terminal's own channel, never from here.
        result.put("flavor", BuildConfig.FLAVOR)
        // Whether this APK was built with a Firebase project (google-services.json, which
        // generates google_app_id): without one, registering for push would crash the app.
        result.put("push", activity.resources.getIdentifier("google_app_id", "string", activity.packageName) != 0)
        // Whether plain http is allowed at all (network_security_config.xml): false in a
        // release build from 6.0, true in debug. The sign-in screen says so up front.
        result.put("cleartext", NetworkSecurityPolicy.getInstance().isCleartextTrafficPermitted())
        // The device's API level: an APK whose minSdk is higher would only fail in the installer,
        // so the web layer takes the content update instead (update-plan.ts).
        result.put("sdkInt", Build.VERSION.SDK_INT)
        call.resolve(result)
    }

    @PluginMethod
    fun download(call: PluginCall) {
        val urlString = call.getString("url") ?: run { call.reject("url required"); return }
        val expected = call.getString("sha256")?.lowercase()
        if (expected == null || !SHA256_HEX.matches(expected)) {
            call.reject("The update has no valid SHA-256 - update the server first")
            return
        }
        if (!urlString.startsWith("https://")) {
            call.reject("Updates are downloaded only over https")
            return
        }
        if (!downloading.compareAndSet(false, true)) {
            call.reject("A download is already in progress")
            return
        }
        Thread {
            // Written to a .part file first so a failed/interrupted download never
            // leaves a half-written file behind that install() could pick up.
            val partFile = File(updateDir, "update.apk.part")
            try {
                verifiedSha256 = null
                if (!updateDir.isDirectory && !updateDir.mkdirs()) throw IOException("Could not create the update folder")
                // Where an app before 6.0 kept it: at the top of the cache.
                File(activity.cacheDir, "update.apk").delete()
                val connection = URL(urlString).openConnection() as HttpURLConnection
                // No redirects: the APK comes from the host the web layer named
                // (this device's own server), not wherever an answer points.
                connection.instanceFollowRedirects = false
                // Without explicit timeouts a stalled connection (bad wifi, server
                // hiccup) hangs the download indefinitely with no feedback - this
                // was the "sometimes it just sits there for minutes" report.
                // readTimeout resets on every byte received, so it only fires on a
                // true stall, not a merely slow-but-flowing transfer.
                connection.connectTimeout = 15_000
                connection.readTimeout = 20_000
                connection.connect()
                if (connection.responseCode !in 200..299) {
                    throw IOException("Server returned HTTP ${connection.responseCode}")
                }
                val totalBytes = connection.contentLength
                val digest = MessageDigest.getInstance("SHA-256")
                var bytesWritten = 0L
                var lastEmit = 0L
                connection.inputStream.use { input ->
                    FileOutputStream(partFile).use { output ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            val read = input.read(buffer)
                            if (read == -1) break
                            output.write(buffer, 0, read)
                            digest.update(buffer, 0, read)
                            bytesWritten += read
                            if (bytesWritten - lastEmit >= 65_536) {
                                lastEmit = bytesWritten
                                emitProgress(bytesWritten, totalBytes.toLong())
                            }
                        }
                    }
                }
                if (hex(digest.digest()) != expected) {
                    throw IOException("The download does not match its published SHA-256 - discarded")
                }
                if (apkFile.exists() && !apkFile.delete()) throw IOException("Could not replace the previous download")
                if (!partFile.renameTo(apkFile)) throw IOException("Could not move the download into place")
                verifiedSha256 = expected
                emitProgress(bytesWritten, if (totalBytes > 0) totalBytes.toLong() else bytesWritten)
                call.resolve()
            } catch (e: Exception) {
                partFile.delete()
                call.reject(e.message ?: "Download failed")
            } finally {
                downloading.set(false)
            }
        }.start()
    }

    private fun emitProgress(bytesWritten: Long, totalBytes: Long) {
        val progress = JSObject()
        progress.put("bytesWritten", bytesWritten)
        progress.put("totalBytes", totalBytes)
        notifyListeners("updateDownloadProgress", progress)
    }

    @PluginMethod
    fun install(call: PluginCall) {
        val file = apkFile
        if (!file.exists()) {
            call.reject("No downloaded update found")
            return
        }
        // Checked once more: the file must still be the one that matched at download.
        val expected = call.getString("sha256")?.lowercase() ?: verifiedSha256
        if (expected == null || !SHA256_HEX.matches(expected)) {
            call.reject("No checksum for this download - download the update again")
            return
        }
        try {
            if (sha256Of(file) != expected) {
                file.delete()
                verifiedSha256 = null
                call.reject("The downloaded update changed since it was checked - discarded, download it again")
                return
            }
        } catch (e: IOException) {
            call.reject("Could not check the download: ${e.message}")
            return
        }
        val uri: Uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        activity.startActivity(intent)
        call.resolve()
    }

    private fun sha256Of(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        FileInputStream(file).use { input ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                val read = input.read(buffer)
                if (read == -1) break
                digest.update(buffer, 0, read)
            }
        }
        return hex(digest.digest())
    }

    private fun hex(bytes: ByteArray): String =
        bytes.joinToString("") { (it.toInt() and 0xff).toString(16).padStart(2, '0') }

    companion object {
        private val SHA256_HEX = Regex("^[0-9a-f]{64}$")
    }
}
