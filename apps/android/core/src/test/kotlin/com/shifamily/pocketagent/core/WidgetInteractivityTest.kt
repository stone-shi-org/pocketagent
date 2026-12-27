package com.shifamily.pocketagent.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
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
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

class WidgetInteractivityTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private val standaloneProfile = ServerProfile.create(
        id = "srv-standalone",
        name = "HomeSrv",
        urlString = "https://pa.example.com",
        kind = ServerKind.STANDALONE,
    )

    private val hubProfile = ServerProfile.create(
        id = "srv-hub",
        name = "Fleet Hub",
        urlString = "https://hub.example.com",
        kind = ServerKind.HUB,
    )

    private val standaloneSummaryJson = """
        {
          "needYou": 2,
          "running": 3,
          "unread": 1,
          "idle": 4,
          "queued": 0,
          "byKind": {
            "coding": { "needYou": 1, "running": 2, "unread": 0, "idle": 4 },
            "pocket": { "needYou": 1, "running": 1, "unread": 1 }
          },
          "computedAt": 1750000000000
        }
    """.trimIndent()

    private val hubSummaryJson = """
        {
          "totals": {
            "needYou": 1,
            "running": 4,
            "unread": 2,
            "idle": 1,
            "queued": 0,
            "byKind": {
              "coding": { "needYou": 1, "running": 3, "unread": 1, "idle": 1 },
              "pocket": { "needYou": 0, "running": 1, "unread": 1 }
            }
          },
          "hosts": [
            { "hostId": "h1", "label": "Alpha", "online": true, "platform": "linux", "status": "ok", "fetchedAt": 1750000000000 },
            { "hostId": "h2", "label": "Beta", "online": true, "platform": "darwin", "status": "ok", "fetchedAt": 1750000000000 }
          ],
          "computedAt": 1750000000000
        }
    """.trimIndent()

    // ---- 1. Closed Pinned Shortcut Allowlist & Defaults ----

    @Test
    fun widgetConfigurationDefaultsAndStrictClosedShortcutAllowlist() {
        val defaultConfig = WidgetStatusConfiguration()
        assertEquals(WidgetPinnedShortcut.NONE, WidgetStatusConfiguration.DEFAULT_PINNED_SHORTCUT)
        assertEquals(WidgetPinnedShortcut.NONE, defaultConfig.pinnedShortcut)
        assertFalse(defaultConfig.pinnedShortcut.isActionable)
        assertNull(defaultConfig.pinnedShortcut.deepLinkUri)

        // Exact closed 4-case read/open allowlist: NEVER Allow, Deny, or mutating commands.
        assertEquals(
            setOf(
                WidgetPinnedShortcut.NONE,
                WidgetPinnedShortcut.OPEN_APPROVALS,
                WidgetPinnedShortcut.OPEN_DAILY_NOTE,
                WidgetPinnedShortcut.OPEN_INK_NOTEBOOK,
            ),
            WidgetPinnedShortcut.entries.toSet(),
        )

        assertEquals("pocketagent://agents", WidgetPinnedShortcut.OPEN_APPROVALS.deepLinkUri)
        assertEquals("pocketagent://daily-note", WidgetPinnedShortcut.OPEN_DAILY_NOTE.deepLinkUri)
        assertEquals("pocketagent://ink", WidgetPinnedShortcut.OPEN_INK_NOTEBOOK.deepLinkUri)

        // Unknown / mutating wire values fail safe to NONE.
        for (unsafe in listOf(null, "", "allow", "deny", "approve", "approve-all", "run-shell", "javascript:alert(1)")) {
            assertEquals(WidgetPinnedShortcut.NONE, WidgetPinnedShortcut.fromWire(unsafe))
        }
        assertEquals(WidgetPinnedShortcut.OPEN_APPROVALS, WidgetPinnedShortcut.fromWire("open-approvals"))
        assertEquals(WidgetPinnedShortcut.OPEN_DAILY_NOTE, WidgetPinnedShortcut.fromWire("OPEN-DAILY-NOTE"))
        assertEquals(WidgetPinnedShortcut.OPEN_INK_NOTEBOOK, WidgetPinnedShortcut.fromWire(" open-ink-notebook "))

        val safeActions = setOf(
            QuickAction.OPEN_AGENTS,
            QuickAction.OPEN_DAILY_NOTE,
            QuickAction.OPEN_INK_NOTEBOOK,
        )
        for (shortcut in WidgetPinnedShortcut.entries) {
            if (shortcut == WidgetPinnedShortcut.NONE) {
                assertNull(shortcut.deepLinkUri)
                continue
            }
            assertTrue(shortcut.isActionable)
            assertTrue(shortcut.displayTitle.isNotEmpty())
            assertTrue(shortcut.shortTitle.isNotEmpty())
            val uri = shortcut.deepLinkUri
            assertNotNull(uri)
            assertTrue(uri!!.startsWith("pocketagent://"))
            val parsed = PocketAgentDeepLink.parse(uri)
            assertTrue("Expected safe RunQuickAction for $shortcut, got $parsed", parsed is PocketAgentDeepLink.RunQuickAction)
            assertTrue((parsed as PocketAgentDeepLink.RunQuickAction).action in safeActions)
        }
    }

    // ---- 2. Deep-Link URI Generation, Host Sanitization & App Lock Deferral ----

    @Test
    fun widgetDeepLinksSanitizeHostIdsAndDeferWhileAppLockActive() {
        assertEquals("pocketagent://native-capture", WidgetDeepLinks.nativeCaptureUri())
        assertEquals("pocketagent://quick-capture", WidgetDeepLinks.quickCaptureFallbackUri())
        assertEquals("pocketagent://voice", WidgetDeepLinks.voiceUri())
        assertEquals("pocketagent://agents", WidgetDeepLinks.agentsUri())
        assertEquals("pocketagent://daily-note", WidgetDeepLinks.dailyNoteUri())
        assertEquals("pocketagent://ink", WidgetDeepLinks.inkNotebookUri())

        assertEquals("pocketagent://voice?host=dev02", WidgetDeepLinks.voiceUri(hostId = "dev02"))
        assertEquals("pocketagent://agents?host=dev02", WidgetDeepLinks.agentsUri(hostId = "dev02"))
        assertEquals("pocketagent://native-capture?host=dev02", WidgetDeepLinks.nativeCaptureUri(hostId = "dev02"))

        for (badHost in listOf("", "   ", ".", "..", "../evil", "a/b", "a\\b", "x?y=1", "x#frag", "x&z=1", "bad\nhost")) {
            assertEquals(
                "Unsafe host '$badHost' must be dropped",
                "pocketagent://voice",
                WidgetDeepLinks.voiceUri(hostId = badHost),
            )
        }

        // Route resolution across standalone & hub contexts.
        val standaloneCtx = DeepLinkContext(serverKind = ServerKind.STANDALONE, defaultVaultId = "v-main")
        val hubCtx = DeepLinkContext(serverKind = ServerKind.HUB, defaultVaultId = null)

        assertEquals(
            ResolvedRoute(hashRoute = "#/", action = DeepLinkAction.VOICE_ASSIST),
            DeepLinkRouter.resolveUri(WidgetDeepLinks.voiceUri(), standaloneCtx),
        )
        assertEquals(
            ResolvedRoute(hashRoute = "#/h/dev02", action = DeepLinkAction.VOICE_ASSIST),
            DeepLinkRouter.resolveUri(WidgetDeepLinks.voiceUri("dev02"), hubCtx),
        )
        assertEquals(
            ResolvedRoute(hashRoute = "#/notes/v-main?date=today", action = DeepLinkAction.OPEN_DAILY_NOTE),
            DeepLinkRouter.resolveUri(WidgetDeepLinks.dailyNoteUri(), standaloneCtx),
        )
        assertEquals(
            ResolvedRoute(hashRoute = "#/hub/agents"),
            DeepLinkRouter.resolveUri(WidgetDeepLinks.agentsUri(), hubCtx),
        )
        assertEquals(
            ResolvedRoute(hashRoute = "#/agents"),
            DeepLinkRouter.resolveUri(WidgetDeepLinks.agentsUri(), standaloneCtx),
        )
        assertEquals(
            ResolvedRoute(hashRoute = "#/breakout/ink/v-main", prefersAdjacentWindowOnLargeScreen = true),
            DeepLinkRouter.resolveUri(WidgetDeepLinks.inkNotebookUri(), standaloneCtx),
        )

        // All widget & tile deep links MUST defer while App Lock is active (never start mic or capture).
        val uris = listOf(
            WidgetDeepLinks.nativeCaptureUri(),
            WidgetDeepLinks.voiceUri(),
            WidgetDeepLinks.agentsUri(),
            WidgetDeepLinks.dailyNoteUri(),
            WidgetDeepLinks.inkNotebookUri(),
        )
        for (uri in uris) {
            val parsed = PocketAgentDeepLink.parse(uri)
            assertNotNull("Expected valid deep link for $uri", parsed)
            assertEquals(AppLockAction.DEFER_UNTIL_UNLOCKED, AppLockPolicy.evaluate(parsed!!, isLocked = true))
            assertFalse(AppLockPolicy.allows(parsed, isLocked = true))
            assertEquals(AppLockAction.ALLOW, AppLockPolicy.evaluate(parsed, isLocked = false))

            val buffer = DeferredUnlockBuffer()
            assertEquals(
                AppLockAction.DEFER_UNTIL_UNLOCKED,
                buffer.enqueue(DeferredUnlockEvent.DeepLink(parsed), isLocked = true),
            )
            assertNull("Must not execute $uri while locked", buffer.takeIfUnlocked(isLocked = true))
            assertEquals(DeferredUnlockEvent.DeepLink(parsed), buffer.takeIfUnlocked(isLocked = false))
        }
    }

    // ---- 3. 15 s Manual-Refresh Throttling & Backward Clock-Skew Safety ----

    @Test
    fun manualRefreshThrottlesWithin15sAndHandlesBackwardClockSkew() = runTest {
        val dir = tempFolder.newFolder("throttle-test")
        val requests = CopyOnWriteArrayList<HttpRequest>()
        val transport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                requests.add(request)
                return HttpResponse(200, standaloneSummaryJson.toByteArray())
            }
        }
        val coordinator = WidgetSummaryRefreshCoordinator(
            activeProfileProvider = { standaloneProfile },
            snapshotStore = WidgetSummarySnapshotStore(File(dir, "snapshot.json")),
            throttleStore = WidgetRefreshThrottleStore(File(dir, "throttle.json")),
            lockChecker = WidgetAppLockChecker { false },
            client = WidgetSummaryClient(transport) { "pocketagent_sid=ok" },
            minimumRefreshIntervalMs = WidgetRefreshPolicy.DEFAULT_MINIMUM_INTERVAL_MS,
        )

        val t0 = 1_750_000_000_000L

        // 1. Initial manual refresh hits GET /api/agents/summary
        val first = coordinator.refreshManual(nowEpochMs = t0)
        assertTrue("Expected Refreshed, got $first", first is WidgetRefreshOutcome.Refreshed)
        val snap1 = (first as WidgetRefreshOutcome.Refreshed).snapshot
        assertEquals(WidgetReachability.ONLINE, snap1.reachability)
        assertEquals(2, snap1.pendingApprovals)
        assertEquals(3, snap1.activeAgents)
        assertTrue(first.shouldUpdateWidgets)
        assertEquals(1, requests.size)
        assertEquals("https://pa.example.com/api/agents/summary", requests[0].url)
        assertEquals("pocketagent_sid=ok", requests[0].headers["Cookie"])

        // 2. Tap again 4 seconds later -> throttled, zero network call, counts preserved
        val second = coordinator.refreshManual(nowEpochMs = t0 + 4_000L)
        assertTrue("Expected Throttled, got $second", second is WidgetRefreshOutcome.Throttled)
        val throttled = second as WidgetRefreshOutcome.Throttled
        assertEquals(snap1, throttled.snapshot)
        assertEquals(11, throttled.retryAfterSeconds)
        assertFalse(throttled.shouldUpdateWidgets)
        assertEquals(1, requests.size)

        // 3. Tap after 15 s cooldown elapses -> hits network again
        val third = coordinator.refreshManual(nowEpochMs = t0 + 15_000L)
        assertTrue("Expected Refreshed after cooldown, got $third", third is WidgetRefreshOutcome.Refreshed)
        assertEquals(2, requests.size)

        // 4. Backward clock skew (now < lastAttempt) -> remainingCooldownMs == 0 -> never jams
        val skewed = coordinator.refreshManual(nowEpochMs = t0 - 30_000L)
        assertTrue("Expected Refreshed under backward clock skew, got $skewed", skewed is WidgetRefreshOutcome.Refreshed)
        assertEquals(3, requests.size)
    }

    // ---- 4. Fail-Closed App Lock State (Locked, Corrupt File, Throwing Checker, Mid-Flight Lock) ----

    @Test
    fun refreshFailsClosedWhenLockedOrCorruptAndAllowsImmediateRefreshOnUnlock() = runTest {
        val dir = tempFolder.newFolder("applock-fail-closed")
        val snapshotStore = WidgetSummarySnapshotStore(File(dir, "snapshot.json"))
        val throttleStore = WidgetRefreshThrottleStore(File(dir, "throttle.json"))
        val lockChecker = PersistedWidgetAppLockChecker(File(dir, "applock.json"))

        // Seed stale unlocked snapshot on disk to confirm locking wipes it.
        snapshotStore.save(
            WidgetSummarySnapshot(
                profileId = hubProfile.id,
                serverName = hubProfile.name,
                serverKind = ServerKind.HUB,
                reachability = WidgetReachability.ONLINE,
                pendingApprovals = 5,
                activeAgents = 3,
                fetchedAtEpochMs = 1_000L,
            ),
        )
        lockChecker.save(WidgetAppLockStateSnapshot(isEnabled = true, isLocked = true))

        val requests = CopyOnWriteArrayList<HttpRequest>()
        val transport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                requests.add(request)
                return HttpResponse(200, hubSummaryJson.toByteArray())
            }
        }
        val coordinator = WidgetSummaryRefreshCoordinator(
            activeProfileProvider = { hubProfile },
            snapshotStore = snapshotStore,
            throttleStore = throttleStore,
            lockChecker = lockChecker,
            client = WidgetSummaryClient(transport) { "pocketagent_hub_sid=ok" },
            minimumRefreshIntervalMs = 15_000L,
        )

        val t0 = 1_750_000_000_000L

        // 1. Locked manual refresh -> refused, zero counts, zero network calls, disk cleared
        val lockedManual = coordinator.refreshManual(nowEpochMs = t0)
        assertTrue(lockedManual is WidgetRefreshOutcome.Refused)
        assertEquals(WidgetRefreshFailureReason.LOCKED, (lockedManual as WidgetRefreshOutcome.Refused).reason)
        assertEquals(WidgetReachability.LOCKED, lockedManual.snapshot.reachability)
        assertEquals(0, lockedManual.snapshot.pendingApprovals)
        assertEquals(0, lockedManual.snapshot.activeAgents)
        assertEquals("PocketAgent", lockedManual.snapshot.serverName)
        assertNull("Locked refusal must clear persisted counts on disk", snapshotStore.load())
        assertEquals(0, requests.size)

        // 2. Scheduled refresh also refuses while locked
        val lockedSchedule = coordinator.refreshForSchedule(nowEpochMs = t0 + 1_000L)
        assertTrue(lockedSchedule is WidgetRefreshOutcome.Refused)
        assertEquals(WidgetReachability.LOCKED, lockedSchedule.snapshot.reachability)
        assertEquals(0, requests.size)

        // 3. Corrupt lock-state file fails CLOSED
        lockChecker.stateFile.writeText("{corrupt json", Charsets.UTF_8)
        assertTrue(lockChecker.isLockedForWidgetRefresh())
        val corruptOutcome = coordinator.refreshManual(nowEpochMs = t0 + 2_000L)
        assertTrue(corruptOutcome is WidgetRefreshOutcome.Refused)
        assertEquals(WidgetRefreshFailureReason.LOCKED, (corruptOutcome as WidgetRefreshOutcome.Refused).reason)
        assertEquals(0, requests.size)

        // 4. Throwing lock checker fails CLOSED
        val throwingCoord = WidgetSummaryRefreshCoordinator(
            activeProfileProvider = { hubProfile },
            snapshotStore = snapshotStore,
            throttleStore = throttleStore,
            lockChecker = WidgetAppLockChecker { throw IllegalStateException("Keystore error") },
            client = WidgetSummaryClient(transport) { "pocketagent_hub_sid=ok" },
        )
        val throwingOutcome = throwingCoord.refreshManual(nowEpochMs = t0 + 2_500L)
        assertTrue(throwingOutcome is WidgetRefreshOutcome.Refused)
        assertEquals(WidgetRefreshFailureReason.LOCKED, (throwingOutcome as WidgetRefreshOutcome.Refused).reason)
        assertEquals(0, requests.size)

        // 5. Unlocking immediately allows refresh (locked refusals did NOT consume 15s throttle)
        lockChecker.save(WidgetAppLockStateSnapshot(isEnabled = true, isLocked = false))
        val unlockedOutcome = coordinator.refreshManual(nowEpochMs = t0 + 3_000L)
        assertTrue("Expected Refreshed after unlock, got $unlockedOutcome", unlockedOutcome is WidgetRefreshOutcome.Refreshed)
        val live = (unlockedOutcome as WidgetRefreshOutcome.Refreshed).snapshot
        assertEquals(WidgetReachability.ONLINE, live.reachability)
        assertEquals(1, live.pendingApprovals)
        assertEquals(4, live.activeAgents)
        assertEquals(2, live.onlineHosts)
        assertEquals(2, live.totalHosts)
        assertEquals(1, requests.size)
        assertEquals("https://hub.example.com/api/hub/agents/summary", requests[0].url)
    }

    @Test
    fun midFlightLockOrServerSwitchNeverPersistsUnlockedOrCrossServerCounts() = runTest {
        val dir = tempFolder.newFolder("midflight-lock")
        val snapshotStore = WidgetSummarySnapshotStore(File(dir, "snapshot.json"))
        val throttleStore = WidgetRefreshThrottleStore(File(dir, "throttle.json"))
        val lockedFlag = AtomicBoolean(false)
        val activeProfileRef = AtomicReference<ServerProfile?>(standaloneProfile)

        // 1. Mid-flight App Lock engagement
        val entered1 = CompletableDeferred<Unit>()
        val release1 = CompletableDeferred<Unit>()
        val gatedTransport1 = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                entered1.complete(Unit)
                release1.await()
                return HttpResponse(200, standaloneSummaryJson.toByteArray())
            }
        }
        val coord1 = WidgetSummaryRefreshCoordinator(
            activeProfileProvider = { activeProfileRef.get() },
            snapshotStore = snapshotStore,
            throttleStore = throttleStore,
            lockChecker = WidgetAppLockChecker { lockedFlag.get() },
            client = WidgetSummaryClient(gatedTransport1) { "pocketagent_sid=ok" },
            minimumRefreshIntervalMs = 0L,
        )

        val job1 = async { coord1.refreshManual(nowEpochMs = 100_000L) }
        entered1.await()
        lockedFlag.set(true)
        release1.complete(Unit)
        val outcome1 = job1.await()

        assertTrue(outcome1 is WidgetRefreshOutcome.Refused)
        assertEquals(WidgetRefreshFailureReason.LOCKED, (outcome1 as WidgetRefreshOutcome.Refused).reason)
        assertEquals(0, outcome1.snapshot.pendingApprovals)
        assertNull("Mid-flight lock must leave zero counts on disk", snapshotStore.load())

        // 2. Mid-flight server switch
        lockedFlag.set(false)
        val entered2 = CompletableDeferred<Unit>()
        val release2 = CompletableDeferred<Unit>()
        val gatedTransport2 = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                entered2.complete(Unit)
                release2.await()
                return HttpResponse(200, standaloneSummaryJson.toByteArray())
            }
        }
        val coord2 = WidgetSummaryRefreshCoordinator(
            activeProfileProvider = { activeProfileRef.get() },
            snapshotStore = snapshotStore,
            throttleStore = throttleStore,
            lockChecker = WidgetAppLockChecker { lockedFlag.get() },
            client = WidgetSummaryClient(gatedTransport2) { "pocketagent_sid=ok" },
            minimumRefreshIntervalMs = 0L,
        )

        val job2 = async { coord2.refreshManual(nowEpochMs = 200_000L) }
        entered2.await()
        activeProfileRef.set(hubProfile)
        release2.complete(Unit)
        val outcome2 = job2.await()

        assertTrue(outcome2 is WidgetRefreshOutcome.Refused)
        assertNull("Mid-flight server switch must not persist previous server's counts", snapshotStore.load())
    }

    @Test
    fun cancelledRefreshPropagatesCancellationWithoutMarkingOfflineOrConsumingThrottle() = runTest {
        val dir = tempFolder.newFolder("cancel-refresh")
        val snapshotStore = WidgetSummarySnapshotStore(File(dir, "snapshot.json"))
        val throttleStore = WidgetRefreshThrottleStore(File(dir, "throttle.json"))

        val prior = WidgetSummarySnapshot(
            profileId = standaloneProfile.id,
            serverName = standaloneProfile.name,
            serverKind = ServerKind.STANDALONE,
            reachability = WidgetReachability.ONLINE,
            pendingApprovals = 1,
            activeAgents = 2,
            fetchedAtEpochMs = 10_000L,
        )
        snapshotStore.save(prior)

        val entered = CompletableDeferred<Unit>()
        val neverCompletes = CompletableDeferred<Unit>()
        val hangingTransport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                entered.complete(Unit)
                neverCompletes.await()
                error("unreachable")
            }
        }
        val coordinator = WidgetSummaryRefreshCoordinator(
            activeProfileProvider = { standaloneProfile },
            snapshotStore = snapshotStore,
            throttleStore = throttleStore,
            lockChecker = WidgetAppLockChecker { false },
            client = WidgetSummaryClient(hangingTransport) { "pocketagent_sid=ok" },
            minimumRefreshIntervalMs = 15_000L,
        )

        val job = async { coordinator.refreshManual(nowEpochMs = 50_000L) }
        entered.await()
        job.cancel()
        try {
            job.await()
        } catch (_: kotlinx.coroutines.CancellationException) {
            // Expected propagation
        }

        // Prior ONLINE snapshot must remain intact (never overwritten with OFFLINE), and throttle must be untouched.
        assertEquals(prior, snapshotStore.load())
        assertNull(throttleStore.load().lastNetworkAttemptEpochMs)
    }

    // ---- 5. Signed Out, Cross-Origin Redirect, HTTP 502, Malformed JSON & HTTP 401 ----

    @Test
    fun refreshHandlesSignedOutCrossOriginRedirectServerErrorBadJsonAndExpiredSession() = runTest {
        val dir = tempFolder.newFolder("error-paths")
        val snapshotStore = WidgetSummarySnapshotStore(File(dir, "snapshot.json"))
        val throttleStore = WidgetRefreshThrottleStore(File(dir, "throttle.json"))
        val t0 = 1_750_000_000_000L

        // 1. Signed out (no cookie) -> refused with zero network call
        var noCookieCalls = 0
        val noCookieCoord = WidgetSummaryRefreshCoordinator(
            activeProfileProvider = { standaloneProfile },
            snapshotStore = snapshotStore,
            throttleStore = throttleStore,
            lockChecker = WidgetAppLockChecker { false },
            client = WidgetSummaryClient(
                transport = object : HttpTransport {
                    override suspend fun execute(request: HttpRequest): HttpResponse {
                        noCookieCalls += 1
                        return HttpResponse(200, standaloneSummaryJson.toByteArray())
                    }
                },
                cookieHeaderProvider = { null },
            ),
            minimumRefreshIntervalMs = 0L,
        )
        val signedOut = noCookieCoord.refreshManual(nowEpochMs = t0)
        assertTrue(signedOut is WidgetRefreshOutcome.Refused)
        assertEquals(WidgetRefreshFailureReason.UNAUTHENTICATED, (signedOut as WidgetRefreshOutcome.Refused).reason)
        assertEquals(0, noCookieCalls)

        // Seed valid prior snapshot to check offline error preservation
        val prior = WidgetSummarySnapshot(
            profileId = standaloneProfile.id,
            serverName = standaloneProfile.name,
            serverKind = ServerKind.STANDALONE,
            reachability = WidgetReachability.ONLINE,
            pendingApprovals = 3,
            activeAgents = 2,
            fetchedAtEpochMs = t0,
        )
        snapshotStore.save(prior)

        // 2. Cross-origin redirect refused
        val redirectCoord = WidgetSummaryRefreshCoordinator(
            activeProfileProvider = { standaloneProfile },
            snapshotStore = snapshotStore,
            throttleStore = throttleStore,
            lockChecker = WidgetAppLockChecker { false },
            client = WidgetSummaryClient(
                transport = object : HttpTransport {
                    override suspend fun execute(request: HttpRequest): HttpResponse {
                        throw SameOriginRedirectException("https://evil.example.com/steal")
                    }
                },
                cookieHeaderProvider = { "pocketagent_sid=secret" },
            ),
            minimumRefreshIntervalMs = 0L,
        )
        val redirectOutcome = redirectCoord.refreshManual(nowEpochMs = t0 + 20_000L)
        assertTrue(redirectOutcome is WidgetRefreshOutcome.Failed)
        assertEquals(
            WidgetRefreshFailureReason.CROSS_ORIGIN_REDIRECT_REFUSED,
            (redirectOutcome as WidgetRefreshOutcome.Failed).reason,
        )
        assertEquals(WidgetReachability.OFFLINE, redirectOutcome.snapshot.reachability)
        assertEquals("Redirect blocked", redirectOutcome.snapshot.lastErrorMessage)
        assertEquals(3, redirectOutcome.snapshot.pendingApprovals)

        // 3. HTTP 502 server error -> never leaks response body / stack trace
        val serverErrCoord = WidgetSummaryRefreshCoordinator(
            activeProfileProvider = { standaloneProfile },
            snapshotStore = snapshotStore,
            throttleStore = throttleStore,
            lockChecker = WidgetAppLockChecker { false },
            client = WidgetSummaryClient(
                transport = object : HttpTransport {
                    override suspend fun execute(request: HttpRequest): HttpResponse =
                        HttpResponse(502, "Bearer pah_supersecret_token_12345 stack trace".toByteArray())
                },
                cookieHeaderProvider = { "pocketagent_sid=secret" },
            ),
            minimumRefreshIntervalMs = 0L,
        )
        val serverErr = serverErrCoord.refreshManual(nowEpochMs = t0 + 40_000L)
        assertTrue(serverErr is WidgetRefreshOutcome.Failed)
        assertEquals(WidgetRefreshFailureReason.SERVER_ERROR, (serverErr as WidgetRefreshOutcome.Failed).reason)
        assertEquals("Server error (502)", serverErr.snapshot.lastErrorMessage)
        assertFalse(serverErr.snapshot.lastErrorMessage.orEmpty().contains("stack trace"))
        assertFalse(serverErr.snapshot.lastErrorMessage.orEmpty().contains("pah_"))

        // 4. Malformed JSON -> Invalid response
        val badJsonCoord = WidgetSummaryRefreshCoordinator(
            activeProfileProvider = { standaloneProfile },
            snapshotStore = snapshotStore,
            throttleStore = throttleStore,
            lockChecker = WidgetAppLockChecker { false },
            client = WidgetSummaryClient(
                transport = object : HttpTransport {
                    override suspend fun execute(request: HttpRequest): HttpResponse =
                        HttpResponse(200, "{not valid json".toByteArray())
                },
                cookieHeaderProvider = { "pocketagent_sid=secret" },
            ),
            minimumRefreshIntervalMs = 0L,
        )
        val badJson = badJsonCoord.refreshManual(nowEpochMs = t0 + 60_000L)
        assertTrue(badJson is WidgetRefreshOutcome.Failed)
        assertEquals(WidgetRefreshFailureReason.INVALID_RESPONSE, (badJson as WidgetRefreshOutcome.Failed).reason)
        assertEquals("Invalid response", badJson.snapshot.lastErrorMessage)

        // 5. HTTP 401 -> refused (.UNAUTHENTICATED), zeroes counts, clears persisted snapshot
        val expiredCoord = WidgetSummaryRefreshCoordinator(
            activeProfileProvider = { standaloneProfile },
            snapshotStore = snapshotStore,
            throttleStore = throttleStore,
            lockChecker = WidgetAppLockChecker { false },
            client = WidgetSummaryClient(
                transport = object : HttpTransport {
                    override suspend fun execute(request: HttpRequest): HttpResponse =
                        HttpResponse(401, ByteArray(0))
                },
                cookieHeaderProvider = { "pocketagent_sid=expired" },
            ),
            minimumRefreshIntervalMs = 0L,
        )
        val expired = expiredCoord.refreshManual(nowEpochMs = t0 + 80_000L)
        assertTrue(expired is WidgetRefreshOutcome.Refused)
        assertEquals(WidgetRefreshFailureReason.UNAUTHENTICATED, (expired as WidgetRefreshOutcome.Refused).reason)
        assertEquals(WidgetReachability.UNAUTHENTICATED, expired.snapshot.reachability)
        assertEquals(0, expired.snapshot.pendingApprovals)
        assertNull(snapshotStore.load())
    }

    // ---- 6. Zero-Secret Snapshot Sanitization ----

    @Test
    fun zeroSecretSnapshotSanitizationStripsSecretsControlCharsAndNegativeCounts() {
        val dir = tempFolder.newFolder("sanitize-test")
        val store = WidgetSummarySnapshotStore(File(dir, "snapshot.json"))

        // Secret-bearing serverName and lastErrorMessage are redacted on save & load.
        val tainted = WidgetSummarySnapshot(
            profileId = "srv-1",
            serverName = "Prod pah_1234567890abcdef\n\t\u0000",
            serverKind = ServerKind.STANDALONE,
            reachability = WidgetReachability.OFFLINE,
            pendingApprovals = -3,
            activeAgents = -1,
            unreadCount = -5,
            queuedCount = -2,
            fetchedAtEpochMs = 1_000L,
            lastErrorMessage = "Cookie: pocketagent_sid=abc123secret",
        )
        val sanitized = WidgetSummaryMapper.sanitizeSnapshot(tainted)
        assertEquals("PocketAgent", sanitized.serverName)
        assertEquals("Request failed", sanitized.lastErrorMessage)
        assertEquals(0, sanitized.pendingApprovals)
        assertEquals(0, sanitized.activeAgents)
        assertEquals(0, sanitized.unreadCount)
        assertEquals(0, sanitized.queuedCount)

        // Additional secret patterns (Bearer, PEM, OpenAI/GitHub/Slack tokens, password=)
        for (secretText in listOf(
            "Bearer eyJhbGciOiJIUzI1NiJ9",
            "-----BEGIN PRIVATE KEY-----",
            "sk-1234567890abcdefghij123456",
            "ghp_1234567890abcdefghij123456",
            "pocketagent_hub_sid=xyz",
            "password=hunter2",
        )) {
            assertEquals("PocketAgent", WidgetSummaryMapper.sanitizeLabel(secretText))
            assertEquals("Request failed", WidgetSummaryMapper.sanitizeErrorMessage(secretText))
        }

        // Unpaired surrogate + control chars stripped safely; valid emoji preserved.
        val messy = "Home\u0007\nBox \uD83D\uDE80\uD83D"
        assertEquals("Home Box \uD83D\uDE80", WidgetSummaryMapper.sanitizeLabel(messy))

        // Tampered LOCKED snapshot loaded from disk still yields strictly zero counts & neutral name.
        store.save(
            WidgetSummarySnapshot(
                profileId = "srv-1",
                serverName = "Secret Box",
                reachability = WidgetReachability.LOCKED,
                pendingApprovals = 9,
                activeAgents = 4,
            ),
        )
        val loaded = store.load()!!
        assertEquals(WidgetReachability.LOCKED, loaded.reachability)
        assertEquals("PocketAgent", loaded.serverName)
        assertNull(loaded.profileId)
        assertEquals(0, loaded.pendingApprovals)
        assertEquals(0, loaded.activeAgents)
    }

    // ---- 7. AgentsStatusTileService Neutral/Live Subtitle Presentation ----

    @Test
    fun agentsStatusTilePresentationIsNeutralWhenLockedOrSignedOutAndLiveWhenUnlocked() {
        val locked = AgentsStatusTilePresentation.from(WidgetSummaryMapper.locked())
        assertEquals("Locked", locked.subtitle)
        assertFalse(locked.isActive)

        val unauth = AgentsStatusTilePresentation.from(WidgetSummaryMapper.unauthenticated())
        assertEquals("Open", unauth.subtitle)
        assertFalse(unauth.isActive)

        val unconfigured = AgentsStatusTilePresentation.from(WidgetSummaryMapper.unconfigured())
        assertEquals("Open", unconfigured.subtitle)
        assertFalse(unconfigured.isActive)

        val both = AgentsStatusTilePresentation.from(
            WidgetSummarySnapshot(
                profileId = standaloneProfile.id,
                serverName = "Private Server Name",
                reachability = WidgetReachability.ONLINE,
                pendingApprovals = 2,
                activeAgents = 3,
            ),
        )
        assertEquals("2 waiting · 3 running", both.subtitle)
        assertTrue(both.isActive)
        assertFalse(both.subtitle.contains("Private Server Name"))

        val waitingOnly = AgentsStatusTilePresentation.from(
            WidgetSummarySnapshot(
                profileId = standaloneProfile.id,
                reachability = WidgetReachability.ONLINE,
                pendingApprovals = 1,
                activeAgents = 0,
            ),
        )
        assertEquals("1 waiting", waitingOnly.subtitle)
        assertTrue(waitingOnly.isActive)

        val runningOnly = AgentsStatusTilePresentation.from(
            WidgetSummarySnapshot(
                profileId = standaloneProfile.id,
                reachability = WidgetReachability.ONLINE,
                pendingApprovals = 0,
                activeAgents = 4,
            ),
        )
        assertEquals("4 running", runningOnly.subtitle)
        assertTrue(runningOnly.isActive)

        val idle = AgentsStatusTilePresentation.from(
            WidgetSummarySnapshot(
                profileId = standaloneProfile.id,
                reachability = WidgetReachability.ONLINE,
                pendingApprovals = 0,
                activeAgents = 0,
            ),
        )
        assertEquals("0 running", idle.subtitle)
        assertFalse(idle.isActive)

        val offlineZero = AgentsStatusTilePresentation.from(
            WidgetSummarySnapshot(
                profileId = standaloneProfile.id,
                reachability = WidgetReachability.OFFLINE,
                pendingApprovals = 0,
                activeAgents = 0,
            ),
        )
        assertEquals("Offline", offlineZero.subtitle)
        assertFalse(offlineZero.isActive)
    }
}
