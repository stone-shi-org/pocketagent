package com.shifamily.pocketagent.core

import kotlinx.serialization.Serializable
import java.net.InetSocketAddress
import java.net.Socket
import java.security.KeyStore
import java.security.MessageDigest
import java.security.Principal
import java.security.PrivateKey
import java.security.cert.X509Certificate
import java.util.Arrays
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLException
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509ExtendedKeyManager
import javax.net.ssl.X509TrustManager

/**
 * Pure-JVM snapshot of an incoming TLS client-certificate challenge (from Android
 * `WebViewClient.onReceivedClientCertRequest` or an OkHttp `X509ExtendedKeyManager`
 * handshake callback) so origin-binding policy is deterministically unit-testable.
 */
data class MTLSChallengeRequest(
    val host: String,
    val port: Int,
    val scheme: String = "https",
    val keyTypes: List<String> = emptyList(),
    val previousFailureCount: Int = 0,
    val isLocked: Boolean = false,
)

/** Deterministic decision produced by [MTLSChallengeHandler]. */
sealed class MTLSChallengeDecision {
    /** Exact `(https, host, port)` match against [OriginGuard] with a registered identity. */
    data class UseClientIdentity(val origin: Origin) : MTLSChallengeDecision()

    /**
     * Client-certificate challenge did not match the exact [OriginGuard] origin
     * (wrong host, subdomain, mismatched port, non-TLS scheme, or missing guard).
     * Must NEVER present any client identity.
     */
    data object RejectWrongOrigin : MTLSChallengeDecision()

    /** App Lock is active — never present a client identity while locked. */
    data object RejectWhileLocked : MTLSChallengeDecision()

    /** Server already rejected a previous client-certificate attempt on this handshake. */
    data object CancelAfterPriorFailure : MTLSChallengeDecision()

    /** Origin matched [OriginGuard], but no client identity is configured for this origin. */
    data object NoIdentityConfigured : MTLSChallengeDecision()
}

/**
 * Strictly non-secret display metadata for a locally imported mTLS client identity.
 *
 * Security invariant: NEVER contains raw `.p12`/`.pfx` bytes, private key material,
 * passphrases, or session tokens. Never exported or synced to backup/cloud.
 */
@Serializable
data class MTLSClientIdentityMetadata(
    val profileId: String,
    val originSerialized: String,
    val commonName: String,
    val sha256FingerprintPrefix: String,
    val importedAtEpochSec: Long,
) {
    val origin: Origin?
        get() = Origin.fromUrlString(originSerialized)
}

/**
 * Pure-JVM descriptor of one stored per-profile mTLS Keystore record used to enforce
 * origin-edit revocation and shared-alias reference counting without Android Keystore.
 */
data class MTLSStoredIdentityReference(
    val profileId: String,
    val keystoreAlias: String,
    val certificateFingerprint: String,
)

/**
 * Pure-JVM Android Keystore alias & security attribute spec for a profile's mTLS identity.
 *
 * Security invariants:
 * - Stored strictly in device-only Android Keystore (`isDeviceOnly == true`, `isExportable == false`,
 *   `excludedFromBackup == true`).
 * - Alias is deterministically scoped to `(profileId, originSerialized)` via SHA-256 so raw
 *   hostnames or profile names are never written into Keystore alias identifiers.
 */
data class MTLSKeystoreAliasSpec(
    val profileId: String,
    val originSerialized: String,
    val keystoreAlias: String,
    val isDeviceOnly: Boolean = true,
    val isExportable: Boolean = false,
    val excludedFromBackup: Boolean = true,
) {
    companion object {
        const val ALIAS_PREFIX = "com.shifamily.pocketagent.mtls.v1."

        fun forProfile(profileId: String, origin: Origin): MTLSKeystoreAliasSpec {
            val normalizedProfile = profileId.trim().lowercase()
            val normalizedOrigin = origin.serialized.lowercase()
            val digest = MessageDigest.getInstance("SHA-256")
                .digest("$normalizedProfile|$normalizedOrigin".toByteArray(Charsets.UTF_8))
                .joinToString("") { "%02x".format(it) }
                .take(32)
            return MTLSKeystoreAliasSpec(
                profileId = normalizedProfile,
                originSerialized = normalizedOrigin,
                keystoreAlias = "$ALIAS_PREFIX$digest",
                isDeviceOnly = true,
                isExportable = false,
                excludedFromBackup = true,
            )
        }
    }
}

/**
 * Pure-JVM lifecycle policy governing mTLS client-certificate revocation on origin edits,
 * profile deletions, and shared-certificate reference counting.
 */
object MTLSIdentityLifecyclePolicy {
    /**
     * Returns `true` when an existing stored identity for a profile must be revoked upon
     * saving a profile update (`newOrigin`).
     *
     * Preserves a replacement identity that was already imported for `newOrigin` during the
     * edit flow before tapping Save. Revokes when `storedOrigin` is null, `newOrigin` is null
     * or downgraded to plain HTTP, or `storedOrigin != newOrigin`.
     */
    fun shouldRevokeStoredIdentity(
        storedOrigin: Origin?,
        newOrigin: Origin?,
    ): Boolean {
        if (storedOrigin == null || newOrigin == null || newOrigin.scheme != "https") {
            return true
        }
        return storedOrigin != newOrigin
    }

    /**
     * Returns `true` only when no OTHER stored profile record still references the same
     * underlying Keystore alias (prevents deleting a shared Keystore key entry while another
     * profile still points to it).
     */
    fun shouldDeleteKeystoreEntry(
        removing: MTLSStoredIdentityReference,
        allRecords: List<MTLSStoredIdentityReference>,
    ): Boolean {
        for (other in allRecords) {
            if (other.profileId.equals(removing.profileId, ignoreCase = true)) continue
            if (removing.keystoreAlias.isNotEmpty() && other.keystoreAlias == removing.keystoreAlias) {
                return false
            }
        }
        return true
    }

    /** Returns `true` if `error` appears to be a TLS client-certificate handshake failure. */
    fun isClientCertificateTlsError(error: Throwable): Boolean {
        var cur: Throwable? = error
        var depth = 0
        while (cur != null && depth < 6) {
            if (cur is SSLHandshakeException || cur is SSLException) {
                val msg = cur.message?.lowercase().orEmpty()
                if (msg.contains("bad_certificate") ||
                    msg.contains("certificate_required") ||
                    msg.contains("handshake_failure") ||
                    msg.contains("unknown_ca") ||
                    msg.contains("client certificate")
                ) {
                    return true
                }
            }
            cur = cur.cause
            depth += 1
        }
        return false
    }
}

/**
 * Zeroes sensitive mutable passphrase and raw PKCS#12 byte buffers in place immediately
 * after unlocking or on any error path.
 */
object MTLSPassphraseZeroizer {
    fun zeroize(chars: CharArray) {
        Arrays.fill(chars, '\u0000')
    }

    fun zeroize(bytes: ByteArray) {
        Arrays.fill(bytes, 0.toByte())
    }

    inline fun <T> withZeroizedChars(
        passphrase: CharArray,
        block: (CharArray) -> T,
    ): T = try {
        block(passphrase)
    } finally {
        zeroize(passphrase)
    }

    inline fun <T> withZeroizedBytes(
        bytes: ByteArray,
        block: (ByteArray) -> T,
    ): T = try {
        block(bytes)
    } finally {
        zeroize(bytes)
    }
}

/**
 * Pure-JVM mTLS client-certificate challenge evaluator and origin-scoped `SSLContext` builder.
 *
 * Security invariants:
 * 1. Presents a client identity ONLY when the challenge's exact `(https, host, port)` matches
 *    [OriginGuard.allowedOrigin] (exact host, exact port, HTTPS/WSS only — never subdomains,
 *    never parent domains, never mismatched ports, never plain HTTP).
 * 2. Never weakens TLS server-certificate verification: [createOriginScopedSSLContext] ALWAYS
 *    retains the OS default [X509TrustManager] (trusting system + Android User Certificates
 *    per `network_security_config.xml` and never trusting arbitrary/unverified certs).
 * 3. Refuses to present any client identity while App Lock is active (`isLocked == true`) or
 *    after a prior client-cert handshake failure (`previousFailureCount > 0`).
 */
object MTLSChallengeHandler {
    /**
     * Canonicalizes a client-certificate challenge into an `https` [Origin], returning `null`
     * for non-TLS schemes (`http`, `ws`, etc.) or invalid hosts/ports.
     */
    fun normalizedOrigin(challenge: MTLSChallengeRequest): Origin? {
        val lowerScheme = challenge.scheme.trim().lowercase()
        if (lowerScheme != "https" && lowerScheme != "wss") {
            return null
        }
        if (challenge.port < 0 || challenge.port > 65535) {
            return null
        }
        val effectivePort = if (challenge.port == 0) 443 else challenge.port
        return Origin.create(
            scheme = "https",
            host = challenge.host,
            port = effectivePort,
        )
    }

    /** Evaluates whether a client identity may be presented for [challenge]. */
    fun evaluate(
        challenge: MTLSChallengeRequest,
        originGuard: OriginGuard?,
        hasRegisteredIdentity: (Origin) -> Boolean,
    ): MTLSChallengeDecision {
        if (challenge.isLocked) {
            return MTLSChallengeDecision.RejectWhileLocked
        }
        if (originGuard == null || originGuard.allowedOrigin.scheme != "https") {
            return MTLSChallengeDecision.RejectWrongOrigin
        }
        val challengeOrigin = normalizedOrigin(challenge)
            ?: return MTLSChallengeDecision.RejectWrongOrigin
        if (challengeOrigin != originGuard.allowedOrigin) {
            return MTLSChallengeDecision.RejectWrongOrigin
        }
        if (challenge.previousFailureCount > 0) {
            return MTLSChallengeDecision.CancelAfterPriorFailure
        }
        if (!hasRegisteredIdentity(challengeOrigin)) {
            return MTLSChallengeDecision.NoIdentityConfigured
        }
        return MTLSChallengeDecision.UseClientIdentity(challengeOrigin)
    }

    fun evaluateWithStore(
        challenge: MTLSChallengeRequest,
        originGuard: OriginGuard?,
        store: ClientIdentityLookup,
    ): MTLSChallengeDecision = evaluate(
        challenge = challenge,
        originGuard = originGuard,
        hasRegisteredIdentity = { origin -> store.hasIdentity(origin) },
    )

    /** Resolves the platform's default [X509TrustManager] without weakening server-trust validation. */
    fun defaultSystemTrustManager(): X509TrustManager {
        val factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
        factory.init(null as KeyStore?)
        val x509 = factory.trustManagers.filterIsInstance<X509TrustManager>().firstOrNull()
        return requireNotNull(x509) { "Platform default X509TrustManager unavailable" }
    }

    /**
     * Builds an [SSLContext] + default [X509TrustManager] wired to an [OriginBoundMTLSKeyManager]
     * that presents a client identity from [identityLookup] ONLY when the TLS peer's exact
     * `(https, host, port)` matches the active [OriginGuard] from [originGuardProvider].
     */
    fun createOriginScopedSSLContext(
        identityLookup: ClientIdentityLookup,
        originGuardProvider: () -> OriginGuard?,
        isLockedProvider: () -> Boolean = { false },
        trustManager: X509TrustManager = defaultSystemTrustManager(),
    ): Pair<SSLContext, X509TrustManager> {
        val keyManager = OriginBoundMTLSKeyManager(
            identityLookup = identityLookup,
            originGuardProvider = originGuardProvider,
            isLockedProvider = isLockedProvider,
        )
        val sslContext = SSLContext.getInstance("TLS")
        sslContext.init(arrayOf(keyManager), arrayOf(trustManager), null)
        return sslContext to trustManager
    }
}

/**
 * [X509ExtendedKeyManager] enforcing exact [OriginGuard] `(https, host, port)` binding via
 * [MTLSChallengeHandler] for OkHttp / `SSLContext` TLS handshakes.
 */
class OriginBoundMTLSKeyManager(
    private val identityLookup: ClientIdentityLookup,
    private val originGuardProvider: () -> OriginGuard?,
    private val isLockedProvider: () -> Boolean = { false },
) : X509ExtendedKeyManager() {

    override fun getClientAliases(keyType: String?, issuers: Array<out Principal>?): Array<String>? = null

    override fun chooseClientAlias(
        keyType: Array<out String>?,
        issuers: Array<out Principal>?,
        socket: Socket?,
    ): String? {
        val (host, port) = extractPeerHostPort(socket) ?: return null
        return chooseAliasForPeer(host, port, keyType)
    }

    override fun chooseEngineClientAlias(
        keyType: Array<out String>?,
        issuers: Array<out Principal>?,
        engine: SSLEngine?,
    ): String? {
        if (engine == null) return null
        val host = engine.peerHost?.takeIf { it.isNotBlank() }
            ?: engine.handshakeSession?.peerHost?.takeIf { it.isNotBlank() }
            ?: return null
        val port = engine.peerPort.takeIf { it > 0 }
            ?: engine.handshakeSession?.peerPort?.takeIf { it > 0 }
            ?: return null
        return chooseAliasForPeer(host, port, keyType)
    }

    internal fun chooseAliasForPeer(
        host: String,
        port: Int,
        keyType: Array<out String>?,
    ): String? {
        val guard = originGuardProvider()
        val request = MTLSChallengeRequest(
            host = host,
            port = port,
            scheme = "https",
            keyTypes = keyType?.toList().orEmpty(),
            isLocked = isLockedProvider(),
        )
        val decision = MTLSChallengeHandler.evaluateWithStore(
            challenge = request,
            originGuard = guard,
            store = identityLookup,
        )
        if (decision !is MTLSChallengeDecision.UseClientIdentity) {
            return null
        }
        val credential = identityLookup.credentialForOrigin(decision.origin) ?: return null
        if (!matchesRequestedKeyType(credential.privateKey.algorithm, keyType)) {
            return null
        }
        return decision.origin.serialized
    }

    override fun getCertificateChain(alias: String?): Array<X509Certificate>? {
        val origin = alias?.let { Origin.fromUrlString(it) } ?: return null
        return identityLookup.credentialForOrigin(origin)?.certificateChain
    }

    override fun getPrivateKey(alias: String?): PrivateKey? {
        val origin = alias?.let { Origin.fromUrlString(it) } ?: return null
        return identityLookup.credentialForOrigin(origin)?.privateKey
    }

    override fun getServerAliases(keyType: String?, issuers: Array<out Principal>?): Array<String>? = null

    override fun chooseServerAlias(
        keyType: String?,
        issuers: Array<out Principal>?,
        socket: Socket?,
    ): String? = null

    override fun chooseEngineServerAlias(
        keyType: String?,
        issuers: Array<out Principal>?,
        engine: SSLEngine?,
    ): String? = null

    private fun extractPeerHostPort(socket: Socket?): Pair<String, Int>? {
        if (socket == null) return null
        val sslSocket = socket as? SSLSocket
        val handshakeHost = sslSocket?.handshakeSession?.peerHost?.takeIf { it.isNotBlank() }
        val handshakePort = sslSocket?.handshakeSession?.peerPort?.takeIf { it > 0 }
        if (handshakeHost != null && handshakePort != null) {
            return handshakeHost to handshakePort
        }
        val remote = socket.remoteSocketAddress as? InetSocketAddress
        val remoteHost = remote?.hostString?.takeIf { it.isNotBlank() }
        val remotePort = remote?.port?.takeIf { it > 0 }
        if (remoteHost != null && remotePort != null) {
            return remoteHost to remotePort
        }
        return null
    }

    private fun matchesRequestedKeyType(
        privateKeyAlgorithm: String?,
        requestedKeyTypes: Array<out String>?,
    ): Boolean {
        if (requestedKeyTypes == null || requestedKeyTypes.isEmpty()) return true
        val alg = privateKeyAlgorithm?.uppercase().orEmpty()
        if (alg.isEmpty()) return true
        return requestedKeyTypes.any { req ->
            val r = req.uppercase()
            when {
                alg.startsWith("EC") -> r.startsWith("EC")
                alg.startsWith("RSA") -> r.startsWith("RSA")
                alg.startsWith("DSA") -> r.startsWith("DSA")
                else -> r == alg
            }
        }
    }
}
