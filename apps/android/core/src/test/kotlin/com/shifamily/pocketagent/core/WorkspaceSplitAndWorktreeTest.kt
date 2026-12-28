package com.shifamily.pocketagent.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * Pure-JVM unit tests for PA-413 (Android Batch 8C):
 * - Split-ratio clamping & pane-width resolution
 * - Compact vs expanded vs foldable (including hinge-aware) layout rules
 * - Per-device-class non-secret UI layout preference isolation
 * - `Ctrl+Alt+I` / `Meta+Alt+I` hardware shortcut matching & lock blocking
 * - Inspector generation/scope wipe guards & per-window registry isolation
 * - Worktree create/delete/remote validation, request builders & server error mapping
 * - Worktree inventory merge, create-and-launch 1-flow (`skipPermissions = false`), & stale-delete guards
 * - App Lock & logout memory wipes
 */
class WorkspaceSplitAndWorktreeTest {

    private val standaloneProfile = ServerProfile(
        id = "srv-a",
        name = "Server A",
        urlString = "https://pa-a.local:8443/",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    private val standaloneProfileB = ServerProfile(
        id = "srv-b",
        name = "Server B",
        urlString = "https://pa-b.local:8443",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1_700_000_000_001L,
    )

    private val hubProfile = ServerProfile(
        id = "hub-1",
        name = "Hub",
        urlString = "https://hub.local",
        kind = ServerKind.HUB,
        createdAtEpochMs = 1_700_000_000_002L,
    )

    private val phoneProfile = DeviceLayoutClassifier.classify(windowWidthDp = 412, windowHeightDp = 915)
    private val phoneLandscapeWide = DeviceLayoutClassifier.classify(windowWidthDp = 700, windowHeightDp = 412).copy(
        layoutKind = DeviceLayoutKind.PHONE,
    )
    private val foldClosed = DeviceLayoutClassifier.classify(
        windowWidthDp = 412,
        windowHeightDp = 900,
        hasObservedFoldingFeature = true,
    )
    private val foldOpenFlat = DeviceLayoutClassifier.classify(
        windowWidthDp = 841,
        windowHeightDp = 792,
        foldingFeature = FoldingFeatureSnapshot(
            state = FoldingFeatureState.FLAT,
            orientation = FoldingFeatureOrientation.VERTICAL,
            isSeparating = false,
            hingeLeftDp = 418,
            hingeRightDp = 423,
        ),
    )
    private val foldBookHalf = DeviceLayoutClassifier.classify(
        windowWidthDp = 841,
        windowHeightDp = 792,
        foldingFeature = FoldingFeatureSnapshot(
            state = FoldingFeatureState.HALF_OPENED,
            orientation = FoldingFeatureOrientation.VERTICAL,
            isSeparating = true,
            hingeLeftDp = 410,
            hingeRightDp = 431,
        ),
    )
    private val foldTabletopHalf = DeviceLayoutClassifier.classify(
        windowWidthDp = 841,
        windowHeightDp = 792,
        foldingFeature = FoldingFeatureSnapshot(
            state = FoldingFeatureState.HALF_OPENED,
            orientation = FoldingFeatureOrientation.HORIZONTAL,
            isSeparating = true,
            hingeTopDp = 390,
            hingeBottomDp = 402,
        ),
    )
    private val tabletLandscape = DeviceLayoutClassifier.classify(windowWidthDp = 1280, windowHeightDp = 800)
    private val tabletPortrait = DeviceLayoutClassifier.classify(windowWidthDp = 800, windowHeightDp = 1280)

    private val noopHttp = object : HttpTransport {
        override suspend fun execute(request: HttpRequest): HttpResponse = error("Unexpected HTTP")
    }
    private val noopHeadless = object : HeadlessHttpTransport {
        override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse =
            error("Unexpected headless HTTP: ${request.url}")

        override suspend fun streamSse(
            request: HttpRequest,
            originGuard: OriginGuard,
            maxBytes: Int,
            onLine: (String) -> Boolean,
        ): Int = error("Unexpected SSE")
    }
    private val noopTerminalWs = NativeTerminalWebSocketFactory { _, _, _, _, _, _, _, _, _, _, _ ->
        error("Unexpected WS")
    }

    private fun makeRegistry(initialLocked: Boolean = false): WorkspaceInspectorStoreRegistry =
        WorkspaceInspectorStoreRegistry(
            fileBrowserStoreFactory = { locked ->
                NativeFileBrowserStore(
                    service = NativeFileBrowserClient(transport = noopHttp, cookieHeaderProvider = { null }),
                    initialLocked = locked,
                )
            },
            pairedTerminalStoreFactory = { locked ->
                NativeTerminalStore(
                    service = NativeTerminalClient(
                        transport = noopHeadless,
                        webSocketFactory = noopTerminalWs,
                        cookieHeaderProvider = { null },
                    ),
                    initialLocked = locked,
                )
            },
            initialLocked = initialLocked,
        )

    private fun linkedWorktree(
        cwd: String = "/repo/.worktrees/feat",
        branch: String = "feature/demo",
        hostId: String? = null,
        status: WorktreeGitStatus = WorktreeGitStatus.CLEAN,
        dirtyCount: Int? = null,
        ahead: Int? = null,
        behind: Int? = null,
        occupants: List<WorktreeOccupantInfo> = emptyList(),
        pinned: Boolean = false,
        isMain: Boolean = false,
    ) = WorktreeEntryItem(
        cwd = cwd,
        name = cwd.substringAfterLast('/'),
        workspaceLabel = "repo/.worktrees/feat",
        mainRepoCwd = "/repo",
        hostId = hostId,
        isMainCheckout = isMain,
        gitBranch = branch,
        gitStatus = status,
        dirtyFileCount = dirtyCount,
        aheadCount = ahead,
        behindCount = behind,
        liveOccupants = occupants,
        hasPinnedItems = pinned,
    )

    // ---- 1. Split-Ratio Clamping & Pane Widths ----

    @Test
    fun clampRatioHandlesBoundsAndNonFiniteInputs() {
        assertEquals(WorkspaceSplitLayoutCalculator.DEFAULT_PRIMARY_RATIO, WorkspaceSplitLayoutCalculator.clampRatio(Double.NaN), 1e-9)
        assertEquals(WorkspaceSplitLayoutCalculator.DEFAULT_PRIMARY_RATIO, WorkspaceSplitLayoutCalculator.clampRatio(Double.POSITIVE_INFINITY), 1e-9)
        assertEquals(WorkspaceSplitLayoutCalculator.DEFAULT_PRIMARY_RATIO, WorkspaceSplitLayoutCalculator.clampRatio(Double.NEGATIVE_INFINITY), 1e-9)
        assertEquals(WorkspaceSplitLayoutCalculator.MIN_PRIMARY_RATIO, WorkspaceSplitLayoutCalculator.clampRatio(0.05), 1e-9)
        assertEquals(WorkspaceSplitLayoutCalculator.MIN_PRIMARY_RATIO, WorkspaceSplitLayoutCalculator.clampRatio(-1.0), 1e-9)
        assertEquals(WorkspaceSplitLayoutCalculator.MAX_PRIMARY_RATIO, WorkspaceSplitLayoutCalculator.clampRatio(0.95), 1e-9)
        assertEquals(0.60, WorkspaceSplitLayoutCalculator.clampRatio(0.60), 1e-9)
    }

    @Test
    fun resolvePaneWidthsSumsToTotalAndEnforcesMinimums() {
        val widths = WorkspaceSplitLayoutCalculator.resolvePaneWidths(totalWidthDp = 1000.0, primaryRatio = 0.54)
        assertEquals(1000.0, widths.totalWidthDp, 1e-6)
        assertFalse(widths.hingeAligned)
        assertTrue(widths.primaryWidthDp >= WorkspaceSplitLayoutCalculator.MIN_PRIMARY_PANE_WIDTH_DP)
        assertTrue(widths.inspectorWidthDp >= WorkspaceSplitLayoutCalculator.MIN_INSPECTOR_PANE_WIDTH_DP)

        // Extreme min/max ratios on 600dp container must honor both minimum pane widths (280 & 260).
        val minW = WorkspaceSplitLayoutCalculator.resolvePaneWidths(totalWidthDp = 600.0, primaryRatio = 0.35)
        assertEquals(600.0, minW.totalWidthDp, 1e-6)
        assertTrue(minW.primaryWidthDp >= 280.0)
        assertTrue(minW.inspectorWidthDp >= 260.0)

        val maxW = WorkspaceSplitLayoutCalculator.resolvePaneWidths(totalWidthDp = 600.0, primaryRatio = 0.72)
        assertEquals(600.0, maxW.totalWidthDp, 1e-6)
        assertTrue(maxW.primaryWidthDp >= 280.0)
        assertTrue(maxW.inspectorWidthDp >= 260.0)

        // Invalid / zero widths degrade safely.
        val zero = WorkspaceSplitLayoutCalculator.resolvePaneWidths(totalWidthDp = 0.0, primaryRatio = 0.5)
        assertEquals(0.0, zero.totalWidthDp, 1e-6)
        val nan = WorkspaceSplitLayoutCalculator.resolvePaneWidths(totalWidthDp = Double.NaN, primaryRatio = Double.NaN)
        assertEquals(0.0, nan.totalWidthDp, 1e-6)
    }

    @Test
    fun updatedRatioClampsDragTranslationAndIgnoresNonFinite() {
        val next = WorkspaceSplitLayoutCalculator.updatedRatio(
            startingRatio = 0.50,
            dragTranslationXDp = 100.0,
            totalWidthDp = 1010.0,
            dividerWidthDp = 10.0,
        )
        assertEquals(0.60, next, 1e-6)

        val overMax = WorkspaceSplitLayoutCalculator.updatedRatio(
            startingRatio = 0.65,
            dragTranslationXDp = 500.0,
            totalWidthDp = 1010.0,
        )
        assertEquals(WorkspaceSplitLayoutCalculator.MAX_PRIMARY_RATIO, overMax, 1e-6)

        val underMin = WorkspaceSplitLayoutCalculator.updatedRatio(
            startingRatio = 0.40,
            dragTranslationXDp = -500.0,
            totalWidthDp = 1010.0,
        )
        assertEquals(WorkspaceSplitLayoutCalculator.MIN_PRIMARY_RATIO, underMin, 1e-6)

        assertEquals(
            0.55,
            WorkspaceSplitLayoutCalculator.updatedRatio(0.55, Double.NaN, 1000.0),
            1e-6,
        )
    }

    // ---- 2. Compact vs Expanded vs Foldable Layout Rules ----

    @Test
    fun presentationModeAndAutoCollapseRulesAcrossFormFactors() {
        assertEquals(WorkspaceSplitPresentationMode.SHEET, WorkspaceSplitLayoutCalculator.presentationMode(phoneProfile, 412.0))
        assertEquals(WorkspaceSplitPresentationMode.SHEET, WorkspaceSplitLayoutCalculator.presentationMode(phoneLandscapeWide, 700.0))
        assertEquals(WorkspaceSplitPresentationMode.SHEET, WorkspaceSplitLayoutCalculator.presentationMode(foldClosed, 412.0))
        assertEquals(WorkspaceSplitPresentationMode.SHEET, WorkspaceSplitLayoutCalculator.presentationMode(foldTabletopHalf, 841.0))

        assertEquals(WorkspaceSplitPresentationMode.DOCKED_SIDE_BY_SIDE, WorkspaceSplitLayoutCalculator.presentationMode(foldOpenFlat, 841.0))
        assertEquals(WorkspaceSplitPresentationMode.DOCKED_SIDE_BY_SIDE, WorkspaceSplitLayoutCalculator.presentationMode(foldBookHalf, 841.0))
        assertEquals(WorkspaceSplitPresentationMode.DOCKED_SIDE_BY_SIDE, WorkspaceSplitLayoutCalculator.presentationMode(tabletLandscape, 1280.0))
        assertEquals(WorkspaceSplitPresentationMode.DOCKED_SIDE_BY_SIDE, WorkspaceSplitLayoutCalculator.presentationMode(tabletPortrait, 800.0))
        assertEquals(WorkspaceSplitPresentationMode.DOCKED_SIDE_BY_SIDE, WorkspaceSplitLayoutCalculator.presentationMode(phoneProfile, 720.0, isDesktopOrFreeform = true))

        // Narrow detail column (< 600dp) on tablet/fold collapses to sheet unless outer sidebar collapses first.
        assertEquals(WorkspaceSplitPresentationMode.SHEET, WorkspaceSplitLayoutCalculator.presentationMode(foldOpenFlat, 501.0))
        assertTrue(WorkspaceSplitLayoutCalculator.shouldAutoCollapseOuterSidebarForDocking(foldOpenFlat, false, 501.0))
        assertFalse(WorkspaceSplitLayoutCalculator.shouldAutoCollapseOuterSidebarForDocking(foldOpenFlat, false, 841.0))
        assertFalse(WorkspaceSplitLayoutCalculator.shouldAutoCollapseOuterSidebarForDocking(phoneProfile, false, 412.0))
        assertFalse(WorkspaceSplitLayoutCalculator.shouldAutoCollapseOuterSidebarForDocking(foldTabletopHalf, false, 501.0))
    }

    @Test
    fun resolvePaneWidthsAlignsToSeparatingVerticalHingeOnFoldBookPosture() {
        val bookWidths = WorkspaceSplitLayoutCalculator.resolvePaneWidths(
            totalWidthDp = 841.0,
            primaryRatio = 0.70,
            foldingFeature = foldBookHalf.foldingFeature,
            containerLeftInWindowDp = 0.0,
        )
        assertTrue(bookWidths.hingeAligned)
        assertEquals(841.0, bookWidths.totalWidthDp, 1e-6)
        assertEquals(21.0, bookWidths.dividerWidthDp, 1e-6)
        assertEquals(410.0, bookWidths.primaryWidthDp, 1e-6)
        assertEquals(410.0, bookWidths.inspectorWidthDp, 1e-6)

        // When flat (non-separating), user's dragged ratio is honored instead of forced hinge snap.
        val flatWidths = WorkspaceSplitLayoutCalculator.resolvePaneWidths(
            totalWidthDp = 841.0,
            primaryRatio = 0.68,
            foldingFeature = foldOpenFlat.foldingFeature,
            containerLeftInWindowDp = 0.0,
        )
        assertFalse(flatWidths.hingeAligned)
        assertTrue(flatWidths.primaryWidthDp > 500.0)

        // When container is offset past the hinge (e.g., beside sidebar), hinge alignment falls back safely.
        val offsetWidths = WorkspaceSplitLayoutCalculator.resolvePaneWidths(
            totalWidthDp = 500.0,
            primaryRatio = 0.54,
            foldingFeature = foldBookHalf.foldingFeature,
            containerLeftInWindowDp = 341.0,
        )
        assertFalse(offsetWidths.hingeAligned)
    }

    @Test
    fun deviceClassPreferencesAreIsolatedAndTabsResolveSafely() {
        assertEquals(WorkspaceDeviceClass.DESKTOP, WorkspaceDeviceClass.resolve(phoneProfile, true, 1200.0, 800.0))
        assertEquals(WorkspaceDeviceClass.PHONE, WorkspaceDeviceClass.resolve(phoneProfile, false, 412.0, 915.0))
        assertEquals(WorkspaceDeviceClass.FOLD_CLOSED, WorkspaceDeviceClass.resolve(foldClosed, false, 412.0, 900.0))
        assertEquals(WorkspaceDeviceClass.FOLD_OPEN, WorkspaceDeviceClass.resolve(foldOpenFlat, false, 841.0, 792.0))
        assertEquals(WorkspaceDeviceClass.TABLET_LANDSCAPE, WorkspaceDeviceClass.resolve(tabletLandscape, false, 1280.0, 800.0))
        assertEquals(WorkspaceDeviceClass.TABLET_PORTRAIT, WorkspaceDeviceClass.resolve(tabletPortrait, false, 800.0, 1280.0))

        val prefs = InMemoryWorkspaceSplitPreferenceStore()
        val store = WorkspaceInspectorStore(preferences = prefs, initialDeviceClass = WorkspaceDeviceClass.TABLET_LANDSCAPE)
        store.selectTab(WorkspaceInspectorTab.TERMINAL)
        store.setPrimaryRatio(0.66)

        store.updateDeviceClass(WorkspaceDeviceClass.FOLD_OPEN)
        assertEquals(WorkspaceInspectorTab.DIFF, store.currentState.selectedTab)
        assertEquals(WorkspaceSplitLayoutCalculator.DEFAULT_PRIMARY_RATIO, store.currentState.primaryRatio, 1e-6)
        store.selectTab(WorkspaceInspectorTab.CODE)
        store.setPrimaryRatio(0.45)

        store.updateDeviceClass(WorkspaceDeviceClass.TABLET_LANDSCAPE)
        assertEquals(WorkspaceInspectorTab.TERMINAL, store.currentState.selectedTab)
        assertEquals(0.66, store.currentState.primaryRatio, 1e-6)

        // Tabs fallback
        val plannerTabs = WorkspaceSplitLayoutCalculator.availableTabs(false, false, false, true)
        assertEquals(listOf(WorkspaceInspectorTab.ARTIFACTS), plannerTabs)
        assertEquals(WorkspaceInspectorTab.ARTIFACTS, WorkspaceSplitLayoutCalculator.resolveTab(WorkspaceInspectorTab.DIFF, plannerTabs))
        assertEquals(listOf(WorkspaceInspectorTab.ARTIFACTS), WorkspaceSplitLayoutCalculator.availableTabs(false, false, false, false))
    }

    // ---- 3. Hardware Shortcut (Ctrl+Alt+I) ----

    @Test
    fun hardwareShortcutCtrlAltIMatchesWhenExpandedAndBlockedWhenLocked() {
        val ctrlAltI = HardwareKeyEventInput(HardwareKeyInput.Character("i"), ctrlPressed = true, altPressed = true)
        val metaAltI = HardwareKeyEventInput(HardwareKeyInput.Character("i"), metaPressed = true, altPressed = true)

        assertEquals(
            HardwareKeyAction.ToggleWorkspaceInspector,
            HardwareKeyCatalog.match(ctrlAltI, supportsMultiWindow = true)?.action,
        )
        assertEquals(
            HardwareKeyAction.ToggleWorkspaceInspector,
            HardwareKeyCatalog.match(metaAltI, supportsMultiWindow = true)?.action,
        )
        // Blocked on compact single-window phone, while locked, or on repeat.
        assertNull(HardwareKeyCatalog.match(ctrlAltI, supportsMultiWindow = false))
        assertNull(HardwareKeyCatalog.match(ctrlAltI, supportsMultiWindow = true, isLocked = true))
        assertNull(HardwareKeyCatalog.match(ctrlAltI.copy(repeatCount = 1), supportsMultiWindow = true))
        // Unrelated Alt combos remain rejected.
        assertNull(
            HardwareKeyCatalog.match(
                HardwareKeyEventInput(HardwareKeyInput.Character("c"), ctrlPressed = true, altPressed = true),
                supportsMultiWindow = true,
            ),
        )
    }

    // ---- 4. Inspector Generation Wipe Guards & Per-Window Isolation ----

    @Test
    fun inspectorGenerationAndScopeGuardsDiscardLateShellLaunch() = runBlocking {
        val store = WorkspaceInspectorStore()
        var wipedTerminalCount = 0
        var wipedScopeCount = 0
        store.onPairedTerminalWiped = { wipedTerminalCount += 1 }
        store.onSessionScopeWiped = { wipedScopeCount += 1 }

        store.updateScope("srv-a", null, "sess-1", DiffViewerTargetKind.SESSION, "/repo-1")
        store.openInspector(WorkspaceInspectorTab.TERMINAL)

        val token1 = store.beginAsyncToken("srv-a", null, "sess-1", DiffViewerTargetKind.SESSION)
        assertNotNull(token1)
        assertTrue(store.isTokenCurrent(token1!!))

        // Hydrating cwd for the same session keeps scope valid without bumping generation.
        store.updateScope("srv-a", null, "sess-1", DiffViewerTargetKind.SESSION, "/repo-1")
        assertTrue(store.isTokenCurrent(token1))

        // Switching to a planner chat wipes session scope & paired terminal, invalidating token1.
        assertTrue(store.updateScope("srv-a", null, "chat-2", DiffViewerTargetKind.PLANNER_CHAT, null))
        assertFalse(store.isTokenCurrent(token1))
        assertTrue(wipedScopeCount >= 1)

        // Switching server closes the inspector and wipes all transient state.
        store.openInspector(WorkspaceInspectorTab.DIFF)
        assertTrue(store.updateScope("srv-b", null, "sess-9", DiffViewerTargetKind.SESSION, "/other"))
        assertFalse(store.currentState.isInspectorOpen)

        // Late launchPairedShell arriving after session switch is discarded.
        val deferred = CompletableDeferred<NativeSessionLaunchResult>()
        val fakeLauncher = object : NativeSessionLauncherService {
            override suspend fun fetchLaunchOptions(profile: ServerProfile, hostId: String?, knownHosts: List<FleetHostItem>) =
                error("unused")

            override suspend fun launchCodingSession(
                profile: ServerProfile,
                draft: NativeCodingSessionLaunchDraft,
                agentOption: NativeLaunchAgentOption?,
            ): NativeSessionLaunchResult {
                assertFalse("Paired shell must never skipPermissions", draft.skipPermissions)
                assertEquals("shell", draft.agent)
                assertEquals(FleetSessionTransport.TERMINAL, draft.transport)
                return deferred.await()
            }

            override suspend fun launchPocketChat(profile: ServerProfile, draft: NativePocketChatLaunchDraft, workspaceNameFallback: String?) =
                error("unused")
        }

        store.updateScope("srv-a", null, "sess-1", DiffViewerTargetKind.SESSION, "/repo-1")
        store.openInspector(WorkspaceInspectorTab.TERMINAL)
        val launchJob = async(start = CoroutineStart.UNDISPATCHED) {
            store.launchPairedShell(standaloneProfile, null, "/repo-1", fakeLauncher)
        }
        // Switch session before launch finishes.
        store.updateScope("srv-a", null, "sess-2", DiffViewerTargetKind.SESSION, "/repo-2")
        deferred.complete(
            NativeSessionLaunchResult(
                kind = NativeSessionLaunchKind.CODING_SESSION,
                id = "stale-shell",
                title = "Shell",
                agentDisplayName = "Shell",
                cwd = "/repo-1",
                transport = FleetSessionTransport.TERMINAL,
                hashRoute = "#/s/stale-shell",
            ),
        )
        assertNull(launchJob.await())
        assertNull(store.currentState.pairedTerminal)
        assertTrue(wipedTerminalCount >= 1)

        // Turn completion only refreshes when unlocked & open.
        store.closeInspector()
        store.notifyAdjacentTurnCompleted()
        assertEquals(0, store.currentState.diffAutoRefreshToken)
        store.openInspector(WorkspaceInspectorTab.DIFF)
        store.notifyAdjacentTurnCompleted()
        assertEquals(1, store.currentState.diffAutoRefreshToken)
    }

    @Test
    fun inspectorRegistryIsolatesWindowsAndFansOutSecurityWipes() {
        val registry = makeRegistry()
        val winA = registry.acquireHandle("win-a")
        val winB = registry.acquireHandle("win-b")
        assertEquals(2, registry.activeWindowCount)

        winA.inspectorStore.openInspector(WorkspaceInspectorTab.DIFF)
        winA.inspectorStore.bindPairedTerminal(WorkspacePairedTerminalBinding("sh-a", null, "/a", "A"))
        assertFalse(winB.inspectorStore.currentState.isInspectorOpen)
        assertNull(winB.inspectorStore.currentState.pairedTerminal)

        winB.inspectorStore.openInspector(WorkspaceInspectorTab.CODE)

        // Releasing A leaves B intact.
        registry.releaseHandle("win-a")
        assertEquals(1, registry.activeWindowCount)
        assertFalse(winA.inspectorStore.currentState.isInspectorOpen)
        assertNull(winA.inspectorStore.currentState.pairedTerminal)
        assertTrue(winB.inspectorStore.currentState.isInspectorOpen)

        // App Lock wipes B and blocks reopening while locked.
        registry.setLocked(true)
        assertFalse(winB.inspectorStore.currentState.isInspectorOpen)
        assertTrue(winB.inspectorStore.currentState.wipedBySecurityBoundary)
        assertFalse(winB.inspectorStore.toggleInspector())

        // Unlock allows opening again; server switch & delete wipe.
        registry.setLocked(false)
        assertTrue(winB.inspectorStore.toggleInspector())
        registry.handleServerSwitched()
        assertFalse(winB.inspectorStore.currentState.isInspectorOpen)

        assertTrue(winB.inspectorStore.toggleInspector())
        registry.handleServerDeleted()
        assertFalse(winB.inspectorStore.currentState.isInspectorOpen)
    }

    // ---- 5. Worktree Validation, Request Builders & Error Mapping ----

    @Test
    fun worktreeBranchAndDeleteValidationEnforcesGitAndSafetyRules() {
        // Valid branch names & current mode.
        assertEquals(
            ValidatedWorktreeCreateRequest("/repo", "new", "feature/pa-413"),
            WorktreeRequestValidator.validateCreate("/repo", NativeLaunchBranchMode.NEW, "feature/pa-413"),
        )
        assertEquals(
            ValidatedWorktreeCreateRequest("/repo", "current", null),
            WorktreeRequestValidator.validateCreate("/repo", NativeLaunchBranchMode.CURRENT, null),
        )

        val badBranches = listOf(
            "", "   ", "@", "HEAD", "-flag", "/lead", "trail/", ".hidden", "dot.",
            "ref.lock", "a..b", "a//b", "a@{0}", "a/.b", "a.lock/b", "has space",
            "a~1", "a^2", "a:b", "a?b", "a*b", "a[0]", "a\\b", "bad\u0000name", "x".repeat(201),
        )
        for (bad in badBranches) {
            try {
                WorktreeRequestValidator.validateCreate("/repo", NativeLaunchBranchMode.NEW, bad)
                fail("Expected InvalidRequest for branch '$bad'")
            } catch (_: NativeWorktreeError.InvalidRequest) {
                // expected
            }
        }

        // Delete guards: main checkout, occupied, pinned, mismatched branch name.
        val main = linkedWorktree(isMain = true)
        assertFalse(main.canDeleteLocally)
        try {
            WorktreeRequestValidator.validateDelete(main, "feature/demo")
            fail("Expected NotAWorktree")
        } catch (_: NativeWorktreeError.NotAWorktree) {}

        val occupied = linkedWorktree(
            occupants = listOf(WorktreeOccupantInfo("o1", "s1", "Claude", "Claude", isLive = true)),
        )
        assertFalse(occupied.canDeleteLocally)
        try {
            WorktreeRequestValidator.validateDelete(occupied, "feature/demo")
            fail("Expected WorktreeBusy")
        } catch (_: NativeWorktreeError.WorktreeBusy) {}

        val pinned = linkedWorktree(pinned = true)
        assertFalse(pinned.canDeleteLocally)
        try {
            WorktreeRequestValidator.validateDelete(pinned, "feature/demo")
            fail("Expected WorktreeHasPinned")
        } catch (_: NativeWorktreeError.WorktreeHasPinned) {}

        val clean = linkedWorktree()
        try {
            WorktreeRequestValidator.validateDelete(clean, "wrong-branch")
            fail("Expected InvalidRequest for branch mismatch")
        } catch (_: NativeWorktreeError.InvalidRequest) {}
        assertEquals("/repo/.worktrees/feat", WorktreeRequestValidator.validateDelete(clean, "feature/demo").cwd)

        // Dirty-file warning & ahead/behind labels in destructive confirmation dialog copy.
        val dirty = linkedWorktree(status = WorktreeGitStatus.DIRTY, dirtyCount = 3, ahead = 2, behind = 1)
        assertEquals("↑2 ↓1", dirty.aheadBehindLabel)
        assertTrue(dirty.destructiveDeleteConfirmationMessage.contains("WARNING"))
        assertTrue(dirty.destructiveDeleteConfirmationMessage.contains("3 uncommitted change(s)"))
        assertTrue(dirty.destructiveDeleteConfirmationMessage.contains("↑2 ↓1"))

        // Remote branch validation.
        val remote = WorktreeRemoteBranchRef("origin", "feature/demo")
        try {
            WorktreeRequestValidator.validateDeleteRemote("/repo", remote, "origin/other")
            fail("Expected InvalidRequest")
        } catch (_: NativeWorktreeError.InvalidRequest) {}
        assertEquals(
            ValidatedDeleteRemoteBranchRequest("/repo", "origin", "feature/demo"),
            WorktreeRequestValidator.validateDeleteRemote("/repo", remote, "origin/feature/demo"),
        )
    }

    @Test
    fun worktreeRequestBuildersAndClientEnforceOriginHubPrefixAndErrorCodes() = runBlocking {
        val createReq = NativeWorktreeRequestBuilder.createWorktreeRequest(
            baseUrlString = "https://hub.local:8443/",
            hostId = "host-1",
            payload = ValidatedWorktreeCreateRequest("/repo", "new", "feat/x"),
            cookieHeader = "pa_session=abc",
        )!!
        assertEquals("https://hub.local:8443/h/host-1/api/projects/worktree", createReq.url)
        assertEquals("POST", createReq.method)
        assertEquals("https://hub.local:8443", createReq.headers["Origin"])
        assertEquals("pa_session=abc", createReq.headers["Cookie"])

        // Error mapping
        assertTrue(NativeWorktreeClient.mapServerError(409, "branch_exists", "") is NativeWorktreeError.BranchExists)
        assertTrue(NativeWorktreeClient.mapServerError(409, "worktree_busy", "") is NativeWorktreeError.WorktreeBusy)
        assertTrue(NativeWorktreeClient.mapServerError(409, "worktree_has_pinned", "") is NativeWorktreeError.WorktreeHasPinned)
        assertTrue(NativeWorktreeClient.mapServerError(409, "dirty", "") is NativeWorktreeError.WorktreeDirty)
        assertTrue(NativeWorktreeClient.mapServerError(409, "unmerged", "") is NativeWorktreeError.WorktreeUnmerged)
        assertTrue(NativeWorktreeClient.mapServerError(400, "not_a_worktree", "") is NativeWorktreeError.NotAWorktree)
        assertTrue(NativeWorktreeClient.mapServerError(400, "not_a_repo", "") is NativeWorktreeError.NotAGitRepo)

        // Cross-origin redirect refusal
        val redirectTransport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse =
                throw HeadlessClientError.CrossOriginRedirectRefused

            override suspend fun streamSse(request: HttpRequest, originGuard: OriginGuard, maxBytes: Int, onLine: (String) -> Boolean) = 0
        }
        val redirectClient = NativeWorktreeClient(redirectTransport, cookieHeaderProvider = { "pa=1" })
        try {
            redirectClient.fetchInventory(standaloneProfile, null)
            fail("Expected CrossOriginRedirectRefused")
        } catch (_: NativeWorktreeError.CrossOriginRedirectRefused) {}

        // Raw 302 off-origin header refusal
        val raw302Transport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse =
                HttpResponse(
                    statusCode = 302,
                    body = ByteArray(0),
                    headers = mapOf("Location" to "https://evil.example/steal"),
                )

            override suspend fun streamSse(request: HttpRequest, originGuard: OriginGuard, maxBytes: Int, onLine: (String) -> Boolean) = 0
        }
        val raw302Client = NativeWorktreeClient(raw302Transport, cookieHeaderProvider = { "pa=1" })
        try {
            raw302Client.fetchInventory(standaloneProfile, null)
            fail("Expected CrossOriginRedirectRefused")
        } catch (_: NativeWorktreeError.CrossOriginRedirectRefused) {}

        // Missing cookie -> Unauthorized
        val noCookieClient = NativeWorktreeClient(noopHeadless, cookieHeaderProvider = { null })
        try {
            noCookieClient.fetchInventory(standaloneProfile, null)
            fail("Expected Unauthorized")
        } catch (_: NativeWorktreeError.Unauthorized) {}

        // Inventory merge of /api/projects + /api/workspaces
        val okTransport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse {
                val body = when {
                    request.url.endsWith("/api/workspaces") -> """{"workspaces":[{"path":"/repo","name":"repo","isRoot":true,"isGitRepo":true},{"path":"/fresh-repo","name":"fresh-repo","isRoot":true,"isGitRepo":true},{"path":"/notes","name":"notes","isRoot":true,"isGitRepo":false}]}"""
                    request.url.endsWith("/api/projects") -> """{"projects":[{"cwd":"/repo","name":"repo","workspaceLabel":"repo","isGitRepo":true,"gitBranch":"main","gitStatus":"clean","chats":[],"subagents":[],"queued":[],"worktrees":[{"cwd":"/repo/.worktrees/f1","name":"f1","workspaceLabel":"repo/.worktrees/f1","isGitRepo":true,"gitBranch":"feat/one","gitStatus":"dirty","chats":[{"id":"c1","sessionId":"s1","title":"Fix","agentDisplayName":"Claude","transport":"structured","live":true,"busySince":123}],"subagents":[],"queued":[{"id":"q1"}],"worktrees":[]}]}]}"""
                    else -> """{}"""
                }
                return HttpResponse(
                    statusCode = 200,
                    body = body.toByteArray(Charsets.UTF_8),
                    headers = emptyMap(),
                )
            }

            override suspend fun streamSse(request: HttpRequest, originGuard: OriginGuard, maxBytes: Int, onLine: (String) -> Boolean) = 0
        }
        val client = NativeWorktreeClient(okTransport, cookieHeaderProvider = { "pa=1" })
        val inv = client.fetchInventory(standaloneProfile, null)
        assertEquals(2, inv.repositories.size)
        assertEquals("repo", inv.repositories[0].mainCheckout.name)
        assertEquals(1, inv.repositories[0].worktrees.size)
        val wt = inv.repositories[0].worktrees[0]
        assertEquals("feat/one", wt.displayBranchName)
        assertTrue(wt.isDirty)
        assertTrue(wt.isOccupied)
        assertEquals(1, wt.safeQueuedCount)
        assertEquals("fresh-repo", inv.repositories[1].mainCheckout.name)
    }

    // ---- 6. Stale-Delete Guards, Create & Launch, and App Lock Wipe ----

    @Test
    fun worktreeStoreCreateAndLaunchStaleDeleteGuardsAndAppLockWipe() = runBlocking {
        var deleteDeferred: CompletableDeferred<WorktreeDeleteResult>? = null
        var deleteCalls = 0
        val cleanWt = linkedWorktree(cwd = "/repo/.worktrees/f1", branch = "feat/one", hostId = "h1")
        val dirtyWt = cleanWt.copy(gitStatus = WorktreeGitStatus.DIRTY, dirtyFileCount = 2)
        var currentInventory = listOf(
            WorktreeRepositoryGroup(
                mainCheckout = linkedWorktree(cwd = "/repo", branch = "main", hostId = "h1", isMain = true),
                worktrees = listOf(cleanWt),
            ),
        )

        val fakeService = object : NativeWorktreeService {
            override suspend fun fetchInventory(profile: ServerProfile, hostId: String?): WorktreeInventorySnapshot =
                WorktreeInventorySnapshot(hostId = hostId, repositories = currentInventory)

            override suspend fun createWorktree(
                profile: ServerProfile,
                hostId: String?,
                request: ValidatedWorktreeCreateRequest,
            ): WorktreeCreateResult = WorktreeCreateResult(
                cwd = "/repo/.worktrees/${request.branchName ?: "auto"}",
                branch = request.branchName ?: "auto-branch",
            )

            override suspend fun deleteWorktree(
                profile: ServerProfile,
                hostId: String?,
                request: ValidatedWorktreeDeleteRequest,
            ): WorktreeDeleteResult {
                deleteCalls += 1
                return deleteDeferred?.await() ?: WorktreeDeleteResult(
                    ok = true,
                    branch = "feat/one",
                    mainCwd = "/repo",
                    remote = WorktreeRemoteBranchRef("origin", "feat/one"),
                )
            }

            override suspend fun deleteRemoteBranch(
                profile: ServerProfile,
                hostId: String?,
                request: ValidatedDeleteRemoteBranchRequest,
            ) {}
        }

        val fakeLauncher = object : NativeSessionLauncherService {
            override suspend fun fetchLaunchOptions(profile: ServerProfile, hostId: String?, knownHosts: List<FleetHostItem>) =
                NativeLaunchOptionsSnapshot(
                    hosts = listOf(
                        FleetHostItem(id = "h1", label = "Host 1", online = true, isDefault = true),
                        FleetHostItem(id = "h2", label = "Host 2", online = true),
                    ),
                    selectedHostId = hostId ?: "h1",
                )

            override suspend fun launchCodingSession(
                profile: ServerProfile,
                draft: NativeCodingSessionLaunchDraft,
                agentOption: NativeLaunchAgentOption?,
            ): NativeSessionLaunchResult {
                assertFalse("Create & launch must keep skipPermissions = false", draft.skipPermissions)
                return NativeSessionLaunchResult(
                    kind = NativeSessionLaunchKind.CODING_SESSION,
                    id = "sess-new",
                    hostId = draft.hostId,
                    title = "New",
                    agentDisplayName = "Claude",
                    cwd = draft.cwd,
                    transport = draft.transport,
                    hashRoute = "#/s/sess-new",
                )
            }

            override suspend fun launchPocketChat(profile: ServerProfile, draft: NativePocketChatLaunchDraft, workspaceNameFallback: String?) =
                error("unused")
        }

        val store = NativeWorktreeManagerStore(service = fakeService, launcherService = fakeLauncher)
        store.refresh(hubProfile, "h1")
        assertEquals("h1", store.currentState.selectedHostId)
        assertEquals(1, store.currentState.repositories.size)

        // Create & launch 1-flow (keeps created worktree in overlay even when /api/projects doesn't list it yet).
        val agent = NativeLaunchAgentOption(id = "claude", displayName = "Claude")
        val created = store.createWorktree(
            profile = hubProfile,
            hostId = "h1",
            projectCwd = "/repo",
            branchMode = NativeLaunchBranchMode.NEW,
            branchName = "feat-two",
            launchAgent = agent,
        )
        assertNotNull(created)
        assertEquals("sess-new", created!!.launchedSession?.id)
        assertTrue(store.currentState.repositories[0].worktrees.any { it.gitBranch == "feat-two" })

        // Stale-delete guard 1: worktree turns dirty between opening confirmation & confirming.
        store.requestDeleteConfirmation(cleanWt)
        assertNotNull(store.currentState.entryPendingDeleteConfirmation)
        currentInventory = listOf(
            WorktreeRepositoryGroup(
                mainCheckout = linkedWorktree(cwd = "/repo", branch = "main", hostId = "h1", isMain = true),
                worktrees = listOf(dirtyWt),
            ),
        )
        store.refresh(hubProfile, "h1")
        assertNull("Dirty state change must dismiss stale pending delete confirmation", store.currentState.entryPendingDeleteConfirmation)
        val blockedByDirty = store.confirmDeleteWorktree(cleanWt, "feat/one", hubProfile, "h1")
        assertFalse(blockedByDirty)
        assertEquals(0, deleteCalls)

        // Stale-delete guard 2: server switch mid-flight discards remote-branch offer.
        deleteDeferred = CompletableDeferred()
        store.requestDeleteConfirmation(dirtyWt)
        val deleteJob = async(start = CoroutineStart.UNDISPATCHED) {
            store.confirmDeleteWorktree(dirtyWt, "feat/one", hubProfile, "h1")
        }
        store.handleServerSwitched()
        deleteDeferred.complete(
            WorktreeDeleteResult(
                ok = true,
                branch = "feat/one",
                mainCwd = "/repo",
                remote = WorktreeRemoteBranchRef("origin", "feat/one"),
            ),
        )
        assertFalse(deleteJob.await())
        assertNull("Stale delete response must NEVER surface a remote-branch offer", store.currentState.pendingRemoteBranchOffer)
        assertNull(store.currentState.statusMessage)

        // Stale-delete guard 3: cross-profile remote offer refused.
        val crossOffer = PendingRemoteBranchDeletionOffer(
            profileId = standaloneProfile.id,
            hostId = null,
            mainCwd = "/repo",
            localBranch = "feat/one",
            remote = WorktreeRemoteBranchRef("origin", "feat/one"),
        )
        assertFalse(store.confirmDeleteRemoteBranch(crossOffer, "origin/feat/one", standaloneProfileB))

        // App Lock wipes everything and denies mutations.
        assertFalse(AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked = true))
        assertFalse(AppLockPolicy.allowsWorktreeManagerPresentation(isLocked = true))
        assertFalse(AppLockPolicy.allowsWorktreeNetworkActivity(isLocked = true))
        assertFalse(AppLockPolicy.allowsWorktreeMutation(isLocked = true))
        assertTrue(AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked = false))
        assertTrue(AppLockPolicy.allowsWorktreeMutation(isLocked = false))

        store.refresh(hubProfile, "h1")
        store.requestDeleteConfirmation(dirtyWt)
        store.setLocked(true)
        assertTrue(store.currentState.repositories.isEmpty())
        assertNull(store.currentState.entryPendingDeleteConfirmation)
        assertNull(store.currentState.pendingRemoteBranchOffer)
        assertNull(store.currentState.selectedHostId)
        assertNull(store.createWorktree(hubProfile, "h1", "/repo", NativeLaunchBranchMode.NEW, "feat-locked"))
    }

    // ---- 7. Hardware Keyboard Focus Target & Routing Policy (PA-413 Rework) ----

    @Test
    fun hardwareKeyRouterPolicyRoutesByLiveFocusTargetAcrossPrimaryPairedAndTextInput() {
        // 1) Primary terminal + inspector paired shell focused -> terminal keys route strictly to paired terminal.
        val pairedFocusWithPrimaryTerm = HardwareKeyRouterPolicy.resolveFocusTarget(
            isLocked = false,
            isFastPathNativeSurface = true,
            hasPrimaryNativeTerminal = true,
            isPrimaryTerminalSelectionMode = false,
            isPrimaryTerminalViewFocused = false,
            isInspectorOpen = true,
            isInspectorTerminalTabActive = true,
            hasBoundPairedTerminal = true,
            isPairedTerminalSelectionMode = false,
            isPairedTerminalViewFocused = true,
            isInspectorTextInputFocused = false,
            isWebTerminalFocused = false,
        )
        assertEquals(HardwareKeyFocusTarget.INSPECTOR_PAIRED_TERMINAL, pairedFocusWithPrimaryTerm)
        assertTrue(HardwareKeyRouterPolicy.isTerminalFocused(pairedFocusWithPrimaryTerm))

        val ctrlC = HardwareKeyEventInput(HardwareKeyInput.Character("c"), ctrlPressed = true)
        val esc = HardwareKeyEventInput(HardwareKeyInput.Escape)
        val ctrlR = HardwareKeyEventInput(HardwareKeyInput.Character("r"), ctrlPressed = true)
        val ctrlK = HardwareKeyEventInput(HardwareKeyInput.Character("k"), ctrlPressed = true)
        val ctrlLeftBracket = HardwareKeyEventInput(HardwareKeyInput.Character("["), ctrlPressed = true)
        val ctrlAltI = HardwareKeyEventInput(HardwareKeyInput.Character("i"), ctrlPressed = true, altPressed = true)
        val ctrlShiftL = HardwareKeyEventInput(HardwareKeyInput.Character("l"), ctrlPressed = true, shiftPressed = true)
        val ctrlShiftF = HardwareKeyEventInput(HardwareKeyInput.Character("f"), ctrlPressed = true, shiftPressed = true)

        for (event in listOf(ctrlC, esc, ctrlR, ctrlK, ctrlLeftBracket)) {
            val routed = HardwareKeyRouterPolicy.routeEvent(
                event = event,
                focusTarget = pairedFocusWithPrimaryTerm,
                supportsMultiWindow = true,
                isAppLockEnabled = true,
            )
            assertNotNull("Expected match for $event", routed)
            assertEquals(
                "Paired shell focused must route $event to INSPECTOR_PAIRED_TERMINAL, not primary",
                HardwareKeyDispatchTarget.INSPECTOR_PAIRED_TERMINAL,
                routed!!.dispatchTarget,
            )
        }
        assertEquals(
            HardwareKeyDispatchTarget.SHELL,
            HardwareKeyRouterPolicy.routeEvent(ctrlAltI, pairedFocusWithPrimaryTerm, supportsMultiWindow = true)?.dispatchTarget,
        )
        assertEquals(
            HardwareKeyDispatchTarget.SHELL,
            HardwareKeyRouterPolicy.routeEvent(ctrlShiftL, pairedFocusWithPrimaryTerm, supportsMultiWindow = true, isAppLockEnabled = true)?.dispatchTarget,
        )

        // 2) Primary CHAT (no primary terminal) + inspector paired shell focused -> Ctrl+R/K/[/Esc/C go to paired shell, NOT app/WebView.
        val pairedFocusWithPrimaryChat = HardwareKeyRouterPolicy.resolveFocusTarget(
            isLocked = false,
            isFastPathNativeSurface = true,
            hasPrimaryNativeTerminal = false,
            isPrimaryTerminalSelectionMode = false,
            isPrimaryTerminalViewFocused = false,
            isInspectorOpen = true,
            isInspectorTerminalTabActive = true,
            hasBoundPairedTerminal = true,
            isPairedTerminalSelectionMode = false,
            isPairedTerminalViewFocused = true,
            isInspectorTextInputFocused = false,
            isWebTerminalFocused = false,
        )
        assertEquals(HardwareKeyFocusTarget.INSPECTOR_PAIRED_TERMINAL, pairedFocusWithPrimaryChat)
        val routedCtrlR = HardwareKeyRouterPolicy.routeEvent(ctrlR, pairedFocusWithPrimaryChat, supportsMultiWindow = true)
        assertNotNull(routedCtrlR)
        assertEquals("ctrl-r-history", routedCtrlR!!.spec.id)
        assertEquals(HardwareKeyDispatchTarget.INSPECTOR_PAIRED_TERMINAL, routedCtrlR.dispatchTarget)
        assertEquals(
            HardwareKeyDispatchTarget.INSPECTOR_PAIRED_TERMINAL,
            HardwareKeyRouterPolicy.routeEvent(ctrlK, pairedFocusWithPrimaryChat, supportsMultiWindow = true)?.dispatchTarget,
        )
        assertEquals(
            HardwareKeyDispatchTarget.INSPECTOR_PAIRED_TERMINAL,
            HardwareKeyRouterPolicy.routeEvent(ctrlLeftBracket, pairedFocusWithPrimaryChat, supportsMultiWindow = true)?.dispatchTarget,
        )
        assertEquals(
            HardwareKeyDispatchTarget.INSPECTOR_PAIRED_TERMINAL,
            HardwareKeyRouterPolicy.routeEvent(esc, pairedFocusWithPrimaryChat, supportsMultiWindow = true)?.dispatchTarget,
        )

        // 3) Primary terminal focused while inspector is open -> routes to PRIMARY_NATIVE_TERMINAL.
        val primaryFocusWithInspectorOpen = HardwareKeyRouterPolicy.resolveFocusTarget(
            isLocked = false,
            isFastPathNativeSurface = true,
            hasPrimaryNativeTerminal = true,
            isPrimaryTerminalSelectionMode = false,
            isPrimaryTerminalViewFocused = true,
            isInspectorOpen = true,
            isInspectorTerminalTabActive = true,
            hasBoundPairedTerminal = true,
            isPairedTerminalSelectionMode = false,
            isPairedTerminalViewFocused = false,
            isInspectorTextInputFocused = false,
            isWebTerminalFocused = false,
        )
        assertEquals(HardwareKeyFocusTarget.PRIMARY_NATIVE_TERMINAL, primaryFocusWithInspectorOpen)
        assertEquals(
            HardwareKeyDispatchTarget.PRIMARY_NATIVE_TERMINAL,
            HardwareKeyRouterPolicy.routeEvent(ctrlC, primaryFocusWithInspectorOpen, supportsMultiWindow = true)?.dispatchTarget,
        )

        // 4) Inspector text field (e.g. Code Reader search) focused -> do NOT intercept typing/nav shortcuts.
        val inspectorTextFocus = HardwareKeyRouterPolicy.resolveFocusTarget(
            isLocked = false,
            isFastPathNativeSurface = true,
            hasPrimaryNativeTerminal = true,
            isPrimaryTerminalSelectionMode = false,
            isPrimaryTerminalViewFocused = false,
            isInspectorOpen = true,
            isInspectorTerminalTabActive = false,
            hasBoundPairedTerminal = true,
            isPairedTerminalSelectionMode = false,
            isPairedTerminalViewFocused = false,
            isInspectorTextInputFocused = true,
            isWebTerminalFocused = false,
        )
        assertEquals(HardwareKeyFocusTarget.INSPECTOR_TEXT_INPUT, inspectorTextFocus)
        assertFalse(HardwareKeyRouterPolicy.isTerminalFocused(inspectorTextFocus))
        // Ctrl+C must NOT be intercepted so standard clipboard copy works inside text input.
        assertNull(HardwareKeyRouterPolicy.routeEvent(ctrlC, inspectorTextFocus, supportsMultiWindow = true))
        for (passThroughEvent in listOf(esc, ctrlR, ctrlK, ctrlLeftBracket, ctrlShiftF)) {
            assertEquals(
                "Inspector text input must pass through $passThroughEvent",
                HardwareKeyDispatchTarget.PASS_THROUGH_TO_FOCUSED_VIEW,
                HardwareKeyRouterPolicy.routeEvent(passThroughEvent, inspectorTextFocus, supportsMultiWindow = true)?.dispatchTarget,
            )
        }
        assertEquals(
            HardwareKeyDispatchTarget.SHELL,
            HardwareKeyRouterPolicy.routeEvent(ctrlAltI, inspectorTextFocus, supportsMultiWindow = true)?.dispatchTarget,
        )

        // 5) Paired terminal in selection mode or App Lock active -> never routes terminal input.
        val pairedInSelection = HardwareKeyRouterPolicy.resolveFocusTarget(
            isLocked = false,
            isFastPathNativeSurface = true,
            hasPrimaryNativeTerminal = false,
            isPrimaryTerminalSelectionMode = false,
            isPrimaryTerminalViewFocused = false,
            isInspectorOpen = true,
            isInspectorTerminalTabActive = true,
            hasBoundPairedTerminal = true,
            isPairedTerminalSelectionMode = true,
            isPairedTerminalViewFocused = true,
            isInspectorTextInputFocused = false,
            isWebTerminalFocused = false,
        )
        assertEquals(HardwareKeyFocusTarget.SHELL_OR_WEB, pairedInSelection)
        val lockedFocus = HardwareKeyRouterPolicy.resolveFocusTarget(
            isLocked = true,
            isFastPathNativeSurface = true,
            hasPrimaryNativeTerminal = true,
            isPrimaryTerminalSelectionMode = false,
            isPrimaryTerminalViewFocused = true,
            isInspectorOpen = true,
            isInspectorTerminalTabActive = true,
            hasBoundPairedTerminal = true,
            isPairedTerminalSelectionMode = false,
            isPairedTerminalViewFocused = true,
            isInspectorTextInputFocused = false,
            isWebTerminalFocused = false,
        )
        assertEquals(HardwareKeyFocusTarget.SHELL_OR_WEB, lockedFocus)
        assertNull(HardwareKeyRouterPolicy.routeEvent(ctrlC, pairedFocusWithPrimaryTerm, supportsMultiWindow = true, isLocked = true))
    }

    @Test
    fun inspectorStoreClearsFocusFlagsAndCancelsOrphanedPairedShellOnStaleLaunch() = runBlocking {
        val store = WorkspaceInspectorStore(preferences = InMemoryWorkspaceSplitPreferenceStore())
        store.updateScope(standaloneProfile.id, null, "sess-1", DiffViewerTargetKind.SESSION, "/repo")
        store.openInspector(WorkspaceInspectorTab.TERMINAL)
        // Without a bound paired terminal, paired focus stays false.
        store.setPairedTerminalFocused(true)
        assertFalse(store.currentState.isPairedTerminalFocused)

        store.bindPairedTerminal(
            WorkspacePairedTerminalBinding(
                sessionId = "shell-1",
                hostId = null,
                cwd = "/repo",
                title = "Shell",
            ),
        )
        store.setPairedTerminalFocused(true)
        assertTrue(store.currentState.isPairedTerminalFocused)

        // Toggling inspector closed clears focus flags immediately.
        assertFalse(store.toggleInspector())
        assertFalse(store.currentState.isPairedTerminalFocused)
        store.openInspector(WorkspaceInspectorTab.TERMINAL)
        store.setPairedTerminalFocused(true)
        assertTrue(store.currentState.isPairedTerminalFocused)

        // Switching tab clears paired terminal focus.
        store.selectTab(WorkspaceInspectorTab.CODE)
        assertFalse(store.currentState.isPairedTerminalFocused)
        store.setInspectorTextInputFocused(true)
        assertTrue(store.currentState.isInspectorTextInputFocused)

        // Closing inspector clears text input focus.
        store.closeInspector()
        assertFalse(store.currentState.isInspectorTextInputFocused)

        // Stale paired shell launch after session switch while unlocked cancels the orphaned shell.
        store.openInspector(WorkspaceInspectorTab.TERMINAL)
        val launchGate1 = CompletableDeferred<NativeSessionLaunchResult>()
        val launcher1 = object : NativeSessionLauncherService {
            override suspend fun fetchLaunchOptions(profile: ServerProfile, hostId: String?, knownHosts: List<FleetHostItem>) =
                NativeLaunchOptionsSnapshot()

            override suspend fun launchCodingSession(
                profile: ServerProfile,
                draft: NativeCodingSessionLaunchDraft,
                agentOption: NativeLaunchAgentOption?,
            ): NativeSessionLaunchResult = launchGate1.await()

            override suspend fun launchPocketChat(profile: ServerProfile, draft: NativePocketChatLaunchDraft, workspaceNameFallback: String?) =
                error("unused")
        }
        val cancelledSessions = mutableListOf<Triple<String, String?, String>>()
        val staleJob = async(start = CoroutineStart.UNDISPATCHED) {
            store.launchPairedShell(
                profile = standaloneProfile,
                hostId = null,
                cwd = "/repo",
                launcher = launcher1,
                onCancelOrphanedSession = { p, hId, sId ->
                    cancelledSessions.add(Triple(p.id, hId, sId))
                },
            )
        }
        // Switch session before launch finishes -> generation bumps while unlocked/authenticated.
        store.updateScope(standaloneProfile.id, null, "sess-2", DiffViewerTargetKind.SESSION, "/repo-other")
        launchGate1.complete(
            NativeSessionLaunchResult(
                kind = NativeSessionLaunchKind.CODING_SESSION,
                id = "orphan-shell-1",
                hostId = null,
                title = "Shell",
                agentDisplayName = "Shell",
                cwd = "/repo",
                transport = FleetSessionTransport.TERMINAL,
                hashRoute = "#/s/orphan-shell-1",
            ),
        )
        assertNull(staleJob.await())
        assertNull(store.currentState.pairedTerminal)
        assertEquals(listOf(Triple(standaloneProfile.id, null, "orphan-shell-1")), cancelledSessions)

        // Stale launch after App Lock must NOT issue any network cancellation request.
        cancelledSessions.clear()
        val launchGate2 = CompletableDeferred<NativeSessionLaunchResult>()
        val launcher2 = object : NativeSessionLauncherService {
            override suspend fun fetchLaunchOptions(profile: ServerProfile, hostId: String?, knownHosts: List<FleetHostItem>) =
                NativeLaunchOptionsSnapshot()

            override suspend fun launchCodingSession(
                profile: ServerProfile,
                draft: NativeCodingSessionLaunchDraft,
                agentOption: NativeLaunchAgentOption?,
            ): NativeSessionLaunchResult = launchGate2.await()

            override suspend fun launchPocketChat(profile: ServerProfile, draft: NativePocketChatLaunchDraft, workspaceNameFallback: String?) =
                error("unused")
        }
        val lockedJob = async(start = CoroutineStart.UNDISPATCHED) {
            store.launchPairedShell(
                profile = standaloneProfile,
                hostId = null,
                cwd = "/repo-other",
                launcher = launcher2,
                onCancelOrphanedSession = { p, hId, sId ->
                    cancelledSessions.add(Triple(p.id, hId, sId))
                },
            )
        }
        store.setLocked(true)
        launchGate2.complete(
            NativeSessionLaunchResult(
                kind = NativeSessionLaunchKind.CODING_SESSION,
                id = "locked-shell-2",
                hostId = null,
                title = "Shell",
                agentDisplayName = "Shell",
                cwd = "/repo-other",
                transport = FleetSessionTransport.TERMINAL,
                hashRoute = "#/s/locked-shell-2",
            ),
        )
        assertNull(lockedJob.await())
        assertTrue("Locked store must never invoke orphaned-session network cleanup", cancelledSessions.isEmpty())
    }

    @Test
    fun worktreeMinorFixesDecodeErrorRetryLaunchAndUnpushedLabel() = runBlocking {
        // (a) Malformed /api/projects payload surfaces DecodingError instead of silent empty list.
        val badProjectsTransport = object : HeadlessHttpTransport {
            override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse {
                val body = when {
                    request.url.endsWith("/api/workspaces") -> """{"workspaces":[]}"""
                    request.url.endsWith("/api/projects") -> """{"unexpected":true}"""
                    else -> """{}"""
                }
                return HttpResponse(statusCode = 200, body = body.toByteArray(Charsets.UTF_8), headers = emptyMap())
            }

            override suspend fun streamSse(request: HttpRequest, originGuard: OriginGuard, maxBytes: Int, onLine: (String) -> Boolean) = 0
        }
        val badClient = NativeWorktreeClient(badProjectsTransport, cookieHeaderProvider = { "pa=1" })
        try {
            badClient.fetchInventory(standaloneProfile, null)
            fail("Expected DecodingError on malformed /api/projects JSON")
        } catch (err: NativeWorktreeError.DecodingError) {
            assertTrue(err.userMessage.contains("projects list", ignoreCase = true))
        }
        val errStore = NativeWorktreeManagerStore(service = badClient)
        errStore.refresh(standaloneProfile, null)
        assertTrue(errStore.currentState.repositories.isEmpty())
        assertNotNull(errStore.currentState.errorMessage)
        assertTrue(errStore.currentState.errorMessage!!.contains("projects list", ignoreCase = true))

        // (b) Create succeeds + launch fails -> records pendingLaunchRetry and retry launches WITHOUT re-creating worktree.
        var createCalls = 0
        var launchAttempts = 0
        val repo = WorktreeRepositoryGroup(
            mainCheckout = linkedWorktree(cwd = "/repo", branch = "main", isMain = true),
            worktrees = emptyList(),
        )
        val retryService = object : NativeWorktreeService {
            override suspend fun fetchInventory(profile: ServerProfile, hostId: String?) =
                WorktreeInventorySnapshot(hostId = hostId, repositories = listOf(repo))

            override suspend fun createWorktree(
                profile: ServerProfile,
                hostId: String?,
                request: ValidatedWorktreeCreateRequest,
            ): WorktreeCreateResult {
                createCalls += 1
                if (createCalls > 1) throw NativeWorktreeError.BranchExists("Branch already exists.")
                return WorktreeCreateResult(cwd = "/repo/.worktrees/feat-retry", branch = request.branchName!!)
            }

            override suspend fun deleteWorktree(profile: ServerProfile, hostId: String?, request: ValidatedWorktreeDeleteRequest) =
                error("unused")

            override suspend fun deleteRemoteBranch(profile: ServerProfile, hostId: String?, request: ValidatedDeleteRemoteBranchRequest) =
                error("unused")
        }
        val flakyLauncher = object : NativeSessionLauncherService {
            override suspend fun fetchLaunchOptions(profile: ServerProfile, hostId: String?, knownHosts: List<FleetHostItem>) =
                NativeLaunchOptionsSnapshot()

            override suspend fun launchCodingSession(
                profile: ServerProfile,
                draft: NativeCodingSessionLaunchDraft,
                agentOption: NativeLaunchAgentOption?,
            ): NativeSessionLaunchResult {
                assertFalse("Retry launch must keep skipPermissions = false", draft.skipPermissions)
                launchAttempts += 1
                if (launchAttempts == 1) {
                    throw NativeSessionLauncherError.ServerError(503, "Temporary launcher failure")
                }
                return NativeSessionLaunchResult(
                    kind = NativeSessionLaunchKind.CODING_SESSION,
                    id = "sess-retried",
                    hostId = draft.hostId,
                    title = "Retried",
                    agentDisplayName = "Claude",
                    cwd = draft.cwd,
                    transport = draft.transport,
                    hashRoute = "#/s/sess-retried",
                )
            }

            override suspend fun launchPocketChat(profile: ServerProfile, draft: NativePocketChatLaunchDraft, workspaceNameFallback: String?) =
                error("unused")
        }
        val retryStore = NativeWorktreeManagerStore(service = retryService, launcherService = flakyLauncher)
        retryStore.refresh(standaloneProfile, null)
        val agent = NativeLaunchAgentOption(id = "claude", displayName = "Claude")

        val firstAttempt = retryStore.createWorktree(
            profile = standaloneProfile,
            hostId = null,
            projectCwd = "/repo",
            branchMode = NativeLaunchBranchMode.NEW,
            branchName = "feat-retry",
            launchAgent = agent,
        )
        assertNull(firstAttempt)
        assertEquals(1, createCalls)
        assertNotNull("Failed launch after create must record pendingLaunchRetry", retryStore.currentState.pendingLaunchRetry)
        assertEquals("feat-retry", retryStore.currentState.pendingLaunchRetry?.worktree?.branch)
        assertTrue(
            "Newly created worktree should appear immediately in repositories",
            retryStore.currentState.repositories[0].worktrees.any { it.gitBranch == "feat-retry" },
        )

        // Retrying createWorktree with the same branch automatically does launch-only without hitting branch_exists!
        val secondAttempt = retryStore.createWorktree(
            profile = standaloneProfile,
            hostId = null,
            projectCwd = "/repo",
            branchMode = NativeLaunchBranchMode.NEW,
            branchName = "feat-retry",
            launchAgent = agent,
        )
        assertNotNull(secondAttempt)
        assertEquals(1, createCalls)
        assertEquals(2, launchAttempts)
        assertEquals("sess-retried", secondAttempt!!.launchedSession?.id)
        assertNull(retryStore.currentState.pendingLaunchRetry)

        // (d) UNPUSHED status without numeric counts hides redundant ahead/behind pill while keeping delete warning.
        val unpushedNoCounts = linkedWorktree(status = WorktreeGitStatus.UNPUSHED, ahead = null, behind = null)
        assertEquals("Unpushed", unpushedNoCounts.gitStatus.displayLabel)
        assertNull(unpushedNoCounts.aheadBehindLabel)
        assertTrue(unpushedNoCounts.destructiveDeleteConfirmationMessage.contains("unpushed commits"))
    }
}
