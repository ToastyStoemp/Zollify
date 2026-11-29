package com.phuongninjin.zollify

import android.app.Activity
import android.content.Intent
import android.os.Environment
import android.util.Base64
import androidx.activity.result.ActivityResult
import androidx.core.content.FileProvider
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File

@CapacitorPlugin(name = "FileShare")
class FileSharePlugin : Plugin() {

    private var pendingBytes: ByteArray? = null

    // Files handed to other apps live in one cache folder of their own - the
    // only part of the cache file_paths.xml lets the FileProvider share.
    private val shareDir: File
        get() = File(activity.cacheDir, "shared")

    /**
     * Where a file to share is written: always inside shareDir, whatever the
     * name says. The name comes from the web layer - which any module can
     * call - so "../../shared_prefs/x" must not write anywhere else. Null
     * when no safe file can be made of it.
     */
    private fun sharedFile(filename: String): File? {
        val dir = shareDir
        if (!dir.isDirectory && !dir.mkdirs()) return null
        dropStaleShares(dir)
        val file = File(dir, safeFileName(filename))
        val inside = file.canonicalPath.startsWith(dir.canonicalPath + File.separator)
        return if (inside) file else null
    }

    /** Receipts and exports hold customer data: once the other app has had a day to read them, they go. */
    private fun dropStaleShares(dir: File) {
        val cutoff = System.currentTimeMillis() - STALE_MS
        dir.listFiles()?.forEach { if (it.isFile && it.lastModified() < cutoff) it.delete() }
    }

    /** Signing out: every file this app ever handed to another app, here and where versions before 6.0 put them. */
    @PluginMethod
    fun clearShared(call: PluginCall) {
        try {
            shareDir.deleteRecursively()
            activity.cacheDir.listFiles()?.forEach { if (it.isFile) it.delete() }
            // Product photos the camera app wrote for the WebView's file input (see file_paths.xml).
            activity.getExternalFilesDir(Environment.DIRECTORY_PICTURES)?.listFiles()?.forEach {
                if (it.isFile && it.name.startsWith("JPEG_")) it.delete()
            }
            call.resolve()
        } catch (e: Exception) {
            call.reject("Clear failed: ${e.message}")
        }
    }

    // content is UTF-8 text by default; pass encoding = "base64" for binary files (PDF, images)
    private fun decodeContent(call: PluginCall): ByteArray? {
        val content = call.getString("content") ?: return null
        return if (call.getString("encoding") == "base64") {
            Base64.decode(content, Base64.DEFAULT)
        } else {
            content.toByteArray()
        }
    }

    @PluginMethod
    fun shareFile(call: PluginCall) {
        val filename = call.getString("filename") ?: run { call.reject("filename required"); return }
        val bytes    = decodeContent(call)        ?: run { call.reject("content required");  return }
        val mimeType = call.getString("mimeType") ?: "application/json"

        try {
            val file = sharedFile(filename) ?: run { call.reject("Unusable file name"); return }
            file.writeBytes(bytes)
            val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
            val intent = Intent(Intent.ACTION_SEND).apply {
                type = mimeType
                putExtra(Intent.EXTRA_STREAM, uri)
                putExtra(Intent.EXTRA_SUBJECT, filename)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            activity.startActivity(Intent.createChooser(intent, filename))
            call.resolve(JSObject().apply { put("shared", true) })
        } catch (e: Exception) {
            call.reject("Share failed: ${e.message}")
        }
    }

    // Open a document in the device's own viewer (browser for HTML, PDF app for
    // PDF, …) via an ACTION_VIEW intent, instead of the share sheet. Falls back
    // to sharing if no installed app can view the given mime type.
    @PluginMethod
    fun openFile(call: PluginCall) {
        val filename = call.getString("filename") ?: run { call.reject("filename required"); return }
        val bytes    = decodeContent(call)        ?: run { call.reject("content required");  return }
        val mimeType = call.getString("mimeType") ?: "*/*"

        try {
            val file = sharedFile(filename) ?: run { call.reject("Unusable file name"); return }
            file.writeBytes(bytes)
            val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
            val view = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, mimeType)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            try {
                activity.startActivity(view)
                call.resolve(JSObject().apply { put("opened", true) })
            } catch (e: android.content.ActivityNotFoundException) {
                // Nothing can view this type - fall back to the share sheet.
                val share = Intent(Intent.ACTION_SEND).apply {
                    type = mimeType
                    putExtra(Intent.EXTRA_STREAM, uri)
                    putExtra(Intent.EXTRA_SUBJECT, filename)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                activity.startActivity(Intent.createChooser(share, filename))
                call.resolve(JSObject().apply { put("opened", false); put("shared", true) })
            }
        } catch (e: Exception) {
            call.reject("Open failed: ${e.message}")
        }
    }

    @PluginMethod
    fun saveToDevice(call: PluginCall) {
        val filename = call.getString("filename") ?: run { call.reject("filename required"); return }
        val bytes    = decodeContent(call)        ?: run { call.reject("content required");  return }
        val mimeType = call.getString("mimeType") ?: "application/json"

        pendingBytes = bytes

        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = mimeType
            putExtra(Intent.EXTRA_TITLE, safeFileName(filename))
        }
        startActivityForResult(call, intent, "saveDocumentResult")
    }

    // ── Streamed save (large files, e.g. ZIP backups) ─────────────────────────
    // saveToDevice ships the whole payload across the JS bridge in one message,
    // which OOMs old WebViews on multi-MB backups. This variant opens the SAF
    // document once and appends base64 chunks, so peak memory stays at one chunk.

    private var streamOut: java.io.OutputStream? = null

    @PluginMethod
    fun beginSave(call: PluginCall) {
        val filename = call.getString("filename") ?: run { call.reject("filename required"); return }
        val mimeType = call.getString("mimeType") ?: "application/octet-stream"
        if (streamOut != null) { try { streamOut?.close() } catch (_: Exception) {}; streamOut = null }

        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = mimeType
            putExtra(Intent.EXTRA_TITLE, safeFileName(filename))
        }
        startActivityForResult(call, intent, "beginSaveResult")
    }

    @ActivityCallback
    private fun beginSaveResult(call: PluginCall?, result: ActivityResult) {
        val c = call ?: return
        if (result.resultCode != Activity.RESULT_OK) {
            c.resolve(JSObject().apply { put("opened", false); put("cancelled", true) })
            return
        }
        val uri = result.data?.data ?: run { c.reject("No URI returned"); return }
        try {
            streamOut = activity.contentResolver.openOutputStream(uri)
            c.resolve(JSObject().apply { put("opened", true) })
        } catch (e: Exception) {
            c.reject("Open failed: ${e.message}")
        }
    }

    @PluginMethod
    fun writeChunk(call: PluginCall) {
        val out  = streamOut ?: run { call.reject("No save in progress"); return }
        val data = call.getString("data") ?: run { call.reject("data required"); return }
        try {
            out.write(Base64.decode(data, Base64.DEFAULT))
            call.resolve()
        } catch (e: Exception) {
            try { out.close() } catch (_: Exception) {}
            streamOut = null
            call.reject("Write failed: ${e.message}")
        }
    }

    @PluginMethod
    fun endSave(call: PluginCall) {
        val out = streamOut
        streamOut = null
        if (out == null) { call.reject("No save in progress"); return }
        try {
            out.flush(); out.close()
            call.resolve(JSObject().apply { put("saved", true) })
        } catch (e: Exception) {
            call.reject("Close failed: ${e.message}")
        }
    }

    @PluginMethod
    fun abortSave(call: PluginCall) {
        try { streamOut?.close() } catch (_: Exception) {}
        streamOut = null
        call.resolve()
    }

    @ActivityCallback
    private fun saveDocumentResult(call: PluginCall?, result: ActivityResult) {
        val c = call ?: return
        val bytes = pendingBytes
        pendingBytes = null

        if (result.resultCode == Activity.RESULT_OK) {
            val uri = result.data?.data ?: run { c.reject("No URI returned"); return }
            try {
                activity.contentResolver.openOutputStream(uri)?.use {
                    it.write(bytes ?: byteArrayOf())
                }
                c.resolve(JSObject().apply { put("saved", true) })
            } catch (e: Exception) {
                c.reject("Write failed: ${e.message}")
            }
        } else {
            c.resolve(JSObject().apply { put("saved", false); put("cancelled", true) })
        }
    }

    companion object {
        private const val STALE_MS = 24L * 60 * 60 * 1000
        private const val MAX_NAME = 100
        private val UNSAFE = Regex("[^\\p{L}\\p{N}._() -]")

        /**
         * A plain file name: no folders (only what follows the last / or \),
         * letters, digits, space, . _ - ( ) and nothing else, no leading dot
         * (so no ".." and no hidden file), at most 100 characters with the
         * extension kept. Mirrored by safeFileName() in native.ts.
         */
        fun safeFileName(name: String): String {
            val base = name.substringAfterLast('/').substringAfterLast('\\')
            var clean = UNSAFE.replace(base, "_").trimStart('.', ' ').trimEnd(' ', '.')
            while (clean.contains("..")) clean = clean.replace("..", ".")
            if (clean.isEmpty()) clean = "file"
            if (clean.length > MAX_NAME) {
                val dot = clean.lastIndexOf('.')
                val ext = if (dot > 0 && clean.length - dot <= 10) clean.substring(dot) else ""
                clean = clean.substring(0, MAX_NAME - ext.length) + ext
            }
            return clean
        }
    }
}
