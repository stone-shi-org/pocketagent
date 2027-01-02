package com.shifamily.pocketagent.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class NativeMissionControlStoreTest {

    private val profile = ServerProfile(
        id = "srv-1",
        name = "Prod Box",
        urlString = "https://prod.example.com",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    private fun card(
        id: String,
        kind: MissionControlCardKind = MissionControlCardKind.CODING_SESSION,
        hostId: String? = null,
        title: String = "Card $id",
        isLive: Boolean = true,
        isBusy: Boolean = false,
        awaitingApproval: Boolean = false,
        pendingApprovalId: String? = null,
        approvalInputPreview: String? = null,
        isPreviewLoaded: Boolean = false,
        isTruncated: Boolean = false,
        totalChars: Int? = null,
        hasQuestions: Boolean = false,
        unread: Boolean = false,
        pinned: Boolean = false,
        updatedAtMs: Long = 1000L,
        busySinceMs: Long? = null,
        pendingCount: Int = 0,
    ) = MissionControlCard(
        kind = kind,
        itemId = id,
        hostId = hostId,
        hostLabel = hostId?.uppercase(),
        title = title,
        agentDisplayName = "Claude",
        isLive = isLive,
        isBusy = isBusy,
        busySinceMs = busySinceMs,
        updatedAtMs = updatedAtMs,
        awaitingApproval = awaitingApproval,
        pendingApprovalsCount = pendingCount,
        pendingApprovalId = pendingApprovalId,
        approvalToolName = if (isPreviewLoaded) "Bash" else null,
        approvalInputPreview = approvalInputPreview,
        isApprovalPreviewLoaded = isPreviewLoaded,
        isApprovalInputTruncated = isTruncated,
        approvalInputTotalChars = totalChars,
        approvalHasQuestions = hasQuestions,
        unread = unread,
        pinned = pinned,
    )

    @Test
    fun bucketingSortsNeedsYouRunningAndIdleAndRespectsFiltersAndCap() {
        val cards = mutableListOf(
            card("appr-old", awaitingApproval = true, pendingApprovalId = "a1", updatedAtMs = 100),
            card("appr-pinned", awaitingApproval = true, pendingApprovalId = "a2", pinned = true, updatedAtMs = 50),
            card("run-new", isBusy = true, busySinceMs = 500),
            card("run-pinned", isBusy = true, pinned = true, busySinceMs = 200),
            card("idle-unread", unread = true, updatedAtMs = 10),
            card("idle-live", isLive = true, updatedAtMs = 90),
            card("term-idle", kind = MissionControlCardKind.TERMINAL_SESSION, hostId = "h2", title = "Deploy shell", updatedAtMs = 80),
        )
        for (i in 1..35) {
            cards.add(card("hist-$i", isLive = false, updatedAtMs = i.toLong()))
        }

        val buckets = MissionControlBucketer.bucket(cards)
        assertEquals(listOf("appr-pinned", "appr-old"), buckets.needsYou.map { it.itemId })
        assertEquals(listOf("run-pinned", "run-new"), buckets.running.map { it.itemId })
        assertEquals(MissionControlBucketer.MAX_IDLE_RECENT_CARDS, buckets.idleRecent.size)
        assertEquals("idle-unread", buckets.idleRecent.first().itemId)
        assertEquals(MissionControlColumn.NEEDS_YOU, buckets.preferredInitialColumn)

        val hostFiltered = MissionControlBucketer.bucket(cards, hostFilterId = "h2")
        assertEquals(listOf("term-idle"), hostFiltered.idleRecent.map { it.itemId })

        val noTerminals = MissionControlBucketer.bucket(cards, includeTerminals = false)
        assertFalse(noTerminals.idleRecent.any { it.itemId == "term-idle" })

        val searched = MissionControlBucketer.bucket(cards, searchQuery = "deploy")
        assertEquals(listOf("term-idle"), searched.idleRecent.map { it.itemId })
    }

    @Test
    fun failClosedApprovalPreviewAndExpansionRules() {
        val unloaded = card("1", awaitingApproval = true, pendingApprovalId = "a1", isPreviewLoaded = false)
        assertFalse(unloaded.allowsInlineApproval(false))
        assertFalse(unloaded.allowsInlineApproval(true))

        val truncated = card(
            "2", awaitingApproval = true, pendingApprovalId = "a2",
            isPreviewLoaded = true, approvalInputPreview = "echo hi", isTruncated = true,
        )
        assertFalse(truncated.allowsInlineApproval(true))

        val hiddenChars = card(
            "3", awaitingApproval = true, pendingApprovalId = "a3",
            isPreviewLoaded = true, approvalInputPreview = "short", totalChars = 500,
        )
        assertTrue(hiddenChars.hasHiddenOrTruncatedInput)
        assertFalse(hiddenChars.allowsInlineApproval(true))

        val questions = card(
            "4", awaitingApproval = true, pendingApprovalId = "a4",
            isPreviewLoaded = true, approvalInputPreview = "{}", hasQuestions = true,
        )
        assertFalse(questions.allowsInlineApproval(true))

        val shortOk = card(
            "5", awaitingApproval = true, pendingApprovalId = "a5",
            isPreviewLoaded = true, approvalInputPreview = "ls -la",
        )
        assertFalse(shortOk.approvalPreviewNeedsExpansion)
        assertTrue(shortOk.allowsInlineApproval(false))

        val longLines = card(
            "6", awaitingApproval = true, pendingApprovalId = "a6",
            isPreviewLoaded = true, approvalInputPreview = "line1\nline2\nline3\nline4",
        )
        assertTrue(longLines.approvalPreviewNeedsExpansion)
        assertFalse(longLines.allowsInlineApproval(false))
        assertTrue(longLines.allowsInlineApproval(true))
    }

    @Test
    fun enrichmentUsesStrictExactApprovalIdMatchOnly() = runTest {
        var pendingIdOnServer = "req-B"
        val transport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse = when {
                request.url.endsWith("/api/sessions") -> HttpResponse(
                    200,
                    """{"sessions":[{"id":"s1","title":"Build","status":"running","transport":"structured","pendingApprovalsCount":1,"pendingApprovalId":"req-A"}]}""".toByteArray(),
                )
                request.url.endsWith("/api/planner/chats") -> HttpResponse(200, """{"chats":[]}""".toByteArray())
                request.url.endsWith("/api/projects") -> HttpResponse(200, """{"projects":[]}""".toByteArray())
                request.url.endsWith("/api/sessions/s1/permissions") -> HttpResponse(
                    200,
                    """{"permissions":[{"kind":"permission_request","id":"$pendingIdOnServer","toolName":"Bash","input":{"command":"git status"}}]}""".toByteArray(),
                )
                else -> HttpResponse(404, ByteArray(0))
            }

            override suspend fun streamSse(
                request: HttpRequest,
                originGuard: OriginGuard,
                maxBytes: Int,
                onLine: (String) -> Boolean,
            ): Int = 200
        }

        val client = NativeMissionControlClient(transport = transport, cookieHeaderProvider = { "pa_session=ok" })
        // Only req-B is returned — client MUST NOT attach req-B's preview to req-A!
        val mismatchSnapshot = client.fetchBoardSnapshot(profile)
        val mismatchCard = mismatchSnapshot.cards.single()
        assertEquals("req-A", mismatchCard.pendingApprovalId)
        assertFalse(mismatchCard.isApprovalPreviewLoaded)
        assertNull(mismatchCard.approvalInputPreview)
        assertFalse(mismatchCard.allowsInlineApproval(true))

        // Exact req-A match loads preview and unlocks inline Allow for short input.
        pendingIdOnServer = "req-A"
        val matchSnapshot = client.fetchBoardSnapshot(profile)
        val matchCard = matchSnapshot.cards.single()
        assertTrue(matchCard.isApprovalPreviewLoaded)
        assertTrue(matchCard.approvalInputPreview?.contains("git status") == true)
        assertTrue(matchCard.allowsInlineApproval(false))
    }

    @Test
    fun approvalResolutionEnforcesIdBindingExplicitActionAnd409() = runTest {
        var resolveCalls = 0
        var nextOutcome: AttentionApprovalActionOutcome = AttentionApprovalActionOutcome.Resolved(
            approvalId = "req-1",
            decision = AttentionApprovalDecision.ALLOW,
        )
        val initialCard = card(
            "s1",
            awaitingApproval = true,
            pendingApprovalId = "req-1",
            approvalInputPreview = "git status",
            isPreviewLoaded = true,
        )
        var boardCards = listOf(initialCard)
        val service = object : NativeMissionControlService {
            override suspend fun fetchBoardSnapshot(profile: ServerProfile, knownHosts: List<FleetHostItem>) =
                MissionControlSnapshot(cards = boardCards)

            override suspend fun resolveApproval(
                profile: ServerProfile,
                card: MissionControlCard,
                expectedApprovalId: String,
                allow: Boolean,
            ): AttentionApprovalActionOutcome {
                resolveCalls += 1
                return nextOutcome
            }

            override suspend fun stopCard(profile: ServerProfile, card: MissionControlCard) = Unit
        }

        val store = NativeMissionControlStore(service = service)
        store.refresh(profile)

        // Never auto-approves
        val autoOutcome = store.resolveApproval(
            cardId = initialCard.id,
            expectedApprovalId = "req-1",
            allow = true,
            explicitUserAction = false,
            profile = profile,
        )
        assertEquals(AttentionApprovalActionOutcome.RequiresExplicitUserAction, autoOutcome)
        assertEquals(0, resolveCalls)

        // Rendered approvalId mismatch sends ZERO network request and refreshes
        val staleOutcome = store.resolveApproval(
            cardId = initialCard.id,
            expectedApprovalId = "req-OLD",
            allow = true,
            explicitUserAction = true,
            profile = profile,
        )
        assertEquals(AttentionApprovalActionOutcome.StaleGeneration, staleOutcome)
        assertEquals(0, resolveCalls)
        assertTrue(store.currentState.errorMessage?.contains("changed") == true)

        // HTTP 409 -> RequiresInApp
        nextOutcome = AttentionApprovalActionOutcome.RequiresInApp(initialCard.fullWebHashRoute)
        val conflict = store.resolveApproval(
            cardId = initialCard.id,
            expectedApprovalId = "req-1",
            allow = true,
            explicitUserAction = true,
            profile = profile,
        )
        assertTrue(conflict is AttentionApprovalActionOutcome.RequiresInApp)
        assertEquals(1, resolveCalls)

        // Valid Allow transitions card out of Needs You
        nextOutcome = AttentionApprovalActionOutcome.Resolved("req-1", AttentionApprovalDecision.ALLOW)
        val ok = store.resolveApproval(
            cardId = initialCard.id,
            expectedApprovalId = "req-1",
            allow = true,
            explicitUserAction = true,
            profile = profile,
        )
        assertTrue(ok is AttentionApprovalActionOutcome.Resolved)
        assertTrue(store.currentState.buckets.needsYou.isEmpty())
    }

    @Test
    fun stopRequiresConfirmationAndAppLockWipesAndDiscardsInFlightRefresh() = runTest {
        var stopCalls = 0
        val gate = CompletableDeferred<MissionControlSnapshot>()
        var useGate = false
        val running = card("s1", isLive = true, isBusy = true, busySinceMs = 100)
        val service = object : NativeMissionControlService {
            override suspend fun fetchBoardSnapshot(profile: ServerProfile, knownHosts: List<FleetHostItem>) =
                if (useGate) gate.await() else MissionControlSnapshot(cards = listOf(running))

            override suspend fun resolveApproval(
                profile: ServerProfile,
                card: MissionControlCard,
                expectedApprovalId: String,
                allow: Boolean,
            ) = AttentionApprovalActionOutcome.NotPending

            override suspend fun stopCard(profile: ServerProfile, card: MissionControlCard) {
                stopCalls += 1
            }
        }

        val store = NativeMissionControlStore(service = service)
        store.refresh(profile)
        assertFalse(store.stopCard(running.id, confirmedByUser = false, profile = profile))
        assertEquals(0, stopCalls)

        assertTrue(store.stopCard(running.id, confirmedByUser = true, profile = profile))
        assertEquals(1, stopCalls)

        // Lock while refresh is in flight -> immediate wipe and in-flight response ignored
        useGate = true
        val refreshJob = async { store.refresh(profile) }
        testScheduler.runCurrent()
        store.setLocked(true)
        assertTrue(store.currentState.allCards.isEmpty())
        assertTrue(store.currentState.buckets.totalCount == 0)

        gate.complete(MissionControlSnapshot(cards = listOf(running)))
        refreshJob.await()
        assertTrue(store.currentState.allCards.isEmpty())
        assertFalse(store.currentState.isLoading)
    }

    @Test
    fun partialFailuresEmitWarningsWhenEitherListFailsAndSuppressAllClear() = runTest {
        var sessionsOk = false
        var chatsOk = true
        val transport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse = when {
                request.url.endsWith("/api/sessions") -> if (sessionsOk) {
                    HttpResponse(200, """{"sessions":[{"id":"s1","title":"Build","status":"running"}]}""".toByteArray())
                } else {
                    HttpResponse(503, """{"error":{"message":"timeout"}}""".toByteArray())
                }
                request.url.endsWith("/api/planner/chats") -> if (chatsOk) {
                    HttpResponse(200, """{"chats":[{"id":"c1","title":"Plan"}]}""".toByteArray())
                } else {
                    HttpResponse(503, """{"error":{"message":"timeout"}}""".toByteArray())
                }
                request.url.endsWith("/api/projects") -> HttpResponse(200, """{"projects":[]}""".toByteArray())
                else -> HttpResponse(404, ByteArray(0))
            }

            override suspend fun streamSse(
                request: HttpRequest,
                originGuard: OriginGuard,
                maxBytes: Int,
                onLine: (String) -> Boolean,
            ): Int = 200
        }

        val client = NativeMissionControlClient(transport = transport, cookieHeaderProvider = { "pocketagent_sid=ok" })
        val store = NativeMissionControlStore(service = client)

        // Only /api/sessions fails -> warning emitted, chat still returned, hasIncompleteSources == true
        store.refresh(profile)
        assertEquals(1, store.currentState.allCards.size)
        assertEquals(1, store.currentState.partialWarnings.size)
        assertTrue(store.currentState.partialWarnings.single().contains("coding sessions"))
        assertTrue(store.currentState.hasIncompleteSources)

        // Only /api/planner/chats fails -> warning emitted, session still returned, hasIncompleteSources == true
        sessionsOk = true
        chatsOk = false
        store.refresh(profile)
        assertEquals(1, store.currentState.allCards.size)
        assertEquals(1, store.currentState.partialWarnings.size)
        assertTrue(store.currentState.partialWarnings.single().contains("Pocket Agent chats"))
        assertTrue(store.currentState.hasIncompleteSources)

        // Both fail -> single combined warning, hasIncompleteSources == true
        sessionsOk = false
        chatsOk = false
        store.refresh(profile)
        assertTrue(store.currentState.allCards.isEmpty())
        assertEquals(1, store.currentState.partialWarnings.size)
        assertTrue(store.currentState.hasIncompleteSources)

        // Both succeed -> warnings cleared, all-clear allowed
        sessionsOk = true
        chatsOk = true
        store.refresh(profile)
        assertEquals(2, store.currentState.allCards.size)
        assertTrue(store.currentState.partialWarnings.isEmpty())
        assertFalse(store.currentState.hasIncompleteSources)
    }

    @Test
    fun hubOfflineOrFailingHostAndPocketModelUuidResolutionWorkCorrectly() = runTest {
        val hubProfile = ServerProfile(
            id = "hub-1",
            name = "Fleet Hub",
            urlString = "https://hub.example.com",
            kind = ServerKind.HUB,
            createdAtEpochMs = 1_700_000_000_000L,
        )
        val knownUuid = "550e8400-e29b-41d4-a716-446655440000"
        val unknownUuid = "11111111-2222-3333-4444-555555555555"
        val transport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse = when {
                request.url.endsWith("/api/hub/hosts") -> HttpResponse(
                    200,
                    """{"hosts":[
                        {"id":"h1","label":"Alpha","enabled":true,"status":{"online":true}},
                        {"id":"h2","label":"Beta","enabled":true,"status":{"online":true}},
                        {"id":"h3","label":"Gamma","enabled":true,"status":{"online":false}}
                    ]}""".toByteArray(),
                )
                request.url.endsWith("/h/h1/api/sessions") -> HttpResponse(200, """{"sessions":[]}""".toByteArray())
                request.url.endsWith("/h/h1/api/planner/chats") -> HttpResponse(
                    200,
                    """{"chats":[
                        {"id":"c-known","title":"Known","lastModelId":"$knownUuid"},
                        {"id":"c-unknown","title":"Unknown","lastModelId":"$unknownUuid"},
                        {"id":"c-slug","title":"Slug","lastModelId":"claude-sonnet-4-5"}
                    ]}""".toByteArray(),
                )
                request.url.endsWith("/h/h1/api/planner/models") -> HttpResponse(
                    200,
                    """{"models":[{"id":"$knownUuid","modelId":"claude-sonnet-4-5","label":"Claude Sonnet 4.5"}]}""".toByteArray(),
                )
                request.url.endsWith("/h/h1/api/projects") -> HttpResponse(200, """{"projects":[]}""".toByteArray())
                request.url.endsWith("/h/h2/api/sessions") -> HttpResponse(504, ByteArray(0))
                request.url.endsWith("/h/h2/api/planner/chats") -> HttpResponse(200, """{"chats":[]}""".toByteArray())
                request.url.endsWith("/h/h2/api/projects") -> HttpResponse(200, """{"projects":[]}""".toByteArray())
                else -> HttpResponse(404, ByteArray(0))
            }

            override suspend fun streamSse(
                request: HttpRequest,
                originGuard: OriginGuard,
                maxBytes: Int,
                onLine: (String) -> Boolean,
            ): Int = 200
        }

        val client = NativeMissionControlClient(transport = transport, cookieHeaderProvider = { "pocketagent_sid=ok" })
        val snap = client.fetchBoardSnapshot(hubProfile)
        assertTrue(snap.partialWarnings.any { it.contains("Beta") })
        assertTrue(snap.partialWarnings.any { it.contains("Gamma") })

        val byId = snap.cards.associateBy { it.itemId }
        assertEquals("Claude Sonnet 4.5", byId["c-known"]?.model)
        assertNull("Unresolved model row UUID must be suppressed", byId["c-unknown"]?.model)
        assertEquals("claude-sonnet-4-5", byId["c-slug"]?.model)
    }

    @Test
    fun failedApprovalSurfacesErrorMessageWithoutFlaggingIncompleteSources() = runTest {
        var shouldFailRefresh = true
        var nextOutcome: AttentionApprovalActionOutcome = AttentionApprovalActionOutcome.Failed("HTTP 502 Bad Gateway")
        val pending = card(
            "s1",
            awaitingApproval = true,
            pendingApprovalId = "req-1",
            approvalInputPreview = "ls",
            isPreviewLoaded = true,
        )
        val service = object : NativeMissionControlService {
            override suspend fun fetchBoardSnapshot(profile: ServerProfile, knownHosts: List<FleetHostItem>): MissionControlSnapshot {
                if (shouldFailRefresh) throw MissionControlError.NetworkError("offline")
                return MissionControlSnapshot(cards = listOf(pending))
            }

            override suspend fun resolveApproval(
                profile: ServerProfile,
                card: MissionControlCard,
                expectedApprovalId: String,
                allow: Boolean,
            ): AttentionApprovalActionOutcome = nextOutcome

            override suspend fun stopCard(profile: ServerProfile, card: MissionControlCard) = Unit
        }

        val store = NativeMissionControlStore(service = service)
        store.refresh(profile)
        assertTrue(store.currentState.lastRefreshFailed)
        assertTrue(store.currentState.hasIncompleteSources)

        shouldFailRefresh = false
        store.refresh(profile)
        assertFalse(store.currentState.lastRefreshFailed)
        assertFalse(store.currentState.hasIncompleteSources)

        val failed = store.resolveApproval(
            cardId = pending.id,
            expectedApprovalId = "req-1",
            allow = false,
            explicitUserAction = true,
            profile = profile,
        )
        assertTrue(failed is AttentionApprovalActionOutcome.Failed)
        assertEquals("HTTP 502 Bad Gateway", store.currentState.errorMessage)
        assertFalse(store.currentState.hasIncompleteSources)

        nextOutcome = AttentionApprovalActionOutcome.Resolved("req-1", AttentionApprovalDecision.DENY)
        val ok = store.resolveApproval(
            cardId = pending.id,
            expectedApprovalId = "req-1",
            allow = false,
            explicitUserAction = true,
            profile = profile,
        )
        assertTrue(ok is AttentionApprovalActionOutcome.Resolved)
        assertNull(store.currentState.errorMessage)
    }

    @Test
    fun fleetAndMissionControlDeduplicateSessionsAndSupersededApprovals() = runTest {
        val sessionsJson = """
            {
              "sessions": [
                {"id":"s-old-killed","title":"Dup Chat","agent":"agy","status":"killed","transport":"structured","agentSessionId":"conv-1","lastActivityAt":2000,"pendingApprovalsCount":1,"pendingApprovalId":"stale-ap"},
                {"id":"s-live","title":"Dup Chat","agent":"agy","status":"running","transport":"structured","agentSessionId":"conv-1","lastActivityAt":1500},
                {"id":"s-dead-1","title":"Old Chat","agent":"agy","status":"killed","transport":"structured","agentSessionId":"conv-2","lastActivityAt":1000},
                {"id":"s-dead-2","title":"Old Chat","agent":"agy","status":"exited","transport":"structured","agentSessionId":"conv-2","lastActivityAt":3000},
                {"id":"s-resuming","title":"Boot Chat","agent":"claude","status":"killed","resuming":true,"transport":"structured","agentSessionId":"conv-3","lastActivityAt":1000},
                {"id":"s-resuming-old","title":"Boot Chat","agent":"claude","status":"killed","resuming":false,"transport":"structured","agentSessionId":"conv-3","lastActivityAt":4000},
                {"id":"sh-old","title":"tmux","agent":"shell","status":"exited","transport":"terminal","adopted":true,"adoptTargetId":"pane-7","lastActivityAt":1000},
                {"id":"sh-live","title":"tmux","agent":"shell","status":"running","transport":"terminal","adopted":true,"adoptTargetId":"pane-7","lastActivityAt":2000}
              ]
            }
        """.trimIndent()
        val projectsJson = """
            {
              "projects": [
                {
                  "cwd": "/repo",
                  "name": "Repo",
                  "chats": [
                    {"id":"c1","sessionId":"s-old-killed","conversationId":"conv-1","pinned":true},
                    {"id":"c2","sessionId":"s-dead-1","pinned":true}
                  ]
                }
              ],
              "shells": [
                {"id":"sh-proj","sessionId":"sh-proj","title":"tmux","agent":"shell","transport":"terminal","adopted":true,"adoptTargetId":"pane-7","live":false,"status":"exited","pinned":true,"updatedAt":500}
              ]
            }
        """.trimIndent()
        val transport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse = when {
                request.url.endsWith("/api/sessions") -> HttpResponse(200, sessionsJson.toByteArray())
                request.url.endsWith("/api/projects") -> HttpResponse(200, projectsJson.toByteArray())
                request.url.endsWith("/api/planner/chats") -> HttpResponse(200, """{"chats":[]}""".toByteArray())
                request.url.endsWith("/api/notes/vaults") -> HttpResponse(200, """{"vaults":[]}""".toByteArray())
                else -> HttpResponse(404, ByteArray(0))
            }

            override suspend fun streamSse(
                request: HttpRequest,
                originGuard: OriginGuard,
                maxBytes: Int,
                onLine: (String) -> Boolean,
            ): Int = 200
        }

        val fleetClient = NativeFleetClient(transport = transport, cookieHeaderProvider = { "pocketagent_sid=ok" })
        val fleet = fleetClient.fetchHomeSnapshot(profile)
        assertEquals(listOf("s-live", "s-dead-2", "s-resuming"), fleet.sessions.map { it.sessionId })
        assertEquals(listOf(true, true, false), fleet.sessions.map { it.pinned })
        assertEquals(listOf("sh-live"), fleet.shells.map { it.sessionId })
        assertEquals(true, fleet.shells.firstOrNull()?.pinned)
        assertTrue(fleet.pendingApprovals.isEmpty())

        val missionClient = NativeMissionControlClient(transport = transport, cookieHeaderProvider = { "pocketagent_sid=ok" })
        val board = missionClient.fetchBoardSnapshot(profile)
        val cardsById = board.cards.associateBy { it.itemId }
        assertEquals(setOf("s-live", "s-dead-2", "s-resuming", "sh-live"), cardsById.keys)
        assertEquals(true, cardsById["s-live"]?.pinned)
        assertEquals(true, cardsById["s-dead-2"]?.pinned)
        assertEquals(false, cardsById["s-resuming"]?.pinned)
        assertTrue(board.cards.none { it.awaitingApproval })
    }

    @Test
    fun missionControlExcludesScheduledTasksAndTheirSubagentsAndSessions() = runTest {
        val sessionsJson = """
            {
              "sessions": [
                {"id":"s-regular","title":"Regular Coding","agent":"claude","status":"running","transport":"structured","busy":true,"lastActivityAt":2000},
                {"id":"s-cron-direct","title":"Nightly Lint","agent":"claude","status":"running","transport":"structured","busy":true,"cronJobId":"cron-1","lastActivityAt":2500},
                {"id":"s-cron-from-pa","title":"Cron Worker","agent":"claude","status":"running","transport":"structured","busy":true,"plannerChatId":"p-cron","lastActivityAt":2600},
                {"id":"s-cron-from-sub","title":"Cron Sub Worker","agent":"claude","status":"running","transport":"structured","busy":true,"plannerChatId":"p-cron-sub","lastActivityAt":2700},
                {"id":"s-empty-cron","title":"Empty Cron","agent":"claude","status":"running","transport":"structured","busy":true,"cronJobId":"","lastActivityAt":2100}
              ]
            }
        """.trimIndent()
        val chatsJson = """
            {
              "chats": [
                {"id":"p-regular","title":"User PA Chat","busy":false,"unread":true,"lastActivityAt":3000},
                {"id":"p-cron","title":"Daily Digest","cronJobId":"cron-1","busy":true,"awaitingApproval":true,"pendingApprovalId":"ap-1","lastActivityAt":3100},
                {"id":"p-cron-sub","title":"Digest Helper","parentChatId":"p-cron","busy":true,"unread":true,"lastActivityAt":3200},
                {"id":"p-cycle-a","title":"Cycle A","parentChatId":"p-cycle-b","unread":true,"lastActivityAt":3300},
                {"id":"p-cycle-b","title":"Cycle B","parentChatId":"p-cycle-a","unread":true,"lastActivityAt":3400}
              ]
            }
        """.trimIndent()
        val transport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse = when {
                request.url.endsWith("/api/sessions") -> HttpResponse(200, sessionsJson.toByteArray())
                request.url.endsWith("/api/planner/chats") -> HttpResponse(200, chatsJson.toByteArray())
                request.url.endsWith("/api/projects") -> HttpResponse(200, """{"projects":[]}""".toByteArray())
                else -> HttpResponse(404, ByteArray(0))
            }

            override suspend fun streamSse(
                request: HttpRequest,
                originGuard: OriginGuard,
                maxBytes: Int,
                onLine: (String) -> Boolean,
            ): Int = 200
        }

        val missionClient = NativeMissionControlClient(transport = transport, cookieHeaderProvider = { "pocketagent_sid=ok" })
        val board = missionClient.fetchBoardSnapshot(profile)
        assertEquals(
            setOf("s-regular", "s-empty-cron", "p-regular", "p-cycle-a", "p-cycle-b"),
            board.cards.map { it.itemId }.toSet(),
        )
    }
}
