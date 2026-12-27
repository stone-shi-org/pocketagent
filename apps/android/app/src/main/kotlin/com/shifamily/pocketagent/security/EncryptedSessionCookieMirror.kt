package com.shifamily.pocketagent.security

import android.content.Context
import android.webkit.CookieManager
import com.google.crypto.tink.Aead
import com.google.crypto.tink.KeyTemplates
import com.google.crypto.tink.RegistryConfiguration
import com.google.crypto.tink.aead.AeadConfig
import com.google.crypto.tink.integration.android.AndroidKeysetManager
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.PushCookieFilter
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.Locale
import java.util.UUID

@Serializable
private data class MirroredCookiesEnvelope(
    val version: Int = 1,
    val cookiesByOrigin: Map<String, String> = emptyMap(),
)

/**
 * Android Keystore + Google Tink AEAD (`AES256_GCM`) encrypted mirror of PocketAgent
 * session cookies (`pocketagent_sid` / `pocketagent_hub_sid`) keyed by normalized origin.
 *
 * Enables zero-load cold-start Quick Capture and headless App Actions via OkHttp without
 * initializing Chromium `WebView` / `CookieManager`.
 *
 * Security invariants:
 * - Stores ONLY filtered PocketAgent session cookies via [PushCookieFilter].
 * - Master key lives in Android Keystore; wrapped keyset prefs & ciphertext file in
 *   `noBackupFilesDir` are excluded from cloud backup and device transfer.
 * - Immediately cleared for an origin on logout, server origin edit, or server deletion.
 * - Never logs cookie values, plaintexts, or ciphertexts.
 */
class EncryptedSessionCookieMirror(
    context: Context,
) {
    private val appContext = context.applicationContext
    private val lock = Any()
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }
    private val storageFile: File by lazy {
        File(appContext.noBackupFilesDir, STORAGE_FILE_NAME)
    }
    private val aead: Aead by lazy {
        AeadConfig.register()
        val keysetHandle = AndroidKeysetManager.Builder()
            .withSharedPref(appContext, KEYSET_NAME, KEYSET_PREF_FILE)
            .withKeyTemplate(KeyTemplates.get("AES256_GCM"))
            .withMasterKeyUri(MASTER_KEY_URI)
            .build()
            .keysetHandle
        keysetHandle.getPrimitive(RegistryConfiguration.get(), Aead::class.java)
    }

    private var cachedMap: Map<String, String>? = null

    /**
     * Returns the Keystore-mirrored session cookie header for [origin] without touching
     * Chromium `CookieManager` (zero WebView boot).
     */
    fun mirroredCookieHeaderFor(origin: Origin): String? = synchronized(lock) {
        val key = origin.serialized.lowercase(Locale.US)
        val raw = loadMapLocked()[key] ?: return@synchronized null
        PushCookieFilter.extractSessionCookieHeader(raw)
    }

    /**
     * Resolves a session cookie header preferring the zero-load Keystore mirror first,
     * falling back to Chromium `CookieManager` only when [allowCookieManagerFallback] is true.
     */
    fun resolveCookieHeaderFor(
        origin: Origin,
        allowCookieManagerFallback: Boolean = true,
    ): String? {
        mirroredCookieHeaderFor(origin)?.let { return it }
        if (!allowCookieManagerFallback) return null
        val fromWebView = try {
            CookieManager.getInstance().getCookie(origin.serialized)
        } catch (_: Exception) {
            null
        }
        val filtered = PushCookieFilter.extractSessionCookieHeader(fromWebView)
        if (filtered != null) {
            putCookieHeader(origin, filtered)
        }
        return filtered
    }

    /** Mirrors the current Chromium session cookie for [origin] into encrypted Keystore storage. */
    fun syncFromCookieManager(origin: Origin) {
        val raw = try {
            CookieManager.getInstance().getCookie(origin.serialized)
        } catch (_: Exception) {
            null
        }
        val filtered = PushCookieFilter.extractSessionCookieHeader(raw)
        if (filtered != null) {
            putCookieHeader(origin, filtered)
        }
    }

    fun putCookieHeader(origin: Origin, rawCookieHeader: String?) {
        val filtered = PushCookieFilter.extractSessionCookieHeader(rawCookieHeader)
        synchronized(lock) {
            val key = origin.serialized.lowercase(Locale.US)
            val current = loadMapLocked()
            if (filtered == null) {
                if (key !in current) return@synchronized
                saveMapLocked(current - key)
            } else {
                if (current[key] == filtered) return@synchronized
                saveMapLocked(current + (key to filtered))
            }
        }
    }

    fun clearOrigin(origin: Origin) = synchronized(lock) {
        val key = origin.serialized.lowercase(Locale.US)
        val current = loadMapLocked()
        if (key !in current) return@synchronized
        val next = current - key
        if (next.isEmpty()) {
            clearAllLocked()
        } else {
            saveMapLocked(next)
        }
    }

    fun clearAll() = synchronized(lock) {
        clearAllLocked()
    }

    private fun clearAllLocked() {
        cachedMap = emptyMap()
        try {
            storageFile.delete()
        } catch (_: Exception) {
        }
    }

    private fun loadMapLocked(): Map<String, String> {
        cachedMap?.let { return it }
        val file = storageFile
        if (!file.exists()) {
            cachedMap = emptyMap()
            return emptyMap()
        }
        val map = try {
            val ciphertext = file.readBytes()
            if (ciphertext.isEmpty()) {
                emptyMap()
            } else {
                val plain = aead.decrypt(ciphertext, ASSOCIATED_DATA).toString(Charsets.UTF_8)
                json.decodeFromString<MirroredCookiesEnvelope>(plain).cookiesByOrigin
            }
        } catch (_: Exception) {
            // Fail closed if Keystore state changed or ciphertext was corrupted.
            emptyMap()
        }
        cachedMap = map
        return map
    }

    private fun saveMapLocked(map: Map<String, String>) {
        try {
            val payload = json.encodeToString(MirroredCookiesEnvelope(cookiesByOrigin = map))
                .toByteArray(Charsets.UTF_8)
            val ciphertext = aead.encrypt(payload, ASSOCIATED_DATA)
            val parent = storageFile.parentFile
            if (parent != null && !parent.exists()) {
                parent.mkdirs()
            }
            val tmpFile = File(parent, ".$STORAGE_FILE_NAME.${UUID.randomUUID().toString().take(8)}.tmp")
            try {
                FileOutputStream(tmpFile).use { fos ->
                    fos.write(ciphertext)
                    fos.fd.sync()
                }
                try {
                    Files.move(
                        tmpFile.toPath(),
                        storageFile.toPath(),
                        StandardCopyOption.ATOMIC_MOVE,
                        StandardCopyOption.REPLACE_EXISTING,
                    )
                } catch (_: Exception) {
                    Files.move(
                        tmpFile.toPath(),
                        storageFile.toPath(),
                        StandardCopyOption.REPLACE_EXISTING,
                    )
                }
                cachedMap = map
            } catch (_: Exception) {
                tmpFile.delete()
            }
        } catch (_: Exception) {
        }
    }

    companion object {
        private const val KEYSET_NAME = "pocketagent_cookie_mirror_keyset"
        const val KEYSET_PREF_FILE = "pocketagent_cookie_tink_keyset_prefs"
        private const val MASTER_KEY_URI = "android-keystore://pocketagent_cookie_mirror_master_key"
        private const val STORAGE_FILE_NAME = "session_cookies.enc"
        private val ASSOCIATED_DATA = "com.shifamily.pocketagent.session_cookies.v1".toByteArray(Charsets.UTF_8)
    }
}
