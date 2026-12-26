package com.shifamily.pocketagent.security

import android.content.Context
import com.google.crypto.tink.Aead
import com.google.crypto.tink.KeyTemplates
import com.google.crypto.tink.RegistryConfiguration
import com.google.crypto.tink.aead.AeadConfig
import com.google.crypto.tink.integration.android.AndroidKeysetManager
import com.shifamily.pocketagent.core.NativePushStatePersistence
import java.io.File
import java.io.FileOutputStream

/**
 * Android Keystore + Google Tink AEAD encrypted [NativePushStatePersistence].
 *
 * - Master key lives strictly inside Android Keystore (`android-keystore://...`).
 * - Wrapped Tink keyset lives in `pocketagent_push_tink_keyset_prefs` (excluded from Auto Backup).
 * - Encrypted ciphertext is written atomically into `context.noBackupFilesDir/native_push_state.enc`
 *   (excluded via `backup_rules.xml` and `data_extraction_rules.xml`).
 * - Never logs keys, device tokens, server IDs, or plaintexts.
 */
class EncryptedPushStatePersistence(
    context: Context,
) : NativePushStatePersistence {

    private val appContext = context.applicationContext
    private val lock = Any()
    private val storageFile: File by lazy {
        File(appContext.noBackupFilesDir, STORE_FILE_NAME)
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

    override fun load(): ByteArray? = synchronized(lock) {
        val file = storageFile
        if (!file.exists()) return@synchronized null
        return@synchronized try {
            val ciphertext = file.readBytes()
            if (ciphertext.isEmpty()) return@synchronized null
            aead.decrypt(ciphertext, ASSOCIATED_DATA)
        } catch (_: Exception) {
            null
        }
    }

    override fun save(data: ByteArray) = synchronized(lock) {
        val ciphertext = aead.encrypt(data, ASSOCIATED_DATA)
        val parent = storageFile.parentFile
        if (parent != null && !parent.exists()) {
            parent.mkdirs()
        }
        val tmpFile = File(storageFile.parentFile, "$STORE_FILE_NAME.tmp")
        FileOutputStream(tmpFile).use { fos ->
            fos.write(ciphertext)
            fos.fd.sync()
        }
        if (!tmpFile.renameTo(storageFile)) {
            storageFile.writeBytes(ciphertext)
            tmpFile.delete()
        }
    }

    companion object {
        private const val KEYSET_NAME = "pocketagent_push_state_keyset"
        const val KEYSET_PREF_FILE = "pocketagent_push_tink_keyset_prefs"
        private const val MASTER_KEY_URI = "android-keystore://pocketagent_push_state_master_key"
        private const val STORE_FILE_NAME = "native_push_state.enc"
        private val ASSOCIATED_DATA = "com.shifamily.pocketagent.push_state.v1".toByteArray(Charsets.UTF_8)
    }
}
