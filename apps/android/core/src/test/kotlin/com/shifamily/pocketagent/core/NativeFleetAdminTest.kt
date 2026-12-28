package com.shifamily.pocketagent.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

@OptIn(ExperimentalCoroutinesApi::class)
class NativeFleetAdminTest {

    private val standaloneProfile = ServerProfile(
        id = "srv-standalone",
        name = "Dev Box",
        urlString = "https://dev.example.com:8443",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    private val hubProfile = ServerProfile(
        id = "srv-hub",
        name = "Fleet Hub",
        urlString = "https://hub.example.com",
        kind = ServerKind.HUB,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    private val samplePending = DeviceAuthPendingRequestDto(
        userCode = "ABCD-2345",
        userAgent = "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) Safari/605.1.15",
        ip = "10.0.0.42",
        createdAt = 1_700_000_000_000L,
        expiresAt = 1_700_000_300_000L,
    )

    // ---- 1. AppLockPolicy PA-415 Predicates ----

    @Test
    fun appLockPolicyDeniesAllFleetAdminAndDeviceApprovalWhenLocked() {
        assertFalse(AppLockPolicy.allowsDeviceApprovalPresentation(isLocked = true))
        assertFalse(AppLockPolicy.allowsDeviceApprovalAction(isLocked = true))
        assertFalse(AppLockPolicy.allowsFleetAdminPresentation(isLocked = true))
        assertFalse(AppLockPolicy.allowsFleetAdminNetworkActivity(isLocked = true))
        assertFalse(AppLockPolicy.allowsFleetAdminMutation(isLocked = true))
        assertFalse(AppLockPolicy.allowsProvidersHealthPresentation(isLocked = true))

        assertTrue(AppLockPolicy.allowsDeviceApprovalPresentation(isLocked = false))
        assertTrue(AppLockPolicy.allowsDeviceApprovalAction(isLocked = false))
        assertTrue(AppLockPolicy.allowsFleetAdminPresentation(isLocked = false))
        assertTrue(AppLockPolicy.allowsFleetAdminNetworkActivity(isLocked = false))
        assertTrue(AppLockPolicy.allowsFleetAdminMutation(isLocked = false))
        assertTrue(AppLockPolicy.allowsProvidersHealthPresentation(isLocked = false))
    }

    // ---- 2. PA-224 Code Formatting, UA Parser, Countdown ----

    @Test
    fun deviceApprovalCodeFormatterNormalizesAndValidates() {
        assertEquals("ABCD-2345", DeviceApprovalCodeFormatter.format("ab cd - 2345!"))
        assertEquals("ABCD-2345", DeviceApprovalCodeFormatter.format("abcd2345extra"))
        assertEquals("AB12", DeviceApprovalCodeFormatter.format("ab-12"))
        assertEquals("", DeviceApprovalCodeFormatter.format("---   "))
        assertTrue(DeviceApprovalCodeFormatter.isComplete("abcd2345"))
        assertFalse(DeviceApprovalCodeFormatter.isComplete("abcd234"))
        assertTrue(DeviceApprovalCodeFormatter.isLookupReady("ab12"))
        assertFalse(DeviceApprovalCodeFormatter.isLookupReady("ab1"))
    }

    @Test
    fun deviceApprovalUserAgentParserSummarizesPlatformsAndClients() {
        assertEquals("Unknown device", DeviceApprovalUserAgentParser.summarize(null))
        assertEquals("Unknown device", DeviceApprovalUserAgentParser.summarize("   "))
        assertEquals("PocketAgent Android", DeviceApprovalUserAgentParser.summarize("PocketAgentAndroid/1.0 (Android 15)"))
        assertEquals("PocketAgent Mac", DeviceApprovalUserAgentParser.summarize("PocketAgentMac/1.0 (macOS 15)"))
        assertEquals("PocketAgent App on iPad", DeviceApprovalUserAgentParser.summarize("PocketAgent/1.0 iPad"))
        assertEquals("Safari on iPad", DeviceApprovalUserAgentParser.summarize(samplePending.userAgent))
        assertEquals("Chrome on macOS", DeviceApprovalUserAgentParser.summarize("Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/130.0 Safari/537.36"))
        assertEquals("curl", DeviceApprovalUserAgentParser.summarize("curl/8.7.1"))
    }

    @Test
    fun deviceApprovalCountdownFormatsRemainingAndExpired() {
        assertEquals("5:00", DeviceApprovalCountdown.formatRemaining(300_000L, 0L))
        assertEquals("1:01", DeviceApprovalCountdown.formatRemaining(60_001L, 0L))
        assertEquals("0:01", DeviceApprovalCountdown.formatRemaining(1L, 0L))
        assertEquals("Expired", DeviceApprovalCountdown.formatRemaining(1000L, 1000L))
        assertEquals("Expired", DeviceApprovalCountdown.formatRemaining(500L, 1000L))
        assertTrue(DeviceApprovalCountdown.isExpired(1000L, 1000L))
        assertFalse(DeviceApprovalCountdown.isExpired(1001L, 1000L))
    }

    // ---- 3. PA-224 Confirmation Gate & Request Builder Strictness ----

    @Test
    fun deviceApprovalGateRequiresUnlockedExplicitBiometricAndUnexpired() {
        val now = 1_700_000_010_000L
        assertTrue(
            DeviceApprovalConfirmationGate.verify(
                samplePending, DeviceApprovalDecision.APPROVE,
                isLocked = true, explicitHumanAction = true, biometricAuthenticated = true, nowMs = now,
            ).exceptionOrNull() is NativeDeviceApprovalError.AppLocked,
        )
        assertTrue(
            DeviceApprovalConfirmationGate.verify(
                samplePending, DeviceApprovalDecision.APPROVE,
                isLocked = false, explicitHumanAction = false, biometricAuthenticated = true, nowMs = now,
            ).exceptionOrNull() is NativeDeviceApprovalError.ExplicitHumanConfirmationRequired,
        )
        assertTrue(
            DeviceApprovalConfirmationGate.verify(
                samplePending, DeviceApprovalDecision.APPROVE,
                isLocked = false, explicitHumanAction = true, biometricAuthenticated = false, nowMs = now,
            ).exceptionOrNull() is NativeDeviceApprovalError.BiometricConfirmationRequired,
        )
        assertTrue(
            DeviceApprovalConfirmationGate.verify(
                samplePending, DeviceApprovalDecision.APPROVE,
                isLocked = false, explicitHumanAction = true, biometricAuthenticated = true,
                nowMs = samplePending.expiresAt,
            ).exceptionOrNull() is NativeDeviceApprovalError.ExpiredRequest,
        )
        assertTrue(
            DeviceApprovalConfirmationGate.verify(
                samplePending.copy(userCode = "AB12"), DeviceApprovalDecision.APPROVE,
                isLocked = false, explicitHumanAction = true, biometricAuthenticated = true, nowMs = now,
            ).exceptionOrNull() is NativeDeviceApprovalError.InvalidCodeFormat,
        )

        val token = DeviceApprovalConfirmationGate.verify(
            samplePending, DeviceApprovalDecision.APPROVE,
            isLocked = false, explicitHumanAction = true, biometricAuthenticated = true, nowMs = now,
        ).getOrThrow()
        assertEquals("ABCD-2345", token.userCode)
        assertEquals(DeviceApprovalDecision.APPROVE, token.decision)

        // Session revocation gate
        assertTrue(
            DeviceApprovalConfirmationGate.verifySessionRevocation(
                "sess-abc-123", isLocked = false, explicitHumanAction = false, biometricAuthenticated = true,
            ).isFailure,
        )
        assertTrue(
            DeviceApprovalConfirmationGate.verifySessionRevocation(
                "../evil", isLocked = false, explicitHumanAction = true, biometricAuthenticated = true,
            ).isFailure,
        )
        assertEquals(
            "sess-abc-123",
            DeviceApprovalConfirmationGate.verifySessionRevocation(
                "sess-abc-123", isLocked = false, explicitHumanAction = true, biometricAuthenticated = true,
            ).getOrThrow(),
        )
    }

    @Test
    fun deviceApprovalRequestsTargetRootOriginAndKeepCodeInBodyOnly() {
        val lookup = NativeDeviceApprovalRequestBuilder.lookupRequest(
            baseUrlString = "https://hub.example.com/",
            userCode = "abcd2345",
            cookieHeader = "pocketagent_hub_sid=secret",
        )!!
        assertEquals("https://hub.example.com/api/auth/device/lookup", lookup.url)
        assertEquals("POST", lookup.method)
        assertFalse(lookup.url.contains("ABCD"))
        assertFalse(lookup.url.contains("/h/"))
        val lookupJson = Json.parseToJsonElement(lookup.body!!.toString(Charsets.UTF_8)).jsonObject
        assertEquals(setOf("userCode"), lookupJson.keys)
        assertEquals("ABCD-2345", lookupJson["userCode"]!!.jsonPrimitive.content)

        val approveToken = DeviceApprovalConfirmationToken("ABCD-2345", DeviceApprovalDecision.APPROVE, 1_700_000_010_000L)
        val denyToken = DeviceApprovalConfirmationToken("ABCD-2345", DeviceApprovalDecision.DENY, 1_700_000_010_000L)

        assertNotNull(NativeDeviceApprovalRequestBuilder.approveRequest("https://hub.example.com", approveToken, "c=1"))
        assertNull(NativeDeviceApprovalRequestBuilder.approveRequest("https://hub.example.com", denyToken, "c=1"))
        assertNotNull(NativeDeviceApprovalRequestBuilder.denyRequest("https://hub.example.com", denyToken, "c=1"))
        assertNull(NativeDeviceApprovalRequestBuilder.denyRequest("https://hub.example.com", approveToken, "c=1"))

        assertNull(NativeDeviceApprovalRequestBuilder.revokeSessionRequest("https://hub.example.com", "../etc", "c=1"))
        val revoke = NativeDeviceApprovalRequestBuilder.revokeSessionRequest("https://hub.example.com", "pub_id_123", "c=1")!!
        assertEquals("DELETE", revoke.method)
        assertEquals("https://hub.example.com/api/auth/sessions/pub_id_123", revoke.url)
    }

    @Test
    fun deviceApprovalClientDecodesAndRedactsErrors() = runTest {
        val requests = CopyOnWriteArrayList<HttpRequest>()
        val transport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse {
                requests.add(request)
                return when {
                    request.url.endsWith("/api/auth/device/lookup") -> HttpResponse(
                        200,
                        """{"request":{"userCode":"ABCD-2345","userAgent":"PocketAgentMac/1.0","ip":"10.0.0.9","createdAt":1000,"expiresAt":9000,"extraIgnored":"x"}}""".toByteArray(),
                    )
                    request.url.endsWith("/api/auth/device/approve") -> HttpResponse(
                        403,
                        """{"error":{"code":"cookie_session_required","message":"Denied for Bearer supersecrettoken123"}}""".toByteArray(),
                    )
                    else -> HttpResponse(200, """{"sessions":[]}""".toByteArray())
                }
            }

            override suspend fun streamSse(
                request: HttpRequest,
                originGuard: OriginGuard,
                maxBytes: Int,
                onLine: (String) -> Boolean,
            ): Int = 200
        }
        val client = NativeDeviceApprovalClient(transport) { "pocketagent_sid=tok" }
        val pending = client.lookupDevice(hubProfile, "abcd-2345")
        assertEquals("ABCD-2345", pending.userCode)
        assertEquals("PocketAgent Mac", pending.deviceLabel)
        assertEquals("10.0.0.9", pending.ip)

        val token = DeviceApprovalConfirmationToken("ABCD-2345", DeviceApprovalDecision.APPROVE, 2000L)
        val err = runCatching { client.approveDevice(hubProfile, token) }.exceptionOrNull()
        assertTrue(err is NativeDeviceApprovalError.CookieSessionRequired)
    }

    @Test
    fun deviceApprovalStoreEnforcesGateAndWipesOnLockLogoutAndSwitch() = runTest {
        val approveCalled = AtomicBoolean(false)
        val lookupGate = CompletableDeferred<Unit>()
        var blockLookup = false
        val service = object : NativeDeviceApprovalService {
            override suspend fun lookupDevice(profile: ServerProfile, userCode: String): DeviceAuthPendingRequestDto {
                if (blockLookup) lookupGate.await()
                return samplePending
            }

            override suspend fun approveDevice(
                profile: ServerProfile,
                confirmation: DeviceApprovalConfirmationToken,
            ): DeviceAuthApproveResponseDto {
                approveCalled.set(true)
                return DeviceAuthApproveResponseDto(true, samplePending.userAgent, samplePending.ip, 1000L, 9000L)
            }

            override suspend fun denyDevice(
                profile: ServerProfile,
                confirmation: DeviceApprovalConfirmationToken,
            ): DeviceAuthDenyResponseDto = DeviceAuthDenyResponseDto(true)

            override suspend fun fetchActiveSessions(profile: ServerProfile): List<AuthSessionSummaryDto> =
                listOf(AuthSessionSummaryDto("id1", "abcd1234", "Chrome/130 Android", 1000L, 2000L, 9000L, true))

            override suspend fun revokeSession(profile: ServerProfile, sessionPublicId: String): RevokeAuthSessionResponseDto =
                RevokeAuthSessionResponseDto(true, false)
        }

        val store = NativeDeviceApprovalStore(service = service, clockMs = { 1_700_000_010_000L })
        store.updateCodeInput("abcd2345")
        store.lookup(standaloneProfile)
        assertNotNull(store.currentState.pendingRequest)

        // Cannot approve without biometric
        assertFalse(store.approvePending(standaloneProfile, explicitHumanAction = true, biometricAuthenticated = false))
        assertFalse(approveCalled.get())

        // Cannot approve without explicit human action
        assertFalse(store.approvePending(standaloneProfile, explicitHumanAction = false, biometricAuthenticated = true))
        assertFalse(approveCalled.get())

        // App Lock wipes immediately
        store.setLocked(true)
        assertEquals("", store.currentState.codeInput)
        assertNull(store.currentState.pendingRequest)
        assertTrue(store.currentState.activeSessions.isEmpty())
        assertTrue(store.currentState.isLocked)

        // In-flight lookup discarded when locked before completion
        store.setLocked(false)
        blockLookup = true
        val job = async { store.lookup(standaloneProfile, "ABCD-2345") }
        advanceUntilIdle()
        store.setAuthenticated(false)
        lookupGate.complete(Unit)
        job.await()
        assertNull(store.currentState.pendingRequest)
        assertEquals("", store.currentState.codeInput)

        // Full approve flow + server switch wipe
        blockLookup = false
        store.lookup(standaloneProfile, "ABCD-2345")
        assertTrue(store.approvePending(standaloneProfile, explicitHumanAction = true, biometricAuthenticated = true))
        assertTrue(approveCalled.get())
        assertEquals(1, store.currentState.activeSessions.size)
        store.handleServerSwitched()
        assertTrue(store.currentState.activeSessions.isEmpty())
        assertNull(store.currentState.noticeMessage)
    }

    // ---- 4. Closed-Enum Agent CLI Validation & SSE Parser ----

    @Test
    fun installableAgentCliIdStrictlyMatchesProtocolEnum() {
        assertEquals(
            setOf("claude", "codex", "opencode", "agy", "pi"),
            InstallableAgentCliId.entries.map { it.wireValue }.toSet(),
        )
        for (id in listOf("claude", "codex", "opencode", "agy", "pi")) {
            assertNotNull("Expected $id to parse", InstallableAgentCliId.parse(id))
        }
        val rejected = listOf(
            "", " ", "gemini", "CLAUDE", " claude", "claude ",
            "/usr/bin/claude", "../claude", "claude --version",
            "@anthropic-ai/claude-code", "bash", "shell", "claude\\n",
        )
        for (bad in rejected) {
            assertNull("Expected '$bad' to be rejected", InstallableAgentCliId.parse(bad))
        }
    }

    @Test
    fun installOrUpdateRequestContainsOnlyClosedEnumIdAndTarget() {
        val req = NativeFleetAdminRequestBuilder.installOrUpdateAgentRequest(
            baseUrlString = "https://hub.example.com",
            hostId = "node-1",
            cliId = InstallableAgentCliId.CLAUDE,
            action = AgentInstallAction.UPDATE,
            afterSeq = 12,
            cookieHeader = "c=1",
        )!!
        assertEquals("https://hub.example.com/h/node-1/api/agents/install?afterSeq=12", req.url)
        assertEquals("text/event-stream", req.headers["Accept"])
        val obj = Json.parseToJsonElement(req.body!!.toString(Charsets.UTF_8)).jsonObject
        assertEquals(setOf("id", "target"), obj.keys)
        assertEquals("claude", obj["id"]!!.jsonPrimitive.content)
        assertEquals("update", obj["target"]!!.jsonPrimitive.content)
    }

    @Test
    fun decodeAgentCliStatusesDropsUnknownIdsAndRedactsErrors() {
        val installable = """
            {"agents":[
              {"id":"claude","displayName":"Claude Code","method":"official-script","source":"https://user:pass@claude.ai/install.sh?token=secret123"},
              {"id":"gemini","displayName":"Gemini","method":"npm","source":"@google/gemini-cli"},
              {"id":"../evil","displayName":"Evil","method":"npm","source":"evil"}
            ]}
        """.trimIndent()
        val agents = """
            {"agents":[
              {"id":"claude","available":true,"setupState":"ready","installedVersion":"1.0.0","latestVersion":"1.1.0","hasUpdate":true,"otherCopies":[{"kind":"install-prefix"}],"lastInstallError":"Failed with Bearer tok_secret_value_123"}
            ]}
        """.trimIndent()
        val items = NativeFleetAdminDecoder.decodeAgentCliStatuses(installable, agents)
        assertEquals(1, items.size)
        val claude = items.single()
        assertEquals(InstallableAgentCliId.CLAUDE, claude.id)
        assertTrue(claude.hasUpdate)
        assertTrue(claude.hasRemovablePrefixCopy)
        assertFalse(claude.source.contains("pass"))
        assertFalse(claude.source.contains("secret123"))
        assertFalse(claude.lastInstallError!!.contains("tok_secret_value_123"))
    }

    @Test
    fun agentInstallSseParserRedactsLogsAndDropsUnknownCliAndCapsRing() {
        val parser = AgentInstallSseParser()
        assertNull(parser.feedLine(": keepalive"))
        assertNull(
            parser.feedLine("""data: {"kind":"install_started","id":"evil","action":"install","source":"x"}"""),
        )
        val started = parser.feedLine(
            """data: {"kind":"install_started","id":"codex","action":"update","source":"https://u:p@example.com/i.sh","attached":false}""",
        ) as AgentInstallProgressEvent.Started
        assertEquals(InstallableAgentCliId.CODEX, started.id)
        assertFalse(started.source.contains("u:p"))

        var job = AgentInstallLiveJobState(cliId = InstallableAgentCliId.CODEX, action = AgentInstallAction.UPDATE)
        job = job.withEvent(started)

        val secretLog = parser.feedLine(
            """data: {"kind":"install_log","seq":1,"text":"Using api_key=sk-ant-1234567890abcdef\nDone"}""",
        ) as AgentInstallProgressEvent.Log
        assertFalse(secretLog.text.contains("sk-ant-1234567890abcdef"))
        job = job.withEvent(secretLog)
        assertEquals(2, job.logLines.size)

        // Overflow 300-line ring
        val many = (1..350).joinToString("\n") { "line-$it" }
        job = job.withEvent(AgentInstallProgressEvent.Log(seq = 2, text = many, truncated = false))
        assertEquals(AgentInstallLiveJobState.MAX_LOG_LINES, job.logLines.size)
        assertTrue(job.truncated)
        assertEquals("line-350", job.logLines.last())
    }

    // ---- 5. Restart Payload Strictness & Liveness Proof Polling ----

    @Test
    fun restartRequestEncodesStrictlyForceOnly() {
        for (force in listOf(false, true)) {
            val req = NativeFleetAdminRequestBuilder.restartRequest(
                baseUrlString = "https://hub.example.com",
                hostId = "prod-1",
                force = force,
                cookieHeader = "c=1",
            )!!
            assertEquals("https://hub.example.com/h/prod-1/api/admin/restart", req.url)
            assertEquals("POST", req.method)
            val bodyStr = req.body!!.toString(Charsets.UTF_8)
            assertEquals("""{"force":$force}""", bodyStr)
            val obj = Json.parseToJsonElement(bodyStr).jsonObject
            assertEquals(setOf("force"), obj.keys)
            assertEquals(force, obj["force"]!!.jsonPrimitive.boolean)
        }
    }

    @Test
    fun restartConfirmationGateRequiresBothStepsAndUnlocked() {
        assertTrue(
            FleetRestartConfirmationGate.verify("h1", "Prod", false, true, true, true)
                .exceptionOrNull() is NativeFleetAdminError.AppLocked,
        )
        assertTrue(
            FleetRestartConfirmationGate.verify("h1", "   ", false, false, true, true)
                .exceptionOrNull() is NativeFleetAdminError.ConfirmationRequired,
        )
        assertTrue(
            FleetRestartConfirmationGate.verify("h1", "Prod", false, false, true, false)
                .exceptionOrNull() is NativeFleetAdminError.ConfirmationRequired,
        )
        assertTrue(
            FleetRestartConfirmationGate.verify("h1", "Prod", false, false, false, true)
                .exceptionOrNull() is NativeFleetAdminError.ConfirmationRequired,
        )
        val ok = FleetRestartConfirmationGate.verify("h1", "Prod", true, false, true, true).getOrThrow()
        assertEquals("h1", ok.hostId)
        assertEquals("Prod", ok.targetHostName)
        assertTrue(ok.force)
    }

    @Test
    fun restartLivenessTrackerRequiresUptimeResetOrDownThenUp() {
        val range = ProtocolRange(21, 21)
        // Uptime reset case
        val t1 = FleetRestartLivenessTracker(baselineUptimeSeconds = 500.0)
        assertFalse(t1.recordProbeSuccess(HealthPayload("ok", "1.0.0", range, 502.0)))
        assertFalse(t1.recordProbeSuccess(HealthPayload("ok", "1.0.0", range, 505.0)))
        assertTrue(t1.recordProbeSuccess(HealthPayload("ok", "1.0.1", range, 1.2)))

        // Down-then-up case
        val t2 = FleetRestartLivenessTracker(baselineUptimeSeconds = 100.0)
        assertFalse(t2.recordProbeSuccess(HealthPayload("ok", "1.0.0", range, 102.0)))
        t2.recordProbeFailure()
        assertTrue(t2.observedDown)
        assertTrue(t2.recordProbeSuccess(HealthPayload("ok", "1.0.1", range, 120.0)))

        // No baseline: first ok sets high-water mark, does NOT immediately prove restart
        val t3 = FleetRestartLivenessTracker(baselineUptimeSeconds = null)
        assertFalse(t3.recordProbeSuccess(HealthPayload("ok", "1.0.0", range, 50.0)))
        assertFalse(t3.recordProbeSuccess(HealthPayload("ok", "1.0.0", range, 52.0)))
        assertTrue(t3.recordProbeSuccess(HealthPayload("ok", "1.0.0", range, 3.0)))
    }

    @Test
    fun fleetAdminStoreRestartPollsHealthAndHandles409Blockers() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val probeCount = AtomicInteger(0)
        var return409 = true
        val range = ProtocolRange(21, 21)
        val service = FakeFleetAdminService(
            onProbeHealth = { _, hostId ->
                assertEquals("h1", hostId)
                when (probeCount.getAndIncrement()) {
                    0 -> HealthPayload("ok", "1.0.0", range, 400.0) // baseline
                    1 -> HealthPayload("ok", "1.0.0", range, 403.0) // still draining
                    2 -> throw IOException("connection refused") // down
                    else -> HealthPayload("ok", "1.2.0", range, 2.0) // back online
                }
            },
            onRestart = { _, conf ->
                if (return409) {
                    throw NativeFleetAdminError.DrainBlocked(
                        detail = "Busy",
                        blockers = listOf(
                            FleetDrainBlockerDto(
                                kind = FleetDrainBlockerKind.SESSION,
                                id = "s1",
                                title = "Build",
                                reason = FleetDrainBlockerReason.MID_TURN,
                            ),
                        ),
                    )
                }
                FleetRestartAcceptedDto(true, conf.force, emptyList(), 75)
            },
        )
        val store = NativeFleetAdminStore(
            service = service,
            scope = kotlinx.coroutines.CoroutineScope(dispatcher),
            restartPollInitialDelayMs = 10L,
            restartPollIntervalMs = 10L,
            restartPollMaxAttempts = 5,
        )

        // 409 populates blockers
        val blocked = store.requestHostRestart(hubProfile, "h1", "Node 1", false, true, true)
        assertNull(blocked)
        assertEquals(1, store.currentState.drainStateByHostKey["h1"]?.blockers?.size)

        // Now accept restart and poll until back online
        return409 = false
        probeCount.set(0)
        val accepted = store.requestHostRestart(hubProfile, "h1", "Node 1", true, true, true)
        assertNotNull(accepted)
        assertEquals(FleetHostRestartPhase.Restarting("Node 1"), store.currentState.restartPhase)
        advanceUntilIdle()
        assertEquals(FleetHostRestartPhase.BackOnline("Node 1", "1.2.0"), store.currentState.restartPhase)
    }

    // ---- 6. Semver, Drift & Protocol Compatibility ----

    @Test
    fun versionDriftAndProtocolIncompatibilityPrecedence() {
        assertEquals(0, FleetSemver.compare("1.2.3+sha1", "1.2.3+sha2"))
        assertTrue(FleetSemver.compare("1.2.3-alpha.1", "1.2.3")!! < 0)
        assertTrue(FleetSemver.compare("1.2.3-alpha.2", "1.2.3-alpha.10")!! < 0)
        assertEquals("2.0.0", FleetSemver.latestKnownVersion(listOf("1.9.0", null, "bad", "2.0.0", "2.0.0-rc.1")))

        val incompat = FleetHostCompatibility.negotiate(clientVersion = 21, hostRange = ProtocolRange(19, 20))
        assertFalse(incompat.compatible)
        assertEquals(FleetProtocolIncompatibilityReason.ABOVE_MAX, incompat.reason)

        val behind = FleetVersionDrift.detect("1.0.0", "1.5.0")
        assertEquals(FleetVersionDriftState.BEHIND, behind.state)
        assertEquals(FleetHostVersionStatus.INCOMPATIBLE, FleetHostVersionStatus.resolve(incompat, behind))

        val compat = FleetHostCompatibility.negotiate(clientVersion = 21, hostRange = ProtocolRange(20, 22))
        assertEquals(FleetHostVersionStatus.BEHIND, FleetHostVersionStatus.resolve(compat, behind))
        assertEquals(
            FleetHostVersionStatus.OK,
            FleetHostVersionStatus.resolve(compat, FleetVersionDrift.detect("1.5.0", "1.5.0")),
        )
    }

    // ---- 7. Zero-Secret Redaction & Decoders ----

    @Test
    fun zeroSecretRedactorScrubsAllSecretShapesAndUrls() {
        val pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----"
        assertEquals("[REDACTED]", ZeroSecretRedactor.redact(pem))

        val bearer = "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sig_1234567890"
        val redactedBearer = ZeroSecretRedactor.redact(bearer)
        assertFalse(redactedBearer.contains("eyJhbGci"))
        assertFalse(ZeroSecretRedactor.containsSecret(redactedBearer))

        val cookie = "Set-Cookie: pocketagent_sid=supersecretcookie123; HttpOnly"
        val redactedCookie = ZeroSecretRedactor.redact(cookie)
        assertFalse(redactedCookie.contains("supersecretcookie123"))

        val kv = "api_key=sk-ant-api03-abcdef123456 webhook_secret: whsec_abcdef123456"
        val redactedKv = ZeroSecretRedactor.redact(kv)
        assertFalse(redactedKv.contains("sk-ant-"))
        assertFalse(redactedKv.contains("whsec_"))

        val url = "https://admin:hunter2@mcp.example.com:9443/sse?api_key=sk-1234567890ab&mode=readonly&custom=pah_1234567890ab#frag"
        val safeUrl = ZeroSecretRedactor.sanitizeUrlForDisplay(url)
        assertFalse(safeUrl.contains("hunter2"))
        assertFalse(safeUrl.contains("admin:"))
        assertFalse(safeUrl.contains("sk-1234567890ab"))
        assertFalse(safeUrl.contains("pah_1234567890ab"))
        assertFalse(safeUrl.contains("#frag"))
        assertTrue(safeUrl, safeUrl.contains("mode=readonly"))
        assertTrue(safeUrl, safeUrl.contains("api_key=[REDACTED]"))
        assertTrue(safeUrl, safeUrl.contains("custom=REDACTED"))
    }

    @Test
    fun zeroSecretDecodersDropSecretFieldsAndClassifyMcpHealth() {
        val providersJson = """
            {"encryptionAvailable":true,"providers":[
              {"id":"p1","label":"OpenAI","kind":"openai","baseUrl":"https://u:p@api.openai.com/v1?api_key=sk-proj-secret123456","hasApiKey":true,"apiKey":"sk-proj-secret123456","encryptedKey":"deadbeef","lastError":"401 Bearer sk-proj-secret123456"}
            ]}
        """.trimIndent()
        val (providers, enc) = NativeFleetAdminDecoder.decodeLlmProviders(providersJson)
        assertEquals(true, enc)
        val p = providers.single()
        assertEquals(ProviderHealthStatus.DEGRADED, p.healthStatus)
        assertFalse(p.toString().contains("sk-proj-secret123456"))
        assertFalse(p.toString().contains("deadbeef"))
        assertFalse(p.baseUrl.contains("u:p"))

        val customJson = """
            {"providers":[
              {"id":"c1","name":"Bedrock Proxy","providerKind":"anthropic","baseUrl":"https://k:v@proxy.local","models":["claude-sonnet"],"defaultModel":"claude-sonnet","apiKey":"sk-ant-secret999999"}
            ]}
        """.trimIndent()
        val custom = NativeFleetAdminDecoder.decodeCustomClaudeProfiles(customJson).single()
        assertFalse(custom.toString().contains("sk-ant-secret999999"))
        assertFalse(custom.baseUrl.contains("k:v"))

        val now = 1_700_000_000_000L
        val mcpJson = """
            {"registries":[
              {"id":"m1","name":"Jira","transport":"http","url":"https://mcp.local/jira?token=secret123456","authKind":"bearer","bearerToken":"supersecretbearer","enabled":true,"toolCount":42,"lastConnectedAt":1699999990000},
              {"id":"m2","name":"Broken","transport":"sse","url":"https://mcp.local/b","authKind":"header","headerName":"X-API-Key","headerValue":"topsecret","enabled":true,"toolCount":0,"lastError":"Auth failed Bearer tok_abc123456"},
              {"id":"m3","name":"Cool","transport":"http","url":"https://mcp.local/c","authKind":"none","enabled":true,"toolCount":3,"cooldownUntil":1700000060000},
              {"id":"m4","name":"Off","transport":"http","url":"https://mcp.local/d","authKind":"none","enabled":false,"toolCount":1},
              {"id":"m5","name":"Fresh","transport":"http","url":"https://mcp.local/e","authKind":"none","enabled":true,"toolCount":0}
            ]}
        """.trimIndent()
        val servers = NativeFleetAdminDecoder.decodeMcpServers(mcpJson, nowMs = now)
        assertEquals(McpServerHealthState.CONNECTED, servers[0].healthState)
        assertEquals("Bearer (hidden)", servers[0].authBadgeLabel)
        assertEquals(42, servers[0].toolCount)
        assertFalse(servers[0].toString().contains("supersecretbearer"))
        assertFalse(servers[0].url.contains("secret123456"))

        assertEquals(McpServerHealthState.DEGRADED, servers[1].healthState)
        assertEquals("Header: X-API-Key (hidden)", servers[1].authBadgeLabel)
        assertFalse(servers[1].toString().contains("topsecret"))
        assertFalse(servers[1].lastError!!.contains("tok_abc123456"))

        assertEquals(McpServerHealthState.COOLDOWN, servers[2].healthState)
        assertEquals(McpServerHealthState.DISABLED, servers[3].healthState)
        assertEquals(McpServerHealthState.NEVER_CONNECTED, servers[4].healthState)
    }

    // ---- 8. Hub Host Scoping & App Lock / Logout Wipe ----

    @Test
    fun hubHostSwitchDiscardsStaleResponsesAndIsolatesInstallJobs() = runTest {
        val dispatcher = StandardTestDispatcher(testScheduler)
        val hostACliGate = CompletableDeferred<Unit>()
        val hostAInstallGate = CompletableDeferred<Unit>()
        val hostAInstallCancelled = AtomicBoolean(false)
        val service = FakeFleetAdminService(
            onFetchClis = { _, hostId ->
                if (hostId == "host-a") {
                    hostACliGate.await()
                    listOf(AgentCliStatusItem(InstallableAgentCliId.CLAUDE, "Claude A", "official-script", ""))
                } else {
                    listOf(AgentCliStatusItem(InstallableAgentCliId.CODEX, "Codex B", "official-script", ""))
                }
            },
            onInstall = { _, hostId, _, _, onEvent ->
                onEvent(AgentInstallProgressEvent.Log(1, "Installing on $hostId", false))
                if (hostId == "host-a") {
                    try {
                        hostAInstallGate.await()
                    } catch (err: kotlinx.coroutines.CancellationException) {
                        hostAInstallCancelled.set(true)
                        throw err
                    }
                }
            },
        )

        val store = NativeFleetAdminStore(
            service = service,
            scope = kotlinx.coroutines.CoroutineScope(dispatcher),
        )
        store.selectHost("host-a")
        store.startAgentCliInstallOrUpdate(hubProfile, "host-a", InstallableAgentCliId.CLAUDE, AgentInstallAction.UPDATE)
        val staleRefresh = async { store.refreshAgentClis(hubProfile, "host-a") }
        advanceUntilIdle()
        assertNotNull(store.currentState.activeInstallJob)

        // Switch to host-b while host-a CLI refresh & install are in flight
        store.selectHost("host-b")
        assertNull(store.currentState.activeInstallJob)
        assertNotNull(store.currentState.installJob("host-a"))

        store.refreshAgentClis(hubProfile, "host-b")
        assertEquals(listOf(InstallableAgentCliId.CODEX), store.currentState.cliStatuses.map { it.id })

        // Complete host-a stale refresh: must NOT overwrite host-b
        hostACliGate.complete(Unit)
        staleRefresh.await()
        assertEquals(listOf(InstallableAgentCliId.CODEX), store.currentState.cliStatuses.map { it.id })

        // App Lock wipes everything and cancels running install job
        store.setLocked(true)
        advanceUntilIdle()
        assertTrue(hostAInstallCancelled.get())
        assertTrue(store.currentState.isLocked)
        assertNull(store.currentState.selectedHostId)
        assertTrue(store.currentState.hosts.isEmpty())
        assertTrue(store.currentState.cliStatuses.isEmpty())
        assertTrue(store.currentState.installJobsByHostKey.isEmpty())
        assertNull(store.currentState.providersHealth)
        assertEquals(FleetHostRestartPhase.Idle, store.currentState.restartPhase)

        // Locked store refuses refresh
        store.refreshHosts(hubProfile)
        assertEquals(NativeFleetAdminError.AppLocked.userMessage, store.currentState.errorMessage)
    }

    @Test
    fun hubHealthProbeRequiresCookieAndStandaloneDoesNot() = runTest {
        val seen = CopyOnWriteArrayList<HttpRequest>()
        val transport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse {
                seen.add(request)
                return HttpResponse(200, """{"status":"ok","version":"1.0.0","protocol":{"min":21,"max":21},"uptimeSeconds":10}""".toByteArray())
            }

            override suspend fun streamSse(
                request: HttpRequest,
                originGuard: OriginGuard,
                maxBytes: Int,
                onLine: (String) -> Boolean,
            ): Int = 200
        }
        val noCookieClient = NativeFleetAdminClient(transport = transport, cookieHeaderProvider = { null })
        // Standalone /health works without cookie
        val standaloneHealth = noCookieClient.probeHealth(standaloneProfile, null)
        assertEquals("ok", standaloneHealth.status)
        assertEquals("https://dev.example.com:8443/health", seen.last().url)
        assertNull(seen.last().headers["Cookie"])

        // Hub /h/<id>/health requires cookie and hostId
        assertTrue(
            runCatching { noCookieClient.probeHealth(hubProfile, null) }.exceptionOrNull()
                is NativeFleetAdminError.HostSelectionRequired,
        )
        assertTrue(
            runCatching { noCookieClient.probeHealth(hubProfile, "node-1") }.exceptionOrNull()
                is NativeFleetAdminError.SignedOut,
        )
        val authedClient = NativeFleetAdminClient(transport = transport, cookieHeaderProvider = { "pocketagent_hub_sid=abc" })
        authedClient.probeHealth(hubProfile, "node-1")
        assertEquals("https://hub.example.com/h/node-1/health", seen.last().url)
        assertEquals("pocketagent_hub_sid=abc", seen.last().headers["Cookie"])
    }

    // ---- 9. Round 1 Rework Regression Tests ----

    @Test
    fun decodeHostsFromHubDecodesRealServerRunningAndNeedYouShape() = runTest {
        // Real server shape from `packages/protocol/src/hub-registry.ts` (HubHostListResponse)
        val realHubHostsJson = """
            {
              "hosts": [
                {
                  "id": "prod-linux",
                  "label": "Prod Linux",
                  "baseUrl": "https://prod-linux.internal:8443",
                  "enabled": true,
                  "isDefault": true,
                  "boundAt": 1700000000000,
                  "credentialPrefix": "pa_live_ab",
                  "backendHostId": "host-uuid-1",
                  "identityChanged": false,
                  "status": {
                    "online": true,
                    "version": "1.8.0",
                    "protocol": { "min": 21, "max": 22 },
                    "lastCheckedAt": 1700000500000,
                    "error": null
                  },
                  "capabilities": {
                    "status": "ok",
                    "card": {
                      "schemaVersion": 1,
                      "hostId": "host-uuid-1",
                      "platform": "linux",
                      "arch": "x64",
                      "serverVersion": "1.8.0"
                    },
                    "fetchedAt": 1700000500000
                  }
                },
                {
                  "id": "mac-studio",
                  "label": "Mac Studio",
                  "baseUrl": "https://mac-studio.internal:8443",
                  "enabled": true,
                  "isDefault": false,
                  "boundAt": 1700000000000,
                  "credentialPrefix": "pa_live_cd",
                  "backendHostId": "host-uuid-2",
                  "identityChanged": false,
                  "status": {
                    "online": true,
                    "version": "1.7.0",
                    "protocol": { "min": 21, "max": 21 },
                    "lastCheckedAt": 1700000500000,
                    "error": null
                  },
                  "capabilities": {
                    "status": "unavailable",
                    "fetchedAt": 1700000500000
                  }
                },
                {
                  "id": "offline-box",
                  "label": "Offline Box",
                  "baseUrl": "https://offline.internal:8443",
                  "enabled": true,
                  "isDefault": false,
                  "boundAt": 1700000000000,
                  "credentialPrefix": "pa_live_ef",
                  "backendHostId": "host-uuid-3",
                  "identityChanged": false,
                  "status": {
                    "online": false,
                    "version": null,
                    "protocol": null,
                    "lastCheckedAt": 1700000500000,
                    "error": "ECONNREFUSED"
                  },
                  "capabilities": null
                }
              ],
              "latestRelease": "1.8.0"
            }
        """.trimIndent()

        // Real server shape from `packages/protocol/src/agent-summary.ts` (HubAgentSummaryResponse)
        val realHubSummaryJson = """
            {
              "totals": {
                "needYou": 3,
                "running": 5,
                "unread": 2,
                "idle": 1,
                "queued": 0,
                "byKind": {
                  "coding": { "needYou": 2, "running": 4, "unread": 1, "idle": 1, "queued": 0 },
                  "pocket": { "needYou": 1, "running": 1, "unread": 1, "idle": 0, "queued": 0 }
                }
              },
              "hosts": [
                {
                  "hostId": "prod-linux",
                  "label": "Prod Linux",
                  "online": true,
                  "platform": "linux",
                  "status": "ok",
                  "summary": {
                    "needYou": 3,
                    "running": 5,
                    "unread": 2,
                    "idle": 1,
                    "queued": 0,
                    "byKind": {
                      "coding": { "needYou": 2, "running": 4, "unread": 1, "idle": 1, "queued": 0 },
                      "pocket": { "needYou": 1, "running": 1, "unread": 1, "idle": 0, "queued": 0 }
                    },
                    "computedAt": 1700000500123
                  },
                  "fetchedAt": 1700000500125
                },
                {
                  "hostId": "mac-studio",
                  "label": "Mac Studio",
                  "online": true,
                  "platform": "darwin",
                  "status": "unavailable",
                  "fetchedAt": 1700000500125
                },
                {
                  "hostId": "offline-box",
                  "label": "Offline Box",
                  "online": false,
                  "platform": null,
                  "status": "unreachable",
                  "fetchedAt": null
                }
              ],
              "computedAt": 1700000500130
            }
        """.trimIndent()

        val hosts = NativeFleetAdminDecoder.decodeHostsFromHub(
            hostsJson = realHubHostsJson,
            summaryJson = realHubSummaryJson,
            clientProtocolVersion = 21,
        )
        assertEquals(3, hosts.size)

        val prod = hosts[0]
        assertEquals("prod-linux", prod.id)
        assertEquals(5, prod.runningSessions)
        assertEquals(3, prod.pendingApprovalsCount)
        assertEquals("linux", prod.platform)
        assertEquals("x64", prod.arch)
        assertEquals(FleetHostVersionStatus.OK, prod.versionStatus)

        // Unavailable summary entry must keep runningSessions = null (never falsely 0) and still read platform.
        val mac = hosts[1]
        assertEquals("mac-studio", mac.id)
        assertNull(mac.runningSessions)
        assertEquals(0, mac.pendingApprovalsCount)
        assertEquals("darwin", mac.platform)
        assertNull(mac.arch)
        assertEquals(FleetHostVersionStatus.BEHIND, mac.versionStatus)

        // Unreachable host has no counts.
        val offline = hosts[2]
        assertEquals("offline-box", offline.id)
        assertNull(offline.runningSessions)
        assertEquals(0, offline.pendingApprovalsCount)
        assertNull(offline.platform)

        // Tolerant fallback: legacy `runningCount` / `waitingApprovalCount` still decode if present.
        val legacySummaryJson = """
            {
              "hosts": [
                {
                  "hostId": "prod-linux",
                  "summary": { "runningCount": 2, "waitingApprovalCount": 1 }
                }
              ]
            }
        """.trimIndent()
        val legacyDecoded = NativeFleetAdminDecoder.decodeHostsFromHub(
            hostsJson = realHubHostsJson,
            summaryJson = legacySummaryJson,
            clientProtocolVersion = 21,
        )
        assertEquals(2, legacyDecoded[0].runningSessions)
        assertEquals(1, legacyDecoded[0].pendingApprovalsCount)

        // End-to-end via NativeFleetAdminClient.fetchFleetHosts.
        val transport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse = when {
                request.url.endsWith("/api/hub/hosts") ->
                    HttpResponse(200, realHubHostsJson.toByteArray(Charsets.UTF_8))
                request.url.endsWith("/api/hub/agents/summary") ->
                    HttpResponse(200, realHubSummaryJson.toByteArray(Charsets.UTF_8))
                else -> HttpResponse(404, ByteArray(0))
            }

            override suspend fun streamSse(
                request: HttpRequest,
                originGuard: OriginGuard,
                maxBytes: Int,
                onLine: (String) -> Boolean,
            ): Int = 200
        }
        val client = NativeFleetAdminClient(
            transport = transport,
            cookieHeaderProvider = { "pocketagent_hub_sid=ok" },
        )
        val fetched = client.fetchFleetHosts(hubProfile)
        assertEquals(5, fetched.first { it.id == "prod-linux" }.runningSessions)
        assertEquals(3, fetched.first { it.id == "prod-linux" }.pendingApprovalsCount)
        assertNull(fetched.first { it.id == "mac-studio" }.runningSessions)
    }

    @Test
    fun deviceApprovalBindsDecisionToBiometricPromptCode() = runTest {
        val secondPending = samplePending.copy(userCode = "WXYZ-6789")
        var activePending = samplePending
        val approveCalls = AtomicInteger(0)
        val denyCalls = AtomicInteger(0)

        val service = object : NativeDeviceApprovalService {
            override suspend fun lookupDevice(profile: ServerProfile, userCode: String): DeviceAuthPendingRequestDto =
                activePending

            override suspend fun approveDevice(
                profile: ServerProfile,
                confirmation: DeviceApprovalConfirmationToken,
            ): DeviceAuthApproveResponseDto {
                approveCalls.incrementAndGet()
                return DeviceAuthApproveResponseDto(true, activePending.userAgent, activePending.ip, 1000L, 9000L)
            }

            override suspend fun denyDevice(
                profile: ServerProfile,
                confirmation: DeviceApprovalConfirmationToken,
            ): DeviceAuthDenyResponseDto {
                denyCalls.incrementAndGet()
                return DeviceAuthDenyResponseDto(true)
            }

            override suspend fun fetchActiveSessions(profile: ServerProfile): List<AuthSessionSummaryDto> = emptyList()

            override suspend fun revokeSession(profile: ServerProfile, sessionPublicId: String): RevokeAuthSessionResponseDto =
                RevokeAuthSessionResponseDto(true, false)
        }

        // Pure gate rejects mismatched or incomplete expectedUserCode.
        val mismatchGate = DeviceApprovalConfirmationGate.verify(
            request = secondPending,
            decision = DeviceApprovalDecision.APPROVE,
            isLocked = false,
            explicitHumanAction = true,
            biometricAuthenticated = true,
            nowMs = 1_700_000_010_000L,
            expectedUserCode = "ABCD-2345",
        )
        assertTrue(mismatchGate.exceptionOrNull() is NativeDeviceApprovalError.CodeMismatch)

        val incompleteGate = DeviceApprovalConfirmationGate.verify(
            request = samplePending,
            decision = DeviceApprovalDecision.DENY,
            isLocked = false,
            explicitHumanAction = true,
            biometricAuthenticated = true,
            nowMs = 1_700_000_010_000L,
            expectedUserCode = "ABCD",
        )
        assertTrue(incompleteGate.exceptionOrNull() is NativeDeviceApprovalError.CodeMismatch)

        // Normalized matching expectedUserCode succeeds.
        val matchedGate = DeviceApprovalConfirmationGate.verify(
            request = samplePending,
            decision = DeviceApprovalDecision.APPROVE,
            isLocked = false,
            explicitHumanAction = true,
            biometricAuthenticated = true,
            nowMs = 1_700_000_010_000L,
            expectedUserCode = "ab cd 2345",
        )
        assertTrue(matchedGate.isSuccess)
        assertEquals("ABCD-2345", matchedGate.getOrThrow().userCode)

        // Store-level: if pendingRequest swaps between prompt start and completion, approve & deny fail closed.
        val store = NativeDeviceApprovalStore(service = service, clockMs = { 1_700_000_010_000L })
        activePending = secondPending
        store.lookup(standaloneProfile, "WXYZ-6789")
        assertEquals("WXYZ-6789", store.currentState.pendingRequest?.userCode)

        assertFalse(
            store.approvePending(
                profile = standaloneProfile,
                explicitHumanAction = true,
                biometricAuthenticated = true,
                expectedUserCode = "ABCD-2345",
            ),
        )
        assertEquals(0, approveCalls.get())
        assertEquals(NativeDeviceApprovalError.CodeMismatch.userMessage, store.currentState.errorMessage)

        assertFalse(
            store.denyPending(
                profile = standaloneProfile,
                explicitHumanAction = true,
                biometricAuthenticated = true,
                expectedUserCode = "ABCD-2345",
            ),
        )
        assertEquals(0, denyCalls.get())
        assertEquals(NativeDeviceApprovalError.CodeMismatch.userMessage, store.currentState.errorMessage)

        // Matching expectedUserCode proceeds.
        assertTrue(
            store.denyPending(
                profile = standaloneProfile,
                explicitHumanAction = true,
                biometricAuthenticated = true,
                expectedUserCode = "WXYZ-6789",
            ),
        )
        assertEquals(1, denyCalls.get())
    }

    @Test
    fun refreshDrainStateReturnsFreshDtoForConfirmTimeForceDerivation() = runTest {
        var currentDrain = FleetDrainStateDto(restartSupported = true, blockers = emptyList())
        val service = FakeFleetAdminService(
            onFetchDrain = { _, _ -> currentDrain },
        )
        val store = NativeFleetAdminStore(service = service)
        store.selectHost("node-1")

        // Initial fetch has 0 blockers -> force = false
        val first = store.refreshDrainState(hubProfile, "node-1")
        assertNotNull(first)
        assertEquals(0, first!!.blockers.size)
        assertEquals(first, store.currentState.activeDrainState)

        // New active blocker starts before confirm -> fresh fetch returns updated blocker so force becomes true
        val blocker = FleetDrainBlockerDto(
            kind = FleetDrainBlockerKind.SESSION,
            id = "sess-42",
            title = "Refactor auth",
            reason = FleetDrainBlockerReason.MID_TURN,
        )
        currentDrain = FleetDrainStateDto(restartSupported = true, blockers = listOf(blocker))
        val second = store.refreshDrainState(hubProfile, "node-1")
        assertNotNull(second)
        assertEquals(1, second!!.blockers.size)
        assertEquals("sess-42", second.blockers.single().id)
        assertEquals(second, store.currentState.activeDrainState)

        // Locked store refuses fresh drain fetch and returns null
        store.setLocked(true)
        assertNull(store.refreshDrainState(hubProfile, "node-1"))
    }

    @Test
    fun installStreamSurfacesTerminalStatusWhenLogExceedsByteCapOrEndsEarly() = runTest {
        // Case 1: Stream hits the live-log byte cap before emitting `install_finished`.
        val capEvents = CopyOnWriteArrayList<AgentInstallProgressEvent>()
        val overCapTransport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse =
                HttpResponse(200, """{"agents":[]}""".toByteArray())

            override suspend fun streamSse(
                request: HttpRequest,
                originGuard: OriginGuard,
                maxBytes: Int,
                onLine: (String) -> Boolean,
            ): Int {
                val lines = listOf(
                    """data: {"kind":"install_started","id":"claude","action":"update","source":"https://claude.ai/install.sh","attached":false}""",
                    """data: {"kind":"install_log","seq":1,"text":"${"A".repeat(120)}"}""",
                    """data: {"kind":"install_log","seq":2,"text":"${"B".repeat(120)}"}""",
                    """data: {"kind":"install_log","seq":3,"text":"${"C".repeat(120)}"}""",
                )
                for (line in lines) {
                    if (!onLine(line)) break
                }
                return 200
            }
        }
        val cappedClient = NativeFleetAdminClient(
            transport = overCapTransport,
            cookieHeaderProvider = { "pocketagent_hub_sid=ok" },
            maxInstallSseBytes = 320,
        )
        cappedClient.installOrUpdateAgentCli(
            profile = hubProfile,
            hostId = "node-1",
            cliId = InstallableAgentCliId.CLAUDE,
            action = AgentInstallAction.UPDATE,
        ) { capEvents.add(it) }

        val capFinished = capEvents.filterIsInstance<AgentInstallProgressEvent.Finished>().lastOrNull()
        assertNotNull("Expected terminal Finished event when log exceeds cap", capFinished)
        assertFalse(capFinished!!.ok)
        assertTrue(capFinished.error!!.contains("2 MiB"))
        assertTrue(capEvents.filterIsInstance<AgentInstallProgressEvent.Log>().any { it.truncated })

        // Verify store state also transitions cleanly out of running with truncated + error status.
        val dispatcher = StandardTestDispatcher(testScheduler)
        val store = NativeFleetAdminStore(
            service = cappedClient,
            scope = kotlinx.coroutines.CoroutineScope(dispatcher),
        )
        store.selectHost("node-1")
        store.startAgentCliInstallOrUpdate(
            profile = hubProfile,
            hostId = "node-1",
            cliId = InstallableAgentCliId.CLAUDE,
            action = AgentInstallAction.UPDATE,
        )
        advanceUntilIdle()
        val jobState = store.currentState.activeInstallJob
        assertNotNull(jobState)
        assertFalse(jobState!!.isRunning)
        assertEquals(false, jobState.finishedOk)
        assertTrue(jobState.truncated)
        assertTrue(jobState.errorMessage!!.contains("2 MiB"))

        // Case 2: Small stream disconnects early well below cap without `install_finished`.
        val earlyEvents = CopyOnWriteArrayList<AgentInstallProgressEvent>()
        val earlyDisconnectTransport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse =
                HttpResponse(200, """{"agents":[]}""".toByteArray())

            override suspend fun streamSse(
                request: HttpRequest,
                originGuard: OriginGuard,
                maxBytes: Int,
                onLine: (String) -> Boolean,
            ): Int {
                onLine("""data: {"kind":"install_started","id":"codex","action":"install","source":"npm","attached":false}""")
                onLine("""data: {"kind":"install_log","seq":1,"text":"downloading"}""")
                return 200
            }
        }
        val earlyClient = NativeFleetAdminClient(
            transport = earlyDisconnectTransport,
            cookieHeaderProvider = { "pocketagent_hub_sid=ok" },
            maxInstallSseBytes = 4096,
        )
        earlyClient.installOrUpdateAgentCli(
            profile = hubProfile,
            hostId = "node-1",
            cliId = InstallableAgentCliId.CODEX,
            action = AgentInstallAction.INSTALL,
        ) { earlyEvents.add(it) }

        val earlyFinished = earlyEvents.filterIsInstance<AgentInstallProgressEvent.Finished>().single()
        assertFalse(earlyFinished.ok)
        val earlyError = earlyFinished.error.orEmpty()
        assertTrue(earlyError.contains("ended before reporting completion"))
        assertFalse(earlyError.contains("2 MiB"))

        // Case 3: Transport itself stops right before maxBytes (simulating OkHttp streamSse cutoff).
        val transportCutoffEvents = CopyOnWriteArrayList<AgentInstallProgressEvent>()
        val transportCutoffTransport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse =
                HttpResponse(200, """{"agents":[]}""".toByteArray())

            override suspend fun streamSse(
                request: HttpRequest,
                originGuard: OriginGuard,
                maxBytes: Int,
                onLine: (String) -> Boolean,
            ): Int {
                val line1 = """data: {"kind":"install_started","id":"agy","action":"update","source":"npm","attached":false}"""
                val line2 = """data: {"kind":"install_log","seq":1,"text":"${"X".repeat(190)}"}"""
                onLine(line1)
                onLine(line2)
                // Total ~325 bytes vs cap 340 bytes (remaining 15 <= margin 34): transport stops without delivering line3.
                return 200
            }
        }
        val cutoffClient = NativeFleetAdminClient(
            transport = transportCutoffTransport,
            cookieHeaderProvider = { "pocketagent_hub_sid=ok" },
            maxInstallSseBytes = 340,
        )
        cutoffClient.installOrUpdateAgentCli(
            profile = hubProfile,
            hostId = "node-1",
            cliId = InstallableAgentCliId.AGY,
            action = AgentInstallAction.UPDATE,
        ) { transportCutoffEvents.add(it) }
        val cutoffFinished = transportCutoffEvents.filterIsInstance<AgentInstallProgressEvent.Finished>().single()
        assertFalse(cutoffFinished.ok)
        assertTrue(cutoffFinished.error!!.contains("2 MiB"))
    }

    private class FakeFleetAdminService(
        private val onFetchHosts: suspend (ServerProfile) -> List<FleetAdminHostSummary> = { emptyList() },
        private val onFetchDrain: suspend (ServerProfile, String?) -> FleetDrainStateDto = { _, _ -> FleetDrainStateDto(true) },
        private val onProbeHealth: suspend (ServerProfile, String?) -> HealthPayload = { _, _ ->
            HealthPayload("ok", "1.0.0", ProtocolRange(21, 21), 10.0)
        },
        private val onRestart: suspend (ServerProfile, FleetRestartConfirmationToken) -> FleetRestartAcceptedDto = { _, c ->
            FleetRestartAcceptedDto(true, c.force, emptyList(), 75)
        },
        private val onFetchClis: suspend (ServerProfile, String?) -> List<AgentCliStatusItem> = { _, _ -> emptyList() },
        private val onInstall: suspend (ServerProfile, String?, InstallableAgentCliId, AgentInstallAction, (AgentInstallProgressEvent) -> Unit) -> Unit = { _, _, _, _, _ -> },
        private val onFetchProviders: suspend (ServerProfile, String?) -> ProvidersAndMcpHealthSnapshot = { _, _ -> ProvidersAndMcpHealthSnapshot() },
    ) : NativeFleetAdminService {
        override suspend fun fetchFleetHosts(profile: ServerProfile) = onFetchHosts(profile)
        override suspend fun fetchDrainState(profile: ServerProfile, hostId: String?) = onFetchDrain(profile, hostId)
        override suspend fun probeHealth(profile: ServerProfile, hostId: String?) = onProbeHealth(profile, hostId)
        override suspend fun restartHost(profile: ServerProfile, confirmation: FleetRestartConfirmationToken) = onRestart(profile, confirmation)
        override suspend fun fetchAgentCliStatuses(profile: ServerProfile, hostId: String?) = onFetchClis(profile, hostId)
        override suspend fun refreshAgentClis(profile: ServerProfile, hostId: String?) = onFetchClis(profile, hostId)
        override suspend fun installOrUpdateAgentCli(
            profile: ServerProfile,
            hostId: String?,
            cliId: InstallableAgentCliId,
            action: AgentInstallAction,
            onEvent: (AgentInstallProgressEvent) -> Unit,
        ) = onInstall(profile, hostId, cliId, action, onEvent)

        override suspend fun fetchProvidersAndMcpHealth(profile: ServerProfile, hostId: String?) = onFetchProviders(profile, hostId)
    }
}
