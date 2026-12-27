package com.shifamily.pocketagent.core

import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NativePushTest {

    private val serverA = ServerProfile.create(
        id = "srv-a",
        name = "Home Hub",
        urlString = "https://hub-a.example.com",
        kind = ServerKind.HUB,
    )
    private val serverB = ServerProfile.create(
        id = "srv-b",
        name = "Work Server",
        urlString = "https://srv-b.example.com:8787",
        kind = ServerKind.STANDALONE,
    )
    private val serverIds = mapOf(
        serverA.urlString to "srv_aaaa111122223333",
        serverB.urlString to "srv_bbbb444455556666",
    )

    @Test
    fun enforcesGenericOnlyPayloadSanitizationAcrossAllKindsAndChannels() {
        val origin = serverA.origin!!
        val secrets = listOf(
            "sudo rm -rf /var/lib/production",
            "sk-live-secret-9999999",
            "diff --git a/secrets.env b/secrets.env",
            "DATABASE_PASSWORD=hunter2",
            "feature/confidential-payroll",
            "/etc/shadow",
            "secret-diary.md",
            "token=leaked",
        )

        val approval = NativePushSanitizer.buildNotification(
            event = RawPushEvent(
                title = "PocketAgent — approval needed: ${secrets[0]}",
                body = "Run ${secrets[0]} with ${secrets[1]} (${secrets[2]}) ${secrets[3]}",
                url = "/#/h/mac01/s/sess-42",
                tag = "mac01-approval-sess-42",
                approvalId = "perm-99",
            ),
            serverOrigin = origin,
            serverId = "srv_aaaa111122223333",
        )
        assertEquals(NotificationChannelSpec.APPROVALS, approval.channel)
        assertEquals("Approval needed", approval.title)
        assertEquals("Open PocketAgent to allow or deny.", approval.body)
        assertEquals("#/h/mac01/s/sess-42", approval.hashRoute)
        assertEquals("mac01", approval.routing.hostId)
        assertEquals("sess-42", approval.routing.sessionId)
        assertEquals("perm-99", approval.routing.approvalId)
        assertEquals("srv_aaaa111122223333", approval.routing.serverId)
        assertTrue(approval.isHighPriority)

        // Same approvalId arriving with a different tag deduplicates to the exact same notificationId.
        val duplicateApproval = NativePushSanitizer.buildNotification(
            event = RawPushEvent(
                title = "PocketAgent — approval needed",
                body = "delayed timer duplicate",
                url = "/#/h/mac01/s/sess-42",
                tag = "approval-sess-42",
                approvalId = "perm-99",
            ),
            serverOrigin = origin,
            serverId = "srv_aaaa111122223333",
        )
        assertEquals(approval.notificationId, duplicateApproval.notificationId)

        // Allow and Deny strictly set authenticationRequired = true; Open opens activity.
        assertEquals(3, approval.actions.size)
        val allowAction = approval.actions.first { it.id == NotificationActionId.ALLOW }
        val denyAction = approval.actions.first { it.id == NotificationActionId.DENY }
        val openAction = approval.actions.first { it.id == NotificationActionId.OPEN }
        assertTrue(allowAction.authenticationRequired)
        assertFalse(allowAction.opensActivity)
        assertTrue(denyAction.authenticationRequired)
        assertFalse(denyAction.opensActivity)
        assertFalse(openAction.authenticationRequired)
        assertTrue(openAction.opensActivity)

        // Approval without approvalId (e.g. AskUserQuestion) gets Open-only (no Allow/Deny!).
        val questionApproval = NativePushSanitizer.buildNotification(
            event = RawPushEvent(
                title = "PocketAgent — approval needed",
                body = secrets[0],
                url = "/#/s/sess-42",
                tag = "approval-sess-42",
                approvalId = null,
            ),
            serverOrigin = origin,
            serverId = "../evil/traversal",
        )
        assertEquals(listOf(ApprovalActionSpec.OPEN), questionApproval.actions)
        assertNull(questionApproval.routing.serverId)

        // CI build failure routes to CI_BUILDS channel with default importance and collapses unsafe URLs.
        val ciFail = NativePushSanitizer.buildNotification(
            event = RawPushEvent(
                title = "Build failed · ${secrets[4]}",
                body = "${secrets[3]} in ${secrets[6]}",
                url = "/#/breakout/notes/v1/${secrets[6]}?${secrets[7]}",
                tag = "ci-watch-7",
            ),
            serverOrigin = origin,
            serverId = "srv_aaaa111122223333",
        )
        assertEquals(NotificationChannelSpec.CI_BUILDS, ciFail.channel)
        assertEquals("Build failed", ciFail.title)
        assertEquals("A watched CI build failed.", ciFail.body)
        assertEquals("#/", ciFail.hashRoute)
        assertTrue(ciFail.actions.isEmpty())
        assertFalse(ciFail.isHighPriority)

        // Turn complete routes to Agent Activity (SESSIONS) channel with default importance.
        val turnDone = NativePushSanitizer.buildNotification(
            event = RawPushEvent(
                title = "PocketAgent — turn complete",
                body = "${secrets[4]} finished",
                url = "/#/s/sess-9",
                tag = "turn-complete-sess-9",
                approvalId = "ignored-non-approval-id",
            ),
            serverOrigin = origin,
        )
        assertEquals(NotificationChannelSpec.SESSIONS, turnDone.channel)
        assertEquals("Turn complete", turnDone.title)
        assertNull(turnDone.routing.approvalId)
        assertTrue(turnDone.actions.isEmpty())

        // Cross-origin URL in event collapses to '#/' (never opens foreign origin).
        val crossOrigin = NativePushSanitizer.buildNotification(
            event = RawPushEvent(
                title = "PocketAgent — approval needed",
                body = "phish",
                url = "https://evil.example/#/s/sess-1",
                tag = "approval-sess-1",
                approvalId = "perm-1",
            ),
            serverOrigin = origin,
        )
        assertEquals("#/", crossOrigin.hashRoute)
        assertEquals(listOf(ApprovalActionSpec.OPEN), crossOrigin.actions)

        // Verify zero secret leakage across every sanitized alert field.
        val combined = listOf(approval, questionApproval, ciFail, turnDone, crossOrigin)
            .joinToString("\n") { "${it.title}|${it.body}|${it.hashRoute}|${it.routing}" }
        for (secret in secrets) {
            assertFalse("Leaked secret: $secret", combined.contains(secret))
        }
    }

    @Test
    fun verifiesServerMatchingAndRejectsMismatchedUnverifiedOrDetachingServers() {
        val profiles = listOf(serverA, serverB)

        // Exact serverId + origin match succeeds with verifiedIdentity = true.
        val matched = NativePushServerMatcher.resolve(
            profiles = profiles,
            activeProfile = serverB,
            serverIdsByUrl = serverIds,
            detachingServerUrls = emptySet(),
            payloadServerId = "srv_aaaa111122223333",
            expectedOrigin = serverA.origin,
        )
        assertEquals(ApprovalServerMatchResult.Matched(serverA, verifiedIdentity = true), matched)

        // Server A detaching (pending unregister / deleted) is refused as Mismatched.
        val detaching = NativePushServerMatcher.resolve(
            profiles = profiles,
            activeProfile = serverB,
            serverIdsByUrl = serverIds,
            detachingServerUrls = setOf(serverA.urlString),
            payloadServerId = "srv_aaaa111122223333",
            expectedOrigin = serverA.origin,
        )
        assertEquals(ApprovalServerMatchResult.Mismatched(serverA), detaching)

        // Origin belongs to server B, but payloadServerId belongs to server A -> Mismatched.
        val swapped = NativePushServerMatcher.resolve(
            profiles = profiles,
            activeProfile = serverB,
            serverIdsByUrl = serverIds,
            payloadServerId = "srv_aaaa111122223333",
            expectedOrigin = serverB.origin,
        )
        assertEquals(ApprovalServerMatchResult.Mismatched(null), swapped)

        // Unknown serverId with no origin -> Mismatched (never falls back to active server!).
        val unknownServerId = NativePushServerMatcher.resolve(
            profiles = profiles,
            activeProfile = serverB,
            serverIdsByUrl = serverIds,
            payloadServerId = "srv_unknown_9999",
            expectedOrigin = null,
        )
        assertEquals(ApprovalServerMatchResult.Mismatched(null), unknownServerId)

        // Missing serverId AND missing expectedOrigin -> Unverified.
        val unverified = NativePushServerMatcher.resolve(
            profiles = profiles,
            activeProfile = serverB,
            serverIdsByUrl = serverIds,
            payloadServerId = null,
            expectedOrigin = null,
        )
        assertEquals(ApprovalServerMatchResult.Unverified(serverB), unverified)

        // Expected origin known, payloadServerId present, but stored serverId not yet fetched -> Unverified.
        val unverifiedMap = NativePushServerMatcher.resolve(
            profiles = profiles,
            activeProfile = serverA,
            serverIdsByUrl = emptyMap(),
            payloadServerId = "srv_aaaa111122223333",
            expectedOrigin = serverA.origin,
        )
        assertEquals(ApprovalServerMatchResult.Unverified(serverA), unverifiedMap)
    }

    @Test
    fun mapsHttpStatusesAndEnforces404OnlyWhenServerIdentityVerifiedAnd409Fallback() {
        assertEquals(ApprovalActionOutcome.RESOLVED, ApprovalActionOutcome.fromHttpStatus(200, verifiedServerIdentity = true))
        assertTrue(ApprovalActionOutcome.RESOLVED.shouldDismissDeliveredNotification)

        assertEquals(ApprovalActionOutcome.ALREADY_RESOLVED, ApprovalActionOutcome.fromHttpStatus(404, verifiedServerIdentity = true))
        assertTrue(ApprovalActionOutcome.ALREADY_RESOLVED.shouldDismissDeliveredNotification)

        // 404 WITHOUT verified server identity must NOT dismiss the notification!
        assertEquals(ApprovalActionOutcome.NOT_FOUND_UNVERIFIED, ApprovalActionOutcome.fromHttpStatus(404, verifiedServerIdentity = false))
        assertFalse(ApprovalActionOutcome.NOT_FOUND_UNVERIFIED.shouldDismissDeliveredNotification)
        assertTrue(ApprovalActionOutcome.NOT_FOUND_UNVERIFIED.shouldFallbackToInApp)

        // 409 (question_requires_in_app_answer) and 401/403 fall back to in-app review.
        assertEquals(ApprovalActionOutcome.REQUIRES_IN_APP, ApprovalActionOutcome.fromHttpStatus(409, verifiedServerIdentity = true))
        assertFalse(ApprovalActionOutcome.REQUIRES_IN_APP.shouldDismissDeliveredNotification)
        assertTrue(ApprovalActionOutcome.REQUIRES_IN_APP.shouldFallbackToInApp)

        assertEquals(ApprovalActionOutcome.NEEDS_REAUTH, ApprovalActionOutcome.fromHttpStatus(401, verifiedServerIdentity = true))
        assertEquals(ApprovalActionOutcome.NEEDS_REAUTH, ApprovalActionOutcome.fromHttpStatus(403, verifiedServerIdentity = true))
        assertFalse(ApprovalActionOutcome.NEEDS_REAUTH.shouldDismissDeliveredNotification)
        assertTrue(ApprovalActionOutcome.NEEDS_REAUTH.shouldFallbackToInApp)
    }

    @Test
    fun approvalActionExecutorResolvesSessionAndPlannerApprovalsAndEnforcesInvariants() = runTest {
        val requests = ArrayList<HttpRequest>()
        var nextStatus = 200
        var throwCrossOriginRedirect = false

        val stubTransport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                requests.add(request)
                if (throwCrossOriginRedirect) {
                    throw SameOriginRedirectException("https://attacker.example/steal")
                }
                return HttpResponse(statusCode = nextStatus, body = """{"ok":true}""".toByteArray())
            }
        }
        val executor = ApprovalActionExecutor(stubTransport)

        val sessionPayload = NativePushRoutingPayload(
            url = "/#/h/mac01/s/sess-42",
            origin = serverA.origin,
            tag = "mac01-approval-sess-42",
            kind = NativePushKind.APPROVAL,
            serverId = "srv_aaaa111122223333",
            hostId = "mac01",
            sessionId = "sess-42",
            approvalId = "perm-99",
        )

        // 1. Verified Hub session Allow -> POST /h/mac01/api/sessions/sess-42/permissions/perm-99
        val allowRes = executor.execute(
            allow = true,
            payload = sessionPayload,
            profiles = listOf(serverA, serverB),
            activeProfile = serverA,
            serverIdsByUrl = serverIds,
            detachingServerUrls = emptySet(),
            isAppLockEnabled = false,
            isAppLocked = false,
            cookieHeaderProvider = { "other=1; pocketagent_hub_sid=hub_session_abc; theme=light" },
        )
        assertEquals(ApprovalActionOutcome.RESOLVED, allowRes.outcome)
        assertEquals(serverA.origin, allowRes.targetOrigin)
        assertEquals(1, requests.size)
        assertEquals("POST", requests[0].method)
        assertEquals("https://hub-a.example.com/h/mac01/api/sessions/sess-42/permissions/perm-99", requests[0].url)
        assertEquals("pocketagent_hub_sid=hub_session_abc", requests[0].headers["Cookie"])
        assertEquals("https://hub-a.example.com", requests[0].headers["Origin"])
        assertEquals("""{"decision":"allow"}""", requests[0].body?.toString(Charsets.UTF_8))

        // 2. Planner approval Allow -> POST /api/planner/chats/:id/approvals/:approvalId with allow_once
        val plannerPayload = NativePushRoutingPayload(
            url = "/#/planner/chat-7",
            origin = serverB.origin,
            tag = "approval-planner-chat-7",
            kind = NativePushKind.APPROVAL,
            serverId = "srv_bbbb444455556666",
            approvalId = "appr-5",
        )
        val plannerRes = executor.execute(
            allow = true,
            payload = plannerPayload,
            profiles = listOf(serverA, serverB),
            activeProfile = serverA,
            serverIdsByUrl = serverIds,
            detachingServerUrls = emptySet(),
            isAppLockEnabled = false,
            isAppLocked = false,
            cookieHeaderProvider = { "pocketagent_sid=sid_xyz" },
        )
        assertEquals(ApprovalActionOutcome.RESOLVED, plannerRes.outcome)
        assertEquals("https://srv-b.example.com:8787/api/planner/chats/chat-7/approvals/appr-5", requests[1].url)
        assertEquals("""{"decision":"allow_once"}""", requests[1].body?.toString(Charsets.UTF_8))

        // 3. Planner Deny sends {"decision":"deny"}
        executor.execute(
            allow = false,
            payload = plannerPayload,
            profiles = listOf(serverA, serverB),
            activeProfile = serverB,
            serverIdsByUrl = serverIds,
            detachingServerUrls = emptySet(),
            isAppLockEnabled = false,
            isAppLocked = false,
            cookieHeaderProvider = { "pocketagent_sid=sid_xyz" },
        )
        assertEquals("""{"decision":"deny"}""", requests[2].body?.toString(Charsets.UTF_8))

        // 4. App Lock enabled + locked -> fail-closed APP_LOCKED with ZERO HTTP requests!
        val beforeLockCount = requests.size
        val lockedRes = executor.execute(
            allow = true,
            payload = sessionPayload,
            profiles = listOf(serverA, serverB),
            activeProfile = serverA,
            serverIdsByUrl = serverIds,
            detachingServerUrls = emptySet(),
            isAppLockEnabled = true,
            isAppLocked = true,
            cookieHeaderProvider = { "pocketagent_hub_sid=hub_session_abc" },
        )
        assertEquals(ApprovalActionOutcome.APP_LOCKED, lockedRes.outcome)
        assertEquals(beforeLockCount, requests.size)

        // 5. Detaching server -> SERVER_MISMATCH with ZERO HTTP requests!
        val detachingRes = executor.execute(
            allow = true,
            payload = sessionPayload,
            profiles = listOf(serverA, serverB),
            activeProfile = serverB,
            serverIdsByUrl = serverIds,
            detachingServerUrls = setOf(serverA.urlString),
            isAppLockEnabled = false,
            isAppLocked = false,
            cookieHeaderProvider = { "pocketagent_hub_sid=hub_session_abc" },
        )
        assertEquals(ApprovalActionOutcome.SERVER_MISMATCH, detachingRes.outcome)
        assertEquals(beforeLockCount, requests.size)

        // 6. Missing PocketAgent session cookie -> NEEDS_REAUTH with ZERO HTTP requests!
        val noCookieRes = executor.execute(
            allow = true,
            payload = sessionPayload,
            profiles = listOf(serverA, serverB),
            activeProfile = serverA,
            serverIdsByUrl = serverIds,
            detachingServerUrls = emptySet(),
            isAppLockEnabled = false,
            isAppLocked = false,
            cookieHeaderProvider = { "unrelated_cookie=123" },
        )
        assertEquals(ApprovalActionOutcome.NEEDS_REAUTH, noCookieRes.outcome)
        assertEquals(beforeLockCount, requests.size)

        // 7. Verified server returning 404 -> ALREADY_RESOLVED (dismisses notification)
        nextStatus = 404
        val notFoundRes = executor.execute(
            allow = true,
            payload = sessionPayload,
            profiles = listOf(serverA, serverB),
            activeProfile = serverA,
            serverIdsByUrl = serverIds,
            detachingServerUrls = emptySet(),
            isAppLockEnabled = false,
            isAppLocked = false,
            cookieHeaderProvider = { "pocketagent_hub_sid=hub_session_abc" },
        )
        assertEquals(ApprovalActionOutcome.ALREADY_RESOLVED, notFoundRes.outcome)
        assertTrue(notFoundRes.outcome.shouldDismissDeliveredNotification)

        // 8. 409 question_requires_in_app_answer -> REQUIRES_IN_APP (falls back to opening app, never dismisses)
        nextStatus = 409
        val conflictRes = executor.execute(
            allow = true,
            payload = sessionPayload,
            profiles = listOf(serverA, serverB),
            activeProfile = serverA,
            serverIdsByUrl = serverIds,
            detachingServerUrls = emptySet(),
            isAppLockEnabled = false,
            isAppLocked = false,
            cookieHeaderProvider = { "pocketagent_hub_sid=hub_session_abc" },
        )
        assertEquals(ApprovalActionOutcome.REQUIRES_IN_APP, conflictRes.outcome)
        assertTrue(conflictRes.outcome.shouldFallbackToInApp)

        // 9. 401 -> NEEDS_REAUTH (falls back to opening app)
        nextStatus = 401
        val unauthRes = executor.execute(
            allow = false,
            payload = sessionPayload,
            profiles = listOf(serverA, serverB),
            activeProfile = serverA,
            serverIdsByUrl = serverIds,
            detachingServerUrls = emptySet(),
            isAppLockEnabled = false,
            isAppLocked = false,
            cookieHeaderProvider = { "pocketagent_hub_sid=hub_session_abc" },
        )
        assertEquals(ApprovalActionOutcome.NEEDS_REAUTH, unauthRes.outcome)
        assertTrue(unauthRes.outcome.shouldFallbackToInApp)

        // 10. Cross-origin redirect refused -> FAILED (never approves)
        throwCrossOriginRedirect = true
        val redirectRes = executor.execute(
            allow = true,
            payload = sessionPayload,
            profiles = listOf(serverA, serverB),
            activeProfile = serverA,
            serverIdsByUrl = serverIds,
            detachingServerUrls = emptySet(),
            isAppLockEnabled = false,
            isAppLocked = false,
            cookieHeaderProvider = { "pocketagent_hub_sid=hub_session_abc" },
        )
        assertEquals(ApprovalActionOutcome.FAILED, redirectRes.outcome)
        assertTrue(redirectRes.outcome.shouldFallbackToInApp)

        // 11. Browser help / missing approvalId -> INVALID_TARGET (never auto-approves or POSTs)
        throwCrossOriginRedirect = false
        val beforeBrowserCount = requests.size
        val browserHelp = NativePushRoutingPayload(
            url = "/#/browser/br-1",
            origin = serverA.origin,
            kind = NativePushKind.APPROVAL,
            serverId = "srv_aaaa111122223333",
            approvalId = "perm-browser",
        )
        val browserRes = executor.execute(
            allow = true,
            payload = browserHelp,
            profiles = listOf(serverA, serverB),
            activeProfile = serverA,
            serverIdsByUrl = serverIds,
            detachingServerUrls = emptySet(),
            isAppLockEnabled = false,
            isAppLocked = false,
            cookieHeaderProvider = { "pocketagent_hub_sid=hub_session_abc" },
        )
        assertEquals(ApprovalActionOutcome.INVALID_TARGET, browserRes.outcome)
        assertEquals(beforeBrowserCount, requests.size)
    }

    @Test
    fun parsesPushEventsSseFramesAndTracksLiveActivityDismissalWithoutLeakingMetadata() {
        val parser = PushEventsSseParser()
        val frames = ArrayList<PushSseFrame>()
        val lines = listOf(
            "event: ready",
            """data: {"serverId":"srv_0123456789abcdef"}""",
            "",
            ": ping",
            "",
            """data: {"title":"PocketAgent — approval needed","body":"rm -rf /secret","url":"/#/s/sess-1","tag":"approval-sess-1","approvalId":"perm-1"}""",
            "",
            "event: live-activity",
            """data: {"activityKind":"agent","targetId":"sess-1","phase":"waiting_approval","pendingApprovals":1}""",
            "",
            "event: live-activity",
            """data: {"activityKind":"agent","targetId":"sess-1","phase":"running","pendingApprovals":0}""",
            "",
            "data: {not-valid-json",
            "",
        )
        for (line in lines) {
            parser.feedLine(line)?.let { frames.add(it) }
        }

        assertEquals(5, frames.size)
        assertEquals(PushSseFrame.Ready("srv_0123456789abcdef"), frames[0])
        assertEquals(PushSseFrame.Comment, frames[1])
        val alertFrame = frames[2] as PushSseFrame.Alert
        assertEquals("perm-1", alertFrame.event.approvalId)
        val liveWaiting = frames[3] as PushSseFrame.LiveActivity
        assertEquals(LiveActivityPhase.WAITING_APPROVAL, liveWaiting.update.phase)
        val liveRunning = frames[4] as PushSseFrame.LiveActivity
        assertEquals(LiveActivityPhase.RUNNING, liveRunning.update.phase)

        // Track pending notification -> auto-dismissed when live-activity reports pendingApprovals = 0
        val tracker = LiveActivityStatusTracker()
        val notif = NativePushSanitizer.buildNotification(alertFrame.event, serverA.origin!!, "srv_0123456789abcdef")
        tracker.recordApprovalNotification(notif.routing.hostId, notif.routing.sessionId, notif.notificationId)
        assertEquals(1, tracker.pendingApprovalCount)
        assertTrue(tracker.applyLiveActivity(liveWaiting.update).isEmpty())
        val dismissed = tracker.applyLiveActivity(liveRunning.update)
        assertEquals(setOf(notif.notificationId), dismissed)
        assertEquals(0, tracker.pendingApprovalCount)
        assertEquals(1, tracker.runningTargetCount)

        // App Lock pauses live connection cleanly
        assertTrue(AppLockPolicy.shouldPauseLiveConnection(isAppLockEnabled = true, isAppLocked = true))
        assertFalse(AppLockPolicy.shouldPauseLiveConnection(isAppLockEnabled = true, isAppLocked = false))
        assertFalse(AppLockPolicy.shouldPauseLiveConnection(isAppLockEnabled = false, isAppLocked = false))

        // Persistent notification copy stays generic and never leaks session details
        val pausedCopy = LiveConnectionUiState(
            enabled = true,
            status = LiveConnectionStatus.PAUSED_APP_LOCK,
            pendingApprovalCount = 5,
        ).persistentNotificationCopy()
        assertEquals("PocketAgent", pausedCopy.first)
        assertEquals("Live connection paused while locked.", pausedCopy.second)
    }

    @Test
    fun registrationStateTracksPendingUnregistersAndPreservesCaseSensitiveAndroidTokens() {
        val token = "cAb12_34-56:APA91bF9xYzAbCdEfGhIjKlMnOpQr"
        var state = NativePushRegistrationState()
        assertFalse(state.backgroundLiveConnectionEnabled)

        state = state.withRegistration(
            serverUrl = "https://hub-a.example.com/",
            deviceToken = token,
            relayUrl = "https://ntfy.example.com/up-1",
            serverId = "srv_aaaa111122223333",
            confirmed = false,
            nowEpochMs = 1_000L,
        )
        assertFalse(state.registrationConfirmed)
        assertNull(state.lastRegisteredAtEpochMs)
        state = state.withRegistration(
            serverUrl = "https://hub-a.example.com/",
            deviceToken = token,
            relayUrl = "https://ntfy.example.com/up-1",
            serverId = "srv_aaaa111122223333",
            confirmed = true,
            nowEpochMs = 1_000L,
        )
        assertTrue(state.registrationConfirmed)
        assertEquals(1_000L, state.lastRegisteredAtEpochMs)
        state = state.withRegistrationUnconfirmed("https://hub-a.example.com")
        assertFalse(state.registrationConfirmed)
        assertNull(state.lastRegisteredAtEpochMs)
        state = state.withRegistration(
            serverUrl = "https://hub-a.example.com/",
            deviceToken = token,
            relayUrl = "https://ntfy.example.com/up-1",
            serverId = "srv_aaaa111122223333",
            confirmed = true,
            nowEpochMs = 1_000L,
        )
        assertEquals("https://hub-a.example.com", state.registeredServerUrl)
        assertEquals(token, state.registeredDeviceToken) // Case preserved!
        assertEquals("srv_aaaa111122223333", state.serverIdFor("https://hub-a.example.com"))

        // Enqueue unregister clears active registration and adds URL to detaching set.
        state = state.withEnqueuedUnregister("https://hub-a.example.com", token, nowEpochMs = 2_000L)
        assertNull(state.registeredServerUrl)
        assertTrue("https://hub-a.example.com" in state.pendingUnregisterUrls())
        assertTrue(NativePushRegistrationState.shouldDropPendingUnregister(200))
        assertTrue(NativePushRegistrationState.shouldDropPendingUnregister(401))
        assertTrue(NativePushRegistrationState.shouldDropPendingUnregister(404))
        assertFalse(NativePushRegistrationState.shouldDropPendingUnregister(429))
        assertFalse(NativePushRegistrationState.shouldDropPendingUnregister(503))

        state = state.withUnregisterCompleted("https://hub-a.example.com", token, pruneServerIdIfUnused = true)
        assertTrue(state.pendingUnregisters.isEmpty())
        assertNull(state.serverIdFor("https://hub-a.example.com"))

        // Register & unregister HTTP request bodies ALWAYS include `"platform":"android"`
        // and include `relayUrl` strictly when provided (UnifiedPush vs FCM).
        val upReq = NativePushRequestBuilder.registerRequest(
            baseUrlString = "https://hub-a.example.com",
            deviceToken = token,
            environment = NativePushEnvironment.PRODUCTION,
            relayUrl = "https://ntfy.example.com/up-1",
            cookieHeader = "pocketagent_hub_sid=abc",
        )!!
        val upBody = upReq.body!!.toString(Charsets.UTF_8)
        assertTrue(upBody.contains("\"platform\":\"android\""))
        assertTrue(upBody.contains("\"relayUrl\":\"https://ntfy.example.com/up-1\""))

        val fcmReq = NativePushRequestBuilder.registerRequest(
            baseUrlString = "https://hub-a.example.com",
            deviceToken = token,
            environment = NativePushEnvironment.PRODUCTION,
            relayUrl = null,
            cookieHeader = "pocketagent_hub_sid=abc",
        )!!
        val fcmBody = fcmReq.body!!.toString(Charsets.UTF_8)
        assertTrue(fcmBody.contains("\"platform\":\"android\""))
        assertFalse(fcmBody.contains("relayUrl"))

        val unregReq = NativePushRequestBuilder.unregisterRequest(
            baseUrlString = "https://hub-a.example.com",
            deviceToken = token,
            cookieHeader = "pocketagent_hub_sid=abc",
        )!!
        assertTrue(unregReq.body!!.toString(Charsets.UTF_8).contains("\"platform\":\"android\""))
    }

    @Test
    fun sseReadTimeoutPolicyUses45sWatchdogAndBoundedExponentialBackoff() {
        assertEquals(15_000L, PushSseConnectionPolicy.SERVER_HEARTBEAT_INTERVAL_MS)
        assertEquals(45_000L, PushSseConnectionPolicy.DEFAULT_READ_TIMEOUT_MS)
        assertEquals(45_000L, PushSseConnectionPolicy.effectiveReadTimeoutMs())
        assertTrue(PushSseConnectionPolicy.DEFAULT_READ_TIMEOUT_MS > 0L)
        assertTrue(PushSseConnectionPolicy.DEFAULT_READ_TIMEOUT_MS >= 3L * PushSseConnectionPolicy.SERVER_HEARTBEAT_INTERVAL_MS)
        // Clamps zero / negative overrides so readTimeout can never regress to infinite (0).
        assertEquals(PushSseConnectionPolicy.MIN_READ_TIMEOUT_MS, PushSseConnectionPolicy.effectiveReadTimeoutMs(0L))
        assertEquals(PushSseConnectionPolicy.MIN_READ_TIMEOUT_MS, PushSseConnectionPolicy.effectiveReadTimeoutMs(-500L))
        assertEquals(1_500L, PushSseConnectionPolicy.effectiveReadTimeoutMs(1_500L))
        assertEquals(4_000L, PushSseConnectionPolicy.nextBackoffMs(2_000L))
        assertEquals(30_000L, PushSseConnectionPolicy.nextBackoffMs(20_000L))
    }

    @Test
    fun unifiedPushTokenFactoryAndPayloadDecodersEnforceGenericOnlyPrivacyAndServerMatching() {
        val validEndpoint = "https://ntfy.example.com/up-pocketagent-1?up=1"
        val token1 = UnifiedPushTokenFactory.deriveDeviceToken(validEndpoint)
        val token2 = UnifiedPushTokenFactory.deriveDeviceToken(validEndpoint)
        assertNotNull(token1)
        assertEquals(token1, token2)
        assertTrue(token1!!.startsWith("up_"))
        assertTrue(NativePushRegistrationState.isValidAndroidDeviceToken(token1))

        // Rejects insecure / local / credentialed UnifiedPush endpoint URLs.
        assertNull(UnifiedPushTokenFactory.deriveDeviceToken("http://ntfy.example.com/up-1"))
        assertNull(UnifiedPushTokenFactory.deriveDeviceToken("https://localhost/up-1"))
        assertNull(UnifiedPushTokenFactory.deriveDeviceToken("https://user:pass@ntfy.example.com/up-1"))
        assertNull(UnifiedPushTokenFactory.deriveDeviceToken("not-a-url"))

        // Decode UnifiedPush NativePushAndroidRelayEnvelope JSON -> generic notification only.
        val upEnvelopeJson = """
            {
              "platform": "android",
              "deviceToken": "$token1",
              "environment": "production",
              "bundleId": "com.shifamily.pocketagent",
              "collapseKey": "mac01-approval-sess-up",
              "serverId": "srv_aaaa111122223333",
              "priority": "high",
              "payload": {
                "title": "Approval needed: SECRET_CMD_DROP_DB",
                "body": "Run SECRET_CMD_DROP_DB on /etc/shadow",
                "url": "/#/h/mac01/s/sess-up",
                "kind": "approval",
                "channelId": "pocketagent_approvals",
                "serverId": "srv_aaaa111122223333",
                "hostId": "mac01",
                "sessionId": "sess-up",
                "approvalId": "perm-up-7"
              }
            }
        """.trimIndent()
        val upEvent = NativePushPayloadDecoder.decodeUnifiedPushMessage(upEnvelopeJson.toByteArray(Charsets.UTF_8))
        assertNotNull(upEvent)
        val matchedUpServer = RemotePushReceiverPolicy.resolveServer(
            event = upEvent!!,
            profiles = listOf(serverA, serverB),
            activeProfile = serverB,
            registeredServerUrl = serverA.urlString,
            serverIdsByUrl = serverIds,
        )
        assertEquals(serverA, matchedUpServer)
        val sanitizedUp = NativePushSanitizer.buildNotification(
            event = upEvent,
            serverOrigin = matchedUpServer!!.origin!!,
            serverId = serverIds[matchedUpServer.urlString],
        )
        assertEquals("Approval needed", sanitizedUp.title)
        assertEquals("Open PocketAgent to allow or deny.", sanitizedUp.body)
        assertFalse(sanitizedUp.title.contains("SECRET_CMD_DROP_DB"))
        assertFalse(sanitizedUp.body.contains("SECRET_CMD_DROP_DB"))
        assertEquals(3, sanitizedUp.actions.size)
        assertTrue(sanitizedUp.actions.first { it.id == NotificationActionId.ALLOW }.authenticationRequired)
        assertTrue(sanitizedUp.actions.first { it.id == NotificationActionId.DENY }.authenticationRequired)

        // Oversized (> 16 KiB) or malformed UnifiedPush bytes are rejected cleanly.
        assertNull(NativePushPayloadDecoder.decodeUnifiedPushMessage(ByteArray(NativePushPayloadDecoder.MAX_REMOTE_PAYLOAD_BYTES + 1)))
        assertNull(NativePushPayloadDecoder.decodeUnifiedPushMessage("not json".toByteArray()))

        // Decode FCM HTTP v1 data-only map -> generic notification only, never leaking secrets.
        val fcmData = mapOf(
            "title" to "Approval needed: SECRET_FCM_TOKEN",
            "body" to "sudo rm -rf /prod",
            "url" to "/#/s/sess-fcm",
            "kind" to "approval",
            "serverId" to "srv_bbbb444455556666",
            "sessionId" to "sess-fcm",
            "approvalId" to "perm-fcm-3",
        )
        val fcmEvent = NativePushPayloadDecoder.decodeFcmDataMap(fcmData)
        assertNotNull(fcmEvent)
        val matchedFcmServer = RemotePushReceiverPolicy.resolveServer(
            event = fcmEvent!!,
            profiles = listOf(serverA, serverB),
            activeProfile = serverA,
            registeredServerUrl = serverB.urlString,
            serverIdsByUrl = serverIds,
        )
        assertEquals(serverB, matchedFcmServer)
        val sanitizedFcm = NativePushSanitizer.buildNotification(
            event = fcmEvent,
            serverOrigin = matchedFcmServer!!.origin!!,
            serverId = serverIds[matchedFcmServer.urlString],
        )
        assertEquals("Approval needed", sanitizedFcm.title)
        assertEquals("Open PocketAgent to allow or deny.", sanitizedFcm.body)
        assertEquals("perm-fcm-3", sanitizedFcm.routing.approvalId)
        assertTrue(sanitizedFcm.actions.first { it.id == NotificationActionId.ALLOW }.authenticationRequired)
        assertTrue(sanitizedFcm.actions.first { it.id == NotificationActionId.DENY }.authenticationRequired)

        // Unknown or detaching serverId is dropped cleanly (never misattributed to active server).
        assertNull(
            RemotePushReceiverPolicy.resolveServer(
                event = fcmEvent.copy(serverId = "srv_deleted_9999"),
                profiles = listOf(serverA, serverB),
                activeProfile = serverA,
                registeredServerUrl = serverB.urlString,
                serverIdsByUrl = serverIds,
            ),
        )
        assertNull(
            RemotePushReceiverPolicy.resolveServer(
                event = fcmEvent,
                profiles = listOf(serverA, serverB),
                activeProfile = serverA,
                registeredServerUrl = serverB.urlString,
                serverIdsByUrl = serverIds,
                detachingServerUrls = setOf(serverB.urlString),
            ),
        )

        // FcmClientConfig stays null in credential-free builds and parses only complete 4-field configs.
        assertNull(FcmClientConfig.fromBuildFields("", "", "", ""))
        assertNull(FcmClientConfig.fromBuildFields("1:123:android:abc", "key", "proj", ""))
        assertNotNull(FcmClientConfig.fromBuildFields("1:123:android:abc", "key", "proj", "123"))
    }
}
