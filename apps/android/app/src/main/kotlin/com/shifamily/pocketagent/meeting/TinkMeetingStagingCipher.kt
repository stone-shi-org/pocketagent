package com.shifamily.pocketagent.meeting

import android.content.Context
import com.google.crypto.tink.Aead
import com.google.crypto.tink.KeyTemplates
import com.google.crypto.tink.RegistryConfiguration
import com.google.crypto.tink.aead.AeadConfig
import com.google.crypto.tink.integration.android.AndroidKeysetManager
import com.shifamily.pocketagent.core.MeetingStagingCipher

/**
 * Android Keystore + Google Tink AEAD (`AES256_GCM`) [MeetingStagingCipher] protecting
 * `manifest.json` and closed meeting audio chunks inside `context.noBackupFilesDir` (`PA-389`).
 *
 * - Master key lives strictly inside Android Keystore.
 * - Wrapped Tink keyset lives in `pocketagent_meeting_recorder_tink_keyset_prefs`
 *   (explicitly excluded from Android Auto Backup & device transfer).
 */
class TinkMeetingStagingCipher(
    context: Context,
) : MeetingStagingCipher {

    private val appContext = context.applicationContext

    private val aead: Aead by lazy {
        AeadConfig.register()
        val handle = AndroidKeysetManager.Builder()
            .withSharedPref(appContext, KEYSET_NAME, KEYSET_PREF_FILE)
            .withKeyTemplate(KeyTemplates.get("AES256_GCM"))
            .withMasterKeyUri(MASTER_KEY_URI)
            .build()
            .keysetHandle
        handle.getPrimitive(RegistryConfiguration.get(), Aead::class.java)
    }

    override val isEncrypted: Boolean = true

    override fun encrypt(plaintext: ByteArray, associatedData: ByteArray): ByteArray =
        aead.encrypt(plaintext, associatedData)

    override fun decrypt(ciphertext: ByteArray, associatedData: ByteArray): ByteArray =
        aead.decrypt(ciphertext, associatedData)

    companion object {
        private const val KEYSET_NAME = "pocketagent_meeting_recorder_keyset"
        const val KEYSET_PREF_FILE = "pocketagent_meeting_recorder_tink_keyset_prefs"
        private const val MASTER_KEY_URI = "android-keystore://pocketagent_meeting_recorder_master_key"
    }
}
