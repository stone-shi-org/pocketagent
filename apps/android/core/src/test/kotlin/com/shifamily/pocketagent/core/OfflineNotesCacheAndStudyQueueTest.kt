package com.shifamily.pocketagent.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.security.MessageDigest

class OfflineNotesCacheAndStudyQueueTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    /**
     * Deterministic AEAD-like test cipher verifying encryption-at-rest and strict AAD
     * authentication without requiring Android Keystore in pure-JVM `:core:test`.
     */
    private class TestAeadCipher : OfflineNotesCipher {
        override fun encrypt(plaintext: ByteArray, associatedData: ByteArray): ByteArray {
            val mask = keyStream(associatedData, plaintext.size)
            val cipherBytes = ByteArray(plaintext.size) { i -> (plaintext[i].toInt() xor mask[i].toInt()).toByte() }
            val tag = computeTag(associatedData, cipherBytes)
            return tag + cipherBytes
        }

        override fun decrypt(ciphertext: ByteArray, associatedData: ByteArray): ByteArray {
            require(ciphertext.size >= 16) { "Truncated ciphertext" }
            val tag = ciphertext.copyOfRange(0, 16)
            val body = ciphertext.copyOfRange(16, ciphertext.size)
            val expected = computeTag(associatedData, body)
            require(tag.contentEquals(expected)) { "AAD/tag mismatch" }
            val mask = keyStream(associatedData, body.size)
            return ByteArray(body.size) { i -> (body[i].toInt() xor mask[i].toInt()).toByte() }
        }

        private fun keyStream(aad: ByteArray, length: Int): ByteArray {
            val out = ByteArray(length)
            var offset = 0
            var counter = 0
            while (offset < length) {
                val digest = MessageDigest.getInstance("SHA-256").apply {
                    update("test-key:".toByteArray())
                    update(aad)
                    update(counter.toString().toByteArray())
                }.digest()
                val copyLen = minOf(digest.size, length - offset)
                System.arraycopy(digest, 0, out, offset, copyLen)
                offset += copyLen
                counter += 1
            }
            return out
        }

        private fun computeTag(aad: ByteArray, body: ByteArray): ByteArray =
            MessageDigest.getInstance("SHA-256").apply {
                update("tag:".toByteArray())
                update(aad)
                update(body)
            }.digest().copyOf(16)
    }

    private fun makeRequest(
        path: String = "study/lesson-1.md",
        title: String = "Lesson 1",
        markdown: String = "# Lesson 1\n\nBody text.",
        version: String? = "abcdef1234567890",
        mastery: Int? = 2,
    ): OfflineNoteSyncRequest = OfflineNoteSyncRequest(
        serverId = "srv-1",
        hostId = null,
        vaultId = "v-main",
        vaultName = "Main Vault",
        path = path,
        title = title,
        markdown = markdown,
        version = version,
        mastery = mastery,
        lastReviewed = "2026-12-20",
        nextReview = "2026-12-27",
        track = "systems",
        trackTitle = "Distributed Systems",
        updatedAtMs = 1_766_000_000_000L,
    )

    @Test
    fun defaultOffToggleWritesZeroFilesAndToggleOffWipesImmediately() {
        val root = tempFolder.newFolder("offline-default-off")
        val cipher = TestAeadCipher()
        val toggle = InMemoryOfflineNotesToggleStore(initialEnabled = false)
        val cache = OfflineNotesCache(rootDirectory = root, cipher = cipher, toggleStore = toggle)

        assertFalse(cache.isEnabled)
        assertNull(cache.upsert(makeRequest(), serverId = "srv-1"))
        assertTrue(cache.notes("srv-1").isEmpty())
        assertEquals(0, root.listFiles()?.size ?: 0)

        // Enable, cache a note, and verify encrypted files on disk contain NO plaintext
        cache.setEnabled(true)
        val secretPhrase = "UNIQUE_ENCRYPTED_MARKDOWN_SENTINEL_9981"
        val stored = cache.upsert(
            makeRequest(markdown = "# Secret\n$secretPhrase"),
            serverId = "srv-1",
            nowEpochMs = 1_000L,
        )
        assertNotNull(stored)
        assertEquals(1, cache.notes("srv-1").size)

        val allDiskFiles = root.walkTopDown().filter { it.isFile }.toList()
        assertTrue(allDiskFiles.isNotEmpty())
        for (file in allDiskFiles) {
            val rawText = file.readBytes().toString(Charsets.ISO_8859_1)
            assertFalse("Plaintext leaked in ${file.name}", rawText.contains(secretPhrase))
            assertFalse("Plaintext title leaked in ${file.name}", rawText.contains("Lesson 1"))
        }

        // Toggle OFF immediately wipes every file on disk
        cache.setEnabled(false)
        assertTrue(cache.notes("srv-1").isEmpty())
        assertFalse(cache.serverDirectory("srv-1").exists())
    }

    @Test
    fun rejectsObsidianGitTraversalAndNonMarkdownPaths() {
        val badPaths = listOf(
            ".obsidian/workspace.json",
            ".obsidian/notes.md",
            "nested/.OBSIDIAN/config.md",
            ".git/HEAD.md",
            "../outside.md",
            "folder/../../escape.md",
            "/leading-slash.md",
            "notes/file.txt",
            "notes/index.html",
            "notes/script.js",
            "notes/bad\nname.md",
            "",
        )
        for (bad in badPaths) {
            assertNull("Expected rejection for $bad", OfflineNoteRequestValidator.normalizeMarkdownPath(bad))
        }

        assertEquals("study/unit-1.md", OfflineNoteRequestValidator.normalizeMarkdownPath("study/unit-1.md"))
        assertEquals("study/unit-2.MARKDOWN", OfflineNoteRequestValidator.normalizeMarkdownPath("study\\unit-2.MARKDOWN"))

        val root = tempFolder.newFolder("offline-obsidian-reject")
        val cache = OfflineNotesCache(
            rootDirectory = root,
            cipher = TestAeadCipher(),
            toggleStore = InMemoryOfflineNotesToggleStore(true),
        )
        assertNull(cache.upsert(makeRequest(path = ".obsidian/plugins.md"), serverId = "srv-1"))
        assertNull(cache.upsert(makeRequest(path = "docs/readme.txt"), serverId = "srv-1"))
        assertTrue(cache.notes("srv-1").isEmpty())

        // BridgeMessageDecoder rejects .obsidian/ and AppLockPolicy denies syncOfflineNote while locked
        val originGuard = OriginGuard.fromUrlString("https://pa.local:8443")!!
        val frame = BridgeFrameContext("https://pa.local:8443", isMainFrame = true, frameUrl = "https://pa.local:8443/#/notes")
        val badBridge = """
            {"type":"syncOfflineNote","serverId":"srv-1","vaultId":"v1","path":".obsidian/app.md","title":"App","markdown":"hi","updatedAt":1000}
        """.trimIndent()
        assertTrue(BridgeMessageDecoder.decode(badBridge, frame, originGuard) is BridgeDecodeResult.Failure)

        val goodBridge = """
            {"type":"syncOfflineNote","serverId":"srv-1","vaultId":"v1","path":"daily/2026.md","title":"Daily","markdown":"# Hi","updatedAt":1000,"mastery":3}
        """.trimIndent()
        val decoded = BridgeMessageDecoder.decode(goodBridge, frame, originGuard)
        assertTrue(decoded is BridgeDecodeResult.Success)
        val msg = (decoded as BridgeDecodeResult.Success).message as BridgeMessage.SyncOfflineNote
        assertEquals(AppLockAction.DENY, AppLockPolicy.evaluate(msg, isLocked = true))
        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(msg, isLocked = false))
    }

    @Test
    fun enforcesCountAndByteLruEvictionAndUpdatesRecencyOnTouch() {
        val root = tempFolder.newFolder("offline-lru")
        val cache = OfflineNotesCache(
            rootDirectory = root,
            cipher = TestAeadCipher(),
            toggleStore = InMemoryOfflineNotesToggleStore(true),
            maxNotesPerServer = 3,
            maxBytesPerServer = 200_000,
        )

        val n1 = cache.upsert(makeRequest(path = "a.md", title = "A"), "srv-1", nowEpochMs = 100L)!!
        cache.upsert(makeRequest(path = "b.md", title = "B"), "srv-1", nowEpochMs = 200L)!!
        cache.upsert(makeRequest(path = "c.md", title = "C"), "srv-1", nowEpochMs = 300L)!!

        // Touch A so B becomes least recently used
        cache.touch(n1.id, "srv-1", nowEpochMs = 400L)
        cache.upsert(makeRequest(path = "d.md", title = "D"), "srv-1", nowEpochMs = 500L)!!

        val remainingPaths = cache.notes("srv-1").map { it.path }
        assertEquals(listOf("d.md", "a.md", "c.md"), remainingPaths)

        // Byte-budget LRU eviction
        val byteRoot = tempFolder.newFolder("offline-lru-bytes")
        val byteCache = OfflineNotesCache(
            rootDirectory = byteRoot,
            cipher = TestAeadCipher(),
            toggleStore = InMemoryOfflineNotesToggleStore(true),
            maxNotesPerServer = 50,
            maxBytesPerServer = 2_000,
        )
        byteCache.upsert(makeRequest(path = "old.md", title = "Old", markdown = "x".repeat(900)), "srv-1", nowEpochMs = 10L)!!
        byteCache.upsert(makeRequest(path = "new.md", title = "New", markdown = "y".repeat(900)), "srv-1", nowEpochMs = 20L)!!
        assertEquals(listOf("new.md"), byteCache.notes("srv-1").map { it.path })

        // Single note exceeding total server cap is refused
        assertNull(byteCache.upsert(makeRequest(path = "too-big.md", markdown = "z".repeat(2_500)), "srv-1"))
    }

    @Test
    fun studyQueueParks409VersionConflictAndResolvesOnlyOnExplicitUserConfirmation() = runBlocking {
        val root = tempFolder.newFolder("study-conflict")
        val cipher = TestAeadCipher()
        val cache = OfflineNotesCache(root, cipher, InMemoryOfflineNotesToggleStore(true))
        val queue = OfflineStudySyncQueue(root, cipher)
        val profile = ServerProfile.create(
            id = "srv-1",
            name = "Home Server",
            urlString = "https://pa.local:8443",
        )

        cache.upsert(makeRequest(version = "sha_v1_abcdef"), "srv-1")
        val queued = queue.enqueue(
            serverId = "srv-1",
            hostId = "node-b",
            vaultId = "v-main",
            path = "study/lesson-1.md",
            noteTitle = "Lesson 1",
            mastery = 3,
            lastReviewed = "2026-12-26",
            nextReview = "2027-01-02",
            baseVersion = "sha_v1_abcdef",
            originSerialized = profile.origin?.serialized,
            serverLabel = profile.name,
        )!!

        // Verify request builder routes Hub hosts through /h/<hostId>/api/notes/vaults/:id/learning/mastery
        val patchReq = StudyMasteryRequestBuilder.makePatchRequest(
            baseUrlString = profile.urlString,
            update = queued,
            cookieHeader = "pocketagent_sid=tok",
        )!!
        assertEquals("PATCH", patchReq.method)
        assertEquals("https://pa.local:8443/h/node-b/api/notes/vaults/v-main/learning/mastery", patchReq.url)
        assertTrue(patchReq.body!!.toString(Charsets.UTF_8).contains("sha_v1_abcdef"))

        // Server returns 409 version_conflict
        val conflictBody = """
            {"error":{"code":"version_conflict","message":"Note changed on server.","conflict":{"currentVersion":"sha_v2_999999","actorLabel":"Desktop Browser"}}}
        """.trimIndent().toByteArray(Charsets.UTF_8)
        val parsedConflict = StudyMasteryRequestBuilder.parseResponse(409, conflictBody)
        assertTrue(parsedConflict is StudyMasterySyncOutcome.VersionConflict)

        var transportCalls = 0
        val conflictTransport = object : StudyMasteryTransport {
            override suspend fun sync(update: QueuedMasteryUpdate, profile: ServerProfile): StudyMasterySyncOutcome {
                transportCalls += 1
                return parsedConflict
            }
        }

        val report1 = queue.flush(profile, conflictTransport, cache)
        assertEquals(1, report1.conflicts)
        assertEquals(0, report1.succeeded)
        assertEquals(1, queue.conflictCount("srv-1"))
        val parked = queue.allItems("srv-1").single()
        assertEquals(OfflineStudySyncStatus.CONFLICT, parked.status)
        assertEquals("sha_v2_999999", parked.conflictServerVersion)
        assertEquals("Desktop Browser", parked.conflictActorLabel)

        // Subsequent automatic flush does NOT auto-overwrite the parked 409 conflict
        val report2 = queue.flush(profile, conflictTransport, cache)
        assertEquals(0, report2.attempted)
        assertEquals(1, transportCalls)

        // User explicitly confirms "Apply Mine" -> adopts serverVersion and succeeds on next flush
        val resolved = queue.resolveConflictApplyMine(parked.id)!!
        assertEquals(OfflineStudySyncStatus.PENDING, resolved.status)
        assertEquals("sha_v2_999999", resolved.baseVersion)

        val successTransport = object : StudyMasteryTransport {
            override suspend fun sync(update: QueuedMasteryUpdate, profile: ServerProfile): StudyMasterySyncOutcome {
                assertEquals("sha_v2_999999", update.baseVersion)
                return StudyMasterySyncOutcome.Succeeded(
                    newVersion = "sha_v3_000000",
                    mastery = update.mastery,
                    lastReviewed = update.lastReviewed,
                    nextReview = update.nextReview,
                )
            }
        }
        val report3 = queue.flush(profile, successTransport, cache)
        assertEquals(1, report3.succeeded)
        assertEquals(0, report3.remainingPending)
        assertTrue(queue.allItems("srv-1").isEmpty())
    }

    @Test
    fun studyQueuePreservesNewerInFlightLocalTapAndDetachesSafelyOnServerDelete() = runBlocking {
        val root = tempFolder.newFolder("study-inflight")
        val cipher = TestAeadCipher()
        val cache = OfflineNotesCache(root, cipher, InMemoryOfflineNotesToggleStore(true))
        val queue = OfflineStudySyncQueue(root, cipher)
        val profile = ServerProfile.create(id = "srv-1", name = "Main", urlString = "https://pa.local:8443")

        cache.upsert(makeRequest(version = "ver_11111111", mastery = 1), "srv-1")
        queue.enqueue(
            serverId = "srv-1",
            vaultId = "v-main",
            path = "study/lesson-1.md",
            noteTitle = "Lesson 1",
            mastery = 2,
            baseVersion = "ver_11111111",
            originSerialized = profile.origin?.serialized,
            serverLabel = profile.name,
        )!!

        val requestStarted = CompletableDeferred<Unit>()
        val allowFinish = CompletableDeferred<Unit>()
        val slowTransport = object : StudyMasteryTransport {
            override suspend fun sync(update: QueuedMasteryUpdate, profile: ServerProfile): StudyMasterySyncOutcome {
                requestStarted.complete(Unit)
                allowFinish.await()
                return StudyMasterySyncOutcome.Succeeded("ver_22222222", update.mastery, null, null)
            }
        }

        val flushJob = async { queue.flush(profile, slowTransport, cache) }
        requestStarted.await()

        // Concurrent second flush is blocked by single-flight guard
        val concurrentReport = queue.flush(profile, slowTransport, cache)
        assertEquals(0, concurrentReport.attempted)

        // User taps mastery = 4 while mastery = 2 PATCH is still in flight
        val bumped = queue.enqueue(
            serverId = "srv-1",
            vaultId = "v-main",
            path = "study/lesson-1.md",
            noteTitle = "Lesson 1",
            mastery = 4,
            baseVersion = "ver_11111111",
            originSerialized = profile.origin?.serialized,
            serverLabel = profile.name,
        )!!
        assertEquals(2, bumped.revision)

        allowFinish.complete(Unit)
        val report = flushJob.await()
        assertEquals(1, report.succeeded)
        assertEquals(1, report.remainingPending)

        // Newer tap (mastery 4) is preserved as PENDING with baseVersion advanced to ver_22222222!
        val remaining = queue.allItems("srv-1").single()
        assertEquals(4, remaining.mastery)
        assertEquals("ver_22222222", remaining.baseVersion)
        assertEquals(OfflineStudySyncStatus.PENDING, remaining.status)

        // Detaching on server delete preserves unsent edit across toggle-off / logout until explicit discard
        val detachedCount = queue.detachItemsFromServer(
            serverId = "srv-1",
            previousProfileName = profile.name,
            previousOrigin = profile.origin,
            reason = ServerLifecycleCleanupPolicy.detachedServerReason(profile, ServerProfileMutationKind.DELETED),
        )
        assertEquals(1, detachedCount)
        queue.wipeServer("srv-1", includeDetached = false)
        queue.wipeAll(includeDetached = false)
        assertEquals(1, queue.detachedItems().size)
        assertTrue(queue.allItems("srv-1").isEmpty())

        queue.discardDetachedItems()
        assertTrue(queue.detachedItems().isEmpty())
    }

    @Test
    fun markdownParserStripsFrontmatterAndParsesBlocks() {
        val md = """
            ---
            title: Raft Consensus
            mastery: 2
            ---
            # Raft Overview
            Key ideas:
            - Leader election
            - [ ] Implement log replication
            - [x] Verify term monotonicity
            > Safety first
            ```kotlin
            fun vote() = true
            ```
            ---
        """.trimIndent()

        val blocks = OfflineMarkdownParser.parse(md)
        assertTrue(blocks[0] is OfflineMarkdownBlock.Heading)
        assertEquals("Raft Overview", (blocks[0] as OfflineMarkdownBlock.Heading).text)
        assertTrue(blocks.any { it is OfflineMarkdownBlock.ChecklistItem && !it.initiallyChecked })
        assertTrue(blocks.any { it is OfflineMarkdownBlock.ChecklistItem && it.initiallyChecked })
        assertTrue(blocks.any { it is OfflineMarkdownBlock.CodeBlock && it.language == "kotlin" })
        assertTrue(blocks.any { it is OfflineMarkdownBlock.Blockquote })
        assertTrue(blocks.last() is OfflineMarkdownBlock.Divider)
    }
}
