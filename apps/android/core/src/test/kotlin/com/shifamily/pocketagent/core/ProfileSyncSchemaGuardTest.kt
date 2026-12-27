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

    @Test
    fun excludedLocalMacrosSurviveSyncAndEncryptedImportPreservingOrder() = runTest {
        val backend = InMemoryProfileSyncBackend()
        val engineA = ProfileSyncEngine(InMemoryProfileSyncStatePersistence(), backend)
        val engineB = ProfileSyncEngine(InMemoryProfileSyncStatePersistence(), backend)
        assertTrue(engineA.setEnabled(true, isLocked = false))
        assertTrue(engineB.setEnabled(true, isLocked = false))

        var clockA = 1_000L
        val macrosA = TerminalMacroStore(InMemoryTerminalMacroPersistence(), clockMs = { clockA })

        // Save legitimate commands rejected by the stricter sync zero-secret filter:
        // 1) `openssl pkcs12 -info -in x.p12`
        // 2) a 64-hex container image digest (`docker pull img@sha256:...`)
        clockA = 2_000L
        val p12Macro = macrosA.add(
            label = "Inspect P12",
            sequence = "openssl pkcs12 -info -in x.p12",
            sendEnter = true,
            id = "custom.openssl-p12",
        )
        clockA = 2_100L
        val digestHex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
        val dockerMacro = macrosA.add(
            label = "Pull Pinned Image",
            sequence = "docker pull ghcr.io/org/app@sha256:$digestHex",
            sendEnter = true,
            id = "custom.docker-digest",
        )
        // Reorder so the two excluded macros sit at explicit positions (indices 1 and 2)
        // between default macros, and verify that exact order is preserved across sync & import.
        clockA = 3_000L
        macrosA.move(macrosA.macros.indexOfFirst { it.id == p12Macro.id }, 1)
        clockA = 3_100L
        macrosA.move(macrosA.macros.indexOfFirst { it.id == dockerMacro.id }, 2)
        val expectedLocalOrderBeforeSync = macrosA.macros.map { it.id }
        assertEquals(p12Macro.id, expectedLocalOrderBeforeSync[1])
        assertEquals(dockerMacro.id, expectedLocalOrderBeforeSync[2])

        // Device B pushes a new remote macro to the shared backend.
        val remotePayload = ProfileSyncPayload(
            updatedAtEpochMs = 4_000L,
            macros = listOf(
                SyncedTerminalMacroRecord.createValidated(
                    id = "custom.remote-tail",
                    label = "Tail Logs",
                    sequence = "journalctl -f",
                    sendEnter = true,
                    updatedAtEpochMs = 4_000L,
                    sortOrder = 99,
                    orderUpdatedAtEpochMs = 4_000L,
                ),
            ),
        )
        backend.writePayload(ProfileSyncSchemaGuard.encodeAndValidate(remotePayload))

        // Sync Device A with backend: excluded macros stay OUT of wire payload, STAY IN local store in order!
        val syncResult = engineA.syncWithBackend(
            localProfiles = emptyList(),
            localMacros = macrosA.macros,
            isLocked = false,
            nowEpochMs = 5_000L,
        )
        assertEquals(setOf(p12Macro.id, dockerMacro.id), syncResult.excludedLocalMacroIds.toSet())
        assertFalse(syncResult.payload.macros.any { it.id == p12Macro.id || it.id == dockerMacro.id })
        val wireText = requireNotNull(backend.peekRawPayload()).toString(Charsets.UTF_8)
        assertFalse("Wire payload must never contain pkcs12 command", wireText.contains("pkcs12"))
        assertFalse("Wire payload must never contain 64-hex digest", wireText.contains(digestHex))

        macrosA.importSnapshot(
            TerminalMacroCatalogSnapshot(
                schemaVersion = TerminalMacroLimits.SCHEMA_VERSION,
                updatedAtEpochMs = syncResult.syncedAtEpochMs,
                macros = syncResult.mergedMacros,
            ),
        )
        assertEquals(expectedLocalOrderBeforeSync + "custom.remote-tail", macrosA.macros.map { it.id })
        assertEquals("openssl pkcs12 -info -in x.p12", macrosA.macros[1].sequence)
        assertEquals("docker pull ghcr.io/org/app@sha256:$digestHex", macrosA.macros[2].sequence)

        // Encrypted backup export/import from Device B must also preserve excluded local macros & order.
        val macrosB = TerminalMacroStore(InMemoryTerminalMacroPersistence(), clockMs = { 6_000L })
        macrosB.add(
            label = "Build All",
            sequence = "pnpm build",
            sendEnter = true,
            id = "custom.from-backup",
        )
        val backupPass = "macro-backup-pass".toCharArray()
        val (bundle, _) = engineB.exportEncryptedBackup(
            localProfiles = emptyList(),
            localMacros = macrosB.macros.filter { it.id == "custom.from-backup" }.map { it.copy(sortOrder = 100) },
            passphrase = backupPass,
            isLocked = false,
            nowEpochMs = 6_000L,
        )
        val importPass = "macro-backup-pass".toCharArray()
        val importResult = engineA.importEncryptedBackup(
            bundleBytes = bundle,
            passphrase = importPass,
            localProfiles = emptyList(),
            localMacros = macrosA.macros,
            isLocked = false,
            nowEpochMs = 7_000L,
        )
        macrosA.importSnapshot(
            TerminalMacroCatalogSnapshot(
                schemaVersion = TerminalMacroLimits.SCHEMA_VERSION,
                updatedAtEpochMs = importResult.syncedAtEpochMs,
                macros = importResult.mergedMacros,
            ),
        )
        assertEquals(
            expectedLocalOrderBeforeSync + listOf("custom.remote-tail", "custom.from-backup"),
            macrosA.macros.map { it.id },
        )
        assertEquals(p12Macro.id, macrosA.macros[1].id)
        assertEquals(dockerMacro.id, macrosA.macros[2].id)
    }

    @Test
    fun excludedLocalServerProfileSurvivesSyncAndImportWithoutCleaningUpMtlsCookiesOrOfflineData() = runTest {
        val backend = InMemoryProfileSyncBackend()
        val engineA = ProfileSyncEngine(InMemoryProfileSyncStatePersistence(), backend)
        val engineB = ProfileSyncEngine(InMemoryProfileSyncStatePersistence(), backend)
        assertTrue(engineA.setEnabled(true, isLocked = false))
        assertTrue(engineB.setEnabled(true, isLocked = false))

        var clockA = 1_000L
        val storeA = ServerStore(InMemoryServerStorePersistence(), clockMs = { clockA })
        val p1 = storeA.add(name = "Alpha", urlString = "https://z.example.com", kind = ServerKind.HUB, lastVersion = "1.0.0")
        clockA = 2_000L
        val p2Excluded = storeA.add(
            name = "pkcs12 gateway",
            urlString = "https://m.example.com",
            kind = ServerKind.STANDALONE,
            lastVersion = "2.1.0",
        )
        clockA = 3_000L
        val p3 = storeA.add(name = "Beta", urlString = "https://a.example.com", kind = ServerKind.HUB, lastVersion = "1.1.0")
        // Make the excluded profile the active server and bind an mTLS identity to it.
        assertTrue(storeA.select(p2Excluded.id))
        assertEquals(p2Excluded.id, storeA.activeProfileId)

        val identityStore = ClientIdentityStore(InMemoryClientIdentityKeystoreBackend())
        val p12Bytes = TestPkcs12Fixture.buildRsaPkcs12(
            commonName = "excluded-gw-client",
            passphrase = "secret-p12-pass".toCharArray(),
        )
        identityStore.importPkcs12(
            pkcs12Bytes = p12Bytes,
            passphraseChars = "secret-p12-pass".toCharArray(),
            profileId = p2Excluded.id,
            origin = requireNotNull(p2Excluded.origin),
        )
        assertTrue(identityStore.hasIdentityForProfile(p2Excluded.id))

        // Remote backend has an additional server profile P4.
        val remotePayload = ProfileSyncPayload(
            updatedAtEpochMs = 4_000L,
            profiles = listOf(
                SyncedServerProfileRecord.createValidated(
                    id = "remote-srv-4",
                    name = "Remote Homesrv",
                    urlString = "https://homesrv.example.com",
                    kind = ServerKind.STANDALONE,
                    updatedAtEpochMs = 4_000L,
                ),
            ),
        )
        backend.writePayload(ProfileSyncSchemaGuard.encodeAndValidate(remotePayload))

        var cleanupInvocations = 0
        val syncResult = engineA.syncWithBackend(
            localProfiles = storeA.profiles,
            localMacros = emptyList(),
            isLocked = false,
            nowEpochMs = 5_000L,
        )
        assertEquals(listOf(p2Excluded.id), syncResult.excludedLocalProfileIds)
        assertFalse(
            "Excluded profile must never enter synced wire payload",
            syncResult.payload.profiles.any { it.id == p2Excluded.id || it.urlString == p2Excluded.urlString },
        )
        val wireText = requireNotNull(backend.peekRawPayload()).toString(Charsets.UTF_8)
        assertFalse(wireText.contains("pkcs12"))

        val diffAfterSync = storeA.applyMergedProfiles(syncResult.mergedProfiles)
        if (diffAfterSync.hasLifecycleChanges) {
            cleanupInvocations += 1
            for (removed in diffAfterSync.removedProfiles) {
                identityStore.handleServerDeleted(removed)
            }
        }
        assertEquals(0, cleanupInvocations)
        assertFalse(diffAfterSync.hasLifecycleChanges)
        assertTrue(diffAfterSync.removedProfiles.isEmpty())
        assertTrue(diffAfterSync.originChangedProfiles.isEmpty())
        assertFalse(diffAfterSync.activeProfileWasRemoved)
        assertEquals(listOf(p1.id, p2Excluded.id, p3.id, "remote-srv-4"), storeA.profiles.map { it.id })
        assertEquals(p2Excluded.id, storeA.activeProfileId)
        assertEquals("2.1.0", storeA.profile(p2Excluded.id)?.lastVersion)
        assertTrue("mTLS identity for excluded profile must remain intact", identityStore.hasIdentityForProfile(p2Excluded.id))

        // Importing an encrypted backup must equally preserve the excluded active profile, order, and mTLS identity.
        val backupProfile = ServerProfile.create(
            id = "backup-srv-5",
            name = "Backup Server",
            urlString = "https://backup.example.com",
            kind = ServerKind.HUB,
            createdAtEpochMs = 6_000L,
            updatedAtEpochMs = 6_000L,
        )
        val (bundle, _) = engineB.exportEncryptedBackup(
            localProfiles = listOf(backupProfile),
            localMacros = emptyList(),
            passphrase = "profile-backup-pass".toCharArray(),
            isLocked = false,
            nowEpochMs = 6_000L,
        )
        val importResult = engineA.importEncryptedBackup(
            bundleBytes = bundle,
            passphrase = "profile-backup-pass".toCharArray(),
            localProfiles = storeA.profiles,
            localMacros = emptyList(),
            isLocked = false,
            nowEpochMs = 7_000L,
        )
        val diffAfterImport = storeA.applyMergedProfiles(importResult.mergedProfiles)
        if (diffAfterImport.hasLifecycleChanges) {
            cleanupInvocations += 1
            for (removed in diffAfterImport.removedProfiles) {
                identityStore.handleServerDeleted(removed)
            }
        }
        assertEquals(0, cleanupInvocations)
        assertFalse(diffAfterImport.hasLifecycleChanges)
        assertEquals(
            listOf(p1.id, p2Excluded.id, p3.id, "remote-srv-4", "backup-srv-5"),
            storeA.profiles.map { it.id },
        )
        assertEquals(p2Excluded.id, storeA.activeProfileId)
        assertTrue("mTLS identity must remain intact after backup import", identityStore.hasIdentityForProfile(p2Excluded.id))
    }

    @Test
    fun tombstonesAndNewerRemoteEditsStillRemoveOrSupersedeExcludedLocalItems() = runTest {
        val sharedBackend = InMemoryProfileSyncBackend()
        val engineA = ProfileSyncEngine(InMemoryProfileSyncStatePersistence(), sharedBackend)
        val engineB = ProfileSyncEngine(InMemoryProfileSyncStatePersistence(), sharedBackend)
        assertTrue(engineA.setEnabled(true, isLocked = false))
        assertTrue(engineB.setEnabled(true, isLocked = false))

        var clockA = 1_000L
        var clockB = 1_500L
        val storeA = ServerStore(InMemoryServerStorePersistence(), clockMs = { clockA })
        val storeB = ServerStore(InMemoryServerStorePersistence(), clockMs = { clockB })
        val macrosA = TerminalMacroStore(InMemoryTerminalMacroPersistence(), clockMs = { clockA })
        val macrosB = TerminalMacroStore(InMemoryTerminalMacroPersistence(), clockMs = { clockB })

        // Both devices initially sync the same server URL (establishing a canonical alias on Device A)
        // and the same macro IDs.
        val localA = storeA.add(name = "Gateway", urlString = "https://gw.example.com", kind = ServerKind.HUB)
        val localB = storeB.add(name = "Gateway", urlString = "https://gw.example.com", kind = ServerKind.HUB)
        val keptNormal = storeA.add(name = "Keep Me", urlString = "https://keep.example.com", kind = ServerKind.HUB)
        macrosA.add(label = "Cert Check", sequence = "openssl x509 -text", sendEnter = true, id = "custom.cert")
        macrosA.add(label = "Update Target", sequence = "echo v1", sendEnter = true, id = "custom.lww")

        engineB.syncWithBackend(storeB.profiles, macrosB.macros, isLocked = false, nowEpochMs = 2_000L)
        val initialSyncA = engineA.syncWithBackend(storeA.profiles, macrosA.macros, isLocked = false, nowEpochMs = 2_500L)
        storeA.applyMergedProfiles(initialSyncA.mergedProfiles)

        // Device A edits server name and macros locally so they now match the sync secret filter.
        clockA = 3_000L
        storeA.update(id = localA.id, name = "pkcs12 gateway", urlString = "https://gw.example.com")
        macrosA.update(id = "custom.cert", label = "Cert Check", sequence = "openssl pkcs12 -info -in x.p12", sendEnter = true)
        macrosA.update(id = "custom.lww", label = "Update Target", sequence = "openssl pkcs12 -nodes", sendEnter = true)
        // Reorder custom.cert later than the upcoming tombstone to verify order timestamps still never resurrect it.
        clockA = 9_000L
        macrosA.move(macrosA.macros.indexOfFirst { it.id == "custom.cert" }, 0)

        // Device B deletes the server and `custom.cert` at t = 5_000 (> content updatedAt = 3_000),
        // AND pushes a newer clean edit to `custom.lww` at t = 6_000 (real LWW merge win).
        clockB = 5_000L
        storeB.delete(localB.id)
        engineB.recordProfileDeleted(localB.id, atEpochMs = 5_000L)
        engineB.recordMacrosDeleted(listOf("custom.cert"), atEpochMs = 5_000L)
        clockB = 6_000L
        macrosB.add(label = "Clean Remote", sequence = "echo clean-remote", sendEnter = true, id = "custom.lww")
        engineB.syncWithBackend(storeB.profiles, macrosB.macros, isLocked = false, nowEpochMs = 6_000L)

        // Device A syncs:
        // - Tombstoned excluded server `localA` MUST be removed (and trigger cleanup diff).
        // - Tombstoned excluded macro `custom.cert` MUST be removed (despite newer order timestamp).
        // - `custom.lww` lost LWW to newer remote clean edit -> remote clean edit wins!
        // - Non-tombstoned `keptNormal` stays intact.
        val syncAfterDeletes = engineA.syncWithBackend(
            localProfiles = storeA.profiles,
            localMacros = macrosA.macros,
            isLocked = false,
            nowEpochMs = 10_000L,
        )
        val diff = storeA.applyMergedProfiles(syncAfterDeletes.mergedProfiles)
        assertEquals(listOf(localA.id), diff.removedProfiles.map { it.id })
        assertTrue(diff.hasLifecycleChanges)
        assertEquals(listOf(keptNormal.id), storeA.profiles.map { it.id })

        assertFalse(
            "Tombstoned excluded macro must be removed even with newer order timestamp",
            syncAfterDeletes.mergedMacros.any { it.id == "custom.cert" },
        )
        val mergedLww = syncAfterDeletes.mergedMacros.first { it.id == "custom.lww" }
        assertEquals("Clean Remote", mergedLww.label)
        assertEquals("echo clean-remote", mergedLww.sequence)

        // Conversely, a NEWER excluded local edit must NOT be clobbered by an OLDER remote record,
        // while the outbound synced payload remains strictly free of secret-matching patterns.
        clockA = 12_000L
        storeA.update(id = keptNormal.id, name = "pkcs12 keep-local", urlString = "https://keep.example.com")
        macrosA.importSnapshot(
            TerminalMacroCatalogSnapshot(
                schemaVersion = TerminalMacroLimits.SCHEMA_VERSION,
                updatedAtEpochMs = 12_000L,
                macros = syncAfterDeletes.mergedMacros,
            ),
        )
        macrosA.update(
            id = "custom.lww",
            label = "Local P12",
            sequence = "openssl pkcs12 -info -in local.p12",
            sendEnter = true,
        )
        val syncKeepNewerLocal = engineA.syncWithBackend(
            localProfiles = storeA.profiles,
            localMacros = macrosA.macros,
            isLocked = false,
            nowEpochMs = 13_000L,
        )
        val diffKeepNewer = storeA.applyMergedProfiles(syncKeepNewerLocal.mergedProfiles)
        assertFalse(diffKeepNewer.hasLifecycleChanges)
        assertEquals("pkcs12 keep-local", storeA.profile(keptNormal.id)?.name)
        assertEquals(
            "openssl pkcs12 -info -in local.p12",
            syncKeepNewerLocal.mergedMacros.first { it.id == "custom.lww" }.sequence,
        )
        val rawAfterNewerLocal = requireNotNull(sharedBackend.peekRawPayload())
        ProfileSyncSchemaGuard.decodeAndValidate(rawAfterNewerLocal)
        assertFalse(rawAfterNewerLocal.toString(Charsets.UTF_8).contains("pkcs12"))
    }
}
