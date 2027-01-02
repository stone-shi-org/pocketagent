package com.shifamily.pocketagent.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class NativeFastPathTest {

    private val standaloneProfile = ServerProfile(
        id = "srv-1",
        name = "Dev Box",
        urlString = "https://dev.example.com",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    private val hubProfile = ServerProfile(
        id = "hub-1",
        name = "Home Hub",
        urlString = "https://hub.example.com",
        kind = ServerKind.HUB,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    // ---- 1. AppLockPolicy Fast-Path Predicates ----

    @Test
    fun appLockPolicyFastPathGatesRefuseWhileLocked() {
        assertTrue(AppLockPolicy.allowsFastPathPresentation(isLocked = false))
        assertTrue(AppLockPolicy.allowsFastPathNetworkActivity(isLocked = false))
        assertTrue(AppLockPolicy.allowsFastPathApprovalDecision(isLocked = false))

        assertFalse(AppLockPolicy.allowsFastPathPresentation(isLocked = true))
        assertFalse(AppLockPolicy.allowsFastPathNetworkActivity(isLocked = true))
        assertFalse(AppLockPolicy.allowsFastPathApprovalDecision(isLocked = true))
    }

    // ---- 2. FastPathRouter ----

    @Test
    fun fastPathRouterDefaultsOffAndPersistsOnlyBoolean() {
        val prefs = InMemoryFastPathPreferenceStore()
        val router = FastPathRouter(preferenceStore = prefs)

        assertFalse(router.currentState.isFastPathEnabled)
        assertFalse(router.currentState.shouldShowNativeSurface)
        assertTrue(router.currentState.shouldMountWebView)
        assertFalse(router.currentState.canReturnToNativeHome)

        router.setFastPathEnabled(true)
        assertTrue(prefs.loadEnabled())
        assertTrue(router.currentState.isFastPathEnabled)
        assertTrue(router.currentState.shouldShowNativeSurface)
        // Zero-WebView cold start before frame 1 prewarm begins
        assertFalse(router.currentState.shouldMountWebView)
        assertFalse(router.currentState.isPrewarmingOffscreen)

        // After frame 1, silent off-screen WebView prewarming mounts WebView behind native UI
        router.beginDeferredWebViewPrewarm(hasActiveProfile = true)
        assertEquals(FastPathWebWarmupState.WARMING, router.currentState.warmupState)
        assertTrue(router.currentState.shouldMountWebView)
        assertTrue(router.currentState.isPrewarmingOffscreen)

        router.markWebViewReady()
        assertEquals(FastPathWebWarmupState.READY, router.currentState.warmupState)
        assertTrue(router.currentState.isPrewarmingOffscreen)

        // Fresh router restores the persisted opt-in toggle
        val coldStartRouter = FastPathRouter(preferenceStore = prefs)
        assertTrue(coldStartRouter.currentState.isFastPathEnabled)
        assertTrue(coldStartRouter.currentState.shouldShowNativeSurface)
        assertFalse(coldStartRouter.currentState.shouldMountWebView)
    }

    @Test
    fun fastPathRouterDefaultsOnForAndroidTabletsOnlyAndPreservesExplicitChoices() {
        // 1. Form-factor classifier separates tablets from phones, unfolded foldables, and TV/Watch/Auto/PC
        assertEquals(DeviceFormFactor.TABLET, DeviceFormFactorClassifier.classify(smallestScreenWidthDp = 800))
        assertEquals(DeviceFormFactor.TABLET, DeviceFormFactorClassifier.classify(smallestScreenWidthDp = 600))
        assertEquals(DeviceFormFactor.PHONE, DeviceFormFactorClassifier.classify(smallestScreenWidthDp = 412))
        assertEquals(
            DeviceFormFactor.FOLDABLE,
            DeviceFormFactorClassifier.classify(smallestScreenWidthDp = 841, hasHingeAngleSensor = true),
        )
        assertEquals(
            DeviceFormFactor.FOLDABLE,
            DeviceFormFactorClassifier.classify(smallestScreenWidthDp = 841, hasObservedFoldingFeature = true),
        )
        assertEquals(
            DeviceFormFactor.OTHER,
            DeviceFormFactorClassifier.classify(smallestScreenWidthDp = 960, isTelevision = true),
        )
        assertEquals(
            DeviceFormFactor.OTHER,
            DeviceFormFactorClassifier.classify(smallestScreenWidthDp = 960, isAutomotive = true),
        )
        assertEquals(
            DeviceFormFactor.OTHER,
            DeviceFormFactorClassifier.classify(smallestScreenWidthDp = 960, isDesktopOrPc = true),
        )
        assertEquals(
            DeviceFormFactor.OTHER,
            DeviceFormFactorClassifier.classify(smallestScreenWidthDp = 200, isWatch = true),
        )

        // 2. Unset tablet -> ON (Native Fast-Path + Native PTY Terminal default ON)
        assertTrue(FastPathRouter.defaultFastPathEnabled(DeviceFormFactor.TABLET))
        val unsetTabletPrefs = InMemoryFastPathPreferenceStore()
        assertNull(unsetTabletPrefs.loadEnabledOrNull())
        val tabletRouter = FastPathRouter(
            preferenceStore = unsetTabletPrefs,
            defaultEnabled = FastPathRouter.defaultFastPathEnabled(DeviceFormFactor.TABLET),
        )
        assertTrue(tabletRouter.currentState.isFastPathEnabled)
        assertTrue(tabletRouter.currentState.shouldShowNativeSurface)
        assertTrue(tabletRouter.currentState.shouldUseNativeTerminal)
        assertFalse(tabletRouter.currentState.shouldMountWebView)

        // 3. Explicit OFF on tablet -> stays OFF across cold restarts (and terminal follows Fast-Path OFF)
        tabletRouter.setFastPathEnabled(false)
        assertEquals(false, unsetTabletPrefs.loadEnabledOrNull())
        assertFalse(tabletRouter.currentState.isFastPathEnabled)
        assertFalse(tabletRouter.currentState.shouldUseNativeTerminal)
        val restartedTabletRouter = FastPathRouter(
            preferenceStore = unsetTabletPrefs,
            defaultEnabled = FastPathRouter.defaultFastPathEnabled(DeviceFormFactor.TABLET),
        )
        assertFalse(restartedTabletRouter.currentState.isFastPathEnabled)
        assertFalse(restartedTabletRouter.currentState.shouldShowNativeSurface)
        assertFalse(restartedTabletRouter.currentState.shouldUseNativeTerminal)
        assertTrue(restartedTabletRouter.currentState.shouldMountWebView)

        // 4. Unset phone, foldable, and non-tablet devices -> default OFF
        for (nonTablet in listOf(DeviceFormFactor.PHONE, DeviceFormFactor.FOLDABLE, DeviceFormFactor.OTHER)) {
            assertFalse("Expected default OFF for $nonTablet", FastPathRouter.defaultFastPathEnabled(nonTablet))
            val router = FastPathRouter(
                preferenceStore = InMemoryFastPathPreferenceStore(),
                defaultEnabled = FastPathRouter.defaultFastPathEnabled(nonTablet),
            )
            assertFalse(router.currentState.isFastPathEnabled)
            assertFalse(router.currentState.shouldShowNativeSurface)
            assertFalse(router.currentState.shouldUseNativeTerminal)
            assertTrue(router.currentState.shouldMountWebView)
        }

        // 5. Explicit ON on phone (and foldable) -> ON (with Native PTY Terminal following cleanly)
        val phonePrefs = InMemoryFastPathPreferenceStore()
        val phoneRouter = FastPathRouter(
            preferenceStore = phonePrefs,
            defaultEnabled = FastPathRouter.defaultFastPathEnabled(DeviceFormFactor.PHONE),
        )
        assertFalse(phoneRouter.currentState.isFastPathEnabled)
        phoneRouter.setFastPathEnabled(true)
        assertEquals(true, phonePrefs.loadEnabledOrNull())
        val restartedPhoneRouter = FastPathRouter(
            preferenceStore = phonePrefs,
            defaultEnabled = FastPathRouter.defaultFastPathEnabled(DeviceFormFactor.PHONE),
        )
        assertTrue(restartedPhoneRouter.currentState.isFastPathEnabled)
        assertTrue(restartedPhoneRouter.currentState.shouldShowNativeSurface)
        assertTrue(restartedPhoneRouter.currentState.shouldUseNativeTerminal)
    }

    @Test
    fun fastPathRouterHandoffAndReturnPillAndUnauthorizedFlow() {
        val prefs = InMemoryFastPathPreferenceStore(initialEnabled = true)
        val router = FastPathRouter(preferenceStore = prefs)

        // Handoff to terminal shows compact Native Home return pill
        router.handoffToWebView(WebViewHandoffReason.TERMINAL)
        assertFalse(router.currentState.shouldShowNativeSurface)
        assertTrue(router.currentState.canReturnToNativeHome)
        assertEquals(FastPathSurface.WebView(WebViewHandoffReason.TERMINAL), router.currentState.activeSurface)

        router.returnToNativeHome()
        assertTrue(router.currentState.shouldShowNativeSurface)
        assertFalse(router.currentState.canReturnToNativeHome)

        // HTTP 401 hands off cleanly to WebView login (no Native Home pill while unauthenticated)
        val chat = FastPathTargetSelection.PlannerChat("chat-1", null, "Daily Plan", "Planner")
        router.selectNativeTarget(chat)
        assertEquals(chat, router.currentState.selectedTarget)

        router.handleUnauthorizedHandoff()
        assertNull(router.currentState.selectedTarget)
        assertEquals(FastPathSurface.WebView(WebViewHandoffReason.AUTH_REQUIRED), router.currentState.activeSurface)
        assertFalse(router.currentState.canReturnToNativeHome)

        // Signing in automatically returns to Native Home
        router.handleAuthenticatedChanged(true)
        assertTrue(router.currentState.shouldShowNativeSurface)
    }

    @Test
    fun fastPathRouterClearsSelectionOnAppLockServerSwitchAndDelete() {
        val router = FastPathRouter(preferenceStore = InMemoryFastPathPreferenceStore(initialEnabled = true))
        val session = FastPathTargetSelection.CodingSession(
            sessionId = "sess-42",
            hostId = "host-a",
            title = "Refactor parser",
            agentDisplayName = "Claude Code",
            cwd = "/repo",
            isLive = true,
        )
        router.selectNativeTarget(session)
        assertEquals("#/h/host-a/s/sess-42", session.fullWebHashRoute)
        assertEquals("sess-42", session.diffViewerRequest?.sessionId)
        assertEquals(DiffViewerTargetKind.SESSION, session.diffViewerRequest?.kind)

        // App Lock immediately hides native surface and wipes selection
        router.setLocked(true)
        assertFalse(router.currentState.shouldShowNativeSurface)
        assertNull(router.currentState.selectedTarget)
        router.selectNativeTarget(session)
        assertNull(router.currentState.selectedTarget)

        router.setLocked(false)
        assertTrue(router.currentState.shouldShowNativeSurface)

        router.selectNativeTarget(session)
        router.beginDeferredWebViewPrewarm(hasActiveProfile = true)
        router.handleServerSwitched()
        assertNull(router.currentState.selectedTarget)
        assertEquals(FastPathWebWarmupState.IDLE, router.currentState.warmupState)

        router.selectNativeTarget(session)
        router.handleServerDeleted(remainingEmpty = true)
        assertNull(router.currentState.selectedTarget)
        assertEquals(FastPathSurface.WebView(WebViewHandoffReason.FAST_PATH_DISABLED), router.currentState.activeSurface)
    }

    // ---- 3. NativeFleetClient ----

    @Test
    fun fleetClientLoadsStandaloneAndEnrichesApprovalsFailClosed() = runTest {
        val recordedUrls = mutableListOf<String>()
        val transport = FakeHeadlessTransport { req, _ ->
            recordedUrls.add("${req.method} ${req.url}")
            when {
                req.url.endsWith("/api/projects") -> HttpResponse(
                    200,
                    """{"projects":[{"cwd":"/work/app","name":"app","isGitRepo":true,"gitBranch":"main","chats":[{"id":"c1","sessionId":"s1","title":"Fix tests","agentDisplayName":"Claude","transport":"structured","live":true,"pinned":true}]}],"shells":[{"id":"sh1","sessionId":"sh1","title":"zsh","live":true,"cwd":"/work/app"}]}""".toByteArray(),
                )
                req.url.endsWith("/api/sessions") -> HttpResponse(
                    200,
                    """{"sessions":[{"id":"s1","title":"Fix tests","agent":"claude","agentDisplayName":"Claude Code","cwd":"/work/app","workspaceLabel":"app","status":"running","transport":"structured","busy":false,"pendingApprovalsCount":1,"pendingApprovalId":"perm-1"},{"id":"s2","title":"Huge cmd","agent":"claude","agentDisplayName":"Claude Code","cwd":"/work/app","workspaceLabel":"app","status":"running","transport":"structured","busy":false,"pendingApprovalsCount":1,"pendingApprovalId":"perm-2"}]}""".toByteArray(),
                )
                req.url.endsWith("/api/sessions/s1/permissions") -> HttpResponse(
                    200,
                    """{"permissions":[{"kind":"permission_request","id":"perm-1","toolName":"Bash","title":"Run unit tests","input":{"command":"npm test"}}]}""".toByteArray(),
                )
                req.url.endsWith("/api/sessions/s2/permissions") -> HttpResponse(
                    200,
                    """{"permissions":[{"kind":"permission_request","id":"perm-2","toolName":"Bash","title":"Run script","inputTruncated":true,"input":{"command":"echo hi"}}]}""".toByteArray(),
                )
                req.url.endsWith("/api/planner/chats") -> HttpResponse(
                    200,
                    """{"chats":[{"id":"p1","workspaceName":"Ops","title":"Deploy check","awaitingApproval":true,"pendingApprovalId":"ap-1","pinned":true}]}""".toByteArray(),
                )
                req.url.endsWith("/api/planner/chats/p1/history") -> HttpResponse(
                    200,
                    """{"events":[{"kind":"permission_request","id":"ap-1","toolName":"run_cmd","title":"Check status","input":{"command":"uptime"}}]}""".toByteArray(),
                )
                req.url.endsWith("/api/notes/vaults") -> HttpResponse(
                    200,
                    """{"vaults":[{"id":"v1","name":"Personal"}]}""".toByteArray(),
                )
                else -> HttpResponse(404, ByteArray(0))
            }
        }

        val client = NativeFleetClient(
            transport = transport,
            cookieHeaderProvider = { "pa_session=tok" },
        )

        val snap = client.fetchHomeSnapshot(standaloneProfile)
        assertEquals(2, snap.sessions.size)
        assertTrue(snap.sessions.first { it.sessionId == "s1" }.pinned)
        assertEquals(1, snap.shells.size)
        assertEquals(1, snap.plannerChats.size)
        assertEquals(1, snap.vaults.size)
        assertEquals(1, snap.projects.size)
        assertEquals(3, snap.pendingApprovals.size)

        // s1 enriched with short command -> allowsInlineApproval = true
        val appr1 = snap.pendingApprovals.first { it.approvalId == "perm-1" }
        assertTrue(appr1.isPreviewLoaded)
        assertFalse(appr1.isInputTruncated)
        assertTrue(appr1.allowsInlineApproval)
        assertEquals("npm test", appr1.inputPreview)

        // s2 marked truncated -> fail-closed disables inline Allow
        val appr2 = snap.pendingApprovals.first { it.approvalId == "perm-2" }
        assertTrue(appr2.isPreviewLoaded)
        assertTrue(appr2.isInputTruncated)
        assertFalse(appr2.allowsInlineApproval)

        // p1 enriched from planner history -> allowsInlineApproval = true
        val appr3 = snap.pendingApprovals.first { it.approvalId == "ap-1" }
        assertTrue(appr3.isPreviewLoaded)
        assertTrue(appr3.allowsInlineApproval)
        assertEquals("uptime", appr3.inputPreview)
    }

    @Test
    fun fleetClientLoadsHubHostsAndPrefixesHostRoutes() = runTest {
        val requestedPaths = mutableListOf<String>()
        val transport = FakeHeadlessTransport { req, _ ->
            requestedPaths.add(req.url)
            when {
                req.url.endsWith("/api/hub/hosts") -> HttpResponse(
                    200,
                    """{"hosts":[{"id":"mac-1","label":"Mac Studio","enabled":true,"isDefault":true,"status":{"online":true,"version":"1.9.0"}}]}""".toByteArray(),
                )
                req.url.endsWith("/api/hub/agents/summary") -> HttpResponse(
                    200,
                    """{"hosts":[{"hostId":"mac-1","label":"Mac Studio","online":true,"summary":{"running":2,"needYou":0}}]}""".toByteArray(),
                )
                req.url.contains("/h/mac-1/api/projects") -> HttpResponse(200, """{"projects":[]}""".toByteArray())
                req.url.contains("/h/mac-1/api/sessions") -> HttpResponse(200, """{"sessions":[]}""".toByteArray())
                req.url.contains("/h/mac-1/api/planner/chats") -> HttpResponse(200, """{"chats":[]}""".toByteArray())
                req.url.contains("/h/mac-1/api/notes/vaults") -> HttpResponse(200, """{"vaults":[]}""".toByteArray())
                else -> HttpResponse(404, ByteArray(0))
            }
        }

        val client = NativeFleetClient(transport = transport, cookieHeaderProvider = { "pa_session=hub" })
        val snap = client.fetchHomeSnapshot(hubProfile)
        assertEquals(1, snap.hosts.size)
        assertEquals("mac-1", snap.selectedHostId)
        assertEquals(2, snap.hosts.first().safeRunningCount)
        assertTrue(requestedPaths.any { it.endsWith("/h/mac-1/api/sessions") })
        assertTrue(requestedPaths.any { it.endsWith("/h/mac-1/api/planner/chats") })
    }

    @Test
    fun fleetClientThrowsUnauthorizedOn401AndRefusesCrossOriginRedirect() = runTest {
        val unauthClient = NativeFleetClient(
            transport = FakeHeadlessTransport { _, _ -> HttpResponse(401, ByteArray(0)) },
            cookieHeaderProvider = { "pa_session=expired" },
        )
        var threwUnauth = false
        try {
            unauthClient.fetchHomeSnapshot(standaloneProfile)
        } catch (err: NativeFleetError) {
            threwUnauth = (err == NativeFleetError.Unauthorized)
        }
        assertTrue(threwUnauth)

        val redirectClient = NativeFleetClient(
            transport = FakeHeadlessTransport { _, _ -> throw HeadlessClientError.CrossOriginRedirectRefused },
            cookieHeaderProvider = { "pa_session=ok" },
        )
        var threwRedirect = false
        try {
            redirectClient.fetchHomeSnapshot(standaloneProfile)
        } catch (err: NativeFleetError) {
            threwRedirect = (err == NativeFleetError.CrossOriginRedirectRefused)
        }
        assertTrue(threwRedirect)
    }

    @Test
    fun fleetClientSelfHealsUnknownToHubOn200AndLoadsHosts() = runTest {
        val store = ServerStore(persistence = InMemoryServerStorePersistence())
        val unknownHub = store.add(
            name = "Home Hub",
            urlString = "https://hub.example.com",
            kind = ServerKind.UNKNOWN,
        )
        val requestedUrls = mutableListOf<String>()
        val detectedEvents = mutableListOf<Pair<String, ServerKind>>()

        val transport = FakeHeadlessTransport { req, _ ->
            requestedUrls.add(req.url)
            when {
                req.url.endsWith("/api/hub/hosts") -> HttpResponse(
                    200,
                    """{"hosts":[{"id":"agent-01","label":"Agent 01","enabled":true,"isDefault":true,"status":{"online":true,"version":"1.9.0"}},{"id":"mbp","label":"MacBook Pro","enabled":true,"isDefault":false,"status":{"online":true,"version":"1.9.0"}}]}""".toByteArray(),
                )
                req.url.endsWith("/api/hub/agents/summary") -> HttpResponse(
                    200,
                    """{"hosts":[{"hostId":"agent-01","label":"Agent 01","online":true,"summary":{"running":2,"needYou":0}},{"hostId":"mbp","label":"MacBook Pro","online":true,"summary":{"running":1,"needYou":1}}]}""".toByteArray(),
                )
                req.url.contains("/h/agent-01/api/projects") -> HttpResponse(200, """{"projects":[]}""".toByteArray())
                req.url.contains("/h/agent-01/api/sessions") -> HttpResponse(200, """{"sessions":[]}""".toByteArray())
                req.url.contains("/h/agent-01/api/planner/chats") -> HttpResponse(200, """{"chats":[]}""".toByteArray())
                req.url.contains("/h/agent-01/api/notes/vaults") -> HttpResponse(200, """{"vaults":[{"id":"v1","name":"Notes"}]}""".toByteArray())
                req.url.contains("/h/mbp/api/sessions") -> HttpResponse(
                    200,
                    """{"sessions":[{"id":"mbp-s1","title":"Build IPA","agent":"claude","agentDisplayName":"Claude","status":"running","pendingApprovalsCount":1,"pendingApprovalId":"perm-mbp"}]}""".toByteArray(),
                )
                req.url.contains("/h/mbp/api/planner/chats") -> HttpResponse(200, """{"chats":[]}""".toByteArray())
                req.url.contains("/h/mbp/api/sessions/mbp-s1/permissions") -> HttpResponse(
                    200,
                    """{"permissions":[{"kind":"permission_request","id":"perm-mbp","toolName":"Bash","input":{"command":"xcodebuild"}}]}""".toByteArray(),
                )
                else -> HttpResponse(404, ByteArray(0))
            }
        }

        val client = NativeFleetClient(
            transport = transport,
            cookieHeaderProvider = { "pa_session=hub" },
            onDetectedServerKind = { profileId, kind ->
                detectedEvents.add(profileId to kind)
                store.updateProbeMetadata(id = profileId, kind = kind)
            },
        )

        val snap = client.fetchHomeSnapshot(unknownHub)
        assertEquals(listOf(unknownHub.id to ServerKind.HUB), detectedEvents)
        assertEquals(ServerKind.HUB, store.profile(unknownHub.id)?.kind)
        assertEquals(2, snap.hosts.size)
        assertEquals("agent-01", snap.selectedHostId)
        assertEquals(1, snap.vaults.size)
        // Sibling host approval scan also ran during the upgraded UNKNOWN -> HUB fetch.
        assertEquals(1, snap.pendingApprovals.size)
        assertEquals("mbp", snap.pendingApprovals.first().hostId)
        // Only a single /api/hub/hosts request was issued (no redundant double-fetch).
        assertEquals(1, requestedUrls.count { it.endsWith("/api/hub/hosts") })
        assertTrue(requestedUrls.any { it.endsWith("/h/agent-01/api/sessions") })
    }

    @Test
    fun fleetClientSelfHealsUnknownToStandaloneOn404() = runTest {
        val store = ServerStore(persistence = InMemoryServerStorePersistence())
        val unknownStandalone = store.add(
            name = "Dev Box",
            urlString = "https://dev.example.com",
            kind = ServerKind.UNKNOWN,
        )
        val detectedEvents = mutableListOf<Pair<String, ServerKind>>()

        val transport = FakeHeadlessTransport { req, _ ->
            when {
                req.url.endsWith("/api/hub/hosts") -> HttpResponse(404, """{"error":{"code":"not_found"}}""".toByteArray())
                req.url.endsWith("/api/projects") -> HttpResponse(200, """{"projects":[]}""".toByteArray())
                req.url.endsWith("/api/sessions") -> HttpResponse(
                    200,
                    """{"sessions":[{"id":"s1","title":"Local session","agent":"claude","agentDisplayName":"Claude","status":"running","transport":"structured"}]}""".toByteArray(),
                )
                req.url.endsWith("/api/planner/chats") -> HttpResponse(200, """{"chats":[]}""".toByteArray())
                req.url.endsWith("/api/notes/vaults") -> HttpResponse(200, """{"vaults":[]}""".toByteArray())
                else -> HttpResponse(404, ByteArray(0))
            }
        }

        val client = NativeFleetClient(
            transport = transport,
            cookieHeaderProvider = { "pa_session=tok" },
            onDetectedServerKind = { profileId, kind ->
                detectedEvents.add(profileId to kind)
                store.updateProbeMetadata(id = profileId, kind = kind)
            },
        )

        val snap = client.fetchHomeSnapshot(unknownStandalone)
        assertEquals(listOf(unknownStandalone.id to ServerKind.STANDALONE), detectedEvents)
        assertEquals(ServerKind.STANDALONE, store.profile(unknownStandalone.id)?.kind)
        assertTrue(snap.hosts.isEmpty())
        assertNull(snap.selectedHostId)
        assertEquals(1, snap.sessions.size)
        assertEquals("s1", snap.sessions.first().sessionId)
    }

    @Test
    fun fleetClientRefusesCrossOriginRedirectOnUnknownProbeWithoutPersistingKind() = runTest {
        val store = ServerStore(persistence = InMemoryServerStorePersistence())
        val unknownProfile = store.add(
            name = "Unknown",
            urlString = "https://hub.example.com",
            kind = ServerKind.UNKNOWN,
        )
        var detectedCount = 0

        val redirectClient = NativeFleetClient(
            transport = FakeHeadlessTransport { _, _ ->
                throw SameOriginRedirectException(
                    targetUrl = "https://evil.example.com/api/hub/hosts",
                )
            },
            cookieHeaderProvider = { "pa_session=ok" },
            onDetectedServerKind = { _, _ -> detectedCount += 1 },
        )

        var threwRedirect = false
        try {
            redirectClient.fetchHomeSnapshot(unknownProfile)
        } catch (err: NativeFleetError) {
            threwRedirect = (err == NativeFleetError.CrossOriginRedirectRefused)
        }
        assertTrue(threwRedirect)
        assertEquals(0, detectedCount)
        assertEquals(ServerKind.UNKNOWN, store.profile(unknownProfile.id)?.kind)

        // 401 and malformed 200 (missing "hosts" array) also must never persist a ServerKind.
        val unauthClient = NativeFleetClient(
            transport = FakeHeadlessTransport { _, _ -> HttpResponse(401, ByteArray(0)) },
            cookieHeaderProvider = { "pa_session=expired" },
            onDetectedServerKind = { _, _ -> detectedCount += 1 },
        )
        var threwUnauth = false
        try {
            unauthClient.fetchHomeSnapshot(unknownProfile)
        } catch (err: NativeFleetError) {
            threwUnauth = (err == NativeFleetError.Unauthorized)
        }
        assertTrue(threwUnauth)
        assertEquals(0, detectedCount)

        val malformed200Client = NativeFleetClient(
            transport = FakeHeadlessTransport { req, _ ->
                when {
                    req.url.endsWith("/api/hub/hosts") -> HttpResponse(200, """{"ok":true}""".toByteArray())
                    req.url.endsWith("/api/projects") -> HttpResponse(200, """{"projects":[]}""".toByteArray())
                    req.url.endsWith("/api/sessions") -> HttpResponse(200, """{"sessions":[]}""".toByteArray())
                    req.url.endsWith("/api/planner/chats") -> HttpResponse(200, """{"chats":[]}""".toByteArray())
                    else -> HttpResponse(200, """{"vaults":[]}""".toByteArray())
                }
            },
            cookieHeaderProvider = { "pa_session=ok" },
            onDetectedServerKind = { _, _ -> detectedCount += 1 },
        )
        val fallbackSnap = malformed200Client.fetchHomeSnapshot(unknownProfile)
        assertTrue(fallbackSnap.hosts.isEmpty())
        assertEquals(0, detectedCount)
        assertEquals(ServerKind.UNKNOWN, store.profile(unknownProfile.id)?.kind)
    }

    @Test
    fun fleetClientResolveApprovalMaps200_404_409_401() = runTest {
        var nextStatus = 200
        val client = NativeFleetClient(
            transport = FakeHeadlessTransport { _, _ -> HttpResponse(nextStatus, ByteArray(0)) },
            cookieHeaderProvider = { "pa_session=ok" },
        )
        val item = FleetPendingApprovalItem(
            approvalId = "req-1",
            sessionId = "sess-1",
            agentKind = NativeApprovalAgentKind.CODING,
            title = "Build",
            subtitle = "Claude",
            route = "#/s/sess-1",
            isPreviewLoaded = true,
        )

        nextStatus = 200
        assertTrue(client.resolvePendingApproval(standaloneProfile, item, allow = true) is AttentionApprovalActionOutcome.Resolved)

        nextStatus = 404
        assertTrue(client.resolvePendingApproval(standaloneProfile, item, allow = true) is AttentionApprovalActionOutcome.AlreadyResolved)

        nextStatus = 409
        val out409 = client.resolvePendingApproval(standaloneProfile, item, allow = true)
        assertTrue(out409 is AttentionApprovalActionOutcome.RequiresInApp)
        assertEquals("#/s/sess-1", (out409 as AttentionApprovalActionOutcome.RequiresInApp).route)

        nextStatus = 401
        assertEquals(AttentionApprovalActionOutcome.NeedsReauth, client.resolvePendingApproval(standaloneProfile, item, allow = false))
    }

    // ---- 4. NativeHomeStore ----

    @Test
    fun homeStoreFiltersInstantSearchEnforcesExplicitApprovalAndWipesOnLock() = runTest {
        val approval = FleetPendingApprovalItem(
            approvalId = "ap-1",
            sessionId = "s-1",
            agentKind = NativeApprovalAgentKind.CODING,
            title = "Run gradle",
            subtitle = "Claude Code",
            route = "#/s/s-1",
            toolName = "Bash",
            inputPreview = "./gradlew test",
            isPreviewLoaded = true,
        )
        val unenriched = FleetPendingApprovalItem(
            approvalId = "ap-2",
            sessionId = "s-2",
            agentKind = NativeApprovalAgentKind.CODING,
            title = "Unloaded cmd",
            subtitle = "Claude Code",
            route = "#/s/s-2",
            isPreviewLoaded = false,
        )
        val session = FleetSessionItem(
            sessionId = "s-1",
            title = "Android Fast-Path",
            agent = "claude",
            agentDisplayName = "Claude Code",
            cwd = "/repo",
            workspaceLabel = "repo",
            transport = FleetSessionTransport.STRUCTURED,
            status = "running",
            isLive = true,
            isBusy = false,
        )

        val fakeService = FakeFleetService(
            snapshot = NativeFleetSnapshot(
                pendingApprovals = listOf(approval, unenriched),
                sessions = listOf(session),
            ),
        )
        val store = NativeHomeStore(service = fakeService)
        store.refresh(standaloneProfile)
        assertEquals(1, store.currentState.sessions.size)
        assertEquals(2, store.currentState.pendingApprovals.size)

        // Instant search filters locally
        store.updateSearchQuery("gradle")
        assertEquals(1, store.currentState.filteredPendingApprovals.size)
        assertEquals(0, store.currentState.filteredSessions.size)
        store.updateSearchQuery("")

        // Non-explicit approval strictly refused (never auto-approve)
        assertEquals(
            AttentionApprovalActionOutcome.RequiresExplicitUserAction,
            store.resolveApproval(approval.id, allow = true, explicitUserAction = false, profile = standaloneProfile),
        )

        // Un-enriched approval fails closed for Allow (requires Full View), while Deny is allowed
        val allowUnenriched = store.resolveApproval(
            unenriched.id,
            allow = true,
            explicitUserAction = true,
            profile = standaloneProfile,
        )
        assertTrue(allowUnenriched is AttentionApprovalActionOutcome.RequiresInApp)

        // Explicit Allow on preview-loaded approval succeeds and removes item
        val allowLoaded = store.resolveApproval(
            approval.id,
            allow = true,
            explicitUserAction = true,
            profile = standaloneProfile,
        )
        assertTrue(allowLoaded is AttentionApprovalActionOutcome.Resolved)
        assertEquals(1, store.currentState.pendingApprovals.size)

        // App Lock immediately wipes all memory-only lists and search queries
        store.updateSearchQuery("secret query")
        store.setLocked(true)
        assertTrue(store.currentState.isLocked)
        assertTrue(store.currentState.sessions.isEmpty())
        assertTrue(store.currentState.pendingApprovals.isEmpty())
        assertEquals("", store.currentState.searchQuery)
        assertEquals(
            AttentionApprovalActionOutcome.DeniedWhileLocked,
            store.resolveApproval(unenriched.id, allow = false, explicitUserAction = true, profile = standaloneProfile),
        )
    }

    @Test
    fun homeStoreTriggersUnauthorizedHandoffAndClearsMemory() = runTest {
        var unauthorizedCalled = false
        val fakeService = FakeFleetService(failWith = NativeFleetError.Unauthorized)
        val store = NativeHomeStore(service = fakeService).apply {
            onUnauthorized = { unauthorizedCalled = true }
        }
        store.refresh(standaloneProfile)
        assertTrue(unauthorizedCalled)
        assertTrue(store.currentState.requiresWebLogin)
        assertTrue(store.currentState.sessions.isEmpty())
    }

    // ---- 5. NativeChatClient (SSE + WS Frames + Unknown Event Resilience) ----

    @Test
    fun chatSseParserHandlesSingleLineMultiLineHeartbeatAndUnknownEvents() {
        val parser = NativeChatSSEParser()
        assertNull(parser.feedLine(": ping"))
        assertNull(parser.feedLine(""))

        val delta = parser.feedLine("""data: {"kind":"text_delta","id":"m1","text":"Hello"}""")
        assertEquals(NativeChatEvent.TextDelta("m1", "Hello"), delta)

        // Unknown future event kind decodes cleanly without throwing
        val unknown = parser.feedLine("""data: {"kind":"future_quantum_event","payload":123}""")
        assertEquals(NativeChatEvent.Unknown("future_quantum_event"), unknown)

        // Multi-line JSON data frame
        assertNull(parser.feedLine("data: {"))
        assertNull(parser.feedLine("""data: "kind":"notice","level":"info","text":"Done""""))
        assertNull(parser.feedLine("data: }"))
        val multi = parser.feedLine("")
        assertEquals(NativeChatEvent.Notice("info", "Done"), multi)
    }

    @Test
    fun chatWsFrameParserHandlesAttachedEventsErrorsAndUnknownTypes() {
        val attachedJson = """
            {
              "type": "attached",
              "session": {"status": "running", "busy": true, "epoch": "ep-1"},
              "agentReplay": {
                "truncated": false,
                "events": [
                  {"seq": 1, "event": {"kind": "user_prompt", "id": "u1", "text": "Hi"}},
                  {"seq": 2, "event": {"kind": "text", "id": "a1", "text": "Hello!"}}
                ]
              },
              "pendingPermissions": [
                {"kind": "permission_request", "id": "p1", "toolName": "Bash", "title": "Run tests", "canAllowForSession": true, "input": {"command": "pytest"}}
              ]
            }
        """.trimIndent()

        val attached = NativeStructuredWSFrame.parse(attachedJson) as NativeStructuredWSFrame.Attached
        assertEquals("running", attached.status)
        assertTrue(attached.busy)
        assertEquals("ep-1", attached.epoch)
        assertEquals(2, attached.replayEvents.size)
        assertEquals(1, attached.pendingPermissions.size)
        assertTrue(attached.pendingPermissions.first().canAllowForSession)
        assertTrue(attached.pendingPermissions.first().allowsInlineApproval)

        val liveEvent = NativeStructuredWSFrame.parse(
            """{"type":"agent_event","seq":3,"event":{"kind":"text_delta","id":"a2","text":"chunk"}}""",
        ) as NativeStructuredWSFrame.AgentEvent
        assertEquals(3, liveEvent.seq)
        assertEquals(NativeChatEvent.TextDelta("a2", "chunk"), liveEvent.event)

        val unknownFrame = NativeStructuredWSFrame.parse("""{"type":"future_ws_frame","x":1}""")
        assertEquals(NativeStructuredWSFrame.Unknown("future_ws_frame"), unknownFrame)

        // OriginGuard WebSocket URL validation
        val guard = OriginGuard.fromUrlString("https://dev.example.com")!!
        val wsUrl = NativeChatRequestBuilder.sessionWebSocketUrl("https://dev.example.com", "host-1")!!
        assertEquals("wss://dev.example.com/h/host-1/api/ws?v=21", wsUrl)
        assertTrue(NativeChatRequestBuilder.isWebSocketSameOrigin(wsUrl, guard))
        assertFalse(NativeChatRequestBuilder.isWebSocketSameOrigin("wss://evil.example.com/api/ws?v=21", guard))
    }

    @Test
    fun approvalInputTruncationDisablesInlineAllowFailClosed() {
        val huge = "x".repeat(NativeChatProtocolConstants.MAX_APPROVAL_INPUT_CHARS + 50)
        val parsed = NativeChatEventParser.parse(
            """{"kind":"permission_request","id":"p-big","toolName":"Bash","title":"Big script","input":{"command":"$huge"}}""",
        ) as NativeChatEvent.PermissionRequest
        assertTrue(parsed.request.isInputTruncated)
        assertFalse(parsed.request.allowsInlineApproval)
        assertEquals(huge.length, parsed.request.inputTotalChars)

        val questionParsed = NativeChatEventParser.parse(
            """{"kind":"permission_request","id":"p-q","toolName":"AskUserQuestion","title":"Pick one","questions":[{"question":"Which?"}]}""",
        ) as NativeChatEvent.PermissionRequest
        assertTrue(questionParsed.request.hasQuestions)
        assertFalse(questionParsed.request.allowsInlineApproval)
    }

    // ---- 6. NativeChatStore ----

    @Test
    fun chatStoreStreamsWithoutTokenDoublingAndEnforcesApprovalAndLockWipe() = runTest {
        val fakeChatService = FakeChatService(
            historyEvents = listOf(
                NativeChatEvent.UserPrompt("u0", "Initial prompt"),
                NativeChatEvent.Text("a0", "Initial reply"),
            ),
        )
        val store = NativeChatStore(service = fakeChatService, scope = backgroundScope)
        val target = FastPathTargetSelection.PlannerChat("chat-1", null, "Ops Bot", "Ops")
        var fullViewRouteRequested: String? = null
        store.onRequiresFullView = { route -> fullViewRouteRequested = route }

        store.open(target = target, profile = standaloneProfile)
        assertEquals(2, store.currentState.timeline.size)

        // Streaming deltas merge into a single assistant bubble and finalize cleanly on Text
        store.applyEvent(NativeChatEvent.TextDelta("a1", "Hello "), NativeChatStreamSource.ACTIVE_TURN)
        store.applyEvent(NativeChatEvent.TextDelta("a1", "world"), NativeChatStreamSource.ACTIVE_TURN)
        val streamingMsg = store.currentState.timeline.last() as NativeChatTimelineItem.Message
        assertEquals("Hello world", streamingMsg.text)
        assertTrue(streamingMsg.isStreaming)

        store.applyEvent(NativeChatEvent.Text("a1", "Hello world!"), NativeChatStreamSource.ACTIVE_TURN)
        val finalizedMsg = store.currentState.timeline.last() as NativeChatTimelineItem.Message
        assertEquals("Hello world!", finalizedMsg.text)
        assertFalse(finalizedMsg.isStreaming)
        // Re-delivering the same keyed event from observer is deduplicated
        store.applyEvent(NativeChatEvent.Text("a1", "Hello world!"), NativeChatStreamSource.OBSERVER)
        assertEquals(3, store.currentState.timeline.size)

        // Thinking + Tool call + Tool result folding
        store.applyEvent(NativeChatEvent.ThinkingDelta("t1", "Step 1"), NativeChatStreamSource.ACTIVE_TURN)
        store.applyEvent(NativeChatEvent.Thinking("t1", "Step 1 complete"), NativeChatStreamSource.ACTIVE_TURN)
        store.applyEvent(NativeChatEvent.ToolUse("tu1", "Bash", "Run tests", null, """{"cmd":"test"}"""), NativeChatStreamSource.ACTIVE_TURN)
        store.applyEvent(NativeChatEvent.ToolResult("tr1", "tu1", "All passed", false, false), NativeChatStreamSource.ACTIVE_TURN)
        val toolItem = store.currentState.timeline.filterIsInstance<NativeChatTimelineItem.ToolCall>().single()
        assertEquals(NativeChatToolStatus.OK, toolItem.tool.status)
        assertEquals("All passed", toolItem.tool.outputPreview)

        // Inline Approval Cards: never auto-approve; truncated/question routes to Full View
        val normalAppr = NativeChatApprovalRequest(
            id = "ap-ok",
            toolName = "Bash",
            title = "Run ls",
            inputSummary = "ls -la",
            isInputTruncated = false,
        )
        val truncAppr = NativeChatApprovalRequest(
            id = "ap-trunc",
            toolName = "Bash",
            title = "Huge script",
            inputSummary = "echo ...",
            isInputTruncated = true,
        )
        store.applyEvent(NativeChatEvent.PermissionRequest(normalAppr), NativeChatStreamSource.ACTIVE_TURN)
        store.applyEvent(NativeChatEvent.PermissionRequest(truncAppr), NativeChatStreamSource.ACTIVE_TURN)
        assertEquals(2, store.currentState.pendingApprovals.size)

        // Refused without explicit user action
        assertFalse(
            store.resolveApproval("ap-ok", NativeChatApprovalChoice.ALLOW_ONCE, explicitUserAction = false, profile = standaloneProfile),
        )
        // Truncated approval refuses Allow and routes to Full View
        assertFalse(
            store.resolveApproval("ap-trunc", NativeChatApprovalChoice.ALLOW_ONCE, explicitUserAction = true, profile = standaloneProfile),
        )
        assertEquals("#/planner/chat-1", fullViewRouteRequested)
        // Explicit Allow on full preview succeeds
        assertTrue(
            store.resolveApproval("ap-ok", NativeChatApprovalChoice.ALLOW_ONCE, explicitUserAction = true, profile = standaloneProfile),
        )
        assertEquals(listOf("ap-trunc"), store.currentState.pendingApprovals.map { it.id })

        // Pre-fill ("Ask Agent" / OCR / dictation) populates draft ONLY — never auto-sends
        store.appendCapturedText("Explain line 42 in Foo.kt")
        assertEquals("Explain line 42 in Foo.kt", store.currentState.draftText)
        assertEquals(0, fakeChatService.sentMessagesCount)

        // App Lock immediately wipes timeline, pending approvals, and draft from RAM
        store.setLocked(true)
        assertTrue(store.currentState.isLocked)
        assertTrue(store.currentState.timeline.isEmpty())
        assertTrue(store.currentState.pendingApprovals.isEmpty())
        assertEquals("", store.currentState.draftText)
        assertNull(store.currentState.target)
    }

    @Test
    fun chatStoreStructuredSessionWsAttachReplayLiveEventsAndLogoutWipe() = runTest {
        val fakeChatService = FakeChatService()
        val store = NativeChatStore(service = fakeChatService, scope = backgroundScope)
        val sessionTarget = FastPathTargetSelection.CodingSession(
            sessionId = "sess-99",
            hostId = null,
            title = "Live Session",
            agentDisplayName = "Claude Code",
            cwd = "/work",
            isLive = true,
        )

        store.open(target = sessionTarget, profile = standaloneProfile)
        store.applyStructuredWSFrame(
            NativeStructuredWSFrame.Attached(
                status = "running",
                busy = false,
                epoch = "ep-1",
                replayEvents = listOf(
                    SequencedNativeChatEvent(1, NativeChatEvent.UserPrompt("u1", "Check build")),
                    SequencedNativeChatEvent(2, NativeChatEvent.Text("a1", "Build green")),
                ),
                pendingPermissions = listOf(
                    NativeChatApprovalRequest(
                        id = "perm-99",
                        toolName = "Bash",
                        title = "Deploy",
                        inputSummary = "./deploy.sh",
                    ),
                ),
            ),
        )
        assertTrue(store.currentState.isConnectedStream)
        assertEquals(2, store.currentState.timeline.size)
        assertEquals(1, store.currentState.pendingApprovals.size)

        // Duplicate seq <= 2 is ignored; seq 3 appends live delta
        store.applyStructuredWSFrame(
            NativeStructuredWSFrame.AgentEvent(2, NativeChatEvent.Text("a1-dup", "Duplicate")),
        )
        assertEquals(2, store.currentState.timeline.size)

        store.applyStructuredWSFrame(
            NativeStructuredWSFrame.AgentEvent(3, NativeChatEvent.TextDelta("a2", "Streaming...")),
        )
        assertEquals(3, store.currentState.timeline.size)

        // Logout immediately wipes timeline & pending approvals
        store.setAuthenticated(false)
        assertTrue(store.currentState.requiresWebLogin)
        assertTrue(store.currentState.timeline.isEmpty())
        assertTrue(store.currentState.pendingApprovals.isEmpty())
    }

    @Test
    fun markdownBlockParserAndCodeHighlighterWorkAt120Hz() {
        val md = """
            Here is a fix:
            ```kotlin
            fun greet(name: String) = "Hi " + name // inline comment
            ```
            Done!
        """.trimIndent()

        val segments = NativeMarkdownBlockParser.parse(md)
        assertEquals(3, segments.size)
        assertTrue(segments[0] is NativeMarkdownSegment.Prose)
        val code = segments[1] as NativeMarkdownSegment.CodeBlock
        assertEquals("kotlin", code.language)
        assertTrue(segments[2] is NativeMarkdownSegment.Prose)

        val tokens = NativeCodeHighlighter.tokenizeLine(code.code)
        assertTrue(tokens.any { it.kind == NativeCodeTokenKind.KEYWORD && it.text == "fun" })
        assertTrue(tokens.any { it.kind == NativeCodeTokenKind.TYPE_NAME && it.text == "String" })
        assertTrue(tokens.any { it.kind == NativeCodeTokenKind.STRING && it.text == "\"Hi \"" })
        assertTrue(tokens.any { it.kind == NativeCodeTokenKind.COMMENT })
    }

    @Test
    fun reconnectBackoffPolicyScalesExponentiallyWithCap() {
        val policy = NativeChatReconnectBackoffPolicy(baseDelayMs = 1_000L, maxDelayMs = 10_000L)
        assertEquals(1_000L, policy.delayMillis(1))
        assertEquals(2_000L, policy.delayMillis(2))
        assertEquals(4_000L, policy.delayMillis(3))
        assertEquals(8_000L, policy.delayMillis(4))
        assertEquals(10_000L, policy.delayMillis(5))
        assertEquals(10_000L, policy.delayMillis(20))
    }

    // ---- 7. Rework Round 1: Home Approval Preview Safety Policy (Finding 2) ----

    @Test
    fun homeApprovalDisablesInlineAllowWhenPreviewExceedsLineOrCharBounds() = runTest {
        val shortItem = FleetPendingApprovalItem(
            approvalId = "ap-short",
            sessionId = "s-short",
            agentKind = NativeApprovalAgentKind.CODING,
            title = "Short command",
            subtitle = "Claude Code",
            route = "#/s/s-short",
            toolName = "Bash",
            inputPreview = "echo line1\necho line2\necho line3",
            isPreviewLoaded = true,
        )
        // 6 lines (> 5 line cap) even though total chars is well under 280 and 16 KiB!
        val sixLineHiddenTail = FleetPendingApprovalItem(
            approvalId = "ap-multiline",
            sessionId = "s-multi",
            agentKind = NativeApprovalAgentKind.CODING,
            title = "Multi-line script",
            subtitle = "Claude Code",
            route = "#/s/s-multi",
            toolName = "Bash",
            inputPreview = "echo 1\necho 2\necho 3\necho 4\necho 5\nrm -rf /important",
            isPreviewLoaded = true,
            isInputTruncated = false,
        )
        // Single long line > 280 chars (still well under 16 KiB)
        val longSingleLine = FleetPendingApprovalItem(
            approvalId = "ap-longline",
            sessionId = "s-long",
            agentKind = NativeApprovalAgentKind.CODING,
            title = "Long one-liner",
            subtitle = "Claude Code",
            route = "#/s/s-long",
            toolName = "Bash",
            inputPreview = "echo " + "a".repeat(HomeApprovalPreviewPolicy.MAX_INLINE_CHARS),
            isPreviewLoaded = true,
            isInputTruncated = false,
        )

        assertTrue(shortItem.fitsHomeInlinePreview)
        assertTrue(shortItem.allowsInlineApproval)

        assertFalse(sixLineHiddenTail.fitsHomeInlinePreview)
        assertFalse(sixLineHiddenTail.allowsInlineApproval)

        assertFalse(longSingleLine.fitsHomeInlinePreview)
        assertFalse(longSingleLine.allowsInlineApproval)

        val store = NativeHomeStore(
            service = FakeFleetService(
                snapshot = NativeFleetSnapshot(
                    pendingApprovals = listOf(shortItem, sixLineHiddenTail, longSingleLine),
                ),
            ),
        )
        store.refresh(standaloneProfile)

        // Short command allows inline Allow (strictly with explicitUserAction = true)
        assertTrue(
            store.resolveApproval(
                shortItem.id,
                allow = true,
                explicitUserAction = true,
                profile = standaloneProfile,
            ) is AttentionApprovalActionOutcome.Resolved,
        )

        // Multi-line command refuses inline Allow -> RequiresInApp (Inspect/Full View)
        val allowMulti = store.resolveApproval(
            sixLineHiddenTail.id,
            allow = true,
            explicitUserAction = true,
            profile = standaloneProfile,
        )
        assertEquals(AttentionApprovalActionOutcome.RequiresInApp("#/s/s-multi"), allowMulti)

        // Long one-liner refuses inline Allow -> RequiresInApp
        val allowLong = store.resolveApproval(
            longSingleLine.id,
            allow = true,
            explicitUserAction = true,
            profile = standaloneProfile,
        )
        assertEquals(AttentionApprovalActionOutcome.RequiresInApp("#/s/s-long"), allowLong)

        // Explicit Deny remains available immediately for oversized commands
        assertTrue(
            store.resolveApproval(
                sixLineHiddenTail.id,
                allow = false,
                explicitUserAction = true,
                profile = standaloneProfile,
            ) is AttentionApprovalActionOutcome.Resolved,
        )
    }

    // ---- 8. Rework Round 1: Ask Agent Target Identity Matching & Leave Clearing (Finding 3) ----

    @Test
    fun askAgentRouterMatchesExactSessionHostKindAndClearsTargetOnLeave() = runTest {
        val router = FastPathRouter(preferenceStore = InMemoryFastPathPreferenceStore(initialEnabled = true))
        val chatService = FakeChatService()
        val chatStore = NativeChatStore(service = chatService, scope = backgroundScope)

        val targetA = FastPathTargetSelection.CodingSession(
            sessionId = "sess-A",
            hostId = "host-1",
            title = "Session A",
            agentDisplayName = "Claude Code",
            cwd = "/repo-a",
            isLive = true,
        )
        val sessionBItem = FleetSessionItem(
            sessionId = "sess-B",
            hostId = "host-1",
            title = "Session B",
            agent = "claude",
            agentDisplayName = "Claude Code",
            cwd = "/repo-b",
            workspaceLabel = "repo-b",
            transport = FleetSessionTransport.STRUCTURED,
            status = "running",
            isLive = true,
            isBusy = false,
        )
        val terminalCItem = FleetSessionItem(
            sessionId = "term-C",
            hostId = "host-1",
            title = "zsh",
            agent = "shell",
            agentDisplayName = "Shell",
            cwd = "/repo-c",
            workspaceLabel = "repo-c",
            transport = FleetSessionTransport.TERMINAL,
            status = "running",
            isLive = true,
            isBusy = false,
        )
        val homeStore = NativeHomeStore(
            service = FakeFleetService(
                snapshot = NativeFleetSnapshot(
                    sessions = listOf(sessionBItem),
                    shells = listOf(terminalCItem),
                ),
            ),
        )
        homeStore.refresh(standaloneProfile)

        // Open Chat A
        router.selectNativeTarget(targetA)
        chatStore.open(target = targetA, profile = standaloneProfile)
        assertEquals(targetA, chatStore.currentState.target)

        // Exact match on A (sessionId + hostId + kind) -> PrefillActiveNativeComposer
        val payloadA = DiffViewerAskAgentPayload(
            sessionId = "sess-A",
            hostId = "host-1",
            kind = DiffViewerTargetKind.SESSION,
            filePath = "src/A.kt",
            lineNumber = 10,
            promptText = "Explain src/A.kt:10",
        )
        assertEquals(
            FastPathAskAgentResolution.PrefillActiveNativeComposer,
            FastPathAskAgentRouter.resolve(
                isLocked = false,
                fastPathState = router.currentState,
                chatTarget = chatStore.currentState.target,
                homeState = homeStore.currentState,
                payload = payloadA,
            ),
        )
        assertTrue(chatStore.prefillAskAgentForMatchingTarget(payloadA))
        assertEquals("Explain src/A.kt:10", chatStore.currentState.draftText)
        assertEquals(0, chatService.sentMessagesCount)

        // Wrong hostId (same sessionId "sess-A" on "host-2") MUST NOT match Chat A
        val wrongHostPayload = payloadA.copy(hostId = "host-2", promptText = "Wrong host prompt")
        assertFalse(targetA.matchesDiffAskAgentPayload(wrongHostPayload))
        assertFalse(chatStore.prefillAskAgentForMatchingTarget(wrongHostPayload))
        assertEquals("Explain src/A.kt:10", chatStore.currentState.draftText)

        // Wrong kind (PLANNER_CHAT with same ID "sess-A") MUST NOT match CodingSession A
        val wrongKindPayload = payloadA.copy(kind = DiffViewerTargetKind.PLANNER_CHAT)
        assertFalse(targetA.matchesDiffAskAgentPayload(wrongKindPayload))
        assertFalse(chatStore.prefillAskAgentForMatchingTarget(wrongKindPayload))

        // Leaving Chat A clears nativeChatStore.target and draft immediately!
        chatStore.disconnectStreamsForDisappear(targetA.id)
        router.selectNativeTarget(null)
        assertNull(chatStore.currentState.target)
        assertEquals("", chatStore.currentState.draftText)

        // Open Session B's diff from Home, tap Ask Agent:
        // Must NEVER deliver to A; resolves to opening matching structured Session B & prefilling B only
        val payloadB = DiffViewerAskAgentPayload(
            sessionId = "sess-B",
            hostId = "host-1",
            kind = DiffViewerTargetKind.SESSION,
            filePath = "src/B.kt",
            lineNumber = 42,
            promptText = "Explain src/B.kt:42",
        )
        val resB = FastPathAskAgentRouter.resolve(
            isLocked = false,
            fastPathState = router.currentState,
            chatTarget = chatStore.currentState.target,
            homeState = homeStore.currentState,
            payload = payloadB,
        )
        assertTrue(resB is FastPathAskAgentResolution.OpenMatchingNativeTargetAndPrefill)
        val matchedTargetB = (resB as FastPathAskAgentResolution.OpenMatchingNativeTargetAndPrefill).target
        assertTrue(chatStore.stageAskAgentPrefillForTarget(standaloneProfile.id, matchedTargetB, payloadB))

        // Opening Session B consumes the staged pre-fill into B's draft without auto-sending
        router.selectNativeTarget(matchedTargetB)
        chatStore.open(target = matchedTargetB, profile = standaloneProfile)
        assertEquals(matchedTargetB, chatStore.currentState.target)
        assertEquals("Explain src/B.kt:42", chatStore.currentState.draftText)
        assertEquals(0, chatService.sentMessagesCount)

        // Terminal session diff while Fast-Path is visible -> Unavailable (never dispatches to hidden WebView)
        val payloadTermC = DiffViewerAskAgentPayload(
            sessionId = "term-C",
            hostId = "host-1",
            kind = DiffViewerTargetKind.SESSION,
            filePath = "src/C.kt",
            lineNumber = 7,
            promptText = "Explain src/C.kt:7",
        )
        val resTerm = FastPathAskAgentRouter.resolve(
            isLocked = false,
            fastPathState = router.currentState,
            chatTarget = chatStore.currentState.target,
            homeState = homeStore.currentState,
            payload = payloadTermC,
        )
        assertTrue(resTerm is FastPathAskAgentResolution.Unavailable)

        // App Lock wipes staged Ask Agent pre-fill and reports Unavailable
        assertTrue(chatStore.stageAskAgentPrefillForTarget(standaloneProfile.id, matchedTargetB, payloadB))
        chatStore.setLocked(true)
        assertTrue(
            FastPathAskAgentRouter.resolve(
                isLocked = true,
                fastPathState = router.currentState,
                chatTarget = chatStore.currentState.target,
                homeState = homeStore.currentState,
                payload = payloadB,
            ) is FastPathAskAgentResolution.Unavailable,
        )
        chatStore.setLocked(false)
        chatStore.open(target = matchedTargetB, profile = standaloneProfile)
        assertEquals("", chatStore.currentState.draftText)

        // WebView mode (Fast-Path disabled or handed off) -> DispatchToVisibleWebView
        router.handoffToWebView(WebViewHandoffReason.FULL_WEB_VIEW)
        assertEquals(
            FastPathAskAgentResolution.DispatchToVisibleWebView,
            FastPathAskAgentRouter.resolve(
                isLocked = false,
                fastPathState = router.currentState,
                chatTarget = null,
                homeState = homeStore.currentState,
                payload = payloadB,
            ),
        )
    }

    @Test
    fun chatStoreReportTransientErrorSurfacesUnlockedAndIgnoresLocked() {
        val store = NativeChatStore(service = FakeChatService())
        store.reportTransientError("Could not launch camera.")
        assertEquals("Could not launch camera.", store.currentState.errorMessage)

        store.setLocked(true)
        assertNull(store.currentState.errorMessage)
        store.reportTransientError("Should not show while locked")
        assertNull(store.currentState.errorMessage)
    }

    // ---- 10. PA-462: Silent Auto-Refresh, In-Flight Coalescing & Foreground Polling ----

    @Test
    fun homeStoreSilentRefreshAvoidsLoadingSpinnerAndPreservesDataOnTransientError() = runTest {
        val initialSession = FleetSessionItem(
            sessionId = "s-1",
            title = "Initial",
            agent = "claude",
            agentDisplayName = "Claude Code",
            cwd = "/repo",
            workspaceLabel = "repo",
            transport = FleetSessionTransport.STRUCTURED,
            status = "running",
            isLive = true,
            isBusy = false,
        )
        val newWebSession = FleetSessionItem(
            sessionId = "s-2",
            title = "Started on Web",
            agent = "claude",
            agentDisplayName = "Claude Code",
            cwd = "/repo",
            workspaceLabel = "repo",
            transport = FleetSessionTransport.STRUCTURED,
            status = "running",
            isLive = true,
            isBusy = true,
        )

        val service = ScriptedFleetService()
        service.enqueueResult(Result.success(NativeFleetSnapshot(sessions = listOf(initialSession))))
        val store = NativeHomeStore(service = service)

        store.refresh(standaloneProfile)
        assertTrue(store.currentState.hasLoadedOnce)
        assertFalse(store.currentState.isLoading)
        assertEquals(listOf("s-1"), store.currentState.sessions.map { it.sessionId })

        // Mid-flight silent refresh must NEVER toggle isLoading = true.
        val entered = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        service.enqueueGatedResult(
            entered = entered,
            release = release,
            result = Result.success(NativeFleetSnapshot(sessions = listOf(initialSession, newWebSession))),
        )
        val silentJob = launch { store.refresh(standaloneProfile, silent = true) }
        entered.await()
        assertFalse(store.currentState.isLoading)
        release.complete(Unit)
        silentJob.join()

        assertFalse(store.currentState.isLoading)
        assertNull(store.currentState.errorMessage)
        assertEquals(listOf("s-1", "s-2"), store.currentState.sessions.map { it.sessionId })

        // Transient error during silent refresh preserves existing data and errorMessage.
        service.enqueueResult(Result.failure(NativeFleetError.NetworkError("timeout")))
        store.refresh(standaloneProfile, silent = true)
        assertFalse(store.currentState.isLoading)
        assertNull(store.currentState.errorMessage)
        assertEquals(listOf("s-1", "s-2"), store.currentState.sessions.map { it.sessionId })

        // HTTP 401 during silent refresh still wipes memory and notifies unauthorized handoff.
        var unauthorizedCalled = false
        store.onUnauthorized = { unauthorizedCalled = true }
        service.enqueueResult(Result.failure(NativeFleetError.Unauthorized))
        store.refresh(standaloneProfile, silent = true)
        assertTrue(unauthorizedCalled)
        assertTrue(store.currentState.requiresWebLogin)
        assertTrue(store.currentState.sessions.isEmpty())
    }

    @Test
    fun homeStoreCoalescesInFlightRefreshesAndSupersedesOnManualOrHostSwitch() = runTest {
        val hostA = FleetHostItem(id = "host-a", label = "Host A", enabled = true, isDefault = true, online = true)
        val hostB = FleetHostItem(id = "host-b", label = "Host B", enabled = true, isDefault = false, online = true)
        val sessionA = FleetSessionItem(
            sessionId = "sa-1", title = "Host A", agent = "claude", agentDisplayName = "Claude",
            cwd = "/a", workspaceLabel = "a", transport = FleetSessionTransport.STRUCTURED,
            status = "running", isLive = true, isBusy = false,
        )
        val sessionB = FleetSessionItem(
            sessionId = "sb-1", title = "Host B", agent = "claude", agentDisplayName = "Claude",
            cwd = "/b", workspaceLabel = "b", transport = FleetSessionTransport.STRUCTURED,
            status = "running", isLive = true, isBusy = false,
        )

        val service = ScriptedFleetService()
        val store = NativeHomeStore(service = service)

        // 1. Overlapping silent + silent coalesces into one fetch.
        val entered1 = CompletableDeferred<Unit>()
        val release1 = CompletableDeferred<Unit>()
        service.enqueueGatedResult(
            entered = entered1,
            release = release1,
            result = Result.success(
                NativeFleetSnapshot(hosts = listOf(hostA, hostB), selectedHostId = "host-a", sessions = listOf(sessionA)),
            ),
        )
        val s1 = launch { store.refresh(hubProfile, silent = true) }
        entered1.await()
        val s2 = launch { store.refresh(hubProfile, silent = true) }
        testScheduler.runCurrent()
        assertEquals(1, service.fetchCount)
        release1.complete(Unit)
        s1.join()
        s2.join()
        assertEquals(1, service.fetchCount)
        assertEquals("host-a", store.currentState.selectedHostId)
        assertEquals(listOf("sa-1"), store.currentState.sessions.map { it.sessionId })

        // 2. Manual refresh in flight + overlapping silent tick coalesces cleanly.
        val entered2 = CompletableDeferred<Unit>()
        val release2 = CompletableDeferred<Unit>()
        service.enqueueGatedResult(
            entered = entered2,
            release = release2,
            result = Result.success(
                NativeFleetSnapshot(hosts = listOf(hostA, hostB), selectedHostId = "host-a", sessions = listOf(sessionA)),
            ),
        )
        val manualJob = launch { store.refresh(hubProfile, silent = false) }
        entered2.await()
        assertTrue(store.currentState.isLoading)
        val overlappingSilent = launch { store.refresh(hubProfile, silent = true) }
        testScheduler.runCurrent()
        assertEquals(2, service.fetchCount)
        release2.complete(Unit)
        manualJob.join()
        overlappingSilent.join()
        assertEquals(2, service.fetchCount)
        assertFalse(store.currentState.isLoading)

        // 3. In-flight silent refresh on host-a superseded by selectHost("host-b"); late host-a ignored.
        val enteredHostA = CompletableDeferred<Unit>()
        val releaseHostA = CompletableDeferred<Unit>()
        service.enqueueGatedResult(
            entered = enteredHostA,
            release = releaseHostA,
            result = Result.success(
                NativeFleetSnapshot(hosts = listOf(hostA, hostB), selectedHostId = "host-a", sessions = listOf(sessionA)),
            ),
        )
        service.enqueueResult(
            Result.success(
                NativeFleetSnapshot(hosts = listOf(hostA, hostB), selectedHostId = "host-b", sessions = listOf(sessionB)),
            ),
        )
        val staleSilent = launch { store.refresh(hubProfile, silent = true) }
        enteredHostA.await()

        store.selectHost("host-b", hubProfile)
        assertEquals("host-b", store.currentState.selectedHostId)
        assertEquals(listOf("sb-1"), store.currentState.sessions.map { it.sessionId })

        // Release stale host-a response after host-b settled; host-b remains intact.
        releaseHostA.complete(Unit)
        staleSilent.join()
        assertEquals("host-b", store.currentState.selectedHostId)
        assertEquals(listOf("sb-1"), store.currentState.sessions.map { it.sessionId })
        assertEquals("host-b", service.requestedHostIds.last())

        // 4. In-flight silent refresh superseded immediately by manual refresh (silent = false).
        val slowSilentEntered = CompletableDeferred<Unit>()
        val slowSilentRelease = CompletableDeferred<Unit>()
        val freshSession = sessionB.copy(sessionId = "sb-fresh", title = "Fresh Manual")
        service.enqueueGatedResult(
            entered = slowSilentEntered,
            release = slowSilentRelease,
            result = Result.success(
                NativeFleetSnapshot(hosts = listOf(hostA, hostB), selectedHostId = "host-b", sessions = listOf(sessionB)),
            ),
        )
        service.enqueueResult(
            Result.success(
                NativeFleetSnapshot(hosts = listOf(hostA, hostB), selectedHostId = "host-b", sessions = listOf(freshSession)),
            ),
        )
        val slowSilentJob = launch { store.refresh(hubProfile, silent = true) }
        slowSilentEntered.await()
        assertFalse(store.currentState.isLoading)

        store.refresh(hubProfile, silent = false)
        assertFalse(store.currentState.isLoading)
        assertEquals(listOf("sb-fresh"), store.currentState.sessions.map { it.sessionId })

        slowSilentRelease.complete(Unit)
        slowSilentJob.join()
        assertEquals(listOf("sb-fresh"), store.currentState.sessions.map { it.sessionId })
    }

    @Test
    fun homeStoreRefreshIfStaleRespectsCooldownAndSuppressesWhileLocked() = runTest {
        var nowMs = 10_000L
        val service = ScriptedFleetService()
        val store = NativeHomeStore(service = service, clockMs = { nowMs })

        store.refresh(standaloneProfile)
        assertEquals(1, service.fetchCount)

        // Within 2.5s cooldown -> skipped.
        nowMs += 1_000L
        assertFalse(store.refreshIfStale(standaloneProfile, NativeHomeAutoRefreshPolicy.FOREGROUND_RESUME_COOLDOWN_MS))
        assertEquals(1, service.fetchCount)

        // Past 2.5s cooldown -> runs silently without toggling isLoading.
        nowMs += 2_000L
        assertTrue(store.refreshIfStale(standaloneProfile, NativeHomeAutoRefreshPolicy.FOREGROUND_RESUME_COOLDOWN_MS))
        assertFalse(store.currentState.isLoading)
        assertEquals(2, service.fetchCount)

        // Suppressed completely while App Lock is active.
        store.setLocked(true)
        nowMs += 60_000L
        assertFalse(store.refreshIfStale(standaloneProfile, 0L))
        assertEquals(2, service.fetchCount)
    }

    @Test
    fun homeStorePollingTicksSilentlyPausesOfflineAndCancelsOnLockLogoutSwitchDelete() = runTest {
        val webSession = FleetSessionItem(
            sessionId = "web-1", title = "Created on Web", agent = "claude", agentDisplayName = "Claude",
            cwd = "/repo", workspaceLabel = "repo", transport = FleetSessionTransport.STRUCTURED,
            status = "running", isLive = true, isBusy = true,
        )
        val service = ScriptedFleetService(
            defaultSnapshot = NativeFleetSnapshot(sessions = listOf(webSession)),
        )
        var online = true
        val cycles = mutableListOf<Int>()
        val store = NativeHomeStore(service = service)

        // 1. Refuses to start while locked.
        store.setLocked(true)
        assertNull(
            store.startPolling(
                scope = backgroundScope,
                intervalMs = NativeHomeAutoRefreshPolicy.MOBILE_POLL_INTERVAL_MS,
                profileProvider = { standaloneProfile },
                isOnlineProvider = { online },
            ),
        )
        assertFalse(store.isPollingActive)
        store.setLocked(false)

        // 2. Polls silently every 10s, skipping ticks while offline.
        store.startPolling(
            scope = backgroundScope,
            intervalMs = NativeHomeAutoRefreshPolicy.MOBILE_POLL_INTERVAL_MS,
            profileProvider = { standaloneProfile },
            isOnlineProvider = { online },
            onPollCycleCompleted = { cycles.add(it) },
        )
        assertTrue(store.isPollingActive)

        online = false
        testScheduler.advanceTimeBy(NativeHomeAutoRefreshPolicy.MOBILE_POLL_INTERVAL_MS + 1L)
        testScheduler.runCurrent()
        assertEquals(0, service.fetchCount)
        assertTrue(cycles.isEmpty())

        online = true
        testScheduler.advanceTimeBy(NativeHomeAutoRefreshPolicy.MOBILE_POLL_INTERVAL_MS)
        testScheduler.runCurrent()
        assertEquals(1, service.fetchCount)
        assertFalse(store.currentState.isLoading)
        assertEquals(listOf("web-1"), store.currentState.sessions.map { it.sessionId })
        assertEquals(listOf(1), cycles)

        // 3. App Lock immediately cancels polling and wipes memory.
        store.setLocked(true)
        assertFalse(store.isPollingActive)
        assertTrue(store.currentState.sessions.isEmpty())
        testScheduler.advanceTimeBy(NativeHomeAutoRefreshPolicy.MOBILE_POLL_INTERVAL_MS * 3)
        testScheduler.runCurrent()
        assertEquals(1, service.fetchCount)

        // 4. Logout cancels polling immediately.
        store.setLocked(false)
        store.startPolling(
            scope = backgroundScope,
            intervalMs = NativeHomeAutoRefreshPolicy.MOBILE_POLL_INTERVAL_MS,
            profileProvider = { standaloneProfile },
        )
        assertTrue(store.isPollingActive)
        store.setAuthenticated(false)
        assertFalse(store.isPollingActive)
        assertTrue(store.currentState.requiresWebLogin)

        // 5. Server switch & server delete cancel polling immediately.
        store.setAuthenticated(true)
        store.startPolling(
            scope = backgroundScope,
            intervalMs = NativeHomeAutoRefreshPolicy.MOBILE_POLL_INTERVAL_MS,
            profileProvider = { standaloneProfile },
        )
        assertTrue(store.isPollingActive)
        store.handleServerSwitched()
        assertFalse(store.isPollingActive)

        store.startPolling(
            scope = backgroundScope,
            intervalMs = NativeHomeAutoRefreshPolicy.MOBILE_POLL_INTERVAL_MS,
            profileProvider = { standaloneProfile },
        )
        assertTrue(store.isPollingActive)
        store.handleServerDeleted()
        assertFalse(store.isPollingActive)
    }

    // ---- Test Fakes ----

    private class ScriptedFleetService(
        private val defaultSnapshot: NativeFleetSnapshot = NativeFleetSnapshot(),
    ) : NativeFleetService {
        private sealed class Step {
            data class Immediate(val result: Result<NativeFleetSnapshot>) : Step()
            data class Gated(
                val entered: CompletableDeferred<Unit>,
                val release: CompletableDeferred<Unit>,
                val result: Result<NativeFleetSnapshot>,
            ) : Step()
        }

        private val lock = Any()
        private val steps = ArrayDeque<Step>()
        var fetchCount: Int = 0
            private set
        val requestedHostIds = mutableListOf<String?>()

        fun enqueueResult(result: Result<NativeFleetSnapshot>) = synchronized(lock) {
            steps.addLast(Step.Immediate(result))
        }

        fun enqueueGatedResult(
            entered: CompletableDeferred<Unit>,
            release: CompletableDeferred<Unit>,
            result: Result<NativeFleetSnapshot>,
        ) = synchronized(lock) {
            steps.addLast(Step.Gated(entered, release, result))
        }

        override suspend fun fetchHomeSnapshot(profile: ServerProfile, selectedHostId: String?): NativeFleetSnapshot {
            val step = synchronized(lock) {
                fetchCount += 1
                requestedHostIds.add(selectedHostId)
                if (steps.isEmpty()) null else steps.removeFirst()
            }
            return when (step) {
                is Step.Immediate -> step.result.getOrThrow()
                is Step.Gated -> {
                    step.entered.complete(Unit)
                    step.release.await()
                    step.result.getOrThrow()
                }
                null -> defaultSnapshot
            }
        }

        override suspend fun setPinned(
            profile: ServerProfile,
            hostId: String?,
            kind: NativeFleetPinKind,
            id: String,
            pinned: Boolean,
            sessionId: String?,
            conversationId: String?,
        ): Boolean = pinned

        override suspend fun stopSession(profile: ServerProfile, hostId: String?, sessionId: String) = Unit

        override suspend fun reattachAdoptedSession(
            profile: ServerProfile,
            hostId: String?,
            agent: String,
            cwd: String,
            cols: Int,
            rows: Int,
            adoptTargetId: String,
        ): FleetReattachSessionResult = throw NativeFleetError.NotConfigured

        override suspend fun recreateAndAttachAdoptedSession(
            profile: ServerProfile,
            hostId: String?,
            sessionName: String,
            cwd: String,
        ): FleetReattachSessionResult = throw NativeFleetError.NotConfigured

        override suspend fun resolvePendingApproval(
            profile: ServerProfile,
            item: FleetPendingApprovalItem,
            allow: Boolean,
        ): AttentionApprovalActionOutcome = AttentionApprovalActionOutcome.Resolved(
            approvalId = item.approvalId ?: "ap",
            decision = if (allow) AttentionApprovalDecision.ALLOW else AttentionApprovalDecision.DENY,
        )
    }

    private class FakeHeadlessTransport(
        private val handler: (HttpRequest, OriginGuard) -> HttpResponse,
    ) : HeadlessHttpTransport {
        override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse =
            handler(request, originGuard)

        override suspend fun streamSse(
            request: HttpRequest,
            originGuard: OriginGuard,
            maxBytes: Int,
            onLine: (String) -> Boolean,
        ): Int = handler(request, originGuard).statusCode
    }

    private class FakeFleetService(
        private val snapshot: NativeFleetSnapshot = NativeFleetSnapshot(),
        private val failWith: NativeFleetError? = null,
    ) : NativeFleetService {
        override suspend fun fetchHomeSnapshot(profile: ServerProfile, selectedHostId: String?): NativeFleetSnapshot {
            failWith?.let { throw it }
            return snapshot
        }

        override suspend fun setPinned(
            profile: ServerProfile,
            hostId: String?,
            kind: NativeFleetPinKind,
            id: String,
            pinned: Boolean,
            sessionId: String?,
            conversationId: String?,
        ): Boolean = pinned

        override suspend fun stopSession(profile: ServerProfile, hostId: String?, sessionId: String) = Unit

        override suspend fun reattachAdoptedSession(
            profile: ServerProfile,
            hostId: String?,
            agent: String,
            cwd: String,
            cols: Int,
            rows: Int,
            adoptTargetId: String,
        ): FleetReattachSessionResult = throw NativeFleetError.NotConfigured

        override suspend fun recreateAndAttachAdoptedSession(
            profile: ServerProfile,
            hostId: String?,
            sessionName: String,
            cwd: String,
        ): FleetReattachSessionResult = throw NativeFleetError.NotConfigured

        override suspend fun resolvePendingApproval(
            profile: ServerProfile,
            item: FleetPendingApprovalItem,
            allow: Boolean,
        ): AttentionApprovalActionOutcome = AttentionApprovalActionOutcome.Resolved(
            approvalId = item.approvalId ?: "ap",
            decision = if (allow) AttentionApprovalDecision.ALLOW else AttentionApprovalDecision.DENY,
        )
    }

    private class FakeChatService(
        private val historyEvents: List<NativeChatEvent> = emptyList(),
    ) : NativeChatService {
        var sentMessagesCount: Int = 0
        private val holdObserver = CompletableDeferred<Unit>()

        override suspend fun fetchHistory(profile: ServerProfile, target: FastPathTargetSelection): List<NativeChatEvent> =
            historyEvents

        override suspend fun subscribePlannerEvents(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            onEvent: (NativeChatEvent) -> Unit,
        ) {
            holdObserver.await()
        }

        override suspend fun sendPlannerMessage(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            content: String,
            attachmentIds: List<String>,
            onEvent: (NativeChatEvent) -> Unit,
        ) {
            sentMessagesCount += 1
        }

        override suspend fun queuePlannerMessage(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            content: String,
            attachmentIds: List<String>,
        ): Int = 1

        override suspend fun resolvePlannerApproval(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            approvalId: String,
            choice: NativeChatApprovalChoice,
            onEvent: (NativeChatEvent) -> Unit,
        ) = Unit

        override suspend fun interruptPlannerChat(profile: ServerProfile, chatId: String, hostId: String?) = Unit

        override suspend fun resolveSessionPermission(
            profile: ServerProfile,
            sessionId: String,
            hostId: String?,
            requestId: String,
            choice: NativeChatApprovalChoice,
        ) = Unit

        override suspend fun connectStructuredSession(
            profile: ServerProfile,
            sessionId: String,
            hostId: String?,
            afterSeq: Int?,
            epoch: String?,
            onFrame: (NativeStructuredWSFrame) -> Unit,
            onClosed: (NativeChatError?) -> Unit,
        ): NativeStructuredSessionSocket = object : NativeStructuredSessionSocket {
            override suspend fun sendPrompt(text: String, attachmentIds: List<String>) {
                sentMessagesCount += 1
            }

            override suspend fun sendInterrupt() = Unit
            override fun close() = Unit
        }

        override suspend fun uploadAttachment(
            profile: ServerProfile,
            hostId: String?,
            fileName: String,
            mimeType: String,
            bytes: ByteArray,
        ): String = "att_1"

        override suspend fun markRead(profile: ServerProfile, target: FastPathTargetSelection) = Unit
    }
}
