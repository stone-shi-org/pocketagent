package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class ClientIdentityStoreTest {

    @Test
    fun importsRealPkcs12ZeroesPassphraseAndRawBytesAndResolvesOriginCredential() {
        val backend = InMemoryClientIdentityKeystoreBackend()
        var changeNotifications = 0
        val store = ClientIdentityStore(
            backend = backend,
            clockEpochSec = { 1_700_000_000L },
            onIdentitiesChanged = { changeNotifications += 1 },
        )
        val origin = requireNotNull(Origin.fromUrlString("https://zt.example.com:8443"))
        val passphrase = "p12-import-passphrase".toCharArray()
        val p12Bytes = TestPkcs12Fixture.buildRsaPkcs12(
            commonName = "Alice Pixel Phone",
            passphrase = passphrase.copyOf(),
        )

        val metadata = store.importPkcs12(
            pkcs12Bytes = p12Bytes,
            passphraseChars = passphrase,
            profileId = "profile-zt",
            origin = origin,
        )

        // Both mutable input buffers MUST be zeroed immediately after unlock.
        assertTrue("Passphrase CharArray must be zeroed", passphrase.all { it == '\u0000' })
        assertTrue("Raw PKCS#12 bytes must be zeroed", p12Bytes.all { it == 0.toByte() })

        assertEquals("profile-zt", metadata.profileId)
        assertEquals("https://zt.example.com:8443", metadata.originSerialized)
        assertEquals("Alice Pixel Phone", metadata.commonName)
        assertTrue(metadata.sha256FingerprintPrefix.matches(Regex("^[0-9a-f]{4}(:[0-9a-f]{4}){3}$")))
        assertEquals(1_700_000_000L, metadata.importedAtEpochSec)
        assertEquals(1, changeNotifications)

        assertTrue(store.hasIdentity(origin))
        assertTrue(store.hasIdentityForProfile("profile-zt"))
        val cred = requireNotNull(store.credentialForOrigin(origin))
        assertEquals("RSA", cred.privateKey.algorithm)
        assertEquals(1, cred.certificateChain.size)

        // Wrong origin never resolves this credential.
        val otherOrigin = requireNotNull(Origin.fromUrlString("https://other.example.com:8443"))
        assertFalse(store.hasIdentity(otherOrigin))
        assertNull(store.credentialForOrigin(otherOrigin))
    }

    @Test
    fun rejectsInvalidInputsAndIncorrectPassphraseWhileZeroingBuffers() {
        val backend = InMemoryClientIdentityKeystoreBackend()
        val store = ClientIdentityStore(backend = backend)
        val httpsOrigin = requireNotNull(Origin.fromUrlString("https://hub.example.com"))
        val httpOrigin = requireNotNull(Origin.fromUrlString("http://192.168.1.5:8787"))

        // 1. Plain HTTP origin rejected and passphrase zeroed.
        run {
            val pass = "wipe-on-http".toCharArray()
            val raw = byteArrayOf(0x30, 0x01, 0x02)
            try {
                store.importPkcs12(raw, pass, "p1", httpOrigin)
                fail("Expected HttpsRequired")
            } catch (_: MTLSImportError.HttpsRequired) {
                // expected
            }
            assertTrue(pass.all { it == '\u0000' })
            assertTrue(raw.all { it == 0.toByte() })
        }

        // 2. Empty file rejected and passphrase zeroed.
        run {
            val pass = "wipe-on-empty".toCharArray()
            try {
                store.importPkcs12(ByteArray(0), pass, "p1", httpsOrigin)
                fail("Expected EmptyData")
            } catch (_: MTLSImportError.EmptyData) {
                // expected
            }
            assertTrue(pass.all { it == '\u0000' })
        }

        // 3. Oversized file rejected and buffers zeroed.
        run {
            val pass = "wipe-on-large".toCharArray()
            val oversized = ByteArray(ClientIdentityStore.MAX_PKCS12_BYTES + 1) { 0x5A }
            try {
                store.importPkcs12(oversized, pass, "p1", httpsOrigin)
                fail("Expected FileTooLarge")
            } catch (e: MTLSImportError.FileTooLarge) {
                assertEquals(ClientIdentityStore.MAX_PKCS12_BYTES, e.maxBytes)
            }
            assertTrue(pass.all { it == '\u0000' })
            assertTrue(oversized.all { it == 0.toByte() })
        }

        // 4. Wrong passphrase rejected and buffers zeroed.
        run {
            val p12 = TestPkcs12Fixture.buildEcPkcs12("Bob", "correct-pass".toCharArray())
            val wrongPass = "wrong-pass".toCharArray()
            try {
                store.importPkcs12(p12, wrongPass, "p1", httpsOrigin)
                fail("Expected IncorrectPassphrase")
            } catch (_: MTLSImportError.IncorrectPassphrase) {
                // expected
            }
            assertTrue(wrongPass.all { it == '\u0000' })
            assertTrue(p12.all { it == 0.toByte() })
            assertEquals(0, backend.keystoreAliasCount())
        }
    }

    @Test
    fun cleansUpKeystoreEntriesImmediatelyOnServerDeleteAndOriginEdit() {
        val backend = InMemoryClientIdentityKeystoreBackend()
        var changeCount = 0
        val store = ClientIdentityStore(
            backend = backend,
            onIdentitiesChanged = { changeCount += 1 },
        )

        val profile = ServerProfile.create(
            id = "srv-1",
            name = "Zero Trust Hub",
            urlString = "https://zt.example.com:8443",
        )
        val oldOrigin = requireNotNull(profile.origin)
        val oldSpec = MTLSKeystoreAliasSpec.forProfile(profile.id, oldOrigin)

        store.importPkcs12(
            pkcs12Bytes = TestPkcs12Fixture.buildEcPkcs12("Device 1", "pass".toCharArray()),
            passphraseChars = "pass".toCharArray(),
            profileId = profile.id,
            origin = oldOrigin,
        )
        assertTrue(backend.hasKeystoreAlias(oldSpec.keystoreAlias))
        assertEquals(1, changeCount)

        // Same-origin edit (e.g. display name rename or path change) preserves the identity.
        assertFalse(
            store.handleServerOriginChanged(
                profileId = profile.id,
                oldOrigin = oldOrigin,
                newOrigin = oldOrigin,
            ),
        )
        assertTrue(store.hasIdentity(oldOrigin))
        assertTrue(backend.hasKeystoreAlias(oldSpec.keystoreAlias))

        // Origin change WITHOUT re-importing a replacement cert immediately revokes the old entry.
        val newOrigin = requireNotNull(Origin.fromUrlString("https://new-hub.example.com:8443"))
        assertTrue(
            store.handleServerOriginChanged(
                profileId = profile.id,
                oldOrigin = oldOrigin,
                newOrigin = newOrigin,
            ),
        )
        assertFalse(store.hasIdentity(oldOrigin))
        assertFalse(store.hasIdentity(newOrigin))
        assertFalse(backend.hasKeystoreAlias(oldSpec.keystoreAlias))
        assertEquals(0, backend.keystoreAliasCount())
        assertEquals(2, changeCount)

        // Origin change WITH pre-Save replacement import for `newOrigin` preserves the new cert
        // and deletes the superseded old Keystore entry.
        store.importPkcs12(
            pkcs12Bytes = TestPkcs12Fixture.buildEcPkcs12("Old Cert", "pass".toCharArray()),
            passphraseChars = "pass".toCharArray(),
            profileId = profile.id,
            origin = oldOrigin,
        )
        assertTrue(backend.hasKeystoreAlias(oldSpec.keystoreAlias))

        val newSpec = MTLSKeystoreAliasSpec.forProfile(profile.id, newOrigin)
        store.importPkcs12(
            pkcs12Bytes = TestPkcs12Fixture.buildEcPkcs12("New Cert", "pass".toCharArray()),
            passphraseChars = "pass".toCharArray(),
            profileId = profile.id,
            origin = newOrigin,
        )
        assertFalse(backend.hasKeystoreAlias(oldSpec.keystoreAlias))
        assertTrue(backend.hasKeystoreAlias(newSpec.keystoreAlias))

        // Saving the edit sees storedOrigin == newOrigin and preserves the newly imported cert!
        assertFalse(
            store.handleServerOriginChanged(
                profileId = profile.id,
                oldOrigin = oldOrigin,
                newOrigin = newOrigin,
            ),
        )
        assertTrue(store.hasIdentity(newOrigin))
        assertEquals("New Cert", store.metadataForProfile(profile.id)?.commonName)

        // Downgrading to plain HTTP revokes the cert immediately.
        val httpOrigin = requireNotNull(Origin.fromUrlString("http://new-hub.example.com:8787"))
        assertTrue(
            store.handleServerOriginChanged(
                profileId = profile.id,
                oldOrigin = newOrigin,
                newOrigin = httpOrigin,
            ),
        )
        assertFalse(store.hasIdentity(newOrigin))
        assertEquals(0, backend.keystoreAliasCount())

        // Re-import and verify server deletion revokes immediately.
        store.importPkcs12(
            pkcs12Bytes = TestPkcs12Fixture.buildEcPkcs12("Final Cert", "pass".toCharArray()),
            passphraseChars = "pass".toCharArray(),
            profileId = profile.id,
            origin = oldOrigin,
        )
        assertTrue(store.hasIdentity(oldOrigin))
        assertTrue(store.handleServerDeleted(profile))
        assertFalse(store.hasIdentity(oldOrigin))
        assertNull(store.metadataForProfile(profile.id))
        assertEquals(0, backend.keystoreAliasCount())
    }

    @Test
    fun sharedKeystoreAliasReferenceCountingProtectsOtherProfiles() {
        val refA = MTLSStoredIdentityReference("p-a", "shared-alias", "fp-1")
        val refB = MTLSStoredIdentityReference("p-b", "shared-alias", "fp-1")
        val refC = MTLSStoredIdentityReference("p-c", "distinct-alias", "fp-2")

        assertFalse(
            MTLSIdentityLifecyclePolicy.shouldDeleteKeystoreEntry(
                removing = refA,
                allRecords = listOf(refA, refB, refC),
            ),
        )
        assertTrue(
            MTLSIdentityLifecyclePolicy.shouldDeleteKeystoreEntry(
                removing = refC,
                allRecords = listOf(refA, refB, refC),
            ),
        )
        assertTrue(
            MTLSIdentityLifecyclePolicy.shouldDeleteKeystoreEntry(
                removing = refB,
                allRecords = listOf(refB),
            ),
        )

        // Distinct profiles importing certs get distinct Keystore aliases, so deleting A keeps B intact.
        val backend = InMemoryClientIdentityKeystoreBackend()
        val store = ClientIdentityStore(backend = backend)
        val originA = requireNotNull(Origin.fromUrlString("https://a.example.com"))
        val originB = requireNotNull(Origin.fromUrlString("https://b.example.com"))
        val sharedP12 = TestPkcs12Fixture.buildEcPkcs12("Corp Device", "pass".toCharArray())

        store.importPkcs12(sharedP12.copyOf(), "pass".toCharArray(), "p-a", originA)
        store.importPkcs12(sharedP12.copyOf(), "pass".toCharArray(), "p-b", originB)
        assertEquals(2, backend.keystoreAliasCount())

        store.removeIdentity("p-a")
        assertFalse(store.hasIdentity(originA))
        assertTrue(store.hasIdentity(originB))
        assertNotNull(store.credentialForOrigin(originB))
        assertEquals(1, backend.keystoreAliasCount())

        store.removeAllIdentities()
        assertFalse(store.hasIdentity(originB))
        assertEquals(0, backend.keystoreAliasCount())
    }
}
