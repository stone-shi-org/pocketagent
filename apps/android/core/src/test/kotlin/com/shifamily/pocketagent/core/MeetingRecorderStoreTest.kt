package com.shifamily.pocketagent.core

import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException

class MeetingRecorderStoreTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private fun testProfile(
        id: String = "profile-a",
        url: String = "https://pa-a.example.com",
        name: String = "Server A",
        kind: ServerKind = ServerKind.STANDALONE,
    ): ServerProfile = ServerProfile.create(
        id = id,
        name = name,
        urlString = url,
        kind = kind,
    )

    private class FakeTransport(
        private val onExecute: (HttpRequest) -> HttpResponse,
        private val onStreamSse: ((HttpRequest, (String) -> Boolean) -> Int)? = null,
    ) : HeadlessHttpTransport {
        val executedRequests = mutableListOf<HttpRequest>()
        val sseRequests = mutableListOf<HttpRequest>()

        override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse {
            executedRequests.add(request)
            return onExecute(request)
        }

        override suspend fun streamSse(
            request: HttpRequest,
            originGuard: OriginGuard,
            maxBytes: Int,
            onLine: (String) -> Boolean,
        ): Int {
            sseRequests.add(request)
            return onStreamSse?.invoke(request, onLine) ?: 200
        }
    }

    private class XorTestCipher : MeetingStagingCipher {
        override val isEncrypted: Boolean = true
        override fun encrypt(plaintext: ByteArray, associatedData: ByteArray): ByteArray {
            val key = associatedData.fold(0x5A) { acc, b -> acc xor (b.toInt() and 0xFF) }
            return ByteArray(plaintext.size) { i -> (plaintext[i].toInt() xor key).toByte() }
        }

        override fun decrypt(ciphertext: ByteArray, associatedData: ByteArray): ByteArray =
            encrypt(ciphertext, associatedData)
    }

    // ---- 1. Manifest Crash Recovery & Quarantine ----

    @Test
    fun crashRecoveryPromotesActiveChunkAndPreservesHealthyChunks() {
        val dir = tempFolder.newFolder("staging-crash")
        val store = MeetingRecorderStore(stagingDirectory = dir, chunkDurationSeconds = 300.0)
        val begun = store.beginSession(
            profileId = "p1",
            vaultId = "v1",
            title = "Architecture Sync",
            originSerialized = "https://pa.example.com",
            isLocked = false,
            nowEpochMs = 1_000L,
        )
        // Write valid chunk 0 and roll over to chunk 1
        begun.file.writeBytes(ByteArray(40_000) { 0x11 })
        val rollover = store.rolloverActiveChunk(
            sessionId = begun.session.id,
            chunkId = begun.chunk.id,
            durationSeconds = 300.0,
            nowEpochMs = 301_000L,
        )
        assertTrue(rollover is MeetingRolloverOutcome.Continued)
        val next = rollover as MeetingRolloverOutcome.Continued
        // Simulate mid-chunk audio written before OS kill (without stopSession)
        next.nextFile.writeBytes(ByteArray(16_000) { 0x22 })

        // Simulate app relaunch with a fresh store instance
        val recoveredStore = MeetingRecorderStore(stagingDirectory = dir, chunkDurationSeconds = 300.0)
        val sessions = recoveredStore.allSessions()
        assertEquals(1, sessions.size)
        val recovered = sessions.first()
        assertEquals(MeetingRecordingState.PENDING_UPLOAD, recovered.state)
        assertEquals(2, recovered.chunks.size)
        assertEquals(MeetingChunkStatus.STAGED, recovered.chunks[0].status)
        assertFalse(recovered.chunks[0].recoveredFromCrash)
        assertEquals(MeetingChunkStatus.STAGED, recovered.chunks[1].status)
        assertTrue(recovered.chunks[1].recoveredFromCrash)
        assertEquals(16_000L, recovered.chunks[1].byteCount)
    }

    @Test
    fun corruptManifestJsonQuarantinesAndNeverDiscardsHealthyChunks() {
        val dir = tempFolder.newFolder("staging-corrupt")
        val store = MeetingRecorderStore(stagingDirectory = dir)
        val begun = store.beginSession(
            profileId = "p1",
            vaultId = "v1",
            title = "Important Lecture",
            isLocked = false,
        )
        begun.file.writeBytes(ByteArray(8192) { 0x33 })
        store.stopSession(begun.session.id, begun.chunk.id, 120.0)
        assertTrue(begun.file.exists())

        // Corrupt manifest.json with invalid JSON bytes
        store.manifestFile.writeText("{not-valid-json!!!")

        val reloaded = MeetingRecorderStore(stagingDirectory = dir)
        assertNotNull(reloaded.lastManifestQuarantineFileName)
        assertTrue(
            reloaded.lastManifestQuarantineFileName!!.startsWith(MeetingRecorderLimits.CORRUPT_MANIFEST_PREFIX),
        )
        assertEquals(1, reloaded.quarantinedManifestFiles().size)
        assertFalse(reloaded.isManifestReadDeferred)
        // Healthy audio chunk directory MUST NOT be swept!
        assertTrue("Healthy chunk file must survive manifest quarantine", begun.file.exists())

        // Even a second relaunch while quarantined manifest exists must NOT sweep the healthy chunk dir!
        val reloadedAgain = MeetingRecorderStore(stagingDirectory = dir)
        assertTrue("Healthy chunk file must survive subsequent relaunches", begun.file.exists())
        assertEquals(1, reloadedAgain.quarantinedManifestFiles().size)
    }

    @Test
    fun protectedDataUnavailableDefersManifestWithoutQuarantiningOrSweeping() {
        val dir = tempFolder.newFolder("staging-deferred")
        val store = MeetingRecorderStore(stagingDirectory = dir)
        val begun = store.beginSession(
            profileId = "p1",
            vaultId = "v1",
            title = "Locked Boot Recording",
            isLocked = false,
        )
        begun.file.writeBytes(ByteArray(4096) { 0x44 })
        store.stopSession(begun.session.id, begun.chunk.id, 45.0)

        var unlocked = false
        val lockedStore = MeetingRecorderStore(
            stagingDirectory = dir,
            protectedDataChecker = ProtectedDataAvailabilityChecker { unlocked },
        )
        assertTrue(lockedStore.isManifestReadDeferred)
        assertNull(lockedStore.lastManifestQuarantineFileName)
        assertTrue(lockedStore.quarantinedManifestFiles().isEmpty())
        assertTrue(lockedStore.manifestFile.exists())
        assertTrue(begun.file.exists())

        // Once device unlocks, reload recovers cleanly
        unlocked = true
        assertTrue(lockedStore.reloadIfManifestDeferred())
        assertFalse(lockedStore.isManifestReadDeferred)
        assertEquals(1, lockedStore.allSessions().size)
        assertEquals(begun.session.id, lockedStore.allSessions().first().id)
    }

    @Test
    fun ioReadErrorDefersManifestWithoutQuarantining() {
        val dir = tempFolder.newFolder("staging-io-err")
        val store = MeetingRecorderStore(stagingDirectory = dir)
        val begun = store.beginSession(profileId = "p1", vaultId = "v1", title = "IO Error Test", isLocked = false)
        begun.file.writeBytes(ByteArray(2048) { 0x55 })
        store.stopSession(begun.session.id, begun.chunk.id, 30.0)

        var shouldFailRead = true
        val flakyStore = MeetingRecorderStore(
            stagingDirectory = dir,
            manifestBytesReader = { file ->
                if (shouldFailRead) throw IOException("EACCES: locked")
                file.readBytes()
            },
        )
        assertTrue(flakyStore.isManifestReadDeferred)
        assertNull(flakyStore.lastManifestQuarantineFileName)
        assertTrue(flakyStore.manifestFile.exists())
        assertTrue(begun.file.exists())

        shouldFailRead = false
        assertTrue(flakyStore.reloadIfManifestDeferred())
        assertEquals(1, flakyStore.allSessions().size)
    }

    // ---- 2. 120-Minute & 128 MiB Caps ----

    @Test
    fun durationCap120MinutesStopsRolloverCleanly() {
        val dir = tempFolder.newFolder("staging-duration-cap")
        val store = MeetingRecorderStore(
            stagingDirectory = dir,
            chunkDurationSeconds = 300.0,
            maxTotalDurationSeconds = MeetingRecorderLimits.MAX_TOTAL_DURATION_SECONDS, // 7200s = 120 min
        )
        val begun = store.beginSession(profileId = "p1", vaultId = "v1", title = "Long Lecture", isLocked = false)
        var currentChunk = begun.chunk
        var currentFile = begun.file

        // 24 chunks * 300s = 7200s = 120 minutes
        for (i in 0 until 23) {
            currentFile.writeBytes(ByteArray(1024) { 0x01 })
            val outcome = store.rolloverActiveChunk(begun.session.id, currentChunk.id, 300.0)
            assertTrue("Chunk $i should continue", outcome is MeetingRolloverOutcome.Continued)
            val cont = outcome as MeetingRolloverOutcome.Continued
            currentChunk = cont.nextChunk
            currentFile = cont.nextFile
        }
        currentFile.writeBytes(ByteArray(1024) { 0x02 })
        val finalOutcome = store.rolloverActiveChunk(begun.session.id, currentChunk.id, 300.0)
        assertTrue(finalOutcome is MeetingRolloverOutcome.StoppedAtDurationCap)
        val capped = (finalOutcome as MeetingRolloverOutcome.StoppedAtDurationCap).session
        assertTrue(capped.hitDurationCap)
        assertEquals(MeetingRecordingState.PENDING_UPLOAD, capped.state)
        assertEquals(7200.0, capped.totalDurationSeconds, 0.01)
    }

    @Test
    fun diskBudgetCap128MiBStopsRolloverAndBlocksNewSession() {
        val dir = tempFolder.newFolder("staging-disk-cap")
        assertEquals(128L * 1024L * 1024L, MeetingRecorderLimits.MAX_TOTAL_DISK_BYTES)

        val smallCapBytes = 4096L
        val store = MeetingRecorderStore(
            stagingDirectory = dir,
            chunkDurationSeconds = 300.0,
            maxTotalDiskBytes = smallCapBytes,
        )
        val begun = store.beginSession(profileId = "p1", vaultId = "v1", title = "Disk Cap", isLocked = false)
        begun.file.writeBytes(ByteArray(4096) { 0x77 })

        val outcome = store.rolloverActiveChunk(begun.session.id, begun.chunk.id, 60.0)
        assertTrue(outcome is MeetingRolloverOutcome.StoppedAtDiskCap)
        val capped = (outcome as MeetingRolloverOutcome.StoppedAtDiskCap).session
        assertTrue(capped.hitDiskCap)
        assertEquals(MeetingRecordingState.PENDING_UPLOAD, capped.state)

        // Starting another session while at disk cap must fail cleanly
        try {
            store.beginSession(profileId = "p1", vaultId = "v1", title = "Second", isLocked = false)
            fail("Expected DiskBudgetExceeded")
        } catch (err: MeetingRecorderError.DiskBudgetExceeded) {
            assertTrue(err.userMessage.contains("budget"))
        }
    }

    // ---- 3. App Lock & Interruption Pause/Resume ----

    @Test
    fun appLockPolicyAllowsAlreadyRunningContinuationAndPreservesMeetingMicLease() {
        assertFalse(AppLockPolicy.allowsMeetingRecorderPresentation(isLocked = true))
        assertFalse(AppLockPolicy.allowsMeetingRecordingStart(isLocked = true))
        assertFalse(AppLockPolicy.allowsMeetingRecordingUpload(isLocked = true))
        assertTrue(AppLockPolicy.allowsMeetingRecordingContinuationWhileLocked(hasActiveSession = true))
        assertFalse(AppLockPolicy.allowsMeetingRecordingContinuationWhileLocked(hasActiveSession = false))

        val tracker = AudioFocusLeaseTracker()
        val (acquired, _) = tracker.acquireMicLease("meeting-svc", AudioMicOwnerKind.MEETING_RECORDER)
        assertTrue(acquired.isAcquired)
        tracker.releaseAll(preserveMeetingRecorder = true)
        assertEquals(AudioMicOwnerKind.MEETING_RECORDER, tracker.activeMicOwner)
        tracker.releaseAll(preserveMeetingRecorder = false)
        assertNull(tracker.activeMicOwner)
    }

    @Test
    fun phoneCallInterruptionPausesAndResumesCleanly() {
        val dir = tempFolder.newFolder("staging-interruption")
        val store = MeetingRecorderStore(stagingDirectory = dir)
        val begun = store.beginSession(profileId = "p1", vaultId = "v1", title = "Standup", isLocked = false)
        begun.file.writeBytes(ByteArray(2048) { 0x10 })

        val paused = store.handleInterruptionBegan(begun.session.id, begun.chunk.id, 42.0)
        assertEquals(MeetingRecordingState.PAUSED_INTERRUPTION, paused.state)
        assertEquals(1, paused.interruptionCount)
        assertEquals(MeetingChunkStatus.STAGED, paused.chunks.first().status)

        val endOutcome = store.handleInterruptionEnded(begun.session.id, shouldResume = true)
        assertTrue(endOutcome is MeetingInterruptionEndOutcome.Resumed)
        val resumed = endOutcome as MeetingInterruptionEndOutcome.Resumed
        assertEquals(1, resumed.nextChunk.index)
        assertEquals(42.0, resumed.nextChunk.startOffsetSeconds, 0.01)
        assertEquals(MeetingRecordingState.RECORDING, store.session(begun.session.id)?.state)
    }

    // ---- 4. Encrypted Staging Cipher ----

    @Test
    fun encryptedCipherProtectsManifestAndClosedChunksOnDisk() {
        val dir = tempFolder.newFolder("staging-encrypted")
        val cipher = XorTestCipher()
        val store = MeetingRecorderStore(stagingDirectory = dir, cipher = cipher)
        val begun = store.beginSession(profileId = "p1", vaultId = "v1", title = "Confidential Sync", isLocked = false)
        val rawAudio = "FAKE-ADTS-AUDIO-PAYLOAD".toByteArray(Charsets.UTF_8)
        begun.file.writeBytes(rawAudio)
        val stopped = store.stopSession(begun.session.id, begun.chunk.id, 15.0)!!

        // On-disk manifest & chunk bytes must NOT contain plaintext
        assertFalse(store.manifestFile.readText().contains("Confidential Sync"))
        assertFalse(begun.file.readBytes().contentEquals(rawAudio))
        assertTrue(stopped.chunks.first().encrypted)

        // Decryption returns exact audio bytes and relaunch decrypts manifest cleanly
        val decrypted = store.readDecryptedChunkBytes(stopped.id, stopped.chunks.first())
        assertTrue(decrypted.contentEquals(rawAudio))

        val reloaded = MeetingRecorderStore(stagingDirectory = dir, cipher = cipher)
        assertEquals("Confidential Sync", reloaded.session(stopped.id)?.title)
    }

    // ---- 5. Deterministic Multi-Part Markdown Splitting ----

    @Test
    fun deterministicMultiPartMarkdownSplittingRespectsCapAndSurrogatePairs() {
        val title = "Quarterly Roadmap Review"
        val paragraph = "Discussion point with emoji 🚀🎉 and concrete action items for engineering. ".repeat(12)
        val markdown = buildString {
            append("# $title\n\n")
            repeat(10) { idx ->
                append("### [00:0$idx – 00:0${idx + 1}]\n\n")
                append(paragraph)
                append("\n\n")
            }
        }

        val partsA = MeetingTranscriptStitcher.splitMarkdownForCapture(
            markdown = markdown,
            title = title,
            baseCaptureId = "meeting-abc123",
            maxUtf16Length = 1_200,
        )
        val partsB = MeetingTranscriptStitcher.splitMarkdownForCapture(
            markdown = markdown,
            title = title,
            baseCaptureId = "meeting-abc123",
            maxUtf16Length = 1_200,
        )

        assertEquals(partsA, partsB)
        assertTrue("Expected multiple parts, got ${partsA.size}", partsA.size > 2)
        partsA.forEachIndexed { idx, part ->
            assertEquals(idx + 1, part.partIndex)
            assertEquals(partsA.size, part.totalParts)
            assertEquals("meeting-abc123-part-${idx + 1}-of-${partsA.size}", part.captureId)
            assertTrue("Part ${part.partIndex} exceeded cap: ${part.text.length}", part.text.length <= 1_200)
            assertTrue(part.title.length <= MeetingRecorderLimits.MAX_CAPTURE_TITLE_CHARS)
            assertTrue(part.title.contains("(part ${idx + 1}/${partsA.size})"))
            // Verify zero unpaired UTF-16 surrogates
            for (i in part.text.indices) {
                val c = part.text[i]
                if (Character.isHighSurrogate(c)) {
                    assertTrue(i + 1 < part.text.length && Character.isLowSurrogate(part.text[i + 1]))
                } else if (Character.isLowSurrogate(c)) {
                    assertTrue(i - 1 >= 0 && Character.isHighSurrogate(part.text[i - 1]))
                }
            }
        }
    }

    // ---- 6. Cross-Server Refusal, 413 Fallback, Corrupt Crash Segment, Follow-Up & Audio Cleanup ----

    @Test
    fun crossServerProfileAndOriginMismatchRefusedWithoutDeletingAudio() = runTest {
        val dir = tempFolder.newFolder("staging-mismatch")
        val store = MeetingRecorderStore(stagingDirectory = dir)
        val profileA = testProfile(id = "prof-a", url = "https://a.example.com", name = "A")
        val profileB = testProfile(id = "prof-b", url = "https://b.example.com", name = "B")
        val profileAEditedOrigin = testProfile(id = "prof-a", url = "https://evil.example.com", name = "A Edited")

        val begun = store.beginSession(
            profileId = profileA.id,
            vaultId = "v1",
            title = "Server A Sync",
            originSerialized = profileA.origin?.serialized,
            serverLabel = profileA.name,
            isLocked = false,
        )
        begun.file.writeBytes(ByteArray(4096) { 0x11 })
        store.stopSession(begun.session.id, begun.chunk.id, 30.0)

        val transport = FakeTransport(onExecute = { throw AssertionError("Network must never be called on mismatch") })
        val uploader = MeetingRecorderUploader(
            store = store,
            transport = transport,
            cookieHeaderProvider = { "pocketagent_sid=valid" },
            lockChecker = StaticHeadlessAppLockChecker(false),
            transcoder = { _, _, _ -> DecodedPcmAudio(ByteArray(64_000), 2_000) },
        )

        // Different profile ID refused
        try {
            uploader.upload(begun.session.id, profileB)
            fail("Expected ServerProfileMismatch")
        } catch (_: MeetingRecorderError.ServerProfileMismatch) {
        }
        assertTrue(begun.file.exists())

        // Same profile ID but edited origin refused
        try {
            uploader.upload(begun.session.id, profileAEditedOrigin)
            fail("Expected ServerProfileMismatch for edited origin")
        } catch (_: MeetingRecorderError.ServerProfileMismatch) {
        }
        assertTrue(begun.file.exists())
        assertTrue(transport.executedRequests.isEmpty())
    }

    @Test
    fun sequentialUploadHandles413SubSliceFallbackSavesToNotesAndWipesLocalAudio() = runTest {
        val dir = tempFolder.newFolder("staging-413")
        val store = MeetingRecorderStore(stagingDirectory = dir)
        val profile = testProfile()
        val begun = store.beginSession(
            profileId = profile.id,
            vaultId = "vault-1",
            title = "Weekly Sync",
            destination = MeetingNotesDestination.INBOX_NOTE,
            triggerFollowUpAgent = true,
            originSerialized = profile.origin?.serialized,
            isLocked = false,
        )
        begun.file.writeBytes(ByteArray(40_000) { 0x22 })
        store.stopSession(begun.session.id, begun.chunk.id, 45.0)

        var transcribeCalls = 0
        var captureCalled = false
        var createChatCalled = false
        var followUpSseCalled = false
        val transport = FakeTransport(
            onExecute = { req ->
                when {
                    req.url.endsWith("/api/voice/transcribe") -> {
                        transcribeCalls += 1
                        if (transcribeCalls == 1) {
                            // First attempt triggers HTTP 413 sub-slice fallback
                            HttpResponse(413, """{"error":{"message":"payload too large"}}""".toByteArray())
                        } else {
                            HttpResponse(200, """{"text":"part $transcribeCalls transcript"}""".toByteArray())
                        }
                    }

                    req.url.contains("/api/notes/vaults/vault-1/capture") -> {
                        captureCalled = true
                        val body = req.body!!.toString(Charsets.UTF_8)
                        assertTrue(body.contains("part 2 transcript part 3 transcript"))
                        HttpResponse(200, """{"path":"inbox/2026-12-27-weekly-sync.md","deduplicated":false}""".toByteArray())
                    }

                    req.url.endsWith("/api/planner/chats") -> {
                        createChatCalled = true
                        val body = req.body!!.toString(Charsets.UTF_8)
                        assertTrue(body.contains("\"docWorkspaceId\":\"vault-1\""))
                        HttpResponse(200, """{"id":"chat-99"}""".toByteArray())
                    }

                    else -> HttpResponse(404, ByteArray(0))
                }
            },
            onStreamSse = { req, onLine ->
                assertTrue(req.url.endsWith("/api/planner/chats/chat-99/messages"))
                followUpSseCalled = true
                // Ensure it stops immediately on first frame and never auto-approves
                assertFalse(onLine("""data: {"kind":"permission_request","id":"perm-1"}"""))
                200
            },
        )

        val uploader = MeetingRecorderUploader(
            store = store,
            transport = transport,
            cookieHeaderProvider = { "pocketagent_sid=tok123" },
            lockChecker = StaticHeadlessAppLockChecker(false),
            // 1.2 MiB PCM16 -> splits into 2 slices of 640 KB + 560 KB after 413
            transcoder = { _, _, _ -> DecodedPcmAudio(ByteArray(1_200_000) { 0x01 }, 37_500) },
        )

        val result = uploader.upload(begun.session.id, profile)
        assertEquals(3, transcribeCalls) // 1 rejected (413) + 2 slices succeeded
        assertTrue(captureCalled)
        assertTrue(createChatCalled)
        assertTrue(followUpSseCalled)
        assertEquals("inbox/2026-12-27-weekly-sync.md", result.savedNotePath)
        assertEquals(1, result.localAudioFilesDeleted)
        assertEquals("chat-99", result.followUpChatId)
        assertTrue(result.followUpSent)
        assertFalse("Local audio must be deleted immediately on confirmed upload", begun.file.exists())
        assertNull("Completed session must be cleaned from manifest", store.session(begun.session.id))
    }

    @Test
    fun corruptCrashRecoveredSegmentUsesPlaceholderWhenSiblingDecodesAndRefusesPlaceholderOnlyNote() = runTest {
        val dir = tempFolder.newFolder("staging-unrecoverable")
        val store = MeetingRecorderStore(stagingDirectory = dir)
        val profile = testProfile()

        // Case A: 2 chunks (chunk 0 healthy, chunk 1 crash-recovered corrupt) -> saves note with placeholder
        val begun = store.beginSession(
            profileId = profile.id,
            vaultId = "v1",
            title = "Partial Crash",
            destination = MeetingNotesDestination.KNOWLEDGE_RAW,
            originSerialized = profile.origin?.serialized,
            isLocked = false,
        )
        begun.file.writeBytes(ByteArray(50_000) { 0x01 })
        val cont = store.rolloverActiveChunk(begun.session.id, begun.chunk.id, 300.0) as MeetingRolloverOutcome.Continued
        cont.nextFile.writeBytes(ByteArray(50_000) { 0xFF.toByte() })

        // Simulate crash recovery so chunk 1 has recoveredFromCrash = true
        val recoveredStore = MeetingRecorderStore(stagingDirectory = dir)
        var savedMarkdown = ""
        val transport = FakeTransport(
            onExecute = { req ->
                when {
                    req.url.endsWith("/api/voice/transcribe") ->
                        HttpResponse(200, """{"text":"Healthy opening segment."}""".toByteArray())

                    req.url.endsWith("/api/notes/vaults/v1/config") ->
                        HttpResponse(200, """{"config":{"knowledge":{"folders":{"raw":"raw"}}}}""".toByteArray())

                    req.url.endsWith("/api/notes/vaults/v1/note") -> {
                        savedMarkdown = req.body!!.toString(Charsets.UTF_8)
                        HttpResponse(200, """{"path":"raw/2026-12-27-meeting-partial-crash.md"}""".toByteArray())
                    }

                    else -> HttpResponse(404, ByteArray(0))
                }
            },
        )

        val uploader = MeetingRecorderUploader(
            store = recoveredStore,
            transport = transport,
            cookieHeaderProvider = { "pocketagent_sid=ok" },
            lockChecker = StaticHeadlessAppLockChecker(false),
            transcoder = { _, _, chunk ->
                if (chunk.index == 1) throw MeetingRecorderError.CorruptAudioSegment("truncated tail")
                DecodedPcmAudio(ByteArray(64_000) { 0x01 }, 2_000)
            },
        )
        val result = uploader.upload(begun.session.id, profile)
        assertEquals(1, result.transcribedChunkCount)
        assertEquals(1, result.unrecoverableChunkCount)
        assertTrue(savedMarkdown.contains("Healthy opening segment."))
        assertTrue(savedMarkdown.contains("[audio segment 2 unrecoverable]"))
        assertFalse(begun.file.exists())
        assertFalse(cont.nextFile.exists())

        // Case B: ONLY corrupt crash-recovered chunk -> MUST refuse to save placeholder-only note & keep audio
        val begunOnlyCorrupt = recoveredStore.beginSession(
            profileId = profile.id,
            vaultId = "v1",
            title = "All Corrupt",
            originSerialized = profile.origin?.serialized,
            isLocked = false,
        )
        begunOnlyCorrupt.file.writeBytes(ByteArray(50_000) { 0xFF.toByte() })
        val storeB = MeetingRecorderStore(stagingDirectory = dir)
        var noteSaveAttempted = false
        val uploaderB = MeetingRecorderUploader(
            store = storeB,
            transport = FakeTransport(onExecute = {
                noteSaveAttempted = true
                HttpResponse(200, ByteArray(0))
            }),
            cookieHeaderProvider = { "pocketagent_sid=ok" },
            lockChecker = StaticHeadlessAppLockChecker(false),
            transcoder = { _, _, _ -> throw MeetingRecorderError.CorruptAudioSegment("bad stream") },
        )
        try {
            uploaderB.upload(begunOnlyCorrupt.session.id, profile)
            fail("Expected NoDecodableAudio")
        } catch (_: MeetingRecorderError.NoDecodableAudio) {
        }
        assertFalse("Must never save placeholder-only note", noteSaveAttempted)
        assertTrue("Must keep local audio when zero chunks decoded", begunOnlyCorrupt.file.exists())
    }

    @Test
    fun retryableFileAccessErrorAndMidUploadAppLockPreserveAudioAndResumeIdempotently() = runTest {
        val dir = tempFolder.newFolder("staging-retryable-lock")
        val store = MeetingRecorderStore(stagingDirectory = dir)
        val profile = testProfile()
        val begun = store.beginSession(
            profileId = profile.id,
            vaultId = "v1",
            title = "Retryable & Lock Test",
            originSerialized = profile.origin?.serialized,
            isLocked = false,
        )
        begun.file.writeBytes(ByteArray(40_000) { 0x11 })
        val cont = store.rolloverActiveChunk(begun.session.id, begun.chunk.id, 100.0) as MeetingRolloverOutcome.Continued
        cont.nextFile.writeBytes(ByteArray(40_000) { 0x22 })
        store.stopSession(begun.session.id, cont.nextChunk.id, 100.0)

        var locked = false
        var failFileAccess = true
        var transcribeCalls = 0
        val transport = FakeTransport(
            onExecute = { req ->
                when {
                    req.url.endsWith("/api/voice/transcribe") -> {
                        transcribeCalls += 1
                        if (transcribeCalls == 1) {
                            // Engage App Lock right after chunk 0 transcribes!
                            locked = true
                        }
                        HttpResponse(200, """{"text":"chunk $transcribeCalls text"}""".toByteArray())
                    }

                    req.url.contains("/api/notes/vaults/v1/capture") ->
                        HttpResponse(200, """{"path":"inbox/retryable.md","deduplicated":false}""".toByteArray())

                    else -> HttpResponse(404, ByteArray(0))
                }
            },
        )
        val uploader = MeetingRecorderUploader(
            store = store,
            transport = transport,
            cookieHeaderProvider = { "pocketagent_sid=valid" },
            lockChecker = HeadlessAppLockChecker { locked },
            transcoder = { _, _, _ ->
                if (failFileAccess) throw IOException("EACCES: Permission denied")
                DecodedPcmAudio(ByteArray(64_000) { 0x01 }, 2_000)
            },
        )

        // 1. Retryable file-access error pauses cleanly to PENDING_UPLOAD without deleting audio
        try {
            uploader.upload(begun.session.id, profile)
            fail("Expected FileAccessUnavailable")
        } catch (_: MeetingRecorderError.FileAccessUnavailable) {
        }
        assertEquals(MeetingRecordingState.PENDING_UPLOAD, store.session(begun.session.id)?.state)
        assertTrue(begun.file.exists())
        assertTrue(cont.nextFile.exists())

        // 2. Next attempt transcribes chunk 0, then pauses cleanly when App Lock engages before chunk 1
        failFileAccess = false
        try {
            uploader.upload(begun.session.id, profile)
            fail("Expected AppLocked mid-upload")
        } catch (_: MeetingRecorderError.AppLocked) {
        }
        assertEquals(1, transcribeCalls)
        assertEquals(MeetingRecordingState.PENDING_UPLOAD, store.session(begun.session.id)?.state)
        assertEquals(1, store.session(begun.session.id)?.transcribedChunkCount)

        // 3. Unlock and resume: chunk 0 is skipped (idempotent), chunk 1 transcribes, Notes saves & audio wiped
        locked = false
        val finalResult = uploader.upload(begun.session.id, profile)
        assertEquals(2, transcribeCalls)
        assertEquals(2, finalResult.transcribedChunkCount)
        assertEquals(2, finalResult.localAudioFilesDeleted)
        assertFalse(begun.file.exists())
        assertFalse(cont.nextFile.exists())
    }

    @Test
    fun headerOnlyEmptySegmentOmittedNeutrallyWhileLargeZeroFrameFileIsCorrupt() = runTest {
        assertTrue(MeetingEmptySegmentClassifier.isHeaderOnly(0L))
        assertTrue(MeetingEmptySegmentClassifier.isHeaderOnly(28_672L))
        assertTrue(MeetingEmptySegmentClassifier.isHeaderOnly(32 * 1024L))
        assertFalse(MeetingEmptySegmentClassifier.isHeaderOnly(32 * 1024L + 1))

        val dir = tempFolder.newFolder("staging-empty-seg")
        val store = MeetingRecorderStore(stagingDirectory = dir)
        val profile = testProfile()
        val begun = store.beginSession(
            profileId = profile.id,
            vaultId = "v1",
            title = "Empty Seg Test",
            originSerialized = profile.origin?.serialized,
            isLocked = false,
        )
        begun.file.writeBytes(ByteArray(4_096) { 0x00 }) // <= 32 KiB header-only
        val cont = store.rolloverActiveChunk(begun.session.id, begun.chunk.id, 10.0) as MeetingRolloverOutcome.Continued
        cont.nextFile.writeBytes(ByteArray(40_000) { 0x05 })
        store.stopSession(begun.session.id, cont.nextChunk.id, 30.0)

        val transport = FakeTransport(
            onExecute = { req ->
                when {
                    req.url.endsWith("/api/voice/transcribe") ->
                        HttpResponse(200, """{"text":"Good segment text."}""".toByteArray())

                    req.url.contains("/api/notes/vaults/v1/capture") -> {
                        val body = req.body!!.toString(Charsets.UTF_8)
                        assertFalse(body.contains("unrecoverable"))
                        assertTrue(body.contains("Good segment text."))
                        HttpResponse(200, """{"path":"inbox/empty-seg.md","deduplicated":false}""".toByteArray())
                    }

                    else -> HttpResponse(404, ByteArray(0))
                }
            },
        )
        val uploader = MeetingRecorderUploader(
            store = store,
            transport = transport,
            cookieHeaderProvider = { "pocketagent_sid=ok" },
            lockChecker = StaticHeadlessAppLockChecker(false),
            transcoder = { _, _, chunk ->
                if (chunk.index == 0) throw MeetingRecorderError.EmptyAudioSegment
                DecodedPcmAudio(ByteArray(64_000) { 0x01 }, 2_000)
            },
        )

        val result = uploader.upload(begun.session.id, profile)
        assertEquals(1, result.transcribedChunkCount)
        assertEquals(1, result.emptyChunkCount)
        assertEquals(0, result.unrecoverableChunkCount)
        assertFalse(begun.file.exists())
        assertFalse(cont.nextFile.exists())
    }

    // ---- 7. AudioFocusPolicy Permanent Focus Loss vs Transient Phone Call (Round 1 Rework) ----

    @Test
    fun meetingAudioFocusPolicySeparatesPermanentFocusLossFromTransientPhoneCall() {
        // Transient phone call / duckable loss pauses for transient interruption and expects auto-resume
        assertEquals(
            MeetingAudioFocusAction.PAUSE_FOR_TRANSIENT_INTERRUPTION,
            MeetingAudioFocusPolicy.evaluate(
                MeetingRecordingState.RECORDING,
                MeetingAudioFocusEvent.LOSS_TRANSIENT,
            ),
        )
        assertEquals(
            MeetingAudioFocusAction.PAUSE_FOR_TRANSIENT_INTERRUPTION,
            MeetingAudioFocusPolicy.evaluate(
                MeetingRecordingState.RECORDING,
                MeetingAudioFocusEvent.LOSS_TRANSIENT_CAN_DUCK,
            ),
        )
        assertEquals(
            MeetingAudioFocusAction.AUTO_RESUME_FROM_TRANSIENT_INTERRUPTION,
            MeetingAudioFocusPolicy.evaluate(
                MeetingRecordingState.PAUSED_INTERRUPTION,
                MeetingAudioFocusEvent.GAIN,
            ),
        )

        val callCopy = MeetingAudioFocusPolicy.statusCopyFor(
            state = MeetingRecordingState.PAUSED_INTERRUPTION,
            elapsedFormatted = "05:12",
            segmentNumber = 2,
        )
        assertTrue(callCopy.expectsAutoResume)
        assertFalse(callCopy.shouldPostAlertNotification)
        assertTrue(callCopy.notificationBody.contains("call ends", ignoreCase = true))

        // Permanent AUDIOFOCUS_LOSS pauses without auto-resume expectation and triggers an alerting notification
        assertEquals(
            MeetingAudioFocusAction.PAUSE_FOR_PERMANENT_FOCUS_LOSS,
            MeetingAudioFocusPolicy.evaluate(
                MeetingRecordingState.RECORDING,
                MeetingAudioFocusEvent.LOSS_PERMANENT,
            ),
        )
        // Escalating from transient call pause to permanent focus loss also transitions to permanent loss
        assertEquals(
            MeetingAudioFocusAction.PAUSE_FOR_PERMANENT_FOCUS_LOSS,
            MeetingAudioFocusPolicy.evaluate(
                MeetingRecordingState.PAUSED_INTERRUPTION,
                MeetingAudioFocusEvent.LOSS_PERMANENT,
            ),
        )
        // Subsequent GAIN must NEVER auto-resume PAUSED_FOCUS_LOSS or PAUSED_USER
        assertEquals(
            MeetingAudioFocusAction.NO_OP,
            MeetingAudioFocusPolicy.evaluate(
                MeetingRecordingState.PAUSED_FOCUS_LOSS,
                MeetingAudioFocusEvent.GAIN,
            ),
        )
        assertEquals(
            MeetingAudioFocusAction.NO_OP,
            MeetingAudioFocusPolicy.evaluate(
                MeetingRecordingState.PAUSED_USER,
                MeetingAudioFocusEvent.GAIN,
            ),
        )
        assertEquals(
            MeetingAudioFocusAction.NO_OP,
            MeetingAudioFocusPolicy.evaluate(
                MeetingRecordingState.PAUSED_FOCUS_LOSS,
                MeetingAudioFocusEvent.LOSS_PERMANENT,
            ),
        )

        val permanentCopy = MeetingAudioFocusPolicy.statusCopyFor(
            state = MeetingRecordingState.PAUSED_FOCUS_LOSS,
            elapsedFormatted = "12:34",
            segmentNumber = 3,
        )
        assertFalse(permanentCopy.expectsAutoResume)
        assertTrue(permanentCopy.shouldPostAlertNotification)
        val permanentMsg = requireNotNull(permanentCopy.statusMessage)
        assertTrue(permanentMsg.contains("Tap Resume", ignoreCase = true))
        assertTrue(permanentCopy.notificationBody.contains("Tap Resume", ignoreCase = true))
        assertFalse(permanentMsg.contains("call ends", ignoreCase = true))
        assertFalse(permanentCopy.notificationBody.contains("call ends", ignoreCase = true))
        assertEquals(NotificationChannelImportance.HIGH, NotificationChannelSpec.MEETING_RECORDER_ALERTS.importance)
        assertEquals(NotificationChannelImportance.LOW, NotificationChannelSpec.MEETING_RECORDER.importance)
    }

    @Test
    fun permanentFocusLossStoreStateNeverAutoResumesAllowsManualResumeAndSurvivesCrashRecovery() {
        val dir = tempFolder.newFolder("staging-permanent-focus-loss")
        val store = MeetingRecorderStore(stagingDirectory = dir)
        val begun = store.beginSession(profileId = "p1", vaultId = "v1", title = "Design Review", isLocked = false)
        begun.file.writeBytes(ByteArray(4096) { 0x1A })

        val paused = store.handlePermanentFocusLoss(
            sessionId = begun.session.id,
            activeChunkId = begun.chunk.id,
            elapsedChunkSeconds = 65.0,
        )
        assertEquals(MeetingRecordingState.PAUSED_FOCUS_LOSS, paused.state)
        assertTrue(paused.state.isActiveSession)
        assertEquals(1, paused.interruptionCount)
        assertEquals(MeetingChunkStatus.STAGED, paused.chunks.first().status)

        // Interruption-ended callback must NOT auto-resume PAUSED_FOCUS_LOSS
        val autoResumeAttempt = store.handleInterruptionEnded(begun.session.id, shouldResume = true)
        assertTrue(autoResumeAttempt is MeetingInterruptionEndOutcome.StayedPaused)
        assertEquals(MeetingRecordingState.PAUSED_FOCUS_LOSS, store.session(begun.session.id)?.state)

        // Manual user resume succeeds from PAUSED_FOCUS_LOSS
        val resumed = store.resumeByUser(begun.session.id, isLocked = false)
        assertEquals(MeetingRecordingState.RECORDING, resumed.session.state)
        assertEquals(1, resumed.chunk.index)
        assertEquals(65.0, resumed.chunk.startOffsetSeconds, 0.01)

        // Permanent focus loss followed by OS crash recovers cleanly to PENDING_UPLOAD
        resumed.file.writeBytes(ByteArray(2048) { 0x2B })
        store.handlePermanentFocusLoss(begun.session.id, resumed.chunk.id, 30.0)
        val reloaded = MeetingRecorderStore(stagingDirectory = dir)
        val recovered = reloaded.session(begun.session.id)
        assertNotNull(recovered)
        assertEquals(MeetingRecordingState.PENDING_UPLOAD, recovered!!.state)
        assertEquals(2, recovered.chunks.size)
        assertEquals(95.0, recovered.totalDurationSeconds, 0.01)
    }

    @Test
    fun shouldRolloverOrCapChunkStopsAtExact120MinuteCapAfterPauses() {
        val dir = tempFolder.newFolder("staging-cap-after-pauses")
        val store = MeetingRecorderStore(
            stagingDirectory = dir,
            chunkDurationSeconds = 300.0,
            maxTotalDurationSeconds = 7200.0,
        )
        // Normal early chunk: rolls over at 300s
        assertFalse(store.shouldRolloverOrCapChunk(completedDurationBeforeChunkSeconds = 600.0, elapsedChunkSeconds = 299.0))
        assertTrue(store.shouldRolloverOrCapChunk(completedDurationBeforeChunkSeconds = 600.0, elapsedChunkSeconds = 300.0))

        // After earlier pauses left 7140s completed (60s remaining before 120-min cap):
        // must trigger cap rollover at 60s instead of letting the chunk run to 300s (124 min).
        assertEquals(60.0, store.remainingDurationSeconds(7140.0), 0.01)
        assertFalse(store.shouldRolloverOrCapChunk(completedDurationBeforeChunkSeconds = 7140.0, elapsedChunkSeconds = 59.0))
        assertTrue(store.shouldRolloverOrCapChunk(completedDurationBeforeChunkSeconds = 7140.0, elapsedChunkSeconds = 60.0))
    }

    @Test
    fun signOutDuringVaultLookupMarksSessionFailedInsteadOfLeavingStuckUploading() = runTest {
        val dir = tempFolder.newFolder("staging-vault-401")
        val store = MeetingRecorderStore(stagingDirectory = dir)
        val profile = testProfile()
        val begun = store.beginSession(
            profileId = profile.id,
            vaultId = null, // Forces resolveVaultId network lookup
            title = "Signed Out During Vault Lookup",
            originSerialized = profile.origin?.serialized,
            isLocked = false,
        )
        begun.file.writeBytes(ByteArray(40_000) { 0x33 })
        store.stopSession(begun.session.id, begun.chunk.id, 30.0)

        val transport = FakeTransport(
            onExecute = { req ->
                when {
                    req.url.endsWith("/api/notes/vaults") ->
                        HttpResponse(401, """{"error":"unauthorized"}""".toByteArray())
                    else -> HttpResponse(500, ByteArray(0))
                }
            },
        )
        val uploader = MeetingRecorderUploader(
            store = store,
            transport = transport,
            cookieHeaderProvider = { "pocketagent_sid=expired" },
            lockChecker = StaticHeadlessAppLockChecker(false),
            transcoder = { _, _, _ -> DecodedPcmAudio(ByteArray(64_000) { 0x01 }, 2_000) },
        )

        try {
            uploader.upload(begun.session.id, profile)
            fail("Expected SignedOut")
        } catch (_: MeetingRecorderError.SignedOut) {
        }

        val sessionAfter = store.session(begun.session.id)
        assertNotNull(sessionAfter)
        assertEquals(MeetingRecordingState.FAILED, sessionAfter!!.state)
        assertTrue("Session must remain retryable (not stuck in UPLOADING)", sessionAfter.canUpload)
        assertTrue("Audio must remain preserved for retry after re-auth", begun.file.exists())
    }
}
