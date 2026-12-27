package com.shifamily.pocketagent.core

import kotlinx.serialization.Serializable
import java.io.ByteArrayInputStream
import java.io.IOException
import java.security.KeyStore
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.UnrecoverableKeyException
import java.security.cert.X509Certificate
import javax.crypto.BadPaddingException
import javax.security.auth.x500.X500Principal

/** Errors thrown while importing a `.p12` / `.pfx` client certificate for mTLS. */
sealed class MTLSImportError(val userMessage: String) : Exception(userMessage) {
    data object EmptyData : MTLSImportError("The selected certificate file is empty.")
    data class FileTooLarge(val maxBytes: Int) :
        MTLSImportError("Certificate file exceeds the ${maxBytes / 1024} KB limit.")

    data object InvalidOrigin :
        MTLSImportError("Enter a valid server URL before importing a client certificate.")

    data object HttpsRequired :
        MTLSImportError("mTLS client certificates require an https:// server URL.")

    data object IncorrectPassphrase :
        MTLSImportError("Incorrect passphrase for this .p12 / .pfx certificate.")

    data class InvalidPkcs12(val detail: String? = null) :
        MTLSImportError("Could not decode the PKCS#12 certificate archive.")

    data object NoIdentityInArchive :
        MTLSImportError("The selected .p12 / .pfx file does not contain a client certificate and private key.")

    data class KeystoreFailure(val detail: String? = null) :
        MTLSImportError("Could not store the client certificate in the device Keystore.")
}

/** Resolved non-exportable client private key + X.509 certificate chain ready for TLS handshakes. */
class MTLSClientCredential(
    val privateKey: PrivateKey,
    val certificateChain: Array<X509Certificate>,
    val metadata: MTLSClientIdentityMetadata,
)

/** Lookup seam consumed by [MTLSChallengeHandler], `WebViewClient`, and OkHttp TLS factories. */
interface ClientIdentityLookup {
    fun hasIdentity(origin: Origin): Boolean
    fun credentialForOrigin(origin: Origin): MTLSClientCredential?
    fun metadataForProfile(profileId: String): MTLSClientIdentityMetadata?
    fun metadataForOrigin(origin: Origin): MTLSClientIdentityMetadata?
}

/** Internal non-secret metadata record persisted alongside the device-only Keystore alias. */
@Serializable
data class MTLSStoredIdentityRecord(
    val metadata: MTLSClientIdentityMetadata,
    val keystoreAlias: String,
    val leafCertSha256Hex: String,
) {
    val lifecycleReference: MTLSStoredIdentityReference
        get() = MTLSStoredIdentityReference(
            profileId = metadata.profileId,
            keystoreAlias = keystoreAlias,
            certificateFingerprint = leafCertSha256Hex.lowercase(),
        )
}

/**
 * Storage backend seam separating Android Keystore (`AndroidKeyStore`) + backup-excluded
 * Tink-encrypted metadata in `:app` from pure-JVM [InMemoryClientIdentityKeystoreBackend]
 * used in `:core:test`.
 */
interface ClientIdentityKeystoreBackend {
    fun importKeyEntry(
        alias: String,
        privateKey: PrivateKey,
        certificateChain: Array<X509Certificate>,
    )

    fun loadKeyEntry(alias: String): Pair<PrivateKey, Array<X509Certificate>>?

    fun deleteKeyEntry(alias: String)

    fun loadRecords(): List<MTLSStoredIdentityRecord>

    fun saveRecords(records: List<MTLSStoredIdentityRecord>)
}

/**
 * Pure-JVM in-memory [ClientIdentityKeystoreBackend] for fast `:core:test` unit testing
 * of real PKCS#12 parsing, passphrase zeroization, origin-edit revocation, and cleanup.
 */
class InMemoryClientIdentityKeystoreBackend : ClientIdentityKeystoreBackend {
    private val lock = Any()
    private val entries = LinkedHashMap<String, Pair<PrivateKey, Array<X509Certificate>>>()
    private var records: List<MTLSStoredIdentityRecord> = emptyList()

    override fun importKeyEntry(
        alias: String,
        privateKey: PrivateKey,
        certificateChain: Array<X509Certificate>,
    ) {
        synchronized(lock) {
            entries[alias] = privateKey to certificateChain.copyOf()
        }
    }

    override fun loadKeyEntry(alias: String): Pair<PrivateKey, Array<X509Certificate>>? =
        synchronized(lock) {
            entries[alias]?.let { (key, chain) -> key to chain.copyOf() }
        }

    override fun deleteKeyEntry(alias: String) {
        synchronized(lock) {
            entries.remove(alias)
        }
    }

    override fun loadRecords(): List<MTLSStoredIdentityRecord> =
        synchronized(lock) { records.toList() }

    override fun saveRecords(records: List<MTLSStoredIdentityRecord>) {
        synchronized(lock) {
            this.records = records.toList()
        }
    }

    fun hasKeystoreAlias(alias: String): Boolean = synchronized(lock) {
        entries.containsKey(alias)
    }

    fun keystoreAliasCount(): Int = synchronized(lock) { entries.size }
}

/**
 * Per-profile mTLS client-certificate store (`.p12` / `.pfx`).
 *
 * Security & privacy invariants:
 * - Unlocks `.p12`/`.pfx` archives strictly in RAM and ALWAYS zeroes BOTH the passphrase
 *   `CharArray` and raw `.p12` `ByteArray` in `finally` before returning or throwing.
 * - Imports private keys strictly into device-only, non-exportable Android Keystore via
 *   [ClientIdentityKeystoreBackend] (excluded from cloud backup and device transfer).
 * - Never writes raw `.p12`/`.pfx` bytes, passphrases, or private keys to disk or logs.
 * - Bound strictly to exact `(profileId, Origin)` and revoked immediately on server
 *   deletion, explicit revoke, or origin edit.
 */
class ClientIdentityStore(
    private val backend: ClientIdentityKeystoreBackend = InMemoryClientIdentityKeystoreBackend(),
    private val clockEpochSec: () -> Long = { System.currentTimeMillis() / 1000L },
    private val onIdentitiesChanged: (() -> Unit)? = null,
) : ClientIdentityLookup {

    private val lock = Any()

    /**
     * Unlocks [pkcs12Bytes] using [passphraseChars], imports the client private key and X.509
     * certificate chain into device-only Keystore, and binds non-secret display metadata strictly
     * to `(profileId, origin)`.
     *
     * ALWAYS zeroes [passphraseChars] and [pkcs12Bytes] before returning or throwing.
     */
    @Throws(MTLSImportError::class)
    fun importPkcs12(
        pkcs12Bytes: ByteArray,
        passphraseChars: CharArray,
        profileId: String,
        origin: Origin,
        nowEpochSec: Long = clockEpochSec(),
    ): MTLSClientIdentityMetadata {
        return MTLSPassphraseZeroizer.withZeroizedBytes(pkcs12Bytes) { rawBytes ->
            MTLSPassphraseZeroizer.withZeroizedChars(passphraseChars) { passChars ->
                if (rawBytes.isEmpty()) throw MTLSImportError.EmptyData
                if (rawBytes.size > MAX_PKCS12_BYTES) {
                    throw MTLSImportError.FileTooLarge(MAX_PKCS12_BYTES)
                }
                if (origin.scheme != "https") {
                    throw MTLSImportError.HttpsRequired
                }
                val normalizedProfileId = profileId.trim()
                if (normalizedProfileId.isEmpty()) {
                    throw MTLSImportError.InvalidOrigin
                }

                val extracted = extractIdentityFromPkcs12(rawBytes, passChars)
                val leafCert = extracted.certificateChain.first()
                val leafDer = leafCert.encoded
                val fingerprintPrefix = sha256FingerprintPrefix(leafDer)
                val fullFingerprintHex = sha256FullHex(leafDer)
                val commonName = sanitizedSubjectSummary(leafCert)
                val spec = MTLSKeystoreAliasSpec.forProfile(normalizedProfileId, origin)

                val metadata = MTLSClientIdentityMetadata(
                    profileId = normalizedProfileId,
                    originSerialized = origin.serialized.lowercase(),
                    commonName = commonName,
                    sha256FingerprintPrefix = fingerprintPrefix,
                    importedAtEpochSec = nowEpochSec,
                )
                val record = MTLSStoredIdentityRecord(
                    metadata = metadata,
                    keystoreAlias = spec.keystoreAlias,
                    leafCertSha256Hex = fullFingerprintHex,
                )

                synchronized(lock) {
                    // Import into device-only Keystore before updating metadata so a keystore
                    // failure leaves any existing identity untouched.
                    try {
                        backend.importKeyEntry(
                            alias = spec.keystoreAlias,
                            privateKey = extracted.privateKey,
                            certificateChain = extracted.certificateChain,
                        )
                    } catch (e: Exception) {
                        throw MTLSImportError.KeystoreFailure(e.message)
                    }

                    val existingRecords = backend.loadRecords()
                    val previousForProfile = existingRecords.firstOrNull {
                        it.metadata.profileId.equals(normalizedProfileId, ignoreCase = true)
                    }
                    val updatedRecords = existingRecords
                        .filterNot { it.metadata.profileId.equals(normalizedProfileId, ignoreCase = true) } +
                        record
                    backend.saveRecords(updatedRecords)

                    // Delete the old Keystore entry if it used a different alias and no other
                    // profile references it.
                    if (previousForProfile != null && previousForProfile.keystoreAlias != spec.keystoreAlias) {
                        if (MTLSIdentityLifecyclePolicy.shouldDeleteKeystoreEntry(
                                removing = previousForProfile.lifecycleReference,
                                allRecords = updatedRecords.map { it.lifecycleReference },
                            )
                        ) {
                            runCatching { backend.deleteKeyEntry(previousForProfile.keystoreAlias) }
                        }
                    }
                }

                onIdentitiesChanged?.invoke()
                metadata
            }
        }
    }

    override fun metadataForProfile(profileId: String): MTLSClientIdentityMetadata? = synchronized(lock) {
        backend.loadRecords()
            .firstOrNull { it.metadata.profileId.equals(profileId.trim(), ignoreCase = true) }
            ?.metadata
    }

    override fun metadataForOrigin(origin: Origin): MTLSClientIdentityMetadata? {
        if (origin.scheme != "https") return null
        val target = origin.serialized.lowercase()
        return synchronized(lock) {
            backend.loadRecords()
                .filter { it.metadata.originSerialized == target }
                .maxByOrNull { it.metadata.importedAtEpochSec }
                ?.metadata
        }
    }

    fun hasIdentityForProfile(profileId: String): Boolean = synchronized(lock) {
        val record = backend.loadRecords()
            .firstOrNull { it.metadata.profileId.equals(profileId.trim(), ignoreCase = true) }
            ?: return@synchronized false
        backend.loadKeyEntry(record.keystoreAlias) != null
    }

    override fun hasIdentity(origin: Origin): Boolean {
        if (origin.scheme != "https") return false
        return synchronized(lock) {
            val record = matchingRecordLocked(origin) ?: return@synchronized false
            backend.loadKeyEntry(record.keystoreAlias) != null
        }
    }

    override fun credentialForOrigin(origin: Origin): MTLSClientCredential? {
        if (origin.scheme != "https") return null
        return synchronized(lock) {
            val record = matchingRecordLocked(origin) ?: return@synchronized null
            if (record.metadata.origin != origin) return@synchronized null
            val (key, chain) = backend.loadKeyEntry(record.keystoreAlias) ?: return@synchronized null
            if (chain.isEmpty()) return@synchronized null
            MTLSClientCredential(
                privateKey = key,
                certificateChain = chain,
                metadata = record.metadata,
            )
        }
    }

    fun allMetadata(): List<MTLSClientIdentityMetadata> = synchronized(lock) {
        backend.loadRecords().map { it.metadata }
    }

    /** Immediately revokes and deletes the Keystore identity associated with [profileId]. */
    fun removeIdentity(profileId: String): Boolean {
        val removed = synchronized(lock) {
            removeIdentityLocked(profileId)
        }
        if (removed) {
            onIdentitiesChanged?.invoke()
        }
        return removed
    }

    /** Immediately revokes and deletes all identities bound to [origin]. */
    fun removeIdentity(origin: Origin): Boolean {
        val target = origin.serialized.lowercase()
        val removedAny = synchronized(lock) {
            val matchingIds = backend.loadRecords()
                .filter { it.metadata.originSerialized == target }
                .map { it.metadata.profileId }
            var changed = false
            for (id in matchingIds) {
                if (removeIdentityLocked(id)) changed = true
            }
            changed
        }
        if (removedAny) {
            onIdentitiesChanged?.invoke()
        }
        return removedAny
    }

    /** Immediately revokes and deletes every stored mTLS identity on this device. */
    fun removeAllIdentities() {
        val hadAny = synchronized(lock) {
            val all = backend.loadRecords()
            for (record in all) {
                runCatching { backend.deleteKeyEntry(record.keystoreAlias) }
            }
            backend.saveRecords(emptyList())
            all.isNotEmpty()
        }
        if (hadAny) {
            onIdentitiesChanged?.invoke()
        }
    }

    /** Immediately revokes the mTLS identity bound to a deleted [ServerProfile]. */
    fun handleServerDeleted(profile: ServerProfile): Boolean = removeIdentity(profile.id)

    /**
     * Revokes any stored mTLS identity for [profileId] whose bound origin does not match
     * [newOrigin] (or when [newOrigin] is null or non-HTTPS). Preserves a replacement
     * certificate already imported for [newOrigin] during the edit flow before tapping Save.
     */
    fun handleServerOriginChanged(
        profileId: String,
        oldOrigin: Origin?,
        newOrigin: Origin?,
    ): Boolean {
        val revoked = synchronized(lock) {
            val existing = backend.loadRecords()
                .firstOrNull { it.metadata.profileId.equals(profileId.trim(), ignoreCase = true) }
                ?: return@synchronized false
            if (!MTLSIdentityLifecyclePolicy.shouldRevokeStoredIdentity(
                    storedOrigin = existing.metadata.origin,
                    newOrigin = newOrigin,
                )
            ) {
                return@synchronized false
            }
            removeIdentityLocked(profileId)
        }
        if (revoked) {
            onIdentitiesChanged?.invoke()
        }
        return revoked
    }

    private fun removeIdentityLocked(profileId: String): Boolean {
        val normalizedId = profileId.trim()
        val allRecords = backend.loadRecords()
        val target = allRecords.firstOrNull {
            it.metadata.profileId.equals(normalizedId, ignoreCase = true)
        } ?: return false
        val remaining = allRecords.filterNot {
            it.metadata.profileId.equals(normalizedId, ignoreCase = true)
        }
        backend.saveRecords(remaining)
        if (MTLSIdentityLifecyclePolicy.shouldDeleteKeystoreEntry(
                removing = target.lifecycleReference,
                allRecords = allRecords.map { it.lifecycleReference },
            )
        ) {
            runCatching { backend.deleteKeyEntry(target.keystoreAlias) }
        }
        return true
    }

    private fun matchingRecordLocked(origin: Origin): MTLSStoredIdentityRecord? {
        val target = origin.serialized.lowercase()
        return backend.loadRecords()
            .filter { it.metadata.originSerialized == target }
            .maxByOrNull { it.metadata.importedAtEpochSec }
    }

    private data class ExtractedPkcs12Identity(
        val privateKey: PrivateKey,
        val certificateChain: Array<X509Certificate>,
    )

    private fun extractIdentityFromPkcs12(
        pkcs12Bytes: ByteArray,
        passphrase: CharArray,
    ): ExtractedPkcs12Identity {
        val p12 = try {
            KeyStore.getInstance("PKCS12")
        } catch (e: Exception) {
            throw MTLSImportError.InvalidPkcs12(e.message)
        }

        try {
            ByteArrayInputStream(pkcs12Bytes).use { input ->
                p12.load(input, passphrase)
            }
        } catch (e: IOException) {
            if (isIncorrectPassphraseError(e)) {
                throw MTLSImportError.IncorrectPassphrase
            }
            throw MTLSImportError.InvalidPkcs12(e.message)
        } catch (e: Exception) {
            if (isIncorrectPassphraseError(e)) {
                throw MTLSImportError.IncorrectPassphrase
            }
            throw MTLSImportError.InvalidPkcs12(e.message)
        }

        val aliases = try {
            p12.aliases()
        } catch (e: Exception) {
            throw MTLSImportError.InvalidPkcs12(e.message)
        }

        while (aliases.hasMoreElements()) {
            val alias = aliases.nextElement()
            if (!p12.isKeyEntry(alias)) continue
            val key = try {
                p12.getKey(alias, passphrase) as? PrivateKey
            } catch (e: UnrecoverableKeyException) {
                throw MTLSImportError.IncorrectPassphrase
            } catch (_: Exception) {
                null
            } ?: continue

            val rawChain = p12.getCertificateChain(alias)
                ?.filterIsInstance<X509Certificate>()
                ?.toTypedArray()
                ?.takeIf { it.isNotEmpty() }
                ?: (p12.getCertificate(alias) as? X509Certificate)?.let { arrayOf(it) }
                ?: continue

            return ExtractedPkcs12Identity(
                privateKey = key,
                certificateChain = rawChain,
            )
        }

        throw MTLSImportError.NoIdentityInArchive
    }

    private fun isIncorrectPassphraseError(error: Throwable): Boolean {
        var cur: Throwable? = error
        var depth = 0
        while (cur != null && depth < 6) {
            if (cur is UnrecoverableKeyException || cur is BadPaddingException) {
                return true
            }
            val msg = cur.message?.lowercase().orEmpty()
            if (msg.contains("password") ||
                msg.contains("mac") ||
                msg.contains("integrity") ||
                msg.contains("wrong key") ||
                msg.contains("bad padding") ||
                msg.contains("decryption")
            ) {
                return true
            }
            cur = cur.cause
            depth += 1
        }
        return false
    }

    companion object {
        /** Conservative upper bound for a `.p12` / `.pfx` client-certificate bundle. */
        const val MAX_PKCS12_BYTES: Int = 512 * 1024

        /** Formats an 8-byte SHA-256 fingerprint prefix (`a1b2:c3d4:e5f6:0718`). */
        fun sha256FingerprintPrefix(derBytes: ByteArray): String {
            val digest = MessageDigest.getInstance("SHA-256").digest(derBytes)
            val hex = digest.take(8).map { "%02x".format(it) }
            return (0 until hex.size step 2)
                .joinToString(":") { idx -> hex[idx] + hex[idx + 1] }
        }

        /** Full 64-character lowercase SHA-256 hex digest of a DER certificate. */
        fun sha256FullHex(derBytes: ByteArray): String =
            MessageDigest.getInstance("SHA-256")
                .digest(derBytes)
                .joinToString("") { "%02x".format(it) }

        /** Extracts a sanitized CN / subject summary (<= 80 chars, control chars stripped). */
        fun sanitizedSubjectSummary(cert: X509Certificate): String {
            val dn = cert.subjectX500Principal?.getName(X500Principal.RFC2253).orEmpty()
            val cn = extractCommonName(dn) ?: dn
            val cleaned = buildString {
                for (ch in cn) {
                    if (!Character.isISOControl(ch) && ch != '\u0000') {
                        append(ch)
                    }
                }
            }.trim()
            return if (cleaned.isEmpty()) "Client Certificate" else cleaned.take(80)
        }

        private fun extractCommonName(rfc2253: String): String? {
            if (rfc2253.isBlank()) return null
            // Simple unescaped RFC 2253 CN extraction (sufficient for display label).
            var i = 0
            val parts = ArrayList<String>()
            val cur = StringBuilder()
            while (i < rfc2253.length) {
                val ch = rfc2253[i]
                if (ch == '\\' && i + 1 < rfc2253.length) {
                    cur.append(rfc2253[i + 1])
                    i += 2
                    continue
                }
                if (ch == ',') {
                    parts.add(cur.toString().trim())
                    cur.setLength(0)
                    i += 1
                    continue
                }
                cur.append(ch)
                i += 1
            }
            if (cur.isNotEmpty()) parts.add(cur.toString().trim())
            for (part in parts) {
                if (part.startsWith("CN=", ignoreCase = true)) {
                    val value = part.substring(3).trim()
                    if (value.isNotEmpty()) return value
                }
            }
            return null
        }
    }
}
