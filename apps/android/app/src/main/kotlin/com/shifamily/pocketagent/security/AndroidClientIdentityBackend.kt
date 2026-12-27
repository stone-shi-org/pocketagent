package com.shifamily.pocketagent.security

import android.content.Context
import android.security.keystore.KeyProperties
import android.security.keystore.KeyProtection
import com.google.crypto.tink.Aead
import com.google.crypto.tink.KeyTemplates
import com.google.crypto.tink.RegistryConfiguration
import com.google.crypto.tink.aead.AeadConfig
import com.google.crypto.tink.integration.android.AndroidKeysetManager
import com.shifamily.pocketagent.core.ClientIdentityKeystoreBackend
import com.shifamily.pocketagent.core.MTLSStoredIdentityRecord
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.File
import java.io.FileOutputStream
import java.security.KeyStore
import java.security.PrivateKey
import java.security.cert.X509Certificate
import java.security.interfaces.ECPrivateKey
import java.security.interfaces.RSAPrivateKey

/**
 * Device-only Android Keystore (`AndroidKeyStore`) backend for per-profile mTLS client
 * identities (PA-391).
 *
 * Security & privacy invariants:
 * - Private keys are imported directly into `AndroidKeyStore` via [KeyStore.PrivateKeyEntry]
 *   and [KeyProtection]: non-exportable (`privateKey.encoded == null`), device-only, and
 *   automatically excluded from Android cloud backup and device-to-device transfer.
 * - Raw `.p12`/`.pfx` bytes, passphrases, and private keys are NEVER written to disk,
 *   SharedPreferences, or logs.
 * - Strictly non-secret metadata records (`profileId`, `originSerialized`, `commonName`,
 *   `sha256FingerprintPrefix`, `leafCertSha256Hex`, `keystoreAlias`, `importedAtEpochSec`)
 *   are stored encrypted via Tink AEAD in `noBackupFilesDir/mtls_identities.enc` and
 *   explicitly excluded in `backup_rules.xml` & `data_extraction_rules.xml`.
 */
class AndroidClientIdentityBackend(
    context: Context,
) : ClientIdentityKeystoreBackend {

    private val appContext = context.applicationContext
    private val lock = Any()
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    private val metadataFile: File by lazy {
        File(appContext.noBackupFilesDir, METADATA_FILE_NAME)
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

    private fun openAndroidKeyStore(): KeyStore =
        KeyStore.getInstance(ANDROID_KEYSTORE_PROVIDER).apply { load(null) }

    override fun importKeyEntry(
        alias: String,
        privateKey: PrivateKey,
        certificateChain: Array<X509Certificate>,
    ) = synchronized(lock) {
        val ks = openAndroidKeyStore()
        if (ks.containsAlias(alias)) {
            runCatching { ks.deleteEntry(alias) }
        }
        val protection = buildKeyProtection(privateKey)
        ks.setEntry(
            alias,
            KeyStore.PrivateKeyEntry(privateKey, certificateChain),
            protection,
        )
    }

    override fun loadKeyEntry(alias: String): Pair<PrivateKey, Array<X509Certificate>>? =
        synchronized(lock) {
            try {
                val ks = openAndroidKeyStore()
                if (!ks.containsAlias(alias)) return@synchronized null
                val entry = ks.getEntry(alias, null) as? KeyStore.PrivateKeyEntry
                    ?: return@synchronized null
                val chain = entry.certificateChain
                    ?.filterIsInstance<X509Certificate>()
                    ?.toTypedArray()
                    ?.takeIf { it.isNotEmpty() }
                    ?: return@synchronized null
                entry.privateKey to chain
            } catch (_: Exception) {
                null
            }
        }

    override fun deleteKeyEntry(alias: String) = synchronized(lock) {
        try {
            val ks = openAndroidKeyStore()
            if (ks.containsAlias(alias)) {
                ks.deleteEntry(alias)
            }
        } catch (_: Exception) {
        }
    }

    override fun loadRecords(): List<MTLSStoredIdentityRecord> = synchronized(lock) {
        val file = metadataFile
        if (!file.exists()) return@synchronized emptyList()
        return@synchronized try {
            val ciphertext = file.readBytes()
            if (ciphertext.isEmpty()) return@synchronized emptyList()
            val plaintext = aead.decrypt(ciphertext, ASSOCIATED_DATA)
            json.decodeFromString<List<MTLSStoredIdentityRecord>>(plaintext.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            emptyList()
        }
    }

    override fun saveRecords(records: List<MTLSStoredIdentityRecord>) = synchronized(lock) {
        val encoded = json.encodeToString(records).toByteArray(Charsets.UTF_8)
        val ciphertext = aead.encrypt(encoded, ASSOCIATED_DATA)
        val parent = metadataFile.parentFile
        if (parent != null && !parent.exists()) {
            parent.mkdirs()
        }
        val tmp = File(metadataFile.parentFile, "$METADATA_FILE_NAME.tmp")
        FileOutputStream(tmp).use { fos ->
            fos.write(ciphertext)
            fos.fd.sync()
        }
        if (!tmp.renameTo(metadataFile)) {
            metadataFile.writeBytes(ciphertext)
            tmp.delete()
        }
    }

    private fun buildKeyProtection(privateKey: PrivateKey): KeyProtection {
        val isEc = privateKey is ECPrivateKey || privateKey.algorithm.equals("EC", ignoreCase = true)
        val isRsa = privateKey is RSAPrivateKey || privateKey.algorithm.equals("RSA", ignoreCase = true)

        return when {
            isEc -> KeyProtection.Builder(KeyProperties.PURPOSE_SIGN)
                .setDigests(
                    KeyProperties.DIGEST_NONE,
                    KeyProperties.DIGEST_SHA1,
                    KeyProperties.DIGEST_SHA256,
                    KeyProperties.DIGEST_SHA384,
                    KeyProperties.DIGEST_SHA512,
                )
                .build()

            isRsa -> KeyProtection.Builder(KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_DECRYPT)
                .setDigests(
                    KeyProperties.DIGEST_NONE,
                    KeyProperties.DIGEST_SHA1,
                    KeyProperties.DIGEST_SHA256,
                    KeyProperties.DIGEST_SHA384,
                    KeyProperties.DIGEST_SHA512,
                )
                .setSignaturePaddings(
                    KeyProperties.SIGNATURE_PADDING_RSA_PKCS1,
                    KeyProperties.SIGNATURE_PADDING_RSA_PSS,
                )
                .setEncryptionPaddings(
                    KeyProperties.ENCRYPTION_PADDING_NONE,
                    KeyProperties.ENCRYPTION_PADDING_RSA_PKCS1,
                )
                .build()

            else -> KeyProtection.Builder(KeyProperties.PURPOSE_SIGN)
                .setDigests(
                    KeyProperties.DIGEST_NONE,
                    KeyProperties.DIGEST_SHA256,
                    KeyProperties.DIGEST_SHA384,
                    KeyProperties.DIGEST_SHA512,
                )
                .build()
        }
    }

    companion object {
        private const val ANDROID_KEYSTORE_PROVIDER = "AndroidKeyStore"
        private const val KEYSET_NAME = "pocketagent_mtls_meta_keyset"
        const val KEYSET_PREF_FILE = "pocketagent_mtls_tink_keyset_prefs"
        private const val MASTER_KEY_URI = "android-keystore://pocketagent_mtls_meta_master_key"
        private const val METADATA_FILE_NAME = "mtls_identities.enc"
        private val ASSOCIATED_DATA = "com.shifamily.pocketagent.mtls.metadata.v1".toByteArray(Charsets.UTF_8)
    }
}
