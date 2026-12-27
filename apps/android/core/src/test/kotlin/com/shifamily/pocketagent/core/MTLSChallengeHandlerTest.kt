package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.math.BigInteger
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.spec.ECGenParameterSpec
import java.text.SimpleDateFormat
import java.util.Date
import java.util.TimeZone
import javax.net.ssl.SSLHandshakeException

class MTLSChallengeHandlerTest {

    @Test
    fun presentsClientIdentityOnExactHttpsOriginMatch() {
        val origin = requireNotNull(Origin.fromUrlString("https://hub.example.com"))
        val guard = OriginGuard(origin)
        val registered = setOf(origin)

        // Explicit port 443 with mixed-case host
        val explicit443 = MTLSChallengeRequest(
            host = "HUB.Example.COM",
            port = 443,
            scheme = "https",
        )
        assertEquals(
            MTLSChallengeDecision.UseClientIdentity(origin),
            MTLSChallengeHandler.evaluate(explicit443, guard) { it in registered },
        )

        // Default port sentinel 0 resolves to 443
        val defaultPort0 = MTLSChallengeRequest(
            host = "hub.example.com",
            port = 0,
            scheme = "https",
        )
        assertEquals(
            MTLSChallengeDecision.UseClientIdentity(origin),
            MTLSChallengeHandler.evaluate(defaultPort0, guard) { it in registered },
        )

        // WebSocket TLS (wss) against the exact same host & port
        val wssChallenge = MTLSChallengeRequest(
            host = "hub.example.com",
            port = 443,
            scheme = "wss",
        )
        assertEquals(
            MTLSChallengeDecision.UseClientIdentity(origin),
            MTLSChallengeHandler.evaluate(wssChallenge, guard) { it in registered },
        )
    }

    @Test
    fun presentsClientIdentityOnExactCustomPortAndIpv6Origin() {
        val customOrigin = requireNotNull(Origin.fromUrlString("https://zero-trust.example.com:8443"))
        val customGuard = OriginGuard(customOrigin)
        val ipv6Origin = requireNotNull(Origin.fromUrlString("https://[fd7a:115c:a1e0::1]:8443"))
        val ipv6Guard = OriginGuard(ipv6Origin)
        val registered = setOf(customOrigin, ipv6Origin)

        assertEquals(
            MTLSChallengeDecision.UseClientIdentity(customOrigin),
            MTLSChallengeHandler.evaluate(
                MTLSChallengeRequest(host = "zero-trust.example.com", port = 8443),
                customGuard,
            ) { it in registered },
        )

        assertEquals(
            MTLSChallengeDecision.UseClientIdentity(ipv6Origin),
            MTLSChallengeHandler.evaluate(
                MTLSChallengeRequest(host = "FD7A:115C:A1E0::1", port = 8443),
                ipv6Guard,
            ) { it in registered },
        )
    }

    @Test
    fun rejectsWrongHostSubdomainPortSchemeAndMissingOrPlainHttpGuard() {
        val allowed = requireNotNull(Origin.fromUrlString("https://hub.example.com:8443"))
        val guard = OriginGuard(allowed)
        val registered = setOf(allowed)

        val wrongCases = listOf(
            "different host" to MTLSChallengeRequest(host = "evil.example.com", port = 8443),
            "subdomain spoofing" to MTLSChallengeRequest(host = "sub.hub.example.com", port = 8443),
            "parent domain mismatch" to MTLSChallengeRequest(host = "example.com", port = 8443),
            "trailing dot host mismatch" to MTLSChallengeRequest(host = "hub.example.com.", port = 8443),
            "wrong port 443 vs 8443" to MTLSChallengeRequest(host = "hub.example.com", port = 443),
            "wrong port 8444 vs 8443" to MTLSChallengeRequest(host = "hub.example.com", port = 8444),
            "non-TLS http scheme" to MTLSChallengeRequest(host = "hub.example.com", port = 8443, scheme = "http"),
            "non-TLS ws scheme" to MTLSChallengeRequest(host = "hub.example.com", port = 8443, scheme = "ws"),
            "negative port" to MTLSChallengeRequest(host = "hub.example.com", port = -1),
            "out of range port" to MTLSChallengeRequest(host = "hub.example.com", port = 70000),
            "blank host" to MTLSChallengeRequest(host = "   ", port = 8443),
        )

        for ((label, req) in wrongCases) {
            assertEquals(
                "Expected RejectWrongOrigin for $label",
                MTLSChallengeDecision.RejectWrongOrigin,
                MTLSChallengeHandler.evaluate(req, guard) { it in registered },
            )
        }

        // Null OriginGuard must never present an identity.
        assertEquals(
            MTLSChallengeDecision.RejectWrongOrigin,
            MTLSChallengeHandler.evaluate(
                MTLSChallengeRequest(host = "hub.example.com", port = 8443),
                originGuard = null,
            ) { true },
        )

        // Plain HTTP OriginGuard must never present an mTLS identity.
        val httpGuard = requireNotNull(OriginGuard.fromUrlString("http://192.168.1.10:8787"))
        assertEquals(
            MTLSChallengeDecision.RejectWrongOrigin,
            MTLSChallengeHandler.evaluate(
                MTLSChallengeRequest(host = "192.168.1.10", port = 8787, scheme = "https"),
                originGuard = httpGuard,
            ) { true },
        )
    }

    @Test
    fun enforcesAppLockPriorFailureAndMissingIdentityRules() {
        val allowed = requireNotNull(Origin.fromUrlString("https://hub.example.com"))
        val guard = OriginGuard(allowed)

        // App Lock active denies client-certificate presentation even on exact origin match.
        assertEquals(
            MTLSChallengeDecision.RejectWhileLocked,
            MTLSChallengeHandler.evaluate(
                MTLSChallengeRequest(host = "hub.example.com", port = 443, isLocked = true),
                guard,
            ) { true },
        )

        // Prior failure cancels immediately instead of looping.
        assertEquals(
            MTLSChallengeDecision.CancelAfterPriorFailure,
            MTLSChallengeHandler.evaluate(
                MTLSChallengeRequest(host = "hub.example.com", port = 443, previousFailureCount = 1),
                guard,
            ) { true },
        )

        // No identity configured on matching origin returns NoIdentityConfigured.
        assertEquals(
            MTLSChallengeDecision.NoIdentityConfigured,
            MTLSChallengeHandler.evaluate(
                MTLSChallengeRequest(host = "hub.example.com", port = 443),
                guard,
            ) { false },
        )
    }

    @Test
    fun originBoundKeyManagerMatchesExactOriginAndPreservesSystemTrustManager() {
        val origin = requireNotNull(Origin.fromUrlString("https://zt.example.com:8443"))
        val guard = OriginGuard(origin)
        val store = ClientIdentityStore(InMemoryClientIdentityKeystoreBackend())
        val p12 = TestPkcs12Fixture.buildEcPkcs12(commonName = "device@example.com", passphrase = "secret".toCharArray())
        store.importPkcs12(
            pkcs12Bytes = p12,
            passphraseChars = "secret".toCharArray(),
            profileId = "profile-1",
            origin = origin,
        )

        var locked = false
        val km = OriginBoundMTLSKeyManager(
            identityLookup = store,
            originGuardProvider = { guard },
            isLockedProvider = { locked },
        )

        // Exact host & port with compatible EC key type selects the origin alias.
        val selected = km.chooseAliasForPeer("zt.example.com", 8443, arrayOf("EC"))
        assertEquals("https://zt.example.com:8443", selected)
        assertNotNull(km.getPrivateKey(selected))
        assertNotNull(km.getCertificateChain(selected))

        // Wrong host, subdomain, wrong port, or incompatible key type returns null.
        assertNull(km.chooseAliasForPeer("evil.example.com", 8443, arrayOf("EC")))
        assertNull(km.chooseAliasForPeer("sub.zt.example.com", 8443, arrayOf("EC")))
        assertNull(km.chooseAliasForPeer("zt.example.com", 443, arrayOf("EC")))
        assertNull(km.chooseAliasForPeer("zt.example.com", 8443, arrayOf("RSA")))

        // App Lock blocks key selection immediately.
        locked = true
        assertNull(km.chooseAliasForPeer("zt.example.com", 8443, arrayOf("EC")))

        // Creating the origin-scoped SSLContext always retains the default OS X509TrustManager.
        val (sslContext, trustManager) = MTLSChallengeHandler.createOriginScopedSSLContext(
            identityLookup = store,
            originGuardProvider = { guard },
        )
        assertNotNull(sslContext.socketFactory)
        assertTrue(trustManager.acceptedIssuers.isNotEmpty())
    }

    @Test
    fun keystoreAliasSpecAndPassphraseZeroizerEnforceSecurityInvariants() {
        val origin = requireNotNull(Origin.fromUrlString("https://zt.example.com:8443"))
        val spec = MTLSKeystoreAliasSpec.forProfile("Profile-ABC", origin)
        assertTrue(spec.isDeviceOnly)
        assertFalse(spec.isExportable)
        assertTrue(spec.excludedFromBackup)
        assertTrue(spec.keystoreAlias.startsWith(MTLSKeystoreAliasSpec.ALIAS_PREFIX))
        // Alias is SHA-256 hashed and never leaks raw hostnames into AndroidKeyStore aliases.
        assertFalse(spec.keystoreAlias.contains("zt.example.com"))

        // Passphrase CharArray & ByteArray are wiped in place even when an exception is thrown.
        val pass = "super-secret-passphrase".toCharArray()
        val raw = byteArrayOf(1, 2, 3, 4, 5)
        try {
            MTLSPassphraseZeroizer.withZeroizedBytes(raw) {
                MTLSPassphraseZeroizer.withZeroizedChars(pass) {
                    throw IllegalStateException("simulated failure")
                }
            }
        } catch (_: IllegalStateException) {
            // expected
        }
        assertTrue(pass.all { it == '\u0000' })
        assertTrue(raw.all { it == 0.toByte() })

        assertTrue(
            MTLSIdentityLifecyclePolicy.isClientCertificateTlsError(
                SSLHandshakeException("Received fatal alert: certificate_required"),
            ),
        )
        assertFalse(
            MTLSIdentityLifecyclePolicy.isClientCertificateTlsError(
                IllegalArgumentException("unrelated error"),
            ),
        )
    }
}

/**
 * Pure-JVM self-signed EC/RSA X.509 certificate + PKCS#12 (`.p12`) test fixture generator
 * with zero external dependencies or internal JDK APIs.
 */
internal object TestPkcs12Fixture {

    fun buildEcPkcs12(
        commonName: String,
        passphrase: CharArray,
        alias: String = "client",
    ): ByteArray {
        val kpg = KeyPairGenerator.getInstance("EC")
        kpg.initialize(ECGenParameterSpec("secp256r1"))
        val keyPair = kpg.generateKeyPair()
        val cert = buildSelfSignedX509(
            commonName = commonName,
            publicKeyEncoded = keyPair.public.encoded,
            privateKey = keyPair.private,
            sigAlgName = "SHA256withECDSA",
            sigAlgOid = intArrayOf(1, 2, 840, 10045, 4, 3, 2),
            includeNullAlgParams = false,
        )
        return packPkcs12(alias, keyPair.private, arrayOf(cert), passphrase)
    }

    fun buildRsaPkcs12(
        commonName: String,
        passphrase: CharArray,
        alias: String = "client-rsa",
    ): ByteArray {
        val kpg = KeyPairGenerator.getInstance("RSA")
        kpg.initialize(2048)
        val keyPair = kpg.generateKeyPair()
        val cert = buildSelfSignedX509(
            commonName = commonName,
            publicKeyEncoded = keyPair.public.encoded,
            privateKey = keyPair.private,
            sigAlgName = "SHA256withRSA",
            sigAlgOid = intArrayOf(1, 2, 840, 113549, 1, 1, 11),
            includeNullAlgParams = true,
        )
        return packPkcs12(alias, keyPair.private, arrayOf(cert), passphrase)
    }

    private fun packPkcs12(
        alias: String,
        privateKey: PrivateKey,
        chain: Array<X509Certificate>,
        passphrase: CharArray,
    ): ByteArray {
        val ks = KeyStore.getInstance("PKCS12")
        ks.load(null, null)
        ks.setKeyEntry(alias, privateKey, passphrase, chain)
        val out = ByteArrayOutputStream()
        ks.store(out, passphrase)
        return out.toByteArray()
    }

    private fun buildSelfSignedX509(
        commonName: String,
        publicKeyEncoded: ByteArray,
        privateKey: PrivateKey,
        sigAlgName: String,
        sigAlgOid: IntArray,
        includeNullAlgParams: Boolean,
    ): X509Certificate {
        val algId = derSequence(
            if (includeNullAlgParams) {
                derOid(sigAlgOid) + byteArrayOf(0x05, 0x00)
            } else {
                derOid(sigAlgOid)
            },
        )
        val cnAttr = derSequence(derOid(intArrayOf(2, 5, 4, 3)) + derUtf8String(commonName))
        val name = derSequence(derSet(cnAttr))
        val now = System.currentTimeMillis()
        val validity = derSequence(
            derUtcTime(Date(now - 60_000L)) + derUtcTime(Date(now + 365L * 24 * 60 * 60 * 1000)),
        )
        val version = derContextExplicit(0, derInteger(BigInteger.valueOf(2)))
        val serial = derInteger(BigInteger.valueOf(now and 0x7FFFFFFFL))
        val tbs = derSequence(
            version + serial + algId + name + validity + name + publicKeyEncoded,
        )

        val signer = Signature.getInstance(sigAlgName)
        signer.initSign(privateKey)
        signer.update(tbs)
        val sigBytes = signer.sign()
        val certDer = derSequence(tbs + algId + derBitString(sigBytes))

        val cf = CertificateFactory.getInstance("X.509")
        return cf.generateCertificate(ByteArrayInputStream(certDer)) as X509Certificate
    }

    private fun derLength(len: Int): ByteArray = when {
        len < 0x80 -> byteArrayOf(len.toByte())
        len < 0x100 -> byteArrayOf(0x81.toByte(), len.toByte())
        len < 0x10000 -> byteArrayOf(0x82.toByte(), (len shr 8).toByte(), (len and 0xFF).toByte())
        else -> byteArrayOf(
            0x83.toByte(),
            (len shr 16).toByte(),
            ((len shr 8) and 0xFF).toByte(),
            (len and 0xFF).toByte(),
        )
    }

    private fun derWrap(tag: Int, content: ByteArray): ByteArray =
        byteArrayOf(tag.toByte()) + derLength(content.size) + content

    private fun derSequence(content: ByteArray): ByteArray = derWrap(0x30, content)
    private fun derSet(content: ByteArray): ByteArray = derWrap(0x31, content)
    private fun derContextExplicit(tagNum: Int, content: ByteArray): ByteArray = derWrap(0xA0 or tagNum, content)
    private fun derInteger(value: BigInteger): ByteArray = derWrap(0x02, value.toByteArray())
    private fun derBitString(bytes: ByteArray): ByteArray = derWrap(0x03, byteArrayOf(0x00) + bytes)
    private fun derUtf8String(text: String): ByteArray = derWrap(0x0C, text.toByteArray(Charsets.UTF_8))

    private fun derUtcTime(date: Date): ByteArray {
        val fmt = SimpleDateFormat("yyMMddHHmmss'Z'").apply {
            timeZone = TimeZone.getTimeZone("UTC")
        }
        return derWrap(0x17, fmt.format(date).toByteArray(Charsets.US_ASCII))
    }

    private fun derOid(components: IntArray): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(components[0] * 40 + components[1])
        for (i in 2 until components.size) {
            var v = components[i]
            val stack = ArrayList<Int>()
            stack.add(v and 0x7F)
            v = v ushr 7
            while (v > 0) {
                stack.add((v and 0x7F) or 0x80)
                v = v ushr 7
            }
            for (j in stack.lastIndex downTo 0) {
                out.write(stack[j])
            }
        }
        return derWrap(0x06, out.toByteArray())
    }
}
