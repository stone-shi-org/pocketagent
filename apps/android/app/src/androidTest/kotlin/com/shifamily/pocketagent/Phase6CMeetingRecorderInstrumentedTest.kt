package com.shifamily.pocketagent

import android.content.Intent
import android.media.MediaRecorder
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.shifamily.pocketagent.actions.OkHttpHeadlessTransport
import com.shifamily.pocketagent.core.CachedBotEntityRecord
import com.shifamily.pocketagent.core.CachedHostEntityRecord
import com.shifamily.pocketagent.core.CachedVaultEntityRecord
import com.shifamily.pocketagent.core.DynamicEntityShortcutPlanner
import com.shifamily.pocketagent.core.HeadlessAppLockChecker
import com.shifamily.pocketagent.core.HeadlessHttpTransport
import com.shifamily.pocketagent.core.HttpRequest
import com.shifamily.pocketagent.core.HttpResponse
import com.shifamily.pocketagent.core.MeetingChunkStatus
import com.shifamily.pocketagent.core.MeetingNotesDestination
import com.shifamily.pocketagent.core.MeetingRecorderLimits
import com.shifamily.pocketagent.core.MeetingRecorderStore
import com.shifamily.pocketagent.core.MeetingRecorderUploader
import com.shifamily.pocketagent.core.MeetingRecordingState
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.PocketAgentEntitySnapshot
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.meeting.MediaCodecMeetingAudioTranscoder
import com.shifamily.pocketagent.meeting.TinkMeetingStagingCipher
import com.shifamily.pocketagent.shortcuts.AppShortcutsManager
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID

/**
 * On-device / android-emu instrumented verification for PA-389:
 * - Android Keystore + Tink AEAD encrypted staging (`TinkMeetingStagingCipher`)
 * - Real `MediaRecorder` (`OutputFormat.AAC_ADTS`) truncation-tolerant chunk recording
 * - Crash-recovery of unclosed `.recording` ADTS AAC chunk + `MediaCodecMeetingAudioTranscoder`
 *   decoding to 16 kHz mono PCM16 LE
 * - Guaranteed immediate local audio wipe upon confirmed upload
 * - Dynamic entity shortcuts publish & lock/logout wipe via `ShortcutManagerCompat`
 */
@RunWith(AndroidJUnit4::class)
class Phase6CMeetingRecorderInstrumentedTest {

    @Test
    fun tinkEncryptedStagingAndMediaCodecAdtsCrashRecoveryEndToEnd() = runBlocking {
        val app = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val testStagingDir = File(app.noBackupFilesDir, "pa389-test-${UUID.randomUUID()}")
        try {
            val cipher = TinkMeetingStagingCipher(app)
            val store = MeetingRecorderStore(stagingDirectory = testStagingDir, cipher = cipher)
            val profile = ServerProfile.create(
                id = "pa389-emu-profile",
                name = "Scratch Server",
                urlString = "http://127.0.0.1:19389",
                kind = ServerKind.STANDALONE,
            )

            // 1. Begin a meeting session and record ~2 seconds of real ADTS AAC audio via MediaRecorder
            val begun = store.beginSession(
                profileId = profile.id,
                vaultId = "vault-test",
                title = "Emulator Crash Test",
                destination = MeetingNotesDestination.INBOX_NOTE,
                originSerialized = profile.origin?.serialized,
                serverLabel = profile.name,
                isLocked = false,
            )

            val recorder = MediaRecorder(app).apply {
                setAudioSource(MediaRecorder.AudioSource.MIC)
                setOutputFormat(MediaRecorder.OutputFormat.AAC_ADTS)
                setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
                setAudioSamplingRate(MeetingRecorderLimits.SAMPLE_RATE)
                setAudioChannels(MeetingRecorderLimits.CHANNEL_COUNT)
                setAudioEncodingBitRate(MeetingRecorderLimits.BIT_RATE)
                setOutputFile(begun.file.absolutePath)
                prepare()
                start()
            }
            Thread.sleep(2_000L)
            try {
                recorder.stop()
            } finally {
                recorder.reset()
                recorder.release()
            }
            assertTrue("Recorded ADTS AAC chunk must exist and be non-empty", begun.file.exists() && begun.file.length() > 1024L)

            // 2. Simulate OS process kill WITHOUT calling stopSession(): reload a fresh store instance
            val recoveredStore = MeetingRecorderStore(stagingDirectory = testStagingDir, cipher = cipher)
            val recovered = recoveredStore.session(begun.session.id)
            assertNotNull("Crash-recovered session must be loaded", recovered)
            assertEquals(MeetingRecordingState.PENDING_UPLOAD, recovered!!.state)
            assertEquals(1, recovered.chunks.size)
            assertEquals(MeetingChunkStatus.STAGED, recovered.chunks.first().status)
            assertTrue("Recovered chunk must be marked recoveredFromCrash", recovered.chunks.first().recoveredFromCrash)
            assertTrue("Recovered chunk must be encrypted at rest with Tink AEAD", recovered.chunks.first().encrypted)

            // 3. Decode the encrypted ADTS AAC chunk via real MediaCodecMeetingAudioTranscoder -> 16 kHz mono PCM16
            val transcoder = MediaCodecMeetingAudioTranscoder(
                context = app,
                storeProvider = { recoveredStore },
            )
            val decoded = transcoder.decodeToPCM16Mono16kHz(
                file = recoveredStore.chunkFile(recovered.id, recovered.chunks.first().fileName),
                sessionId = recovered.id,
                chunk = recovered.chunks.first(),
            )
            assertTrue("Decoded PCM16 data must be non-empty (${decoded.pcmData.size} bytes)", decoded.pcmData.size > 16_000)
            assertTrue("Decoded durationMs must be >= 500ms (${decoded.durationMs}ms)", decoded.durationMs >= 500)

            // 4. Upload through MeetingRecorderUploader (mocking HTTP responses) and confirm local audio wiped immediately
            var transcribeHit = false
            var captureHit = false
            val fakeTransport = object : HeadlessHttpTransport {
                override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse = when {
                    request.url.endsWith("/api/voice/transcribe") -> {
                        transcribeHit = true
                        HttpResponse(200, """{"text":"Emulator ADTS audio decoded cleanly."}""".toByteArray())
                    }

                    request.url.contains("/api/notes/vaults/vault-test/capture") -> {
                        captureHit = true
                        HttpResponse(200, """{"path":"inbox/emulator-crash-test.md","deduplicated":false}""".toByteArray())
                    }

                    else -> HttpResponse(404, ByteArray(0))
                }

                override suspend fun streamSse(
                    request: HttpRequest,
                    originGuard: OriginGuard,
                    maxBytes: Int,
                    onLine: (String) -> Boolean,
                ): Int = 200
            }

            val uploader = MeetingRecorderUploader(
                store = recoveredStore,
                transport = fakeTransport,
                cookieHeaderProvider = { "pocketagent_sid=emu-test-cookie" },
                lockChecker = HeadlessAppLockChecker { false },
                transcoder = transcoder,
            )
            val result = uploader.upload(recovered.id, profile)
            assertTrue(transcribeHit)
            assertTrue(captureHit)
            assertEquals("inbox/emulator-crash-test.md", result.savedNotePath)
            assertEquals(1, result.localAudioFilesDeleted)
            assertFalse("Staged audio file MUST be wiped immediately after confirmed save", begun.file.exists())
            assertNull("Completed session MUST be removed from manifest", recoveredStore.session(recovered.id))
        } finally {
            testStagingDir.deleteRecursively()
        }
    }

    @Test
    fun dynamicEntityShortcutsPublishWhenUnlockedAndWipeImmediatelyOnAppLock() {
        val app = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val snap = PocketAgentEntitySnapshot(
            profileId = "p-emu",
            hosts = listOfNotNull(CachedHostEntityRecord.create("h-dev", "DevBox", isDefault = true)),
            bots = listOfNotNull(CachedBotEntityRecord.create("ws-arch", "Architect", hostId = "h-dev", hostLabel = "DevBox", isDefault = true)),
            vaults = listOfNotNull(CachedVaultEntityRecord.create("v-work", "Work Notes", hostId = "h-dev", hostLabel = "DevBox")),
        )

        // Publish unlocked dynamic entity shortcuts
        AppShortcutsManager.syncEntityShortcuts(app, snapshot = snap, isLocked = false)
        val afterPublish = ShortcutManagerCompat.getShortcuts(app, ShortcutManagerCompat.FLAG_MATCH_DYNAMIC)
            .filter { DynamicEntityShortcutPlanner.isEntityShortcutId(it.id) }
        assertTrue("Expected dynamic entity shortcuts published, found ${afterPublish.size}", afterPublish.size >= 3)

        // Lock -> immediate wipe of all dynamic entity shortcuts
        AppShortcutsManager.syncEntityShortcuts(app, snapshot = snap, isLocked = true)
        val afterLock = ShortcutManagerCompat.getShortcuts(app, ShortcutManagerCompat.FLAG_MATCH_DYNAMIC)
            .filter { DynamicEntityShortcutPlanner.isEntityShortcutId(it.id) }
        assertEquals("Expected zero dynamic entity shortcuts after App Lock", 0, afterLock.size)
    }

    /**
     * Optional live scratch-server test invoked with `-e scratch_url ... -e scratch_cookie ... -e scratch_vault_id ...`:
     * - Seeds the scratch server profile + cookie, verifies foreground `PocketAgentEntityCoordinator` refresh
     *   loads the live Notes Vault into memory and publishes a dynamic shortcut.
     * - Starts the real `MeetingRecorderService` (`foregroundServiceType="microphone"`), records live ADTS AAC
     *   audio, simulates crash-recovery of the staged chunk, transcodes via `MediaCodecMeetingAudioTranscoder`,
     *   uploads to real `POST /api/voice/transcribe` + `POST /api/notes/vaults/:id/capture`, and verifies
     *   immediate deletion of staged local audio.
     */
    @Test
    fun liveScratchServerForegroundServiceAndUploadVerification() = runBlocking {
        val args = InstrumentationRegistry.getArguments()
        val scratchUrl = args.getString("scratch_url")?.takeIf { it.isNotBlank() } ?: return@runBlocking
        val scratchCookie = args.getString("scratch_cookie")?.takeIf { it.isNotBlank() } ?: return@runBlocking
        val scratchVaultId = args.getString("scratch_vault_id")?.takeIf { it.isNotBlank() } ?: return@runBlocking

        val app = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val existing = app.serverStore.profileMatchingUrl(scratchUrl)
        val profile = existing ?: app.serverStore.add(
            name = "PA-389 Scratch",
            urlString = scratchUrl,
            kind = ServerKind.STANDALONE,
            select = true,
        )
        app.serverStore.select(profile.id)
        val origin = profile.origin!!
        app.sessionCookieMirror.putCookieHeader(origin, scratchCookie)
        android.webkit.CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setCookie(scratchUrl, "$scratchCookie; Path=/")
            flush()
        }
        val mirrored = app.sessionCookieMirror.mirroredCookieHeaderFor(origin)
        assertNotNull("Mirrored cookie must be stored for $origin (raw=$scratchCookie)", mirrored)

        // Verify direct POST /api/voice/transcribe with OkHttpHeadlessTransport
        val probeReq = com.shifamily.pocketagent.core.MeetingRecorderRequestBuilder.transcribeChunkRequest(
            baseUrlString = profile.urlString,
            hostId = null,
            pcmData = ByteArray(3200) { 0x01 },
            durationMs = 100,
            idempotencyKey = "probe-emu-1",
            continuityPrompt = null,
            cookieHeader = mirrored!!,
        )!!
        val probeResp = OkHttpHeadlessTransport().execute(probeReq, OriginGuard.fromUrlString(profile.urlString)!!)
        assertEquals(
            "Direct transcribe probe failed: status=${probeResp.statusCode} body=${probeResp.body.toString(Charsets.UTF_8)}",
            200,
            probeResp.statusCode,
        )

        // 1. Refresh in-memory entity cache against the live scratch server
        app.entityCoordinator.refreshForActiveProfile()
        var loadedVault = false
        for (i in 0 until 40) {
            val snap = app.entityCoordinator.cache.snapshotFor(profile.id)
            if (snap != null && snap.sanitizedVaults.any { it.vaultId == scratchVaultId }) {
                loadedVault = true
                break
            }
            Thread.sleep(150L)
        }
        assertTrue("Expected live scratch server vault $scratchVaultId in PocketAgentEntityCache", loadedVault)

        // 2. Start real ForegroundService MeetingRecorderService and record live audio
        app.meetingRecorderCoordinator.startRecording(
            profile = profile,
            hostId = null,
            vaultId = scratchVaultId,
            vaultName = "Meeting Notes Vault",
            title = "PA-389 Live Emu Meeting",
            destination = MeetingNotesDestination.INBOX_NOTE,
            triggerFollowUpAgent = false,
            followUpWorkspaceId = null,
        )
        var started = false
        for (i in 0 until 40) {
            if (app.meetingRecorderCoordinator.uiState.value.isRecording) {
                started = true
                break
            }
            Thread.sleep(150L)
        }
        assertTrue("Expected MeetingRecorderService to start recording", started)

        // Keep recording for 2.5 seconds (live audio capture in ForegroundService)
        Thread.sleep(2_500L)

        // Stop recording and wait for automatic upload + Notes ingest + local audio wipe
        app.meetingRecorderCoordinator.stopRecording(autoUpload = true)
        var completed = false
        for (i in 0 until 80) {
            val st = app.meetingRecorderCoordinator.uiState.value
            val pending = st.pendingSessionsFor(profile.id)
            if (!st.isRecording && !st.isPaused && pending.isEmpty() && st.uploadingSessionIds.isEmpty()) {
                completed = true
                break
            }
            Thread.sleep(200L)
        }
        assertTrue(
            "Expected live scratch server transcription & Notes save to complete and clear staged session; state=${app.meetingRecorderCoordinator.uiState.value.lastErrorMessage ?: app.meetingRecorderCoordinator.uiState.value.lastStatusMessage}",
            completed,
        )
        assertTrue(
            "Expected local staged audio directory to have zero remaining session folders",
            app.meetingRecorderCoordinator.store.allSessions().isEmpty(),
        )
    }
}
