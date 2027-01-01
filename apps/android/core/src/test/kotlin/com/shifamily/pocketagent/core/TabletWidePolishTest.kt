package com.shifamily.pocketagent.core

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure-JVM unit tests for PA-454 Android wide-tablet polish:
 * - All 19 wide-tablet hardware keyboard shortcuts (Ctrl primary + Meta alias, App Lock,
 *   terminal & text-field focus rules, HUD exposure).
 * - Android 14+ Predictive Back precedence (`PredictiveBackPolicy.evaluateWideTablet`).
 * - Pooled store survival across fold/unfold & split-screen compact transitions
 *   (`TabletWideLayoutPolicy.usesSessionTabPool`).
 * - 10 open tabs + streaming stress behavior on `SessionTabStore`.
 */
class TabletWidePolishTest {

    private val profile = ServerProfile(
        id = "srv-tablet",
        name = "Tablet Test Server",
        urlString = "https://pa-tablet.local",
        kind = ServerKind.STANDALONE,
        createdAtEpochMs = 1_700_000_000_000L,
    )

    private val noopHeadless = object : HeadlessHttpTransport {
        override suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse =
            error("Unexpected headless HTTP")

        override suspend fun streamSse(
            request: HttpRequest,
            originGuard: OriginGuard,
            maxBytes: Int,
            onLine: (String) -> Boolean,
        ): Int = error("Unexpected SSE")
    }

    private val noopHttp = object : HttpTransport {
        override suspend fun execute(request: HttpRequest): HttpResponse = error("Unexpected HTTP")
    }

    private val noopChatService = object : NativeChatService {
        override suspend fun fetchHistory(profile: ServerProfile, target: FastPathTargetSelection) =
            emptyList<NativeChatEvent>()

        override suspend fun subscribePlannerEvents(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            onEvent: (NativeChatEvent) -> Unit,
        ) {}

        override suspend fun sendPlannerMessage(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            content: String,
            attachmentIds: List<String>,
            onEvent: (NativeChatEvent) -> Unit,
        ) {}

        override suspend fun queuePlannerMessage(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            content: String,
            attachmentIds: List<String>,
        ) = 0

        override suspend fun resolvePlannerApproval(
            profile: ServerProfile,
            chatId: String,
            hostId: String?,
            approvalId: String,
            choice: NativeChatApprovalChoice,
            onEvent: (NativeChatEvent) -> Unit,
        ) {}

        override suspend fun interruptPlannerChat(profile: ServerProfile, chatId: String, hostId: String?) {}

        override suspend fun resolveSessionPermission(
            profile: ServerProfile,
            sessionId: String,
            hostId: String?,
            requestId: String,
            choice: NativeChatApprovalChoice,
        ) {}

        override suspend fun connectStructuredSession(
            profile: ServerProfile,
            sessionId: String,
            hostId: String?,
            afterSeq: Int?,
            epoch: String?,
            onFrame: (NativeStructuredWSFrame) -> Unit,
            onClosed: (NativeChatError?) -> Unit,
        ): NativeStructuredSessionSocket = error("Unexpected WS")

        override suspend fun uploadAttachment(
            profile: ServerProfile,
            hostId: String?,
            fileName: String,
            mimeType: String,
            bytes: ByteArray,
        ) = "att-1"

        override suspend fun markRead(profile: ServerProfile, target: FastPathTargetSelection) {}
    }

    private val noopTerminalWs = NativeTerminalWebSocketFactory { _, _, _, _, _, _, _, _, _, _, _ ->
        error("Unexpected terminal WS")
    }

    private fun makeTabStore(
        scope: CoroutineScope,
        chatService: NativeChatService = noopChatService,
    ): SessionTabStore = SessionTabStore(
        chatStoreFactory = { locked, queueStore ->
            NativeChatStore(
                service = chatService,
                initialLocked = locked,
                promptQueueStore = queueStore,
                scope = scope,
            )
        },
        terminalStoreFactory = { locked ->
            NativeTerminalStore(
                service = NativeTerminalClient(
                    transport = noopHeadless,
                    webSocketFactory = noopTerminalWs,
                    cookieHeaderProvider = { null },
                ),
                initialLocked = locked,
                scope = scope,
            )
        },
        notesStoreFactory = { locked ->
            NativeNotesBrowserStore(
                service = NativeNotesClient(transport = noopHttp, cookieHeaderProvider = { null }),
                offlineCache = null,
                initialLocked = locked,
                scope = scope,
            )
        },
        annotationsStoreFactory = { locked ->
            NativeAnnotationsStore(
                service = NativeAnnotationsClient(transport = noopHttp, cookieHeaderProvider = { null }),
                initialLocked = locked,
            )
        },
        docWorkspacesStoreFactory = { locked ->
            NativeDocWorkspacesStore(
                service = NativeDocWorkspacesClient(transport = noopHttp, cookieHeaderProvider = { null }),
                initialLocked = locked,
                scope = scope,
            )
        },
        scope = scope,
    )

    private fun coding(id: String) = FastPathTargetSelection.CodingSession(
        sessionId = id,
        hostId = null,
        title = "Session $id",
        agentDisplayName = "Claude",
        cwd = "/repo",
        isLive = true,
    )

    private fun terminal(id: String) = FastPathTargetSelection.TerminalSession(
        sessionId = id,
        hostId = null,
        title = "Shell $id",
        agentDisplayName = "Shell",
        cwd = "/repo",
        isLive = true,
    )

    // ---- 1. Wide-Tablet Hardware Keyboard Shortcuts & Focus Policy ----

    @Test
    fun allNineteenWideTabletShortcutsMatchCtrlAndMetaAndRespectAppLockAndMultiWindow() {
        data class ShortcutCase(
            val key: String,
            val shift: Boolean = false,
            val alt: Boolean = false,
            val expectedAction: HardwareKeyAction,
            val terminalCtrlPassesThrough: Boolean = false,
        )

        val cases = listOf(
            ShortcutCase("s", alt = true, expectedAction = HardwareKeyAction.ToggleSidebar),
            ShortcutCase("t", expectedAction = HardwareKeyAction.NewTab, terminalCtrlPassesThrough = true),
            ShortcutCase("w", expectedAction = HardwareKeyAction.CloseTab, terminalCtrlPassesThrough = true),
            ShortcutCase("[", shift = true, expectedAction = HardwareKeyAction.PreviousTab),
            ShortcutCase("]", shift = true, expectedAction = HardwareKeyAction.NextTab),
            ShortcutCase("p", shift = true, expectedAction = HardwareKeyAction.KeepTabOpen),
            ShortcutCase("w", shift = true, expectedAction = HardwareKeyAction.CloseOtherTabs),
            ShortcutCase("i", alt = true, expectedAction = HardwareKeyAction.ToggleWorkspaceInspector),
            ShortcutCase("n", shift = true, expectedAction = HardwareKeyAction.NewCodingSession),
            ShortcutCase("n", alt = true, expectedAction = HardwareKeyAction.NewPocketAgentChat),
            ShortcutCase("k", alt = true, expectedAction = HardwareKeyAction.OpenQuickCapture),
            ShortcutCase("v", alt = true, expectedAction = HardwareKeyAction.OpenVoiceMode),
            ShortcutCase("r", alt = true, expectedAction = HardwareKeyAction.OpenMeetingRecorder),
            ShortcutCase("d", shift = true, expectedAction = HardwareKeyAction.OpenDiff),
            ShortcutCase("o", shift = true, expectedAction = HardwareKeyAction.OpenFiles),
            ShortcutCase("i", shift = true, expectedAction = HardwareKeyAction.OpenAttentionInbox),
            ShortcutCase("m", shift = true, expectedAction = HardwareKeyAction.OpenActivity),
            ShortcutCase("o", alt = true, expectedAction = HardwareKeyAction.OpenOpsConsole),
            ShortcutCase("w", alt = true, expectedAction = HardwareKeyAction.ToggleFullWeb),
        )
        assertEquals(19, cases.size)

        val hudEntriesById = HardwareKeyCatalog.hudSections(
            supportsMultiWindow = true,
            isAppLockEnabled = true,
            isLocked = false,
        ).flatMap { it.entries }.associateBy { it.id }

        for (c in cases) {
            val ctrlEvent = HardwareKeyEventInput(
                input = HardwareKeyInput.Character(c.key),
                ctrlPressed = true,
                shiftPressed = c.shift,
                altPressed = c.alt,
            )
            val metaEvent = HardwareKeyEventInput(
                input = HardwareKeyInput.Character(c.key),
                metaPressed = true,
                shiftPressed = c.shift,
                altPressed = c.alt,
            )

            // Ctrl primary works on wide/multi-window outside terminal
            val ctrlMatch = HardwareKeyCatalog.match(
                event = ctrlEvent,
                supportsMultiWindow = true,
                isTerminalFocused = false,
                isLocked = false,
            )
            assertNotNull("Ctrl shortcut for ${c.expectedAction} must match", ctrlMatch)
            assertEquals(c.expectedAction, ctrlMatch?.action)

            // Meta alias works on wide/multi-window even if terminal is focused
            val metaMatch = HardwareKeyCatalog.match(
                event = metaEvent,
                supportsMultiWindow = true,
                isTerminalFocused = true,
                isLocked = false,
            )
            assertNotNull("Meta alias for ${c.expectedAction} must match", metaMatch)
            assertEquals(c.expectedAction, metaMatch?.action)

            // Terminal focus guard for single-modifier Ctrl+T / Ctrl+W
            val ctrlInTerminal = HardwareKeyCatalog.match(
                event = ctrlEvent,
                supportsMultiWindow = true,
                isTerminalFocused = true,
                isLocked = false,
            )
            if (c.terminalCtrlPassesThrough) {
                assertNull("Ctrl+${c.key} must not steal key from focused terminal", ctrlInTerminal)
            } else {
                assertEquals(c.expectedAction, ctrlInTerminal?.action)
            }

            // Gated off on compact single-window phones
            assertNull(
                "Wide shortcut ${c.expectedAction} must not match when supportsMultiWindow=false",
                HardwareKeyCatalog.match(
                    event = ctrlEvent,
                    supportsMultiWindow = false,
                    isTerminalFocused = false,
                    isLocked = false,
                ),
            )

            // Strictly blocked under App Lock
            assertNull(
                "App Lock must block Ctrl shortcut ${c.expectedAction}",
                HardwareKeyCatalog.match(
                    event = ctrlEvent,
                    supportsMultiWindow = true,
                    isTerminalFocused = false,
                    isLocked = true,
                ),
            )
            assertNull(
                "App Lock must block Meta shortcut ${c.expectedAction}",
                HardwareKeyCatalog.match(
                    event = metaEvent,
                    supportsMultiWindow = true,
                    isTerminalFocused = false,
                    isLocked = true,
                ),
            )

            // Exposed in HUD with title & keycaps
            val hudEntry = hudEntriesById[ctrlMatch!!.id]
            assertNotNull("HUD must expose ${c.expectedAction} (${ctrlMatch.id})", hudEntry)
            assertTrue(hudEntry!!.title.isNotBlank())
            assertTrue(hudEntry.keycaps.isNotEmpty())
        }
    }

    @Test
    fun routerPolicyRespectsTerminalAndTextInputFocusAcrossWideShellAndFullWebInspector() {
        // Primary text field focused (e.g. sidebar search): single-modifier Ctrl+T/W/R/[ pass through,
        // while multi-modifier shell shortcuts and Ctrl+K/F dispatch to SHELL.
        val primaryTextTarget = HardwareKeyRouterPolicy.resolveFocusTarget(
            isLocked = false,
            isFastPathNativeSurface = true,
            hasPrimaryNativeTerminal = false,
            isPrimaryTerminalSelectionMode = false,
            isPrimaryTerminalViewFocused = false,
            isInspectorOpen = false,
            isInspectorTerminalTabActive = false,
            hasBoundPairedTerminal = false,
            isPairedTerminalSelectionMode = false,
            isPairedTerminalViewFocused = false,
            isInspectorTextInputFocused = false,
            isWebTerminalFocused = false,
            isPrimaryTextInputFocused = true,
        )
        assertEquals(HardwareKeyFocusTarget.PRIMARY_TEXT_INPUT, primaryTextTarget)
        assertEquals(
            HardwareKeyDispatchTarget.PASS_THROUGH_TO_FOCUSED_VIEW,
            HardwareKeyRouterPolicy.resolveDispatchTarget(HardwareKeyAction.NewTab, primaryTextTarget),
        )
        assertEquals(
            HardwareKeyDispatchTarget.PASS_THROUGH_TO_FOCUSED_VIEW,
            HardwareKeyRouterPolicy.resolveDispatchTarget(HardwareKeyAction.CloseTab, primaryTextTarget),
        )
        assertEquals(
            HardwareKeyDispatchTarget.SHELL,
            HardwareKeyRouterPolicy.resolveDispatchTarget(HardwareKeyAction.ToggleSidebar, primaryTextTarget),
        )
        assertEquals(
            HardwareKeyDispatchTarget.SHELL,
            HardwareKeyRouterPolicy.resolveDispatchTarget(HardwareKeyAction.OpenCommandPalette, primaryTextTarget),
        )
        assertEquals(
            HardwareKeyDispatchTarget.SHELL,
            HardwareKeyRouterPolicy.resolveDispatchTarget(HardwareKeyAction.ToggleWorkspaceInspector, primaryTextTarget),
        )

        // Paired inspector terminal stays routable even when Full Web is active in wide tablet shell!
        val fullWebInspectorTerm = HardwareKeyRouterPolicy.resolveFocusTarget(
            isLocked = false,
            isFastPathNativeSurface = false,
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
        assertEquals(HardwareKeyFocusTarget.INSPECTOR_PAIRED_TERMINAL, fullWebInspectorTerm)
        assertTrue(HardwareKeyRouterPolicy.isTerminalFocused(fullWebInspectorTerm))
        assertEquals(
            HardwareKeyDispatchTarget.INSPECTOR_PAIRED_TERMINAL,
            HardwareKeyRouterPolicy.resolveDispatchTarget(
                HardwareKeyAction.ForwardToWeb(NativeKeyEventPayload(key = "c", ctrlKey = true, sequence = "\u0003")),
                fullWebInspectorTerm,
            ),
        )
        assertEquals(
            HardwareKeyDispatchTarget.SHELL,
            HardwareKeyRouterPolicy.resolveDispatchTarget(HardwareKeyAction.ToggleSidebar, fullWebInspectorTerm),
        )
        assertEquals(
            HardwareKeyDispatchTarget.SHELL,
            HardwareKeyRouterPolicy.resolveDispatchTarget(HardwareKeyAction.ToggleFullWeb, fullWebInspectorTerm),
        )
    }

    // ---- 2. Android 14+ Predictive Back Precedence ----

    @Test
    fun wideTabletPredictiveBackEnforcesStrictDismissalPrecedence() {
        // 1) App Lock beats everything
        assertEquals(
            WideTabletPredictiveBackDecision.ABSORB_LOCKED,
            PredictiveBackPolicy.evaluateWideTablet(
                isLocked = true,
                hasNativeModal = true,
                canDockSidebar = false,
                isSidebarOpen = true,
                isInspectorOpen = true,
                isInspectorSheet = true,
                isShowingFullWeb = false,
                canReturnToNativeHome = true,
                isShowingMissionControl = true,
                activeSurface = TabletToolbarSurfaceKind.CODING_SESSION,
                openTabCount = 3,
                hasSelectedTarget = true,
            ),
        )

        // 2) Native modal yields to modal's own Back handler
        assertEquals(
            WideTabletPredictiveBackDecision.ALLOW_SYSTEM_BACK,
            PredictiveBackPolicy.evaluateWideTablet(
                isLocked = false,
                hasNativeModal = true,
                canDockSidebar = false,
                isSidebarOpen = true,
                isInspectorOpen = true,
                isInspectorSheet = true,
                isShowingFullWeb = false,
                canReturnToNativeHome = false,
                isShowingMissionControl = false,
                activeSurface = TabletToolbarSurfaceKind.CODING_SESSION,
                openTabCount = 2,
                hasSelectedTarget = true,
            ),
        )

        // 3) Portrait overlay sidebar scrim dismisses FIRST (ahead of inspector sheet & tabs)
        assertEquals(
            WideTabletPredictiveBackDecision.DISMISS_OVERLAY_SIDEBAR,
            PredictiveBackPolicy.evaluateWideTablet(
                isLocked = false,
                hasNativeModal = false,
                canDockSidebar = false,
                isSidebarOpen = true,
                isInspectorOpen = true,
                isInspectorSheet = true,
                isShowingFullWeb = false,
                canReturnToNativeHome = false,
                isShowingMissionControl = false,
                activeSurface = TabletToolbarSurfaceKind.CODING_SESSION,
                openTabCount = 2,
                hasSelectedTarget = true,
            ),
        )

        // 4) Docked landscape sidebar does NOT intercept Back; inspector sheet dismisses SECOND
        assertEquals(
            WideTabletPredictiveBackDecision.DISMISS_INSPECTOR_SHEET,
            PredictiveBackPolicy.evaluateWideTablet(
                isLocked = false,
                hasNativeModal = false,
                canDockSidebar = true,
                isSidebarOpen = true,
                isInspectorOpen = true,
                isInspectorSheet = true,
                isShowingFullWeb = false,
                canReturnToNativeHome = false,
                isShowingMissionControl = false,
                activeSurface = TabletToolbarSurfaceKind.CODING_SESSION,
                openTabCount = 2,
                hasSelectedTarget = true,
            ),
        )

        // 5) Full Web respects webBackDecision (protected vs safe back vs return to native home)
        assertEquals(
            WideTabletPredictiveBackDecision.ABSORB_PROTECTED_WORKSPACE,
            PredictiveBackPolicy.evaluateWideTablet(
                isLocked = false,
                hasNativeModal = false,
                canDockSidebar = true,
                isSidebarOpen = true,
                isInspectorOpen = true,
                isInspectorSheet = false,
                isShowingFullWeb = true,
                canReturnToNativeHome = true,
                isShowingMissionControl = false,
                activeSurface = TabletToolbarSurfaceKind.FULL_WEB,
                openTabCount = 2,
                hasSelectedTarget = true,
                webBackDecision = PredictiveBackDecision.ABSORB_PROTECTED_WORKSPACE,
            ),
        )
        assertEquals(
            WideTabletPredictiveBackDecision.DISPATCH_WEB_BACK,
            PredictiveBackPolicy.evaluateWideTablet(
                isLocked = false,
                hasNativeModal = false,
                canDockSidebar = true,
                isSidebarOpen = true,
                isInspectorOpen = false,
                isInspectorSheet = false,
                isShowingFullWeb = true,
                canReturnToNativeHome = true,
                isShowingMissionControl = false,
                activeSurface = TabletToolbarSurfaceKind.FULL_WEB,
                openTabCount = 2,
                hasSelectedTarget = true,
                webBackDecision = PredictiveBackDecision.DISPATCH_WEB_BACK,
            ),
        )
        assertEquals(
            WideTabletPredictiveBackDecision.RETURN_TO_NATIVE_HOME,
            PredictiveBackPolicy.evaluateWideTablet(
                isLocked = false,
                hasNativeModal = false,
                canDockSidebar = true,
                isSidebarOpen = true,
                isInspectorOpen = false,
                isInspectorSheet = false,
                isShowingFullWeb = true,
                canReturnToNativeHome = true,
                isShowingMissionControl = false,
                activeSurface = TabletToolbarSurfaceKind.FULL_WEB,
                openTabCount = 2,
                hasSelectedTarget = true,
                webBackDecision = PredictiveBackDecision.ALLOW_SYSTEM_BACK,
            ),
        )

        // 6) Native Mission Control closes cleanly
        assertEquals(
            WideTabletPredictiveBackDecision.CLOSE_MISSION_CONTROL,
            PredictiveBackPolicy.evaluateWideTablet(
                isLocked = false,
                hasNativeModal = false,
                canDockSidebar = true,
                isSidebarOpen = true,
                isInspectorOpen = false,
                isInspectorSheet = false,
                isShowingFullWeb = false,
                canReturnToNativeHome = false,
                isShowingMissionControl = true,
                activeSurface = TabletToolbarSurfaceKind.MISSION_CONTROL,
                openTabCount = 2,
                hasSelectedTarget = true,
            ),
        )

        // 7) Live native terminal and active note editor are protected from accidental edge-back
        assertEquals(
            WideTabletPredictiveBackDecision.ABSORB_PROTECTED_WORKSPACE,
            PredictiveBackPolicy.evaluateWideTablet(
                isLocked = false,
                hasNativeModal = false,
                canDockSidebar = true,
                isSidebarOpen = true,
                isInspectorOpen = false,
                isInspectorSheet = false,
                isShowingFullWeb = false,
                canReturnToNativeHome = false,
                isShowingMissionControl = false,
                activeSurface = TabletToolbarSurfaceKind.TERMINAL,
                openTabCount = 2,
                hasSelectedTarget = true,
            ),
        )
        assertEquals(
            WideTabletPredictiveBackDecision.ABSORB_PROTECTED_WORKSPACE,
            PredictiveBackPolicy.evaluateWideTablet(
                isLocked = false,
                hasNativeModal = false,
                canDockSidebar = true,
                isSidebarOpen = true,
                isInspectorOpen = false,
                isInspectorSheet = false,
                isShowingFullWeb = false,
                canReturnToNativeHome = false,
                isShowingMissionControl = false,
                activeSurface = TabletToolbarSurfaceKind.NOTES,
                openTabCount = 2,
                hasSelectedTarget = true,
                isNotesEditing = true,
            ),
        )

        // 8) 2+ tabs -> previous tab; 1 tab -> clear detail to home; empty home -> system back
        assertEquals(
            WideTabletPredictiveBackDecision.SELECT_PREVIOUS_TAB,
            PredictiveBackPolicy.evaluateWideTablet(
                isLocked = false,
                hasNativeModal = false,
                canDockSidebar = true,
                isSidebarOpen = true,
                isInspectorOpen = false,
                isInspectorSheet = false,
                isShowingFullWeb = false,
                canReturnToNativeHome = false,
                isShowingMissionControl = false,
                activeSurface = TabletToolbarSurfaceKind.CODING_SESSION,
                openTabCount = 3,
                hasSelectedTarget = true,
            ),
        )
        assertEquals(
            WideTabletPredictiveBackDecision.CLEAR_DETAIL_TO_HOME,
            PredictiveBackPolicy.evaluateWideTablet(
                isLocked = false,
                hasNativeModal = false,
                canDockSidebar = true,
                isSidebarOpen = true,
                isInspectorOpen = false,
                isInspectorSheet = false,
                isShowingFullWeb = false,
                canReturnToNativeHome = false,
                isShowingMissionControl = false,
                activeSurface = TabletToolbarSurfaceKind.CODING_SESSION,
                openTabCount = 1,
                hasSelectedTarget = true,
            ),
        )
        assertEquals(
            WideTabletPredictiveBackDecision.ALLOW_SYSTEM_BACK,
            PredictiveBackPolicy.evaluateWideTablet(
                isLocked = false,
                hasNativeModal = false,
                canDockSidebar = true,
                isSidebarOpen = true,
                isInspectorOpen = false,
                isInspectorSheet = false,
                isShowingFullWeb = false,
                canReturnToNativeHome = false,
                isShowingMissionControl = false,
                activeSurface = TabletToolbarSurfaceKind.HOME,
                openTabCount = 0,
                hasSelectedTarget = false,
            ),
        )
    }

    // ---- 3. Pooled Stores Survive Fold/Unfold & Split-Screen Compact Transitions ----

    @Test
    fun usesSessionTabPoolAcrossTabletSplitScreenAndAllFoldablePosturesButNotHandheldPhones() {
        val phonePortrait = DeviceLayoutClassifier.classify(windowWidthDp = 412, windowHeightDp = 915)
        val phoneLandscape = DeviceLayoutClassifier.classify(windowWidthDp = 915, windowHeightDp = 412)
        val tabletNarrowSplit = DeviceLayoutClassifier.classify(
            windowWidthDp = 480,
            windowHeightDp = 800,
            maxDisplayWidthDp = 1280,
            maxDisplayHeightDp = 800,
            isInMultiWindowMode = true,
        )
        val foldClosed = DeviceLayoutClassifier.classify(
            windowWidthDp = 412,
            windowHeightDp = 900,
            hasObservedFoldingFeature = true,
        )
        val foldOpen = DeviceLayoutClassifier.classify(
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
        val foldTabletop = DeviceLayoutClassifier.classify(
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

        assertFalse(TabletWideLayoutPolicy.usesSessionTabPool(phonePortrait))
        assertFalse(TabletWideLayoutPolicy.usesSessionTabPool(phoneLandscape))
        assertTrue(TabletWideLayoutPolicy.usesSessionTabPool(tabletNarrowSplit))
        assertTrue(TabletWideLayoutPolicy.usesSessionTabPool(foldClosed))
        assertTrue(TabletWideLayoutPolicy.usesSessionTabPool(foldOpen))
        assertTrue(TabletWideLayoutPolicy.usesSessionTabPool(foldTabletop))
        assertTrue(
            TabletWideLayoutPolicy.usesSessionTabPool(
                phonePortrait,
                isDesktopOrFreeform = true,
            ),
        )
    }

    // ---- 4. 10 Open Tabs + Streaming Stress & Compact-Resize Store Preservation ----

    @Test
    fun tenOpenTabsStayBoundedKeepDraftsAndPreserveStoresAcrossWideCompactTransitions() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val tabStore = makeTabStore(scope)
            val targets = (1..8).map { coding("chat-$it") } + listOf(
                terminal("pty-9"),
                FastPathTargetSelection.NotesVault(vaultId = "v-10", hostId = null, name = "Vault"),
            )
            targets.forEach { tabStore.openPermanent(it) }
            assertEquals(10, tabStore.currentState.tabs.size)

            // Idle tabs stay strictly capped at DEFAULT_MAX_CONNECTED_TABS (4)
            assertEquals(SessionTabLimits.DEFAULT_MAX_CONNECTED_TABS, tabStore.currentState.connectedTabIds.size)

            // Stage a draft and scroll state on tab 1, then simulate folding to compact and unfolding back
            val chat1 = targets.first()
            tabStore.selectTab(chat1.id)
            val wideStoreRef = tabStore.resolveChatStore(chat1, useTabPool = true)
            tabStore.prefillDraftInMemory("half-written reply across fold", profile.id, chat1.id)
            val pty9 = targets[8]
            tabStore.selectTab(pty9.id)
            val wideTermRef = tabStore.resolveTerminalStore(pty9, useTabPool = true)

            // Compact NativeHomeScreen resolves the EXACT same pooled stores (draft + terminal preserved)
            assertSame(wideStoreRef, tabStore.resolveChatStore(chat1, useTabPool = true))
            assertSame(wideTermRef, tabStore.resolveTerminalStore(pty9, useTabPool = true))
            assertEquals(
                "half-written reply across fold",
                tabStore.promptQueueStore.draft(NativePromptSessionKey(profile.id, chat1.id)),
            )

            // High-frequency streaming updates must NOT mutate TabChatChromeSignature
            val streamingBase = NativeChatUiState(
                target = chat1,
                isStreaming = true,
                streamTick = 0L,
                timeline = listOf(
                    NativeChatTimelineItem.Message("m1", NativeChatEntryRole.ASSISTANT, "tok", isStreaming = true),
                ),
            )
            val baseSig = TabChatChromeSignature.from(streamingBase)
            for (tick in 1..100) {
                val next = streamingBase.copy(
                    streamTick = tick.toLong(),
                    draftText = "typing $tick",
                    timeline = listOf(
                        NativeChatTimelineItem.Message(
                            id = "m1",
                            role = NativeChatEntryRole.ASSISTANT,
                            text = "tok ".repeat(tick),
                            isStreaming = true,
                        ),
                    ),
                )
                assertEquals(baseSig, TabChatChromeSignature.from(next))
            }
        } finally {
            scope.cancel()
        }
    }

    // ---- 5. Back on Only Tab: Draft / Attachment / Queue / Stream / Dirty-Note Protection (PA-454) ----

    @Test
    fun singleTabBackToHomePolicyDecisionsAndParkedHomeYieldsToSystemBack() {
        assertEquals(
            SingleTabBackToHomeAction.NAVIGATE_HOME_ONLY,
            PredictiveBackPolicy.evaluateSingleTabBackToHome(
                isLocked = true,
                hasActiveTab = true,
                hasUnsavedNote = true,
                isProtectedInPool = true,
            ),
        )
        assertEquals(
            SingleTabBackToHomeAction.NAVIGATE_HOME_ONLY,
            PredictiveBackPolicy.evaluateSingleTabBackToHome(
                isLocked = false,
                hasActiveTab = false,
                hasUnsavedNote = false,
                isProtectedInPool = false,
            ),
        )
        assertEquals(
            SingleTabBackToHomeAction.PROMPT_DIRTY_NOTE,
            PredictiveBackPolicy.evaluateSingleTabBackToHome(
                isLocked = false,
                hasActiveTab = true,
                hasUnsavedNote = true,
                isProtectedInPool = true,
            ),
        )
        assertEquals(
            SingleTabBackToHomeAction.NAVIGATE_HOME_KEEP_TAB_POOLED,
            PredictiveBackPolicy.evaluateSingleTabBackToHome(
                isLocked = false,
                hasActiveTab = true,
                hasUnsavedNote = false,
                isProtectedInPool = true,
            ),
        )
        assertEquals(
            SingleTabBackToHomeAction.CLOSE_CLEAN_TAB,
            PredictiveBackPolicy.evaluateSingleTabBackToHome(
                isLocked = false,
                hasActiveTab = true,
                hasUnsavedNote = false,
                isProtectedInPool = false,
            ),
        )

        // Once Back parked a protected tab on Home (openTabCount == 1, hasSelectedTarget == false),
        // a subsequent Back must yield to Android Predictive Back instead of looping on Home.
        assertEquals(
            WideTabletPredictiveBackDecision.ALLOW_SYSTEM_BACK,
            PredictiveBackPolicy.evaluateWideTablet(
                isLocked = false,
                hasNativeModal = false,
                canDockSidebar = true,
                isSidebarOpen = true,
                isInspectorOpen = false,
                isInspectorSheet = false,
                isShowingFullWeb = false,
                canReturnToNativeHome = false,
                isShowingMissionControl = false,
                activeSurface = TabletToolbarSurfaceKind.HOME,
                openTabCount = 1,
                hasSelectedTarget = false,
            ),
        )
    }

    @Test
    fun backOnOnlyTabWithDraftAttachmentsQueueRunningTurnOrLaunchKeepsTabPooled() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val keepStreamOpen = CompletableDeferred<Unit>()
        val streamingPlannerService = object : NativeChatService by noopChatService {
            override suspend fun subscribePlannerEvents(
                profile: ServerProfile,
                chatId: String,
                hostId: String?,
                onEvent: (NativeChatEvent) -> Unit,
            ) {
                onEvent(NativeChatEvent.TextDelta(id = "turn-1", text = "generating..."))
                keepStreamOpen.await()
            }
        }
        try {
            // 1) Unsent draft text typed on the only preview tab -> navigates Home, keeps tab & draft pooled
            val draftTabs = makeTabStore(scope)
            val chat1 = coding("draft-chat")
            draftTabs.openPreview(chat1)
            val originalStore = draftTabs.chatStore(chat1.id)
            draftTabs.prefillDraftInMemory("unsent draft reply", profile.id, chat1.id)
            originalStore.updateDraftText("unsent draft reply edited")

            val draftOutcome = draftTabs.navigateBackToHomeFromActiveTab(
                unsavedNote = null,
                profileId = profile.id,
            )
            assertEquals(SingleTabBackToHomeOutcome.KeptProtectedTabInPool(chat1.id), draftOutcome)
            assertNull(draftTabs.activeTab)
            assertNull(draftTabs.activeTarget)
            assertEquals(1, draftTabs.currentState.tabs.size)
            assertFalse("Protected preview tab should be promoted to permanent", draftTabs.currentState.tabs.first().isPreview)
            assertTrue(draftTabs.currentState.isConnected(chat1.id))
            assertSame(originalStore, draftTabs.chatStore(chat1.id))
            assertEquals("unsent draft reply edited", draftTabs.draftText(profile.id, chat1.id))

            // Re-opening the parked tab from the sidebar restores the exact pooled store and draft
            draftTabs.openPreview(chat1)
            assertEquals(chat1.id, draftTabs.activeTab?.id)
            assertSame(originalStore, draftTabs.chatStore(chat1.id))
            assertEquals("unsent draft reply edited", draftTabs.draftText(profile.id, chat1.id))

            // 2) Staged attachment -> keeps tab & staged attachment pooled
            val stagedTabs = makeTabStore(scope)
            val chat2 = coding("staged-att-chat")
            stagedTabs.openPermanent(chat2)
            val attachment = NativeChatComposerAttachment("att-staged", "spec.txt", "text/plain", "body".toByteArray())
            stagedTabs.prefillStagedAttachmentsInMemory(listOf(attachment), profile.id, chat2.id)
            assertEquals(
                SingleTabBackToHomeOutcome.KeptProtectedTabInPool(chat2.id),
                stagedTabs.navigateBackToHomeFromActiveTab(unsavedNote = null, profileId = profile.id),
            )
            assertNull(stagedTabs.activeTab)
            assertEquals(1, stagedTabs.currentState.tabs.size)
            assertEquals(listOf(attachment), stagedTabs.stagedAttachments(profile.id, chat2.id))

            // 3) Pre-uploaded attachment ID -> keeps tab & uploaded ID pooled
            val uploadedTabs = makeTabStore(scope)
            val chat3 = coding("uploaded-att-chat")
            uploadedTabs.openPermanent(chat3)
            uploadedTabs.prefillUploadedAttachmentIdsInMemory(listOf("up-42"), profile.id, chat3.id)
            assertEquals(
                SingleTabBackToHomeOutcome.KeptProtectedTabInPool(chat3.id),
                uploadedTabs.navigateBackToHomeFromActiveTab(unsavedNote = null, profileId = profile.id),
            )
            assertNull(uploadedTabs.activeTab)
            assertEquals(listOf("up-42"), uploadedTabs.pendingUploadedAttachmentIds(profile.id, chat3.id))

            // 4) Queued follow-up prompt -> keeps tab & queue pooled
            val queuedTabs = makeTabStore(scope)
            val chat4 = coding("queued-chat")
            queuedTabs.openPermanent(chat4)
            val qKey = NativePromptSessionKey(profile.id, chat4.id)
            queuedTabs.promptQueueStore.enqueueSessionLocalFollowUp("follow up later", qKey)
            assertEquals(
                SingleTabBackToHomeOutcome.KeptProtectedTabInPool(chat4.id),
                queuedTabs.navigateBackToHomeFromActiveTab(unsavedNote = null, profileId = profile.id),
            )
            assertNull(queuedTabs.activeTab)
            assertEquals(1, queuedTabs.promptQueueStore.queuedCount(qKey))

            // 5) Active running/streaming turn -> keeps tab & live streaming store pooled
            val streamTabs = makeTabStore(scope, chatService = streamingPlannerService)
            val planner = FastPathTargetSelection.PlannerChat(
                chatId = "plan-1",
                hostId = null,
                title = "Planner",
                workspaceName = "qa-repo",
            )
            streamTabs.openPermanent(planner)
            val streamStore = streamTabs.chatStore(planner.id)
            streamStore.open(target = planner, profile = profile)
            assertTrue("Planner chat should be streaming", streamStore.currentState.isStreaming)
            assertEquals(
                SingleTabBackToHomeOutcome.KeptProtectedTabInPool(planner.id),
                streamTabs.navigateBackToHomeFromActiveTab(unsavedNote = null, profileId = profile.id),
            )
            assertNull(streamTabs.activeTab)
            assertTrue(streamTabs.currentState.isConnected(planner.id))
            assertTrue(streamStore.currentState.isStreaming)

            // 6) In-flight initial launch prompt -> keeps tab pooled
            val launchTabs = makeTabStore(scope)
            val chat5 = coding("launch-chat")
            launchTabs.openPermanent(chat5)
            launchTabs.queueInitialPromptForLaunch("initial prompt", profile.id, chat5.id)
            assertEquals(
                SingleTabBackToHomeOutcome.KeptProtectedTabInPool(chat5.id),
                launchTabs.navigateBackToHomeFromActiveTab(unsavedNote = null, profileId = profile.id),
            )
            assertNull(launchTabs.activeTab)
            assertEquals(1, launchTabs.currentState.tabs.size)
        } finally {
            keepStreamOpen.complete(Unit)
            scope.cancel()
        }
    }

    @Test
    fun backOnOnlyTabWithDirtyNotePromptsAndDoesNotClose() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val tabStore = makeTabStore(scope)
            val vault = FastPathTargetSelection.NotesVault(vaultId = "v-dirty", hostId = null, name = "Notes")
            tabStore.openPermanent(vault)
            val dirtySnapshot = TabUnsavedNoteSnapshot(
                vaultId = "v-dirty",
                hostId = null,
                summary = "Daily Note.md",
                canSave = true,
                hasConflict = false,
            )

            val outcome = tabStore.navigateBackToHomeFromActiveTab(
                unsavedNote = dirtySnapshot,
                profileId = profile.id,
            )
            assertEquals(SingleTabBackToHomeOutcome.PromptDirtyNote(vault.id, dirtySnapshot), outcome)
            assertEquals(vault.id, tabStore.activeTab?.id)
            assertEquals(1, tabStore.currentState.tabs.size)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun backOnCleanEmptyTabClosesAndCloseTabClearDraftFalsePreservesDraft() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            // Clean empty tab closes on Back
            val tabStore = makeTabStore(scope)
            val cleanChat = coding("clean-chat")
            tabStore.openPreview(cleanChat)
            val outcome = tabStore.navigateBackToHomeFromActiveTab(
                unsavedNote = null,
                profileId = profile.id,
            )
            assertEquals(SingleTabBackToHomeOutcome.ClosedCleanTab(cleanChat.id), outcome)
            assertNull(tabStore.activeTab)
            assertTrue(tabStore.currentState.tabs.isEmpty())
            assertEquals(0, tabStore.pooledChatStoreCount)

            // Defensive check: closeTab(..., clearDraft = false) preserves shared draft store entries
            val draftChat = coding("preserve-draft-chat")
            tabStore.openPermanent(draftChat)
            val key = NativePromptSessionKey(profile.id, draftChat.id)
            tabStore.promptQueueStore.saveDraft("keep me on non-destructive close", key)
            tabStore.closeTab(id = draftChat.id, profileId = profile.id, clearDraft = false)
            assertTrue(tabStore.currentState.tabs.isEmpty())
            assertEquals("keep me on non-destructive close", tabStore.promptQueueStore.draft(key))
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun securityBoundaryWipesClearParkedProtectedTabAndAllDraftsAttachmentsAndQueues() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val registry = SessionTabStoreRegistry(
                chatStoreFactory = { locked, queueStore ->
                    NativeChatStore(
                        service = noopChatService,
                        initialLocked = locked,
                        promptQueueStore = queueStore,
                        scope = scope,
                    )
                },
                terminalStoreFactory = { locked ->
                    NativeTerminalStore(
                        service = NativeTerminalClient(
                            transport = noopHeadless,
                            webSocketFactory = noopTerminalWs,
                            cookieHeaderProvider = { null },
                        ),
                        initialLocked = locked,
                        scope = scope,
                    )
                },
                notesStoreFactory = { locked ->
                    NativeNotesBrowserStore(
                        service = NativeNotesClient(transport = noopHttp, cookieHeaderProvider = { null }),
                        offlineCache = null,
                        initialLocked = locked,
                        scope = scope,
                    )
                },
                annotationsStoreFactory = { locked ->
                    NativeAnnotationsStore(
                        service = NativeAnnotationsClient(transport = noopHttp, cookieHeaderProvider = { null }),
                        initialLocked = locked,
                    )
                },
                docWorkspacesStoreFactory = { locked ->
                    NativeDocWorkspacesStore(
                        service = NativeDocWorkspacesClient(transport = noopHttp, cookieHeaderProvider = { null }),
                        initialLocked = locked,
                        scope = scope,
                    )
                },
                scope = scope,
            )
            val tabStore = registry.acquireStore("win-back-wipe")
            val chat = coding("secret-parked-chat")
            val key = NativePromptSessionKey(profile.id, chat.id)
            val att = NativeChatComposerAttachment("a-sec", "secret.txt", "text/plain", "secret".toByteArray())

            for (reason in SessionTabSecurityBoundaryReason.entries) {
                registry.setLocked(false)
                registry.setAuthenticated(true)

                tabStore.openPreview(chat)
                tabStore.prefillDraftInMemory("confidential draft", profile.id, chat.id)
                tabStore.prefillStagedAttachmentsInMemory(listOf(att), profile.id, chat.id)
                tabStore.prefillUploadedAttachmentIdsInMemory(listOf("up-secret"), profile.id, chat.id)
                tabStore.promptQueueStore.enqueueSessionLocalFollowUp("secret follow-up", key)

                // Back parks the protected tab on Home with activeTab == null
                assertEquals(
                    SingleTabBackToHomeOutcome.KeptProtectedTabInPool(chat.id),
                    tabStore.navigateBackToHomeFromActiveTab(unsavedNote = null, profileId = profile.id),
                )
                assertNull(tabStore.activeTab)
                assertEquals(1, tabStore.currentState.tabs.size)

                // Security boundary MUST wipe parked tab, pooled store, draft, attachments, and queue
                registry.wipeAllForSecurityBoundary(reason)

                assertTrue("Parked tab must be wiped on $reason", tabStore.currentState.tabs.isEmpty())
                assertEquals("Pooled store must be wiped on $reason", 0, tabStore.pooledChatStoreCount)
                assertEquals("Draft must be cleared on $reason", "", tabStore.promptQueueStore.draft(key))
                assertTrue("Staged attachments must be cleared on $reason", tabStore.promptQueueStore.stagedAttachments(key).isEmpty())
                assertTrue("Uploaded attachment IDs must be cleared on $reason", tabStore.promptQueueStore.uploadedAttachmentIds(key).isEmpty())
                assertEquals("Queued prompts must be cleared on $reason", 0, tabStore.promptQueueStore.queuedCount(key))
            }
        } finally {
            scope.cancel()
        }
    }
}
