package com.phuongninjin.zollify

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Short secrets for the web layer (packages/platform/src/secure-store.ts):
 * the refresh token, shared-till grants and the offline PIN checks.
 *
 * Each value is sealed with AES-256-GCM under one key that lives in the
 * Android Keystore - generated there, never exportable, so a copy of the
 * app's files (a backup, a rooted read) carries only ciphertext that no other
 * device can open. The entry's name is bound in as associated data, so one
 * sealed value cannot be passed off as another. No user-authentication
 * requirement on the key: a till has to start unattended after a reboot.
 *
 * The ciphertext sits in a private SharedPreferences file, which the backup
 * rules exclude along with everything else (res/xml/backup_rules.xml).
 *
 * Every failure is reported to the caller, which falls back to its old
 * storage - nothing here may sign a seller out. A value that no longer
 * decrypts is skipped and counted, not deleted: a passing Keystore hiccup
 * must not cost the token.
 */
@CapacitorPlugin(name = "SecureStore")
class SecureStorePlugin : Plugin() {
    private val lock = Any()

    private val prefs: SharedPreferences
        get() = context.getSharedPreferences(PREFS_FILE, Context.MODE_PRIVATE)

    @PluginMethod
    fun getAll(call: PluginCall) {
        try {
            val values = JSObject()
            var unreadable = 0
            synchronized(lock) {
                val key = secretKey()
                for ((name, stored) in prefs.all) {
                    val sealed = stored as? String ?: continue
                    val plain = try {
                        unseal(key, name, sealed)
                    } catch (e: Exception) {
                        null
                    }
                    if (plain == null) unreadable++ else values.put(name, plain)
                }
            }
            val result = JSObject()
            result.put("values", values)
            result.put("unreadable", unreadable)
            call.resolve(result)
        } catch (e: Exception) {
            call.reject("Secure store unavailable: ${e.message}")
        }
    }

    @PluginMethod
    fun get(call: PluginCall) {
        val name = call.getString("key") ?: run { call.reject("key required"); return }
        try {
            val value = synchronized(lock) {
                prefs.getString(name, null)?.let { unseal(secretKey(), name, it) }
            }
            // A missing value is left out; the caller reads that as null.
            val result = JSObject()
            if (value != null) result.put("value", value)
            call.resolve(result)
        } catch (e: Exception) {
            call.reject("Could not read: ${e.message}")
        }
    }

    @PluginMethod
    fun set(call: PluginCall) {
        val name = call.getString("key") ?: run { call.reject("key required"); return }
        val value = call.getString("value") ?: run { call.reject("value required"); return }
        try {
            synchronized(lock) {
                val sealed = seal(secretKey(), name, value)
                // commit(), not apply(): the caller deletes its old copy once this answers.
                if (!prefs.edit().putString(name, sealed).commit()) throw IllegalStateException("write failed")
            }
            call.resolve()
        } catch (e: Exception) {
            call.reject("Could not save: ${e.message}")
        }
    }

    @PluginMethod
    fun remove(call: PluginCall) {
        val name = call.getString("key") ?: run { call.reject("key required"); return }
        try {
            synchronized(lock) {
                if (!prefs.edit().remove(name).commit()) throw IllegalStateException("write failed")
            }
            call.resolve()
        } catch (e: Exception) {
            call.reject("Could not remove: ${e.message}")
        }
    }

    @PluginMethod
    fun clear(call: PluginCall) {
        try {
            synchronized(lock) {
                if (!prefs.edit().clear().commit()) throw IllegalStateException("write failed")
            }
            call.resolve()
        } catch (e: Exception) {
            call.reject("Could not clear: ${e.message}")
        }
    }

    /** The one Keystore key, made on first use. */
    private fun secretKey(): SecretKey {
        val keyStore = KeyStore.getInstance(KEYSTORE)
        keyStore.load(null)
        val existing = keyStore.getKey(KEY_ALIAS, null) as? SecretKey
        if (existing != null) return existing
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        return generator.generateKey()
    }

    /** [iv length][iv][ciphertext + tag], base64. The Keystore picks the IV - it insists on that. */
    private fun seal(key: SecretKey, name: String, value: String): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key)
        cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
        val sealed = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        val iv = cipher.iv
        return Base64.encodeToString(byteArrayOf(iv.size.toByte()) + iv + sealed, Base64.NO_WRAP)
    }

    private fun unseal(key: SecretKey, name: String, stored: String): String {
        val bytes = Base64.decode(stored, Base64.NO_WRAP)
        require(bytes.isNotEmpty()) { "empty" }
        val ivLength = bytes[0].toInt()
        require(ivLength in 12..16 && bytes.size > 1 + ivLength + TAG_BYTES) { "malformed" }
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BYTES * 8, bytes, 1, ivLength))
        cipher.updateAAD(name.toByteArray(Charsets.UTF_8))
        val plain = cipher.doFinal(bytes, 1 + ivLength, bytes.size - 1 - ivLength)
        return String(plain, Charsets.UTF_8)
    }

    companion object {
        private const val KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "zollify.secure-store.v1"
        private const val PREFS_FILE = "zollify_secure_store"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val TAG_BYTES = 16
    }
}
