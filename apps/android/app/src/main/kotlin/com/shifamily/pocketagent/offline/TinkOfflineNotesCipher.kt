package com.shifamily.pocketagent.offline

import android.content.Context
import com.google.crypto.tink.Aead
import com.google.crypto.tink.KeyTemplates
import com.google.crypto.tink.RegistryConfiguration
import com.google.crypto.tink.aead.AeadConfig
import com.google.crypto.tink.integration.android.AndroidKeysetManager
import com.shifamily.pocketagent.core.OfflineNotesCipher

/**
 * Android Keystore + Google Tink AEAD (`AES256_GCM`) cipher protecting opt-in offline
 * Markdown notes, indexes, and queued Knowledge Studio study updates at rest (`PA-379`).
 *
 * - Master key lives strictly inside Android Keystore (`android-keystore://...`).
 * - Wrapped Tink keyset lives in `pocketagent_offline_notes_tink_keyset_prefs`
 *   (excluded from Android Auto Backup & device transfer in `backup_rules.xml` and
 *   `data_extraction_rules.xml`).
 */
class TinkOfflineNotesCipher(
    context: Context,
) : OfflineNotesCipher {

    private val appContext = context.applicationContext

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

    override fun encrypt(plaintext: ByteArray, associatedData: ByteArray): ByteArray =
        aead.encrypt(plaintext, associatedData)

    override fun decrypt(ciphertext: ByteArray, associatedData: ByteArray): ByteArray =
        aead.decrypt(ciphertext, associatedData)

    companion object {
        private const val KEYSET_NAME = "pocketagent_offline_notes_keyset"
        const val KEYSET_PREF_FILE = "pocketagent_offline_notes_tink_keyset_prefs"
        private const val MASTER_KEY_URI = "android-keystore://pocketagent_offline_notes_master_key"
    }
}
