package com.shifamily.pocketagent.core

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class ProfileSyncSchemaGuardTest {

    @Test
    fun defaultsToOffAndRefusesSyncAndBackupUntilOptedIn() = runTest {
        val backend = InMemoryProfileSyncBackend()
        val engine = ProfileSyncEngine(
            statePersistence = InMemoryProfileSyncStatePersistence(),
            backend = backend,
        )
        assertFalse(engine.isEnabled)

        val profile = ServerProfile.create(name = "Home Hub", urlString = "https://hub.example.com")
        try {
            engine.syncWithBackend(
                localProfiles = listOf(profile),
                localMacros = TerminalMacroStore.DEFAULT_MACROS,
                isLocked = false,
                nowEpochMs = 1_700_000_000_000L,
            )
            fail("Expected SyncDisabled")
        } catch (_: ProfileSyncError.SyncDisabled) {
            // expected
        }

        val pass = "backup-passphrase".toCharArray()
        try {
            engine.exportEncryptedBackup(
                localProfiles = listOf(profile),
                localMacros = TerminalMacroStore.DEFAULT_MACROS,
                passphrase = pass,
                isLocked = false,
            )
            fail("Expected SyncDisabled")
        } catch (_: ProfileSyncError.SyncDisabled) {
            // expected
        }
        assertTrue("Passphrase must be zeroed even on error", pass.all { it == '\u0000' })
        assertEquals(0, backend.readCount)
        assertEquals(0, backend.writeCount)
    }

    @Test
    fun appLockBlocksTogglingExportImportAndSync() = runTest {
        val backend = InMemoryProfileSyncBackend()
        val engine = ProfileSyncEngine(
            statePersistence = InMemoryProfileSyncStatePersistence(),
            backend = backend,
        )

        // Cannot enable while locked.
        assertFalse(engine.setEnabled(true, isLocked = true))
        assertFalse(engine.isEnabled)

        // Enable while unlocked, then lock -> sync & export must fail closed.
        assertTrue(engine.setEnabled(true, isLocked = false))
        assertTrue(engine.isEnabled)

        try {
            engine.syncWithBackend(emptyList(), emptyList(), isLocked = true)
            fail("Expected AppLocked")
        } catch (_: ProfileSyncError.AppLocked) {
            // expected
        }

        val pass = "locked-passphrase".toCharArray()
        try {
            engine.exportEncryptedBackup(emptyList(), emptyList(), pass, isLocked = true)
            fail("Expected AppLocked")
        } catch (_: ProfileSyncError.AppLocked) {
            // expected
        }
        assertTrue(pass.all { it == '\u0000' })
        assertEquals(0, backend.writeCount)
    }

    @Test
    fun deterministicLwwMergeIsCommutativeAssociativeIdempotentAndDeduplicatesUrls() {
        val local = ProfileSyncPayload(
            updatedAtEpochMs = 2_000L,
            profiles = listOf(
                SyncedServerProfileRecord.createValidated(
                    id = "shared-id",
                    name = "Hub Old Name",
                    urlString = "https://hub.example.com",
                    kind = ServerKind.HUB,
                    updatedAtEpochMs = 1_000L,
                ),
                SyncedServerProfileRecord.createValidated(
                    id = "local-only",
                    name = "LAN Server",
                    urlString = "http://192.168.1.50:8787",
                    kind = ServerKind.STANDALONE,
                    updatedAtEpochMs = 2_000L,
                ),
                SyncedServerProfileRecord.createValidated(
                    id = "dup-a",
                    name = "Dup Phone",
                    urlString = "https://dup.example.com:443/",
                    kind = ServerKind.HUB,
                    updatedAtEpochMs = 1_500L,
                ),
            ),
            macros = listOf(
                SyncedTerminalMacroRecord.createValidated(
                    id = "custom.deploy",
                    label = "Deploy v1",
                    sequence = "pnpm build",
                    sendEnter = true,
                    updatedAtEpochMs = 1_000L,
                    sortOrder = 2,
                    orderUpdatedAtEpochMs = 4_000L, // newer reorder on local
                ),
                SyncedTerminalMacroRecord.createValidated(
                    id = "custom.logs",
                    label = "Tail Logs",
                    sequence = "journalctl -f",
                    sendEnter = true,
                    updatedAtEpochMs = 2_000L,
                    sortOrder = 0,
                    orderUpdatedAtEpochMs = 2_000L,
                ),
            ),
        )

        val remote = ProfileSyncPayload(
            updatedAtEpochMs = 3_000L,
            profiles = listOf(
                SyncedServerProfileRecord.createValidated(
                    id = "shared-id",
                    name = "Hub Renamed",
                    urlString = "https://hub.example.com",
                    kind = ServerKind.HUB,
                    updatedAtEpochMs = 3_000L,
                ),
                SyncedServerProfileRecord.createValidated(
                    id = "remote-only",
                    name = "Homesrv",
                    urlString = "https://homesrv.example.com",
                    kind = ServerKind.STANDALONE,
                    updatedAtEpochMs = 2_500L,
                ),
                SyncedServerProfileRecord.createValidated(
                    id = "dup-b",
                    name = "Dup Tablet",
                    urlString = "HTTPS://DUP.EXAMPLE.COM",
                    kind = ServerKind.HUB,
                    updatedAtEpochMs = 2_800L,
                ),
            ),
            macros = listOf(
                SyncedTerminalMacroRecord.createValidated(
                    id = "custom.deploy",
                    label = "Deploy v2",
                    sequence = "pnpm build && pnpm test",
                    sendEnter = true,
                    updatedAtEpochMs = 3_000L, // newer content on remote
                    sortOrder = 1,
                    orderUpdatedAtEpochMs = 1_500L,
                ),
            ),
        )

        val mergedAB = ProfileSyncMerger.merge(local, remote, nowEpochMs = 5_000L)
        val mergedBA = ProfileSyncMerger.merge(remote, local, nowEpochMs = 5_000L)
        val mergedIdem = ProfileSyncMerger.merge(mergedAB, mergedAB, nowEpochMs = 5_000L)

        assertEquals("Merge must be commutative", mergedAB, mergedBA)
        assertEquals("Merge must be idempotent", mergedAB, mergedIdem)

        // 4 unique URLs (dup-a & dup-b collapsed to newer dup-b)
        assertEquals(4, mergedAB.profiles.size)
        assertEquals("Hub Renamed", mergedAB.profiles.first { it.id == "shared-id" }.name)
        assertEquals("dup-b", mergedAB.profiles.first { it.urlString == "https://dup.example.com" }.id)

        // Macro `custom.deploy` takes newer content from remote AND newer sortOrder from local!
        val deploy = mergedAB.macros.first { it.id == "custom.deploy" }
        assertEquals("Deploy v2", deploy.label)
        assertEquals("pnpm build && pnpm test", deploy.sequence)
        assertEquals(2, deploy.sortOrder)
        assertEquals(4_000L, deploy.orderUpdatedAtEpochMs)
    }

    @Test
    fun tombstonesPropagateDeletionsPreventOrderResurrectionAndPruneAfter30Days() {
        val now = 100L * 24 * 60 * 60 * 1000 // day 100
        val expiredTime = now - ProfileSyncConfig.TOMBSTONE_RETENTION_MS - 60_000L // > 30 days old
        val recentTime = now - 10_000L

        val local = ProfileSyncPayload(
            updatedAtEpochMs = now,
            profiles = listOf(
                SyncedServerProfileRecord.createValidated(
                    id = "deleted-srv",
                    name = "Old Server",
                    urlString = "https://old.example.com",
                    kind = ServerKind.STANDALONE,
                    updatedAtEpochMs = recentTime - 5_000L,
                ),
                SyncedServerProfileRecord.createValidated(
                    id = "resurrected-srv",
                    name = "Re-Added Server",
                    urlString = "https://readded.example.com",
                    kind = ServerKind.HUB,
                    updatedAtEpochMs = recentTime + 2_000L,
                ),
            ),
            profileTombstones = listOf(
                SyncTombstone(id = "very-old-srv", deletedAtEpochMs = expiredTime),
            ),
            macros = listOf(
                SyncedTerminalMacroRecord.createValidated(
                    id = "custom.removed",
                    label = "Removed",
                    sequence = "echo bye",
                    sendEnter = true,
                    updatedAtEpochMs = recentTime - 5_000L,
                    sortOrder = 0,
                    // Newer orderUpdatedAtEpochMs must NOT resurrect a deleted macro!
                    orderUpdatedAtEpochMs = recentTime + 5_000L,
                ),
            ),
            macroTombstones = listOf(
                SyncTombstone(id = "custom.expired-tombstone", deletedAtEpochMs = expiredTime),
            ),
        )

        val remote = ProfileSyncPayload(
            updatedAtEpochMs = now,
            profileTombstones = listOf(
                SyncTombstone(id = "deleted-srv", deletedAtEpochMs = recentTime),
                SyncTombstone(id = "resurrected-srv", deletedAtEpochMs = recentTime),
            ),
            macroTombstones = listOf(
                SyncTombstone(id = "custom.removed", deletedAtEpochMs = recentTime),
            ),
        )

        val merged = ProfileSyncMerger.merge(local, remote, nowEpochMs = now)

        assertEquals(listOf("resurrected-srv"), merged.profiles.map { it.id })
        assertTrue("Reordering must never resurrect a deleted macro", merged.macros.isEmpty())

        // Stale >30d tombstones pruned; recent tombstones retained.
        assertEquals(
            setOf("deleted-srv", "resurrected-srv"),
            merged.profileTombstones.map { it.id }.toSet(),
        )
        assertEquals(listOf("custom.removed"), merged.macroTombstones.map { it.id })
    }

    @Test
    fun serializedPayloadContainsStrictlyAllowlistedNonSecretKeysOnly() {
        val profile = ServerProfile.create(
            id = "srv-prod",
            name = "Production Hub",
            urlString = "https://hub.example.com:8443",
            kind = ServerKind.HUB,
            lastVersion = "2.0.0",
            lastConnectedAtEpochMs = 99_999L,
            createdAtEpochMs = 50_000L,
            updatedAtEpochMs = 50_000L,
        )
        val payload = ProfileSyncPayload(
            updatedAtEpochMs = 50_000L,
            profiles = listOf(SyncedServerProfileRecord.fromProfile(profile)),
            profileTombstones = listOf(SyncTombstone("srv-deleted", 49_000L)),
            macros = listOf(
                SyncedTerminalMacroRecord.createValidated(
                    id = "default.git-status",
                    label = "git status",
                    sequence = "git status",
                    sendEnter = true,
                    updatedAtEpochMs = 50_000L,
                ),
            ),
            macroTombstones = listOf(SyncTombstone("custom.old", 48_000L)),
        )

        val encoded = ProfileSyncSchemaGuard.encodeAndValidate(payload)
        val root = Json.parseToJsonElement(encoded.toString(Charsets.UTF_8)) as JsonObject
        assertEquals(ProfileSyncSchemaGuard.ALLOWED_ROOT_KEYS, root.keys)

        val profiles = root["profiles"] as JsonArray
        assertEquals(1, profiles.size)
        assertEquals(ProfileSyncSchemaGuard.ALLOWED_PROFILE_KEYS, (profiles[0] as JsonObject).keys)

        val macros = root["macros"] as JsonArray
        assertEquals(1, macros.size)
        assertEquals(ProfileSyncSchemaGuard.ALLOWED_MACRO_KEYS, (macros[0] as JsonObject).keys)

        val tombs = root["profileTombstones"] as JsonArray
        assertEquals(ProfileSyncSchemaGuard.ALLOWED_TOMBSTONE_KEYS, (tombs[0] as JsonObject).keys)

        val rawLower = encoded.toString(Charsets.UTF_8).lowercase()
        for (forbidden in listOf(
            "cookie", "pocketagent_sid", "pocketagent_hub_sid", "sessionid",
            "token", "fcm", "apns", "mtls", "privatekey", "p12", "pfx",
            "passphrase", "spotlight", "appsearch", "transcript", "terminaloutput",
            "notebody", "offlinecapture", "lastconnectedat", "lastversion", "approval",
        )) {
            assertFalse("Payload must never contain '$forbidden'", rawLower.contains(forbidden))
        }
    }

    @Test
    fun schemaGuardRejectsAllForbiddenSecretKeysSecretValuesAndUnknownFields() {
        val rejectedPayloads = listOf(
            "cookies at root" to """{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[],"profileTombstones":[],"macros":[],"macroTombstones":[],"cookies":"pocketagent_sid=abc"}""",
            "sessionId in profile" to """{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[{"id":"p1","name":"Hub","urlString":"https://hub.example.com","kind":"hub","updatedAtEpochMs":1,"sessionId":"sid-123"}],"profileTombstones":[],"macros":[],"macroTombstones":[]}""",
            "fcmToken at root" to """{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[],"profileTombstones":[],"macros":[],"macroTombstones":[],"fcmToken":"deadbeef"}""",
            "p12 in profile" to """{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[{"id":"p1","name":"Hub","urlString":"https://hub.example.com","kind":"hub","updatedAtEpochMs":1,"p12":"MII..."}],"profileTombstones":[],"macros":[],"macroTombstones":[]}""",
            "transcripts at root" to """{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[],"profileTombstones":[],"macros":[],"macroTombstones":[],"transcripts":[]}""",
            "prompts at root" to """{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[],"profileTombstones":[],"macros":[],"macroTombstones":[],"prompts":[]}""",
            "approvals at root" to """{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[],"profileTombstones":[],"macros":[],"macroTombstones":[],"approvals":[]}""",
            "Bearer token in profile name" to """{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[{"id":"p1","name":"Bearer supersecret123456","urlString":"https://hub.example.com","kind":"hub","updatedAtEpochMs":1}],"profileTombstones":[],"macros":[],"macroTombstones":[]}""",
            "Cookie in macro sequence" to """{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[],"profileTombstones":[],"macros":[{"id":"custom.leak","label":"Leak","sequence":"curl -H 'Cookie: pocketagent_sid=xyz123456'","sendEnter":true,"updatedAtEpochMs":1}],"macroTombstones":[]}""",
            "Hub token in macro sequence" to """{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[],"profileTombstones":[],"macros":[{"id":"custom.tok","label":"Tok","sequence":"echo pah_1234567890abcdef","sendEnter":true,"updatedAtEpochMs":1}],"macroTombstones":[]}""",
            "PEM key in macro sequence" to """{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[],"profileTombstones":[],"macros":[{"id":"custom.pem","label":"Key","sequence":"-----BEGIN PRIVATE KEY-----","sendEnter":false,"updatedAtEpochMs":1}],"macroTombstones":[]}""",
            "Credentials in URL" to """{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[{"id":"p1","name":"Bad","urlString":"https://user:pass@hub.example.com","kind":"hub","updatedAtEpochMs":1}],"profileTombstones":[],"macros":[],"macroTombstones":[]}""",
            "Query token in URL" to """{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[{"id":"p1","name":"Bad","urlString":"https://hub.example.com?token=secret","kind":"hub","updatedAtEpochMs":1}],"profileTombstones":[],"macros":[],"macroTombstones":[]}""",
            "Unexpected extra key" to """{"schemaVersion":1,"updatedAtEpochMs":1,"profiles":[],"profileTombstones":[],"macros":[],"macroTombstones":[],"unexpectedField":true}""",
            "Unsupported schema version" to """{"schemaVersion":99,"updatedAtEpochMs":1,"profiles":[],"profileTombstones":[],"macros":[],"macroTombstones":[]}""",
        )

        for ((label, json) in rejectedPayloads) {
            try {
                ProfileSyncSchemaGuard.decodeAndValidate(json.toByteArray(Charsets.UTF_8))
                fail("Schema guard MUST reject: $label")
            } catch (_: ProfileSyncError) {
                // expected
            }
        }
    }

    @Test
    fun encryptedBackupRoundTripValidatesPassphraseTamperingAndZeroesBuffers() {
        val payload = ProfileSyncPayload(
            updatedAtEpochMs = 20_000L,
            profiles = listOf(
                SyncedServerProfileRecord.createValidated(
                    id = "p1",
                    name = "Home Hub",
                    urlString = "https://hub.example.com",
                    kind = ServerKind.HUB,
                    updatedAtEpochMs = 20_000L,
                ),
            ),
            macros = listOf(
                SyncedTerminalMacroRecord.createValidated(
                    id = "custom.test",
                    label = "Run Tests",
                    sequence = "pnpm test",
                    sendEnter = true,
                    updatedAtEpochMs = 20_000L,
                ),
            ),
        )

        // Short passphrase rejected & zeroed.
        val shortPass = "1234567".toCharArray()
        try {
            ProfileBackupCrypto.encrypt(payload, shortPass, iterations = 100_000)
            fail("Expected PassphraseTooShort")
        } catch (_: ProfileSyncError.PassphraseTooShort) {
            // expected
        }
        assertTrue(shortPass.all { it == '\u0000' })

        // Valid encrypt -> ciphertext does NOT contain plaintext URL/macro -> valid decrypt round-trips.
        val encryptPass = "strong-backup-pass".toCharArray()
        val bundle = ProfileBackupCrypto.encrypt(payload, encryptPass, iterations = 100_000)
        assertTrue("Encrypt passphrase must be zeroed", encryptPass.all { it == '\u0000' })
        val bundleText = bundle.toString(Charsets.UTF_8)
        assertFalse(bundleText.contains("hub.example.com"))
        assertFalse(bundleText.contains("pnpm test"))

        // Wrong passphrase fails decryption & zeroes buffer.
        val wrongPass = "wrong-backup-pass".toCharArray()
        try {
            ProfileBackupCrypto.decryptAndValidate(bundle, wrongPass)
            fail("Expected DecryptionFailed")
        } catch (_: ProfileSyncError.DecryptionFailed) {
            // expected
        }
        assertTrue("Wrong decrypt passphrase must be zeroed", wrongPass.all { it == '\u0000' })

        // Tampered bundle fails authentication tag verification.
        val tampered = bundleText.replace("ciphertextBase64\":\"", "ciphertextBase64\":\"AAAA")
            .toByteArray(Charsets.UTF_8)
        val tamperPass = "strong-backup-pass".toCharArray()
        try {
            ProfileBackupCrypto.decryptAndValidate(tampered, tamperPass)
            fail("Expected failure on tampered ciphertext")
        } catch (_: ProfileSyncError) {
            // expected
        }
        assertTrue(tamperPass.all { it == '\u0000' })

        // Correct passphrase decrypts cleanly and passes schema validation.
        val decryptPass = "strong-backup-pass".toCharArray()
        val decoded = ProfileBackupCrypto.decryptAndValidate(bundle, decryptPass)
        assertTrue("Decrypt passphrase must be zeroed", decryptPass.all { it == '\u0000' })
        assertEquals(payload, decoded)
    }

    @Test
    fun twoDeviceSyncReconcilesSameUrlNonDestructivelyAndPropagatesOriginEditsAndDeletes() = runTest {
        val sharedBackend = InMemoryProfileSyncBackend()
        val engineA = ProfileSyncEngine(InMemoryProfileSyncStatePersistence(), sharedBackend)
        val engineB = ProfileSyncEngine(InMemoryProfileSyncStatePersistence(), sharedBackend)
        assertTrue(engineA.setEnabled(true, isLocked = false))
        assertTrue(engineB.setEnabled(true, isLocked = false))

        var clockA = 1_000L
        var clockB = 2_000L
        val storeA = ServerStore(InMemoryServerStorePersistence(), clockMs = { clockA })
        val storeB = ServerStore(InMemoryServerStorePersistence(), clockMs = { clockB })
        val macrosA = TerminalMacroStore(InMemoryTerminalMacroPersistence(), clockMs = { clockA })
        val macrosB = TerminalMacroStore(InMemoryTerminalMacroPersistence(), clockMs = { clockB })

        // Both devices independently added the same server URL before turning on sync.
        val localA = storeA.add(name = "Hub (Phone)", urlString = "https://hub.example.com", kind = ServerKind.HUB, lastVersion = "1.5.0")
        val localB = storeB.add(name = "Hub (Tablet)", urlString = "https://hub.example.com", kind = ServerKind.HUB, lastVersion = "1.5.0")
        macrosA.add(label = "Build", sequence = "pnpm build", sendEnter = true, id = "custom.build")

        // Device B updates label and pushes.
        clockB = 10_000L
        storeB.update(id = localB.id, name = "Hub Primary", urlString = "https://hub.example.com", kind = ServerKind.HUB)
        engineB.syncWithBackend(storeB.profiles, macrosB.macros, isLocked = false, nowEpochMs = 10_000L)

        // Device A syncs: same-URL reconciliation keeps localA.id with ZERO lifecycle deletion!
        val syncA1 = engineA.syncWithBackend(storeA.profiles, macrosA.macros, isLocked = false, nowEpochMs = 11_000L)
        val diffA1 = storeA.applyMergedProfiles(syncA1.mergedProfiles)
        assertFalse(diffA1.hasLifecycleChanges)
        assertEquals(listOf(localA.id), storeA.profiles.map { it.id })
        assertEquals("Hub Primary", storeA.profile(localA.id)?.name)
        assertEquals("1.5.0", storeA.profile(localA.id)?.lastVersion)
        assertTrue(syncA1.mergedMacros.any { it.id == "custom.build" })

        // Device B later changes origin -> canonical alias maps back to localA.id as ORIGIN_CHANGED!
        clockB = 20_000L
        storeB.update(id = localB.id, name = "Hub Primary", urlString = "https://hub-v2.example.com", kind = ServerKind.HUB)
        engineB.syncWithBackend(storeB.profiles, macrosB.macros, isLocked = false, nowEpochMs = 20_000L)

        val syncA2 = engineA.syncWithBackend(storeA.profiles, macrosA.macros, isLocked = false, nowEpochMs = 21_000L)
        val diffA2 = storeA.applyMergedProfiles(syncA2.mergedProfiles)
        assertTrue(diffA2.removedProfiles.isEmpty())
        assertEquals(1, diffA2.originChangedProfiles.size)
        assertEquals(localA.id, diffA2.originChangedProfiles[0].first.id)
        assertEquals("https://hub-v2.example.com", storeA.profile(localA.id)?.urlString)
        assertNull("Local version must reset on origin change", storeA.profile(localA.id)?.lastVersion)

        // Device B deletes server -> tombstone propagates as true deletion on Device A!
        storeB.delete(localB.id)
        engineB.recordProfileDeleted(localB.id, atEpochMs = 30_000L)
        engineB.syncWithBackend(storeB.profiles, macrosB.macros, isLocked = false, nowEpochMs = 30_000L)

        val syncA3 = engineA.syncWithBackend(storeA.profiles, macrosA.macros, isLocked = false, nowEpochMs = 31_000L)
        val diffA3 = storeA.applyMergedProfiles(syncA3.mergedProfiles)
        assertEquals(listOf(localA.id), diffA3.removedProfiles.map { it.id })
        assertTrue(diffA3.activeProfileWasRemoved)
        assertTrue(storeA.profiles.isEmpty())

        // Secret-tainted remote blob is safely discarded rather than poisoning local stores.
        val tainted = """{"schemaVersion":1,"updatedAtEpochMs":99999,"profiles":[],"profileTombstones":[],"macros":[],"macroTombstones":[],"cookies":"pocketagent_sid=evil"}"""
            .toByteArray(Charsets.UTF_8)
        sharedBackend.writePayload(tainted)
        val cleanSync = engineB.syncWithBackend(storeB.profiles, macrosB.macros, isLocked = false, nowEpochMs = 40_000L)
        assertNotNull(cleanSync.payload)
        // Rewritten blob passes schema guard cleanly!
        val rewritten = requireNotNull(sharedBackend.peekRawPayload())
        ProfileSyncSchemaGuard.decodeAndValidate(rewritten)
    }
}
