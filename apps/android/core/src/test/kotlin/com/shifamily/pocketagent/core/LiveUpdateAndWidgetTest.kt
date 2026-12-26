package com.shifamily.pocketagent.core

import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class LiveUpdateAndWidgetTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private val standaloneProfile = ServerProfile.create(
        id = "srv-standalone",
        name = "Dev Workstation",
        urlString = "https://dev.example.com",
        kind = ServerKind.STANDALONE,
    )

    private val hubProfile = ServerProfile.create(
        id = "srv-hub",
        name = "Fleet Hub",
        urlString = "https://hub.example.com",
        kind = ServerKind.HUB,
    )

    // ---- Live Update Coalescing, 4-CI Cap & Generic Label Privacy ----

    @Test
    fun liveUpdateCoalescerDeduplicatesCoalescesAndClearsOnCompletion() {
        val coalescer = LiveUpdateCoalescer(maxConcurrentCi = 4, minUpdateIntervalMs = 500L)

        // Initial agent sync -> Upsert
        val req1 = LiveActivitySyncRequest(
            activityKind = LiveActivityKind.AGENT,
            targetId = "sess-1",
            label = LiveUpdateLabel.CODING_AGENT,
            deepLinkHash = "#/s/sess-1",
            phase = LiveActivityPhase.RUNNING,
            pendingApprovals = 0,
            startedAtEpochSec = 1000L,
        )
        val cmds1 = coalescer.onBridgeSync(req1, nowEpochMs = 10_000L)
        assertEquals(1, cmds1.size)
        val upsert1 = cmds1.single() as LiveUpdateCommand.Upsert
        assertEquals("Coding Agent", upsert1.model.title)
        assertEquals("Running", upsert1.model.statusText)
        assertTrue(upsert1.model.isIndeterminate)

        // Identical duplicate update -> NoOp (emptyList)
        assertTrue(coalescer.onBridgeSync(req1, nowEpochMs = 10_100L).isEmpty())

        // Phase transition to WAITING_APPROVAL emits IMMEDIATELY even within minUpdateIntervalMs
        val waitingCmds = coalescer.onBridgeSync(
            req1.copy(phase = LiveActivityPhase.WAITING_APPROVAL, pendingApprovals = 2),
            nowEpochMs = 10_150L,
        )
        assertEquals(1, waitingCmds.size)
        val waitingModel = (waitingCmds.single() as LiveUpdateCommand.Upsert).model
        assertEquals("Waiting for approval (2)", waitingModel.statusText)
        assertEquals("Appr 2", waitingModel.shortCriticalText)

        // Completion via bridge end -> Cancel immediately
        val endCmds = coalescer.onBridgeEnd(
            LiveActivityEndRequest(
                activityKind = LiveActivityKind.AGENT,
                targetId = "sess-1",
                phase = LiveActivityPhase.COMPLETED,
            ),
        )
        assertEquals(1, endCmds.size)
        assertTrue(endCmds.single() is LiveUpdateCommand.Cancel)
        assertEquals(0, coalescer.activeCount())
    }

    @Test
    fun liveUpdateCoalescerCoalescesRapidProgressTicksAndEnforcesFourCiCap() {
        val coalescer = LiveUpdateCoalescer(maxConcurrentCi = 4, minUpdateIntervalMs = 500L)

        // Start 4 CI builds
        for (i in 1..4) {
            val cmds = coalescer.onSseLiveActivity(
                LiveActivityStreamEvent(
                    activityKind = LiveActivityKind.CI,
                    targetId = "build-$i",
                    phase = LiveActivityPhase.RUNNING,
                    progressPct = 10 * i,
                    startedAtMs = 1_000L * i,
                ),
                nowEpochMs = 5_000L + i,
            )
            assertEquals(1, cmds.size)
            val model = (cmds.single() as LiveUpdateCommand.Upsert).model
            assertEquals("CI Build", model.title)
            assertEquals("Running · ${10 * i}%", model.statusText)
            assertEquals("${10 * i}%", model.shortCriticalText)
            assertFalse(model.isIndeterminate)
        }
        assertEquals(4, coalescer.activeCiCount())

        // Rapid progress tick within 500ms coalesced
        assertTrue(
            coalescer.onSseLiveActivity(
                LiveActivityStreamEvent(
                    activityKind = LiveActivityKind.CI,
                    targetId = "build-4",
                    phase = LiveActivityPhase.RUNNING,
                    progressPct = 42,
                    startedAtMs = 4_000L,
                ),
                nowEpochMs = 5_200L,
            ).isEmpty(),
        )

        // After minUpdateIntervalMs, progress tick emits
        val tickCmds = coalescer.onSseLiveActivity(
            LiveActivityStreamEvent(
                activityKind = LiveActivityKind.CI,
                targetId = "build-4",
                phase = LiveActivityPhase.RUNNING,
                progressPct = 65,
                startedAtMs = 4_000L,
            ),
            nowEpochMs = 6_000L,
        )
        assertEquals(1, tickCmds.size)
        assertEquals("65%", (tickCmds.single() as LiveUpdateCommand.Upsert).model.shortCriticalText)

        // 5th CI build evicts oldest (build-1) and upserts build-5
        val fifthCmds = coalescer.onSseLiveActivity(
            LiveActivityStreamEvent(
                activityKind = LiveActivityKind.CI,
                targetId = "build-5",
                phase = LiveActivityPhase.QUEUED,
                startedAtMs = 5_000L,
            ),
            nowEpochMs = 6_500L,
        )
        assertEquals(2, fifthCmds.size)
        assertEquals("ci||build-1", (fifthCmds[0] as LiveUpdateCommand.Cancel).trackingKey)
        assertEquals("ci||build-5", (fifthCmds[1] as LiveUpdateCommand.Upsert).model.trackingKey)
        assertEquals(4, coalescer.activeCiCount())

        // Terminal SSE frame (PASSED) cancels cleanly
        val passedCmds = coalescer.onSseLiveActivity(
            LiveActivityStreamEvent(
                activityKind = LiveActivityKind.CI,
                targetId = "build-5",
                phase = LiveActivityPhase.PASSED,
            ),
            nowEpochMs = 7_000L,
        )
        assertEquals(1, passedCmds.size)
        assertEquals("ci||build-5", (passedCmds.single() as LiveUpdateCommand.Cancel).trackingKey)
        assertEquals(3, coalescer.activeCiCount())
    }

    @Test
    fun liveUpdateBridgeDecoderEnforcesFixedGenericLabelsAndAppLockGating() {
        val guard = OriginGuard.fromUrlString("https://hub.example.com")!!
        val frame = BridgeFrameContext("https://hub.example.com", isMainFrame = true, "https://hub.example.com/#/")

        // Even if a page passes a sensitive/custom displayTitle, decoder forces fixed generic label
        val decodedPlanner = BridgeMessageDecoder.decode(
            """{"type":"syncLiveActivity","activityKind":"agent","targetId":"chat-99","hostId":"dev01","displayTitle":"Secret salary analysis","deepLinkHash":"#/planner/chat-99","phase":"running","pendingApprovals":0,"startedAtEpochSec":1700000000}""",
            frame,
            guard,
        ) as BridgeDecodeResult.Success
        val syncMsg = decodedPlanner.message as BridgeMessage.SyncLiveActivity
        assertEquals(LiveUpdateLabel.POCKET_AGENT, syncMsg.request.label)
        assertEquals("Pocket Agent", syncMsg.request.label.displayTitle)

        // CI build always resolves to CI_BUILD regardless of displayTitle
        val decodedCi = BridgeMessageDecoder.decode(
            """{"type":"syncLiveActivity","activityKind":"ci","targetId":"watch-7","displayTitle":"private-repo/secret-branch","deepLinkHash":"#/agents","phase":"running","progressPct":55}""",
            frame,
            guard,
        ) as BridgeDecodeResult.Success
        val ciMsg = decodedCi.message as BridgeMessage.SyncLiveActivity
        assertEquals(LiveUpdateLabel.CI_BUILD, ciMsg.request.label)
        assertEquals(55, ciMsg.request.progressPct)

        // Bridge sync -> SSE follow-up preserves Pocket Agent label
        val coalescer = LiveUpdateCoalescer()
        coalescer.onBridgeSync(syncMsg.request, nowEpochMs = 1_000L)
        val sseFollowUp = coalescer.onSseLiveActivity(
            LiveActivityStreamEvent(
                activityKind = LiveActivityKind.AGENT,
                targetId = "chat-99",
                hostId = "dev01",
                phase = LiveActivityPhase.WAITING_APPROVAL,
                pendingApprovals = 1,
            ),
            nowEpochMs = 2_000L,
        )
        assertEquals("Pocket Agent", (sseFollowUp.single() as LiveUpdateCommand.Upsert).model.title)

        // App Lock blocks SyncLiveActivity while allowing EndLiveActivity
        assertEquals(AppLockAction.DENY, AppLockPolicy.evaluate(syncMsg, isLocked = true))
        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(syncMsg, isLocked = false))

        val endDecoded = BridgeMessageDecoder.decode(
            """{"type":"endLiveActivity","activityKind":"agent","targetId":"chat-99","hostId":"dev01","phase":"completed","immediate":true}""",
            frame,
            guard,
        ) as BridgeDecodeResult.Success
        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(endDecoded.message, isLocked = true))
    }

    // ---- Widget Summary & Fail-Closed App Lock Redaction ----

    @Test
    fun widgetRedactorFailClosedZerosAllCountsWhenLockedOrSignedOut() {
        val populated = WidgetSummarySnapshot(
            profileId = standaloneProfile.id,
            serverName = "Top Secret Server",
            serverKind = ServerKind.STANDALONE,
            reachability = WidgetReachability.ONLINE,
            pendingApprovals = 3,
            activeAgents = 5,
            activeCodingAgents = 3,
            activePocketAgents = 2,
            unreadCount = 4,
            queuedCount = 2,
            onlineHosts = 1,
            totalHosts = 1,
            fetchedAtEpochMs = 10_000L,
        )

        // Locked -> neutral placeholder with strictly zero counts and no server name
        val redacted = WidgetSummaryRedactor.effectiveSnapshot(
            rawSnapshot = populated,
            isAppLockEnabled = true,
            isAppLocked = true,
            hasConfiguredServer = true,
            activeProfileId = standaloneProfile.id,
            nowEpochMs = 20_000L,
        )
        assertEquals(WidgetReachability.LOCKED, redacted.reachability)
        assertEquals("PocketAgent", redacted.serverName)
        assertNull(redacted.profileId)
        assertEquals(0, redacted.pendingApprovals)
        assertEquals(0, redacted.activeAgents)
        assertEquals(0, redacted.activeCodingAgents)
        assertEquals(0, redacted.activePocketAgents)
        assertEquals(0, redacted.unreadCount)
        assertEquals(0, redacted.queuedCount)
        assertEquals(0, redacted.onlineHosts)
        assertEquals(0, redacted.totalHosts)
        assertFalse(redacted.showsCounts)
        assertFalse(redacted.hasAttention)

        // Signed out -> zero counts
        val signedOut = WidgetSummaryRedactor.effectiveSnapshot(
            rawSnapshot = populated,
            isAppLockEnabled = false,
            isAppLocked = false,
            hasConfiguredServer = true,
            activeProfileId = standaloneProfile.id,
            isSignedOut = true,
            nowEpochMs = 20_000L,
        )
        assertEquals(WidgetReachability.UNAUTHENTICATED, signedOut.reachability)
        assertEquals(0, signedOut.pendingApprovals)
        assertEquals(0, signedOut.activeAgents)

        // Server switch mismatch -> never shows stale counts from previous server
        val switched = WidgetSummaryRedactor.effectiveSnapshot(
            rawSnapshot = populated,
            isAppLockEnabled = false,
            isAppLocked = false,
            hasConfiguredServer = true,
            activeProfileId = hubProfile.id,
            nowEpochMs = 20_000L,
        )
        assertEquals(WidgetReachability.UNAUTHENTICATED, switched.reachability)
        assertEquals(0, switched.pendingApprovals)

        // Unlocked + matching profile -> full counts shown
        val unlocked = WidgetSummaryRedactor.effectiveSnapshot(
            rawSnapshot = populated,
            isAppLockEnabled = true,
            isAppLocked = false,
            hasConfiguredServer = true,
            activeProfileId = standaloneProfile.id,
            nowEpochMs = 20_000L,
        )
        assertEquals(populated, unlocked)
        assertTrue(unlocked.showsCounts)
        assertTrue(unlocked.hasAttention)
    }

    @Test
    fun widgetClientFetchesCountsOnlyAndRefusesNetworkWhenLocked() = runTest {
        var calls = 0
        val standaloneJson = """
            {
              "needYou": 2,
              "running": 3,
              "unread": 1,
              "idle": 4,
              "queued": 5,
              "byKind": {
                "coding": {"needYou": 1, "running": 2, "unread": 1, "idle": 4},
                "pocket": {"needYou": 1, "running": 1, "unread": 0}
              },
              "computedAt": 1700000000000
            }
        """.trimIndent()
        val hubJson = """
            {
              "totals": {
                "needYou": 1,
                "running": 2,
                "unread": 3,
                "idle": 0,
                "queued": 1,
                "byKind": {
                  "coding": {"needYou": 1, "running": 1, "unread": 2, "idle": 0},
                  "pocket": {"needYou": 0, "running": 1, "unread": 1}
                }
              },
              "hosts": [
                {"hostId":"h1","label":"Box 1","online":true,"status":"ok","fetchedAt":1700000000000},
                {"hostId":"h2","label":"Box 2","online":false,"status":"unreachable","fetchedAt":null}
              ],
              "computedAt": 1700000000000
            }
        """.trimIndent()

        val fakeTransport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                calls += 1
                return when {
                    request.url.endsWith("/api/agents/summary") -> HttpResponse(200, standaloneJson.toByteArray())
                    request.url.endsWith("/api/hub/agents/summary") -> HttpResponse(200, hubJson.toByteArray())
                    else -> HttpResponse(404, ByteArray(0))
                }
            }
        }

        val client = WidgetSummaryClient(
            transport = fakeTransport,
            cookieHeaderProvider = { "pocketagent_sid=valid-cookie" },
        )

        // Fail-closed when App Lock is locked: ZERO network calls
        val lockedSnap = client.fetchSummary(
            profile = standaloneProfile,
            isAppLockEnabled = true,
            isAppLocked = true,
            nowEpochMs = 5_000L,
        )
        assertEquals(0, calls)
        assertEquals(WidgetReachability.LOCKED, lockedSnap.reachability)
        assertEquals(0, lockedSnap.pendingApprovals)

        // Standalone counts fetch
        val standaloneSnap = client.fetchSummary(
            profile = standaloneProfile,
            isAppLockEnabled = true,
            isAppLocked = false,
            nowEpochMs = 6_000L,
        )
        assertEquals(1, calls)
        assertEquals(WidgetReachability.ONLINE, standaloneSnap.reachability)
        assertEquals(2, standaloneSnap.pendingApprovals)
        assertEquals(3, standaloneSnap.activeAgents)
        assertEquals(2, standaloneSnap.activeCodingAgents)
        assertEquals(1, standaloneSnap.activePocketAgents)
        assertEquals(1, standaloneSnap.unreadCount)
        assertEquals(5, standaloneSnap.queuedCount)

        // Hub fleet fetch with 1 of 2 hosts healthy -> DEGRADED
        val hubSnap = client.fetchSummary(
            profile = hubProfile,
            isAppLockEnabled = false,
            isAppLocked = false,
            nowEpochMs = 7_000L,
        )
        assertEquals(2, calls)
        assertEquals(WidgetReachability.DEGRADED, hubSnap.reachability)
        assertEquals(1, hubSnap.onlineHosts)
        assertEquals(2, hubSnap.totalHosts)
        assertEquals(1, hubSnap.pendingApprovals)
        assertEquals(2, hubSnap.activeAgents)

        // Atomic store save / load / clear
        val store = WidgetSummarySnapshotStore(File(tempFolder.newFolder("widget-snap"), "widget-summary.json"))
        store.save(hubSnap)
        assertEquals(hubSnap, store.load())
        store.clear()
        assertNull(store.load())

        // Cross-origin redirect blocked cleanly
        val redirectClient = WidgetSummaryClient(
            transport = object : HttpTransport {
                override suspend fun execute(request: HttpRequest): HttpResponse {
                    throw SameOriginRedirectException("https://evil.example.com/steal")
                }
            },
            cookieHeaderProvider = { "pocketagent_sid=valid" },
        )
        val blockedSnap = redirectClient.fetchSummary(standaloneProfile, nowEpochMs = 8_000L)
        assertEquals(WidgetReachability.OFFLINE, blockedSnap.reachability)
        assertEquals("Redirect blocked", blockedSnap.lastErrorMessage)
    }

    @Test
    fun bridgeCapabilitiesPhase2BEnablesLiveActivities() {
        val caps = BridgeCapabilities.forAndroidPhase2B(
            supportsMultiWindow = true,
            supportsNativeInk = false,
        )
        assertTrue(caps.localNotify)
        assertTrue(caps.audioSession)
        assertTrue(caps.multiWindow)
        assertTrue(caps.liveActivities)
        assertFalse(caps.pencilKit)

        assertEquals(AppLockAction.DENY, AppLockPolicy.evaluate(AppLockGatedEvent.SHARE_CAPTURE, isLocked = true))
        assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(AppLockGatedEvent.SHARE_CAPTURE, isLocked = false))
        assertTrue(AppLockPolicy.shouldRedactWidgetSummary(isAppLockEnabled = true, isAppLocked = true))
        assertFalse(AppLockPolicy.shouldRedactWidgetSummary(isAppLockEnabled = true, isAppLocked = false))
        assertTrue(AppLockPolicy.shouldSuspendLiveUpdates(isAppLockEnabled = true, isAppLocked = true))
    }
}
