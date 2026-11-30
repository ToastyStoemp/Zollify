package com.phuongninjin.zollify

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.os.StatFs
import android.os.storage.StorageManager
import android.provider.DocumentsContract
import android.util.Base64
import androidx.activity.result.ActivityResult
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.InputStream
import java.io.OutputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/**
 * The folder automatic backups go to (packages/platform/src/auto-backup/).
 *
 * Android's own backup is off for this app (backup_rules.xml), so customer
 * data never lands in a personal Google account. A phone used without a sync
 * server holds the only copy of the booth's data; this plugin lets the web
 * layer write its own backup zip into a folder the person picks with the
 * system folder picker - internal storage, an SD card, a USB stick, or a
 * folder of a cloud app they chose themselves. The app takes a persistable
 * permission on that one folder and nothing else.
 *
 * Only files named like the app's own automatic backups can be created,
 * renamed, read or deleted here (OWN_NAME): whatever else the person keeps
 * in that folder is never touched.
 *
 * All file work runs on one thread of this plugin's own, never on the bridge
 * thread every plugin shares - a card payment must not wait behind a backup.
 * Data crosses the bridge in base64 pieces (the web layer sends about 768 kB
 * at a time), never as one string the size of the backup.
 *
 * Signing out forgets the folder (forgetFolder): the permission is given
 * back and the choice cleared. The files stay - they are the owner's.
 */
@CapacitorPlugin(name = "BackupFolder")
class BackupFolderPlugin : Plugin() {
    private val io: ExecutorService = Executors.newSingleThreadExecutor()
    private val nextHandle = AtomicInteger(1)
    private val writers = ConcurrentHashMap<Int, Writer>()
    private val readers = ConcurrentHashMap<Int, InputStream>()

    private class Writer(val uri: Uri, val out: OutputStream, var bytes: Long = 0)

    private val prefs
        get() = context.getSharedPreferences(PREFS_FILE, Context.MODE_PRIVATE)

    private fun treeUri(): Uri? = prefs.getString(KEY_TREE, null)?.let { Uri.parse(it) }

    /** Runs a call's work on the plugin's own thread; anything thrown is the call's rejection. */
    private fun background(call: PluginCall, work: () -> Unit) {
        io.execute {
            try {
                work()
            } catch (e: SecurityException) {
                call.reject("The backup folder is no longer reachable", "UNREACHABLE")
            } catch (e: Exception) {
                call.reject(e.message ?: e.javaClass.simpleName, "IO")
            }
        }
    }

    // ── The folder ───────────────────────────────────────────────────────────

    @PluginMethod
    fun pickFolder(call: PluginCall) {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
            addFlags(
                Intent.FLAG_GRANT_READ_URI_PERMISSION or
                    Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
                    Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or
                    Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
            )
        }
        startActivityForResult(call, intent, "pickFolderResult")
    }

    @ActivityCallback
    private fun pickFolderResult(call: PluginCall?, result: ActivityResult) {
        val c = call ?: return
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null) {
            c.resolve(JSObject().apply { put("picked", false) })
            return
        }
        background(c) {
            val flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
            context.contentResolver.takePersistableUriPermission(uri, flags)
            val old = treeUri()
            if (old != null && old != uri) releaseQuietly(old)
            if (!prefs.edit().putString(KEY_TREE, uri.toString()).commit()) throw IllegalStateException("Could not remember the folder")
            c.resolve(JSObject().apply {
                put("picked", true)
                put("name", folderName(uri) ?: "")
            })
        }
    }

    /** Whether the folder is still there and writable, its name, free space where Android says. */
    @PluginMethod
    fun folderStatus(call: PluginCall) {
        background(call) {
            val result = JSObject()
            result.put("powerSave", powerSave())
            val tree = treeUri()
            if (tree == null) {
                result.put("configured", false)
                call.resolve(result)
                return@background
            }
            result.put("configured", true)
            val permitted = context.contentResolver.persistedUriPermissions.any { it.uri == tree && it.isWritePermission && it.isReadPermission }
            var reachable = false
            var canCreate = false
            var name: String? = null
            if (permitted) {
                try {
                    context.contentResolver.query(folderDocUri(tree), arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_FLAGS), null, null, null)?.use { c ->
                        if (c.moveToFirst()) {
                            reachable = true
                            name = c.getString(0)
                            canCreate = (c.getInt(1) and DocumentsContract.Document.FLAG_DIR_SUPPORTS_CREATE) != 0
                        }
                    }
                } catch (e: Exception) {
                    reachable = false // an SD card taken out, a cloud folder deleted
                }
            }
            result.put("reachable", reachable)
            result.put("writable", reachable && canCreate)
            result.put("name", name ?: "")
            freeBytes(tree)?.let { result.put("freeBytes", it) }
            call.resolve(result)
        }
    }

    /** Signing out: give the permission back and forget the choice. Files in the folder stay. */
    @PluginMethod
    fun forgetFolder(call: PluginCall) {
        background(call) {
            closeAll()
            treeUri()?.let { releaseQuietly(it) }
            prefs.edit().clear().commit()
            call.resolve()
        }
    }

    // ── Files ────────────────────────────────────────────────────────────────

    /** The app's own backup files in the folder: name, size, last modified. Other files are not listed. */
    @PluginMethod
    fun listFiles(call: PluginCall) {
        background(call) {
            val tree = requireTree()
            val files = JSArray()
            for (f in children(tree)) {
                if (!OWN_NAME.matches(f.name)) continue
                files.put(JSObject().apply {
                    put("name", f.name)
                    put("size", f.size)
                    put("modified", f.modified)
                })
            }
            call.resolve(JSObject().apply { put("files", files) })
        }
    }

    @PluginMethod
    fun beginWrite(call: PluginCall) {
        val name = ownName(call) ?: return
        background(call) {
            val tree = requireTree()
            if (find(tree, name) != null) throw IllegalStateException("A file of that name is already there")
            val uri = DocumentsContract.createDocument(context.contentResolver, folderDocUri(tree), MIME, name)
                ?: throw IllegalStateException("The folder refused a new file")
            // Some providers change a name they already have; the web layer must know the real one.
            val actual = displayName(uri)
            if (actual != null && actual != name) {
                DocumentsContract.deleteDocument(context.contentResolver, uri)
                throw IllegalStateException("The folder renamed the new file")
            }
            val out = context.contentResolver.openOutputStream(uri, "w") ?: throw IllegalStateException("Could not open the new file")
            val handle = nextHandle.getAndIncrement()
            writers[handle] = Writer(uri, out)
            call.resolve(JSObject().apply { put("handle", handle) })
        }
    }

    @PluginMethod
    fun writeChunk(call: PluginCall) {
        val handle = call.getInt("handle") ?: run { call.reject("handle required"); return }
        val data = call.getString("data") ?: run { call.reject("data required"); return }
        background(call) {
            val w = writers[handle] ?: throw IllegalStateException("No such write")
            val bytes = Base64.decode(data, Base64.DEFAULT)
            try {
                w.out.write(bytes)
            } catch (e: Exception) {
                abort(handle)
                throw e
            }
            w.bytes += bytes.size
            call.resolve()
        }
    }

    @PluginMethod
    fun endWrite(call: PluginCall) {
        val handle = call.getInt("handle") ?: run { call.reject("handle required"); return }
        background(call) {
            val w = writers.remove(handle) ?: throw IllegalStateException("No such write")
            try {
                w.out.flush()
                w.out.close()
            } catch (e: Exception) {
                deleteQuietly(w.uri)
                throw e
            }
            call.resolve(JSObject().apply { put("size", w.bytes) })
        }
    }

    /** A write that failed or was cancelled: the half file goes. */
    @PluginMethod
    fun abortWrite(call: PluginCall) {
        val handle = call.getInt("handle") ?: run { call.reject("handle required"); return }
        background(call) {
            abort(handle)
            call.resolve()
        }
    }

    /**
     * The finished temporary file takes its final name. A provider that
     * cannot rename gets a copy under the new name, and the temporary file
     * is removed once the copy is complete.
     */
    @PluginMethod
    fun renameFile(call: PluginCall) {
        val from = ownName(call, "from") ?: return
        val to = ownName(call, "to") ?: return
        background(call) {
            val tree = requireTree()
            val source = find(tree, from)?.uri ?: throw IllegalStateException("File not found")
            if (find(tree, to) != null) throw IllegalStateException("A file of that name is already there")
            val renamed = try {
                DocumentsContract.renameDocument(context.contentResolver, source, to)
            } catch (e: UnsupportedOperationException) {
                null
            } catch (e: IllegalStateException) {
                null
            }
            if (renamed == null || displayName(renamed) != to) {
                if (renamed != null) {
                    // Renamed, but not to what was asked: put it back under the temporary name and copy instead.
                    try { DocumentsContract.renameDocument(context.contentResolver, renamed, from) } catch (e: Exception) { /* copied below either way */ }
                }
                copy(tree, find(tree, from)?.uri ?: source, to)
                deleteQuietly(find(tree, from)?.uri ?: source)
            }
            call.resolve()
        }
    }

    @PluginMethod
    fun deleteFile(call: PluginCall) {
        val name = ownName(call) ?: return
        background(call) {
            val tree = requireTree()
            val file = find(tree, name)
            if (file != null) DocumentsContract.deleteDocument(context.contentResolver, file.uri)
            call.resolve(JSObject().apply { put("deleted", file != null) })
        }
    }

    /** Size, the first bytes and the last bytes of a file: enough to tell a whole backup from a cut-off one. */
    @PluginMethod
    fun peekFile(call: PluginCall) {
        val name = ownName(call) ?: return
        val tailLength = (call.getInt("tail") ?: 22).coerceIn(0, 4096)
        background(call) {
            val tree = requireTree()
            val file = find(tree, name) ?: throw IllegalStateException("File not found")
            val size = file.size
            val head = ByteArray(minOf(16L, size).toInt())
            val tail = ByteArray(minOf(tailLength.toLong(), size).toInt())
            context.contentResolver.openInputStream(file.uri)?.use { input ->
                readFully(input, head)
                skipFully(input, size - head.size - tail.size)
                if (tail.isNotEmpty()) {
                    // When the tail overlaps the head (a tiny file), read it again from the start.
                    if (size < head.size + tail.size) {
                        context.contentResolver.openInputStream(file.uri)?.use { again ->
                            skipFully(again, size - tail.size)
                            readFully(again, tail)
                        }
                    } else {
                        readFully(input, tail)
                    }
                }
            } ?: throw IllegalStateException("Could not open the file")
            call.resolve(JSObject().apply {
                put("size", size)
                put("head", Base64.encodeToString(head, Base64.NO_WRAP))
                put("tail", Base64.encodeToString(tail, Base64.NO_WRAP))
            })
        }
    }

    @PluginMethod
    fun beginRead(call: PluginCall) {
        val name = ownName(call) ?: return
        background(call) {
            val tree = requireTree()
            val file = find(tree, name) ?: throw IllegalStateException("File not found")
            val input = context.contentResolver.openInputStream(file.uri) ?: throw IllegalStateException("Could not open the file")
            val handle = nextHandle.getAndIncrement()
            readers[handle] = input
            call.resolve(JSObject().apply {
                put("handle", handle)
                put("size", file.size)
            })
        }
    }

    /** The next piece of a file being read, base64; empty at the end. */
    @PluginMethod
    fun readChunk(call: PluginCall) {
        val handle = call.getInt("handle") ?: run { call.reject("handle required"); return }
        val length = (call.getInt("length") ?: READ_CHUNK).coerceIn(1, MAX_CHUNK)
        background(call) {
            val input = readers[handle] ?: throw IllegalStateException("No such read")
            val buffer = ByteArray(length)
            val n = readUpTo(input, buffer)
            call.resolve(JSObject().apply { put("data", if (n <= 0) "" else Base64.encodeToString(buffer, 0, n, Base64.NO_WRAP)) })
        }
    }

    @PluginMethod
    fun endRead(call: PluginCall) {
        val handle = call.getInt("handle") ?: run { call.reject("handle required"); return }
        background(call) {
            try { readers.remove(handle)?.close() } catch (e: Exception) { /* nothing to keep */ }
            call.resolve()
        }
    }

    // ── Helpers ──────────────────────────────────────────────────────────────

    private class Child(val uri: Uri, val name: String, val size: Long, val modified: Long)

    private fun requireTree(): Uri {
        val tree = treeUri() ?: throw IllegalStateException("No backup folder chosen")
        val permitted = context.contentResolver.persistedUriPermissions.any { it.uri == tree && it.isWritePermission }
        if (!permitted) throw SecurityException("permission gone")
        return tree
    }

    private fun folderDocUri(tree: Uri): Uri =
        DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))

    private fun children(tree: Uri): List<Child> {
        val list = mutableListOf<Child>()
        val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
        val columns = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_SIZE,
            DocumentsContract.Document.COLUMN_LAST_MODIFIED,
            DocumentsContract.Document.COLUMN_MIME_TYPE,
        )
        context.contentResolver.query(childrenUri, columns, null, null, null)?.use { c ->
            while (c.moveToNext()) {
                val id = c.getString(0) ?: continue
                val name = c.getString(1) ?: continue
                if (c.getString(4) == DocumentsContract.Document.MIME_TYPE_DIR) continue
                val size = if (c.isNull(2)) 0L else c.getLong(2)
                val modified = if (c.isNull(3)) 0L else c.getLong(3)
                list.add(Child(DocumentsContract.buildDocumentUriUsingTree(tree, id), name, size, modified))
            }
        }
        return list
    }

    private fun find(tree: Uri, name: String): Child? = children(tree).firstOrNull { it.name == name }

    private fun displayName(uri: Uri): String? = try {
        context.contentResolver.query(uri, arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) c.getString(0) else null
        }
    } catch (e: Exception) {
        null
    }

    private fun folderName(tree: Uri): String? = displayName(folderDocUri(tree))

    private fun copy(tree: Uri, source: Uri, to: String) {
        val target = DocumentsContract.createDocument(context.contentResolver, folderDocUri(tree), MIME, to)
            ?: throw IllegalStateException("The folder refused a new file")
        try {
            val input = context.contentResolver.openInputStream(source) ?: throw IllegalStateException("Could not open the file")
            input.use { i ->
                val out = context.contentResolver.openOutputStream(target, "w") ?: throw IllegalStateException("Could not open the new file")
                out.use { o -> i.copyTo(o, 64 * 1024) }
            }
        } catch (e: Exception) {
            deleteQuietly(target)
            throw e
        }
    }

    private fun abort(handle: Int) {
        val w = writers.remove(handle) ?: return
        try { w.out.close() } catch (e: Exception) { /* deleted next */ }
        deleteQuietly(w.uri)
    }

    private fun closeAll() {
        for (handle in writers.keys.toList()) abort(handle)
        for (handle in readers.keys.toList()) {
            try { readers.remove(handle)?.close() } catch (e: Exception) { /* nothing to keep */ }
        }
    }

    private fun deleteQuietly(uri: Uri) {
        try { DocumentsContract.deleteDocument(context.contentResolver, uri) } catch (e: Exception) { /* a leftover temporary file is cleaned up by name later */ }
    }

    private fun releaseQuietly(uri: Uri) {
        try {
            context.contentResolver.releasePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        } catch (e: Exception) {
            /* already gone */
        }
    }

    /** Free space of the volume the folder is on, for local storage and SD cards; null for anything else. */
    private fun freeBytes(tree: Uri): Long? = try {
        if (tree.authority != EXTERNAL_STORAGE) {
            null
        } else {
            val volume = DocumentsContract.getTreeDocumentId(tree).substringBefore(':')
            val storage = context.getSystemService(StorageManager::class.java)
            var found: Long? = null
            for (dir in context.getExternalFilesDirs(null)) {
                if (dir == null || storage == null) continue
                val v = storage.getStorageVolume(dir) ?: continue
                val id = if (v.isPrimary) "primary" else (v.uuid ?: continue)
                if (id.equals(volume, ignoreCase = true)) {
                    found = StatFs(dir.path).availableBytes
                    break
                }
            }
            found
        }
    } catch (e: Exception) {
        null
    }

    private fun powerSave(): Boolean = try {
        context.getSystemService(PowerManager::class.java)?.isPowerSaveMode == true
    } catch (e: Exception) {
        false
    }

    private fun ownName(call: PluginCall, key: String = "name"): String? {
        val name = call.getString(key)
        if (name == null || !OWN_NAME.matches(name)) {
            call.reject("Not a Zollify backup file name")
            return null
        }
        return name
    }

    private fun readUpTo(input: InputStream, buffer: ByteArray): Int {
        var total = 0
        while (total < buffer.size) {
            val n = input.read(buffer, total, buffer.size - total)
            if (n < 0) break
            total += n
        }
        return total
    }

    private fun readFully(input: InputStream, buffer: ByteArray) {
        if (readUpTo(input, buffer) != buffer.size) throw IllegalStateException("The file is shorter than it says")
    }

    private fun skipFully(input: InputStream, count: Long) {
        var left = count
        while (left > 0) {
            val n = input.skip(left)
            if (n <= 0) {
                if (input.read() < 0) throw IllegalStateException("The file is shorter than it says")
                left--
            } else {
                left -= n
            }
        }
    }

    override fun handleOnDestroy() {
        closeAll()
        io.shutdown()
        super.handleOnDestroy()
    }

    companion object {
        private const val PREFS_FILE = "zollify_backup_folder"
        private const val KEY_TREE = "treeUri"
        private const val MIME = "application/octet-stream"
        private const val EXTERNAL_STORAGE = "com.android.externalstorage.documents"
        private const val READ_CHUNK = 768 * 1024
        private const val MAX_CHUNK = 4 * 1024 * 1024

        /**
         * The app's own automatic backups, and their temporary names while
         * written: zollify-auto-<account>-<YYYY-MM-DD_HH-MM-SS>.zip, ".enc"
         * when encrypted, ".partial" until complete. Mirrored by OWN_NAME in
         * packages/platform/src/auto-backup/retention.ts.
         */
        val OWN_NAME = Regex("^zollify-auto-[a-z0-9-]{1,60}-\\d{4}-\\d{2}-\\d{2}_\\d{2}-\\d{2}-\\d{2}\\.zip(\\.enc)?(\\.partial)?$")
    }
}
