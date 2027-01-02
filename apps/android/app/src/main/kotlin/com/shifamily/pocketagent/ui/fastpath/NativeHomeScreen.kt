package com.shifamily.pocketagent.ui.fastpath

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ManageSearch
import androidx.compose.material.icons.automirrored.rounded.MenuBook
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.AccountTree
import androidx.compose.material.icons.rounded.Public
import androidx.compose.material.icons.rounded.Code
import androidx.compose.material.icons.rounded.Dashboard
import androidx.compose.material.icons.rounded.Difference
import androidx.compose.material.icons.rounded.Folder
import androidx.compose.material.icons.rounded.FolderOpen
import androidx.compose.material.icons.rounded.Home
import androidx.compose.material.icons.rounded.Inbox
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.Language
import androidx.compose.material.icons.rounded.MoreVert
import androidx.compose.material.icons.rounded.Palette
import androidx.compose.material.icons.rounded.PushPin
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Shield
import androidx.compose.material.icons.rounded.Stop
import androidx.compose.material.icons.rounded.Terminal
import androidx.compose.material.icons.rounded.UnfoldMore
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.SwipeToDismissBox
import androidx.compose.material3.SwipeToDismissBoxValue
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.VerticalDivider
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.rememberSwipeToDismissBoxState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
import com.shifamily.pocketagent.audio.AudioFocusManager
import com.shifamily.pocketagent.capture.CaptureQueueCoordinator
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.AttentionApprovalActionOutcome
import com.shifamily.pocketagent.core.DeviceLayoutKind
import com.shifamily.pocketagent.core.DeviceLayoutProfile
import com.shifamily.pocketagent.core.DiffViewerAskAgentDeliveryOutcome
import com.shifamily.pocketagent.core.DiffViewerAskAgentPayload
import com.shifamily.pocketagent.core.DiffViewerOpenRequest
import com.shifamily.pocketagent.core.DiffViewerSessionTransport
import com.shifamily.pocketagent.core.DiffViewerStore
import com.shifamily.pocketagent.core.FastPathRouteBuilder
import com.shifamily.pocketagent.core.FastPathTargetSelection
import com.shifamily.pocketagent.core.FileBrowserOpenRequest
import com.shifamily.pocketagent.core.FleetAutoApproveDisclosure
import com.shifamily.pocketagent.core.FleetHostItem
import com.shifamily.pocketagent.core.FleetPendingApprovalItem
import com.shifamily.pocketagent.core.FleetPlannerChatItem
import com.shifamily.pocketagent.core.FleetProjectItem
import com.shifamily.pocketagent.core.FleetSessionItem
import com.shifamily.pocketagent.core.FleetSessionRowFormatter
import com.shifamily.pocketagent.core.FleetVaultItem
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.HostColorTag
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.NativeAnnotationsStore
import com.shifamily.pocketagent.core.NativeApprovalAgentKind
import com.shifamily.pocketagent.core.NativeChatStatusDotState
import com.shifamily.pocketagent.core.NativeChatStore
import com.shifamily.pocketagent.core.NativeChromeValidator
import com.shifamily.pocketagent.core.NativeDocWorkspace
import com.shifamily.pocketagent.core.NativeDocWorkspacesStore
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeHomeAutoRefreshPolicy
import com.shifamily.pocketagent.core.NativeHomeStore
import com.shifamily.pocketagent.core.NativeMissionControlStore
import com.shifamily.pocketagent.core.NativeNoteEditorStore
import com.shifamily.pocketagent.core.NativeNotesBrowserStore
import com.shifamily.pocketagent.core.NativeNotesTreePreferences
import com.shifamily.pocketagent.core.NativeOpsConsoleTab
import com.shifamily.pocketagent.core.NativeSessionLaunchKind
import com.shifamily.pocketagent.core.NativeSessionLauncherService
import com.shifamily.pocketagent.core.NativeTerminalStore
import com.shifamily.pocketagent.core.NativeBrowserOpenRequest
import com.shifamily.pocketagent.core.NativeBrowserTreeEntry
import com.shifamily.pocketagent.core.NativeToastKind
import com.shifamily.pocketagent.core.NativeToastPayload
import com.shifamily.pocketagent.core.NativeUsageStore
import com.shifamily.pocketagent.core.NativeVaultTreeBuilder
import com.shifamily.pocketagent.core.OfflineCachedNote
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.QuickLookTempStaging
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.WorkspaceInspectorWindowHandle
import com.shifamily.pocketagent.ui.workspace.NativeWorkspaceSplitScreen
import com.shifamily.pocketagent.ui.workspace.WorkspaceSplitContext
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.TabletChatScrollMemory
import com.shifamily.pocketagent.core.TerminalMacroStore
import com.shifamily.pocketagent.core.WebViewHandoffReason
import com.shifamily.pocketagent.display.KeepAwakeManager
import com.shifamily.pocketagent.ui.browser.NativeBrowserHelpInlineCard
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.chrome.NativeChatStatusDot
import com.shifamily.pocketagent.ui.chrome.HostColorTagPickerDialog
import com.shifamily.pocketagent.ui.docs.NativeDocWorkspacesScreen
import com.shifamily.pocketagent.ui.notes.NativeNotesBrowserScreen
import com.shifamily.pocketagent.ui.notes.NativeUnsavedDraftBanner
import com.shifamily.pocketagent.ui.terminal.NativeTerminalScreen
import com.shifamily.pocketagent.ui.terminal.NativeTerminalTabletopNav
import com.shifamily.pocketagent.ui.theme.PocketAgentBrandMark
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.launch

/**
 * 120 Hz zero-WebView adaptive Jetpack Compose Home/Fleet browser (`PA-387`).
 *
 * Adaptive layout (`ListDetailPane`):
 * - **Phone / Closed Fold** (`pixel`, `fold-closed`, `< 720dp`): push stack toggling cleanly
 *   between the Home/Fleet browser and [NativeChatScreen] with `BackHandler`.
 * - **Tablet & Unfolded / Book Fold** (`tablet`, `fold-open`, `fold-book`, `>= 720dp`):
 *   persistent dual-pane ListDetail layout with Home/Fleet sidebar on the left and
 *   [NativeChatScreen] on the right.
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun NativeHomeScreen(
    activity: FragmentActivity,
    homeStore: NativeHomeStore,
    chatStore: NativeChatStore,
    profile: ServerProfile,
    selectedTarget: FastPathTargetSelection?,
    layoutProfile: DeviceLayoutProfile,
    isLocked: Boolean,
    audioFocusManager: AudioFocusManager,
    onSelectTarget: (FastPathTargetSelection?) -> Unit,
    onOpenServerSwitcher: () -> Unit,
    onOpenInbox: () -> Unit,
    onOpenWebViewRoute: (hashRoute: String, reason: WebViewHandoffReason) -> Unit,
    onOpenAdjacentWindow: (hashRoute: String) -> Unit,
    onOpenDiffViewer: (DiffViewerOpenRequest) -> Unit,
    onOpenFileBrowser: ((FileBrowserOpenRequest) -> Unit)? = null,
    onOpenOpsConsole: ((NativeOpsConsoleTab, String?) -> Unit)? = null,
    onOpenVoiceMode: () -> Unit,
    onRequestLiveTextOcrForComposer: () -> Unit,
    notesStore: NativeNotesBrowserStore? = null,
    notesTreePreferences: NativeNotesTreePreferences? = null,
    noteEditorStore: NativeNoteEditorStore? = null,
    annotationsStore: NativeAnnotationsStore? = null,
    docWorkspacesStore: NativeDocWorkspacesStore? = null,
    quickLookTempStaging: QuickLookTempStaging? = null,
    cookieHeaderProvider: ((Origin) -> String?)? = null,
    onOpenImportTriage: ((vaultId: String, vaultName: String, hostId: String?) -> Unit)? = null,
    onOpenPdfAnnotator: ((com.shifamily.pocketagent.core.PdfAnnotatorOpenRequest) -> Unit)? = null,
    onAskVaultAI: ((vaultId: String, promptText: String, hostId: String?) -> Unit)? = null,
    terminalStore: NativeTerminalStore? = null,
    missionControlStore: NativeMissionControlStore? = null,
    usageStore: NativeUsageStore? = null,
    isShowingMissionControl: Boolean = false,
    onOpenMissionControl: (() -> Unit)? = null,
    onCloseMissionControl: (() -> Unit)? = null,
    onOpenNewSession: ((NativeSessionLaunchKind, String?, String?) -> Unit)? = null,
    onOpenUsageDetail: (() -> Unit)? = null,
    macroStore: TerminalMacroStore? = null,
    keepAwakeManager: KeepAwakeManager? = null,
    isNativeTerminalEnabled: Boolean = false,
    tabletopNav: NativeTerminalTabletopNav? = null,
    onOpenMacroEditor: (() -> Unit)? = null,
    onSummarizeTerminalLog: ((String) -> Unit)? = null,
    onShowToast: ((NativeToastPayload) -> Unit)? = null,
    captureQueueCoordinator: CaptureQueueCoordinator? = null,
    offlineCachedNotes: List<OfflineCachedNote> = emptyList(),
    isOnline: Boolean = true,
    onStartFlashcardStudy: ((vaultId: String, vaultName: String, hostId: String?, focusPath: String?) -> Unit)? = null,
    onShareRouteQr: ((FastPathTargetSelection) -> Unit)? = null,
    onShareHashRouteQr: ((String) -> Unit)? = null,
    showSummarizeAction: Boolean = false,
    onSummarizeNote: ((text: String, sourceTitle: String) -> Unit)? = null,
    onSetHostColorTag: ((hostId: String, tag: HostColorTag?) -> Unit)? = null,
    workspaceInspectorHandle: WorkspaceInspectorWindowHandle? = null,
    inspectorDiffStore: DiffViewerStore? = null,
    sessionLauncherService: NativeSessionLauncherService? = null,
    isDesktopOrFreeform: Boolean = false,
    onAskAgent: ((DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome)? = null,
    onOpenWorktreeManager: ((hostId: String?, focusedCwd: String?) -> Unit)? = null,
    onOpenBrowser: ((NativeBrowserOpenRequest) -> Unit)? = null,
    onOpenGlobalSearch: ((initialQuery: String?) -> Unit)? = null,
    onPrimaryTerminalFocusChanged: ((Boolean) -> Unit)? = null,
    isManagedByTabPool: Boolean = false,
    scrollMemory: TabletChatScrollMemory? = null,
    shouldKeepChatStreamOnDisappear: ((String) -> Boolean)? = null,
    shouldKeepTerminalConnectionOnDisappear: ((String) -> Boolean)? = null,
    onChatDraftDidBecomeNonEmpty: ((String) -> Unit)? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val homeState by homeStore.state.collectAsState()
    val usageStateState = usageStore?.state?.collectAsState()
    val usageState = usageStateState?.value
    val editorStateState = noteEditorStore?.state?.collectAsState()
    val editorState = editorStateState?.value
    val docsStateState = docWorkspacesStore?.state?.collectAsState()
    val docsState = docsStateState?.value
    val scope = rememberCoroutineScope()
    var confirmingStopSession by remember { mutableStateOf<FleetSessionItem?>(null) }
    var pendingRecreateShell by remember {
        mutableStateOf<Pair<FleetSessionItem, com.shifamily.pocketagent.core.AdoptedTmuxRecreatePrompt>?>(null)
    }
    var editingHostColor by remember { mutableStateOf<FleetHostItem?>(null) }
    var inspectorCollapsedSidebar by remember { mutableStateOf(false) }
    var scheduledChatsExpanded by remember { mutableStateOf(false) }

    val inspectorStateState = workspaceInspectorHandle?.inspectorStore?.state?.collectAsState()
    val isInspectorOpen = inspectorStateState?.value?.isInspectorOpen == true

    val canUseNativeTerminal = isNativeTerminalEnabled &&
        terminalStore != null &&
        macroStore != null &&
        keepAwakeManager != null

    val canHostSplitInspector = workspaceInspectorHandle != null &&
        inspectorDiffStore != null &&
        macroStore != null &&
        keepAwakeManager != null &&
        quickLookTempStaging != null &&
        cookieHeaderProvider != null &&
        sessionLauncherService != null

    val isDualPane = layoutProfile.windowWidthDp >= 720 ||
        layoutProfile.layoutKind == DeviceLayoutKind.TABLET ||
        layoutProfile.layoutKind == DeviceLayoutKind.FOLD_OPEN ||
        layoutProfile.layoutKind == DeviceLayoutKind.FOLD_HALF_OPENED_BOOK

    LaunchedEffect(isInspectorOpen, selectedTarget?.id, isLocked, isDualPane) {
        if (!isInspectorOpen || selectedTarget == null || isLocked || !isDualPane) {
            inspectorCollapsedSidebar = false
        }
    }

    LaunchedEffect(selectedTarget?.id, isLocked) {
        if (isLocked || selectedTarget !is FastPathTargetSelection.TerminalSession) {
            onPrimaryTerminalFocusChanged?.invoke(false)
        }
    }

    val isTerminalFullWidth = selectedTarget is FastPathTargetSelection.TerminalSession &&
        canUseNativeTerminal &&
        (!isDualPane || layoutProfile.isTabletopPosture)

    // Initial refresh when unlocked for this server profile.
    LaunchedEffect(profile.id, profile.urlString, isLocked) {
        if (!isLocked) {
            homeStore.refresh(profile = profile)
            usageStore?.refresh(
                profile = profile,
                knownHosts = homeStore.currentState.hosts,
                silent = true,
            )
        } else {
            homeStore.stopPolling()
            usageStore?.clearAll()
        }
    }

    // PA-462: Lifecycle-aware foreground resume, periodic silent polling, and connectivity recovery.
    val isHomeListVisible = !isShowingMissionControl && (isDualPane || selectedTarget == null)
    NativeHomeAutoRefreshEffect(
        homeStore = homeStore,
        usageStore = usageStore,
        profile = profile,
        isLocked = isLocked,
        isOnline = isOnline,
        isHomeListVisible = isHomeListVisible,
        requiresWebLogin = homeState.requiresWebLogin,
        isDesktopOrFreeform = isDesktopOrFreeform,
    )

    // Single-column phone detail-chat return: silently refresh if stale > 5 s so status dots
    // reflect finished turns immediately (PA-462).
    var previousSelectedTargetId by remember { mutableStateOf(selectedTarget?.id) }
    LaunchedEffect(selectedTarget?.id, isDualPane, isLocked, isOnline, homeState.requiresWebLogin) {
        val returnedToHome = !isDualPane && previousSelectedTargetId != null && selectedTarget == null
        previousSelectedTargetId = selectedTarget?.id
        if (returnedToHome &&
            !isLocked &&
            AppLockPolicy.allowsFastPathNetworkActivity(isLocked = isLocked) &&
            isOnline &&
            !homeState.requiresWebLogin
        ) {
            homeStore.refreshIfStale(
                profile = profile,
                minAgeMs = NativeHomeAutoRefreshPolicy.DETAIL_RETURN_STALE_THRESHOLD_MS,
            )
        }
    }

    // PA-448: If ServerKind self-heals from UNKNOWN -> HUB asynchronously (via syncNavState or
    // background HealthProbe) after an earlier refresh returned empty hosts, reload Hub hosts.
    LaunchedEffect(profile.id, profile.kind, isLocked) {
        if (!isLocked &&
            profile.kind == ServerKind.HUB &&
            homeStore.currentState.hosts.isEmpty() &&
            !homeStore.currentState.isLoading
        ) {
            homeStore.refresh(profile = profile)
        }
    }

    // Refresh usage & document workspaces and notify note editor on Hub host / ServerKind changes
    // (dirty note drafts survive host switches).
    LaunchedEffect(profile.id, profile.kind, homeState.selectedHostId, isLocked) {
        if (!isLocked) {
            val hostId = if (profile.kind == ServerKind.HUB) homeState.selectedHostId else null
            noteEditorStore?.handleHostChanged(hostId)
            docWorkspacesStore?.refreshWorkspaces(
                profile = profile,
                hostId = hostId,
                hostLabel = homeState.selectedHostLabel,
            )
            if (profile.kind == ServerKind.HUB) {
                usageStore?.refresh(
                    profile = profile,
                    knownHosts = homeStore.currentState.hosts,
                    silent = true,
                )
            }
        }
    }

    if (isShowingMissionControl &&
        missionControlStore != null &&
        AppLockPolicy.allowsMissionControlPresentation(isLocked = isLocked)
    ) {
        NativeMissionControlScreen(
            missionStore = missionControlStore,
            profile = profile,
            knownHosts = homeState.hosts,
            layoutProfile = layoutProfile,
            useNativeTerminal = canUseNativeTerminal,
            isLocked = isLocked,
            onBackToHome = { onCloseMissionControl?.invoke() },
            onOpenNativeTarget = { target -> onSelectTarget(target) },
            onOpenWebRoute = onOpenWebViewRoute,
            onOpenDiffViewer = onOpenDiffViewer,
            onOpenBrowser = onOpenBrowser,
            onOpenNewSession = { kind, hostId ->
                val resolvedHost = hostId ?: homeState.selectedHostId
                if (onOpenNewSession != null) {
                    onOpenNewSession(kind, resolvedHost, null)
                } else {
                    onOpenWebViewRoute(
                        FastPathRouteBuilder.composeHash(hostId = resolvedHost),
                        WebViewHandoffReason.COMPOSE,
                    )
                }
            },
            onHaptic = onHaptic,
            modifier = modifier.fillMaxSize(),
        )
        return
    }

    val toggleWorkspaceInspector: (() -> Unit)? = if (canHostSplitInspector && !isLocked) {
        { workspaceInspectorHandle.inspectorStore.toggleInspector() }
    } else {
        null
    }
    val notifyInspectorTurnCompleted: (() -> Unit)? = if (canHostSplitInspector) {
        { workspaceInspectorHandle.inspectorStore.notifyAdjacentTurnCompleted() }
    } else {
        null
    }

    @Composable
    fun wrapWithInspectorIfSupported(
        target: FastPathTargetSelection,
        allowCollapseOuterSidebar: Boolean,
        wrapModifier: Modifier,
        content: @Composable () -> Unit,
    ) {
        val splitContext = remember(target) { buildWorkspaceSplitContext(target) }
        if (canHostSplitInspector && splitContext != null) {
            NativeWorkspaceSplitScreen(
                windowHandle = workspaceInspectorHandle,
                diffStore = inspectorDiffStore,
                homeStore = homeStore,
                macroStore = macroStore,
                keepAwakeManager = keepAwakeManager,
                quickLookTempStaging = quickLookTempStaging,
                cookieHeaderProvider = cookieHeaderProvider,
                launcherService = sessionLauncherService,
                profile = profile,
                context = splitContext,
                layoutProfile = layoutProfile,
                isDesktopOrFreeform = isDesktopOrFreeform,
                isLocked = isLocked,
                onAskAgent = { payload ->
                    onAskAgent?.invoke(payload)
                        ?: DiffViewerAskAgentDeliveryOutcome.Unavailable("Ask Agent is unavailable here.")
                },
                onOpenWorktreeManager = { hId, cwd ->
                    onOpenWorktreeManager?.invoke(hId, cwd)
                },
                onOpenWebRoute = onOpenWebViewRoute,
                onOpenMacroEditor = { onOpenMacroEditor?.invoke() },
                onShowToast = { toast -> onShowToast?.invoke(toast) },
                onRequestCollapseOuterSidebar = if (allowCollapseOuterSidebar) {
                    { inspectorCollapsedSidebar = true }
                } else {
                    null
                },
                onHaptic = onHaptic,
                modifier = wrapModifier,
                primaryContent = content,
            )
        } else {
            Box(modifier = wrapModifier) { content() }
        }
    }

    // Back press on single-pane compact screens (or collapsed sidebar / full-width tabletop terminal).
    BackHandler(enabled = selectedTarget != null && (!isDualPane || isTerminalFullWidth || inspectorCollapsedSidebar)) {
        if (inspectorCollapsedSidebar) {
            inspectorCollapsedSidebar = false
            workspaceInspectorHandle?.inspectorStore?.closeInspector()
        } else {
            onSelectTarget(null)
        }
    }

    if (isTerminalFullWidth) {
        val termTabId = selectedTarget.id
        wrapWithInspectorIfSupported(
            target = selectedTarget,
            allowCollapseOuterSidebar = false,
            wrapModifier = modifier.fillMaxSize(),
        ) {
            androidx.compose.runtime.key(termTabId) {
                val matchingShell = homeState.sessions.firstOrNull {
                    it.sessionId == selectedTarget.sessionId && it.hostId == selectedTarget.hostId
                }
                NativeTerminalScreen(
                    terminalStore = terminalStore,
                    macroStore = macroStore,
                    keepAwakeManager = keepAwakeManager,
                    profile = profile,
                    sessionId = selectedTarget.sessionId,
                    hostId = selectedTarget.hostId,
                    initialTitle = selectedTarget.title,
                    agentDisplayName = selectedTarget.agentDisplayName,
                    cwd = selectedTarget.cwd,
                    isLive = selectedTarget.isLive,
                    adopted = selectedTarget.adopted,
                    adoptTargetId = matchingShell?.adoptTargetId,
                    adoptSessionName = matchingShell?.adoptSessionName,
                    skipPermissionsEnabled = selectedTarget.skipPermissionsEnabled,
                    layoutProfile = layoutProfile,
                    isLocked = isLocked,
                    showBackButton = true,
                    showSummarizeAction = showSummarizeAction,
                    tabletopNav = tabletopNav,
                    onBack = { onSelectTarget(null) },
                    onOpenWebFallback = { hash -> onOpenWebViewRoute(hash, WebViewHandoffReason.TERMINAL) },
                    onOpenDiffViewer = onOpenDiffViewer,
                    onOpenFileBrowser = onOpenFileBrowser,
                    onOpenMacroEditor = { onOpenMacroEditor?.invoke() },
                    onShareRouteQr = onShareHashRouteQr,
                    onSummarizeTerminalLog = onSummarizeTerminalLog,
                    onShowToast = { toast -> onShowToast?.invoke(toast) },
                    onSessionStopped = {
                        onSelectTarget(null)
                        scope.launch { homeStore.refresh(profile = profile) }
                    },
                    onSessionReattached = { created ->
                        scope.launch { homeStore.refresh(profile = profile) }
                        onSelectTarget(
                            FastPathTargetSelection.TerminalSession(
                                sessionId = created.id,
                                hostId = selectedTarget.hostId,
                                title = created.title.ifBlank { selectedTarget.title },
                                agentDisplayName = selectedTarget.agentDisplayName,
                                cwd = created.cwd.ifBlank { selectedTarget.cwd.orEmpty() }.ifBlank { null },
                                isLive = true,
                                adopted = created.adopted,
                                skipPermissionsEnabled = created.skipPermissions,
                            ),
                        )
                    },
                    isInspectorOpen = isInspectorOpen,
                    onToggleInspector = toggleWorkspaceInspector,
                    onTerminalFocusChanged = onPrimaryTerminalFocusChanged,
                    shouldKeepConnectionOnDisappear = shouldKeepTerminalConnectionOnDisappear?.let { cb ->
                        { cb(termTabId) }
                    },
                    onHaptic = onHaptic,
                    modifier = Modifier.fillMaxSize(),
                )
            }
        }
        return
    }

    if (!isDualPane && selectedTarget != null) {
        if (selectedTarget is FastPathTargetSelection.NotesVault &&
            notesStore != null &&
            captureQueueCoordinator != null
        ) {
            androidx.compose.runtime.key(selectedTarget.id) {
                NativeNotesBrowserScreen(
                    notesStore = notesStore,
                    captureQueueCoordinator = captureQueueCoordinator,
                    profile = profile,
                    vaultId = selectedTarget.vaultId,
                    vaultName = selectedTarget.name,
                    hostId = selectedTarget.hostId,
                    initialNotePath = selectedTarget.initialNotePath,
                    isOnline = isOnline,
                    isLocked = isLocked,
                    treePreferences = notesTreePreferences,
                    showBackButton = true,
                    isManagedByTabPool = isManagedByTabPool,
                    audioFocusManager = audioFocusManager,
                    onBack = { onSelectTarget(null) },
                    onOpenFullWebView = { hash -> onOpenWebViewRoute(hash, WebViewHandoffReason.NOTES) },
                    onStartFlashcardStudy = { vId, vName, hId, fPath ->
                        onStartFlashcardStudy?.invoke(vId, vName, hId, fPath)
                    },
                    onShareRouteQr = onShareHashRouteQr,
                    showSummarizeAction = showSummarizeAction,
                    onSummarizeNote = onSummarizeNote,
                    editorStore = noteEditorStore,
                    annotationsStore = annotationsStore,
                    onOpenImportTriage = onOpenImportTriage,
                    onOpenPdfAnnotator = onOpenPdfAnnotator,
                    onAskVaultAI = onAskVaultAI,
                    onResumeDraftTarget = { vId, vName, hId, nPath ->
                        onSelectTarget(
                            FastPathTargetSelection.NotesVault(
                                vaultId = vId,
                                hostId = hId,
                                name = vName,
                                initialNotePath = nPath,
                            ),
                        )
                    },
                    quickLookTempStaging = quickLookTempStaging,
                    cookieHeaderProvider = cookieHeaderProvider,
                    onHaptic = onHaptic,
                    modifier = modifier.fillMaxSize(),
                )
            }
        } else if (selectedTarget is FastPathTargetSelection.DocWorkspace &&
            docWorkspacesStore != null &&
            quickLookTempStaging != null &&
            cookieHeaderProvider != null
        ) {
            androidx.compose.runtime.key(selectedTarget.id) {
                NativeDocWorkspacesScreen(
                    store = docWorkspacesStore,
                    profile = profile,
                    workspaceId = selectedTarget.workspaceId,
                    workspaceName = selectedTarget.name,
                    hostId = selectedTarget.hostId,
                    showBackButton = true,
                    isLocked = isLocked,
                    quickLookTempStaging = quickLookTempStaging,
                    cookieHeaderProvider = cookieHeaderProvider,
                    onBack = { onSelectTarget(null) },
                    onHaptic = onHaptic,
                    modifier = modifier.fillMaxSize(),
                )
            }
        } else {
            val chatTabId = selectedTarget.id
            wrapWithInspectorIfSupported(
                target = selectedTarget,
                allowCollapseOuterSidebar = false,
                wrapModifier = modifier.fillMaxSize(),
            ) {
                androidx.compose.runtime.key(chatTabId) {
                    NativeChatScreen(
                        activity = activity,
                        chatStore = chatStore,
                        target = selectedTarget,
                        profile = profile,
                        isLocked = isLocked,
                        showBackButton = true,
                        isManagedByTabPool = isManagedByTabPool,
                        shouldKeepStreamOnDisappear = shouldKeepChatStreamOnDisappear?.let { cb ->
                            { cb(chatTabId) }
                        },
                        onDraftDidBecomeNonEmpty = onChatDraftDidBecomeNonEmpty?.let { cb ->
                            { cb(chatTabId) }
                        },
                        scrollMemory = scrollMemory,
                        audioFocusManager = audioFocusManager,
                        onBack = { onSelectTarget(null) },
                        onOpenFullWebView = { hash -> onOpenWebViewRoute(hash, WebViewHandoffReason.FULL_WEB_VIEW) },
                        onOpenDiffViewer = onOpenDiffViewer,
                        onOpenFileBrowser = onOpenFileBrowser,
                        onOpenBrowser = onOpenBrowser,
                        onOpenVoiceMode = onOpenVoiceMode,
                        onRequestLiveTextOcr = onRequestLiveTextOcrForComposer,
                        onShareRouteQr = onShareRouteQr?.let { cb -> { cb(selectedTarget) } },
                        isInspectorOpen = isInspectorOpen,
                        onToggleInspector = toggleWorkspaceInspector,
                        onTurnCompleted = notifyInspectorTurnCompleted,
                        onSessionResumed = { resumed -> onSelectTarget(resumed) },
                        cookieHeaderProvider = cookieHeaderProvider,
                        quickLookTempStaging = quickLookTempStaging,
                        usageProviders = usageState?.providers.orEmpty(),
                        isPhone = !isDualPane,
                        onHaptic = onHaptic,
                        modifier = Modifier.fillMaxSize(),
                    )
                }
            }
        }
        return
    }

    Row(
        modifier = modifier
            .fillMaxSize()
            .background(PocketColors.Background)
            .testTag(if (isDualPane) "fastpath.home.dualPane" else "fastpath.home.singlePane"),
    ) {
        // ---- Left / Primary List Pane ----
        if (!isDualPane || !inspectorCollapsedSidebar) Column(
            modifier = if (isDualPane) {
                Modifier
                    .width(if (layoutProfile.windowWidthDp >= 1000) 390.dp else 340.dp)
                    .fillMaxHeight()
                    .testTag("fastpath.home.listPane")
            } else {
                Modifier
                    .fillMaxSize()
                    .testTag("fastpath.home.listPane")
            },
        ) {
            // Top bar
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = PocketColors.Elevated,
                    border = BorderStroke(1.dp, PocketColors.Border),
                    onClick = onOpenServerSwitcher,
                    modifier = Modifier
                        .weight(1f)
                        .testTag("fastpath.home.serverButton"),
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(8.dp)
                                .background(
                                    if (homeState.errorMessage != null) PocketColors.Danger else PocketColors.Ok,
                                    CircleShape,
                                ),
                        )
                        Column(modifier = Modifier.weight(1f)) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = profile.name,
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    color = PocketColors.Text,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                                val headerBadge = HostColorTagResolver.resolveBadge(
                                    profile = profile,
                                    hostId = homeState.selectedHostId,
                                    hostLabel = homeState.selectedHostLabel,
                                )
                                if (headerBadge != null) {
                                    HostColorBadgePill(
                                        badge = headerBadge,
                                        isDarkSurface = false,
                                        compact = true,
                                    )
                                }
                            }
                            val hostLabel = homeState.selectedHostLabel ?: profile.kind.displayName
                            Text(
                                text = hostLabel,
                                style = MaterialTheme.typography.labelSmall,
                                color = PocketColors.TextDim,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        Icon(
                            imageVector = Icons.Rounded.KeyboardArrowDown,
                            contentDescription = "Switch server",
                            tint = PocketColors.TextDim,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }

                if (onOpenOpsConsole != null) {
                    IconButton(
                        onClick = {
                            if (!isLocked) {
                                onHaptic(NativeHapticStyle.LIGHT)
                                onOpenOpsConsole(NativeOpsConsoleTab.CRON, homeState.selectedHostId)
                            }
                        },
                        enabled = !isLocked,
                        modifier = Modifier
                            .size(36.dp)
                            .testTag("fastpath.home.opsConsoleButton")
                            .semantics { contentDescription = "Cron, Webhooks and CI Ops Console" },
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Schedule,
                            contentDescription = "Ops Console",
                            tint = PocketColors.Text,
                        )
                    }
                }

                IconButton(
                    onClick = onOpenInbox,
                    modifier = Modifier
                        .size(36.dp)
                        .testTag("fastpath.home.inboxButton"),
                ) {
                    val approvalCount = homeState.pendingApprovals.size
                    BadgedBox(
                        badge = {
                            if (approvalCount > 0) {
                                Badge(containerColor = PocketColors.Warn) {
                                    Text(approvalCount.toString(), color = Color.White)
                                }
                            }
                        },
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Inbox,
                            contentDescription = "Attention Inbox",
                            tint = PocketColors.Text,
                        )
                    }
                }

                IconButton(
                    onClick = {
                        scope.launch {
                            homeStore.refresh(profile = profile)
                            usageStore?.refresh(profile = profile, knownHosts = homeStore.currentState.hosts, silent = true)
                        }
                        onHaptic(NativeHapticStyle.LIGHT)
                    },
                    modifier = Modifier
                        .size(36.dp)
                        .testTag("fastpath.home.refreshButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Refresh,
                        contentDescription = "Refresh",
                        tint = PocketColors.Text,
                    )
                }

                OutlinedButton(
                    onClick = {
                        onOpenWebViewRoute(
                            FastPathRouteBuilder.homeHash(homeState.selectedHostId),
                            WebViewHandoffReason.FULL_WEB_VIEW,
                        )
                    },
                    shape = RoundedCornerShape(10.dp),
                    border = BorderStroke(1.dp, PocketColors.BorderStrong),
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                    modifier = Modifier
                        .height(34.dp)
                        .testTag("fastpath.home.fullWebButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Language,
                        contentDescription = null,
                        tint = PocketColors.Text,
                        modifier = Modifier.size(14.dp),
                    )
                    Spacer(Modifier.width(4.dp))
                    Text("Web", style = MaterialTheme.typography.labelMedium, color = PocketColors.Text)
                }
            }

            // Pinned Hub Host Switcher (PA-448): always visible near the top header on Hub
            // deployments whenever unlocked and hosts are loaded, above the scrollable list.
            if (!isLocked &&
                AppLockPolicy.allowsFastPathPresentation(isLocked = isLocked) &&
                profile.kind == ServerKind.HUB &&
                homeState.hosts.isNotEmpty()
            ) {
                HomeHostSwitcherBar(
                    profile = profile,
                    hosts = homeState.hosts,
                    selectedHostId = homeState.selectedHostId,
                    isLocked = isLocked,
                    onSelect = { hostId ->
                        val sameHost = hostId == homeState.selectedHostId
                        scope.launch {
                            homeStore.selectHost(hostId, profile)
                            if (sameHost) {
                                usageStore?.refresh(
                                    profile = profile,
                                    knownHosts = homeStore.currentState.hosts,
                                    silent = true,
                                )
                                docWorkspacesStore?.refreshWorkspaces(
                                    profile = profile,
                                    hostId = hostId,
                                    hostLabel = homeStore.currentState.selectedHostLabel,
                                )
                            }
                        }
                        onHaptic(NativeHapticStyle.SELECTION)
                    },
                    onOpenFullWeb = { hostId ->
                        onOpenWebViewRoute(
                            FastPathRouteBuilder.homeHash(hostId = hostId),
                            WebViewHandoffReason.FULL_WEB_VIEW,
                        )
                    },
                    onEditColorTag = if (onSetHostColorTag != null) {
                        { host -> editingHostColor = host }
                    } else {
                        null
                    },
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp)
                        .padding(bottom = 8.dp),
                )
            }

            // Primary launcher toolbar (+ New Session / + New Chat)
            if (onOpenNewSession != null && AppLockPolicy.allowsSessionLauncherPresentation(isLocked = isLocked)) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp)
                        .padding(bottom = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Button(
                        onClick = {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onOpenNewSession(NativeSessionLaunchKind.CODING_SESSION, homeState.selectedHostId, null)
                        },
                        enabled = !isLocked,
                        shape = RoundedCornerShape(10.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Accent),
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                        modifier = Modifier
                            .weight(1f)
                            .height(36.dp)
                            .testTag("fastpath.home.newSessionButton"),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Add,
                            contentDescription = null,
                            tint = Color.White,
                            modifier = Modifier.size(16.dp),
                        )
                        Spacer(Modifier.width(4.dp))
                        Text(
                            text = "New Session",
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = Color.White,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    OutlinedButton(
                        onClick = {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onOpenNewSession(NativeSessionLaunchKind.POCKET_AGENT, homeState.selectedHostId, null)
                        },
                        enabled = !isLocked,
                        shape = RoundedCornerShape(10.dp),
                        border = BorderStroke(1.dp, PocketColors.Accent.copy(alpha = 0.45f)),
                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                        modifier = Modifier
                            .weight(1f)
                            .height(36.dp)
                            .testTag("fastpath.home.newChatButton"),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.AutoAwesome,
                            contentDescription = null,
                            tint = PocketColors.Accent,
                            modifier = Modifier.size(15.dp),
                        )
                        Spacer(Modifier.width(4.dp))
                        Text(
                            text = "New Chat",
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Accent,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }

            // Instant search bar + Global Search launcher (PA-411)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp)
                    .padding(bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                OutlinedTextField(
                    value = homeState.searchQuery,
                    onValueChange = { homeStore.updateSearchQuery(it) },
                    placeholder = { Text("Search sessions, chats, vaults, projects…", maxLines = 1) },
                    leadingIcon = {
                        Icon(
                            imageVector = Icons.Rounded.Search,
                            contentDescription = null,
                            tint = PocketColors.TextDim,
                            modifier = Modifier.size(18.dp),
                        )
                    },
                    trailingIcon = {
                        if (homeState.searchQuery.isNotEmpty()) {
                            IconButton(onClick = { homeStore.updateSearchQuery("") }) {
                                Icon(
                                    imageVector = Icons.Rounded.Close,
                                    contentDescription = "Clear search",
                                    tint = PocketColors.TextDim,
                                    modifier = Modifier.size(16.dp),
                                )
                            }
                        }
                    },
                    singleLine = true,
                    shape = RoundedCornerShape(12.dp),
                    colors = OutlinedTextFieldDefaults.colors(
                        focusedBorderColor = PocketColors.Accent,
                        unfocusedBorderColor = PocketColors.Border,
                        focusedContainerColor = PocketColors.Elevated.copy(alpha = 0.55f),
                        unfocusedContainerColor = PocketColors.Elevated.copy(alpha = 0.55f),
                    ),
                    modifier = Modifier
                        .weight(1f)
                        .testTag("fastpath.home.searchField"),
                )

                if (onOpenGlobalSearch != null &&
                    AppLockPolicy.allowsGlobalSearchPresentation(isLocked = isLocked)
                ) {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = PocketColors.Accent.copy(alpha = 0.12f),
                        border = BorderStroke(1.dp, PocketColors.Accent.copy(alpha = 0.35f)),
                        onClick = {
                            if (!isLocked) {
                                onHaptic(NativeHapticStyle.LIGHT)
                                val trimmed = homeState.searchQuery.trim()
                                onOpenGlobalSearch(trimmed.ifEmpty { null })
                            }
                        },
                        modifier = Modifier
                            .size(48.dp)
                            .testTag("fastpath.home.globalSearchButton")
                            .semantics { contentDescription = "Global Search Transcripts and Notes" },
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Icon(
                                imageVector = Icons.AutoMirrored.Rounded.ManageSearch,
                                contentDescription = null,
                                tint = PocketColors.Accent,
                                modifier = Modifier.size(22.dp),
                            )
                        }
                    }
                }
            }

            val trimmedHomeQuery = homeState.searchQuery.trim()
            if (!isLocked &&
                onOpenGlobalSearch != null &&
                trimmedHomeQuery.isNotEmpty() &&
                AppLockPolicy.allowsGlobalSearchPresentation(isLocked = isLocked)
            ) {
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = PocketColors.Accent.copy(alpha = 0.08f),
                    border = BorderStroke(1.dp, PocketColors.Accent.copy(alpha = 0.30f)),
                    onClick = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onOpenGlobalSearch(trimmedHomeQuery)
                    },
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp)
                        .padding(bottom = 8.dp)
                        .testTag("fastpath.home.searchAllBannerButton"),
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.ManageSearch,
                            contentDescription = null,
                            tint = PocketColors.Accent,
                            modifier = Modifier.size(20.dp),
                        )
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = "Search all transcripts & notes",
                                style = MaterialTheme.typography.labelLarge,
                                fontWeight = FontWeight.SemiBold,
                                color = PocketColors.Text,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = "Full-text search for \"$trimmedHomeQuery\"",
                                style = MaterialTheme.typography.bodySmall,
                                color = PocketColors.TextDim,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        Icon(
                            imageVector = Icons.Rounded.ChevronRight,
                            contentDescription = null,
                            tint = PocketColors.TextDim,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }

            HorizontalDivider(color = PocketColors.Border)

            val vaults = remember(homeState.filteredVaults, offlineCachedNotes, homeState.searchQuery, isLocked) {
                if (isLocked) {
                    emptyList()
                } else if (homeState.filteredVaults.isNotEmpty()) {
                    homeState.filteredVaults
                } else {
                    val synthetic = NativeVaultTreeBuilder.syntheticFleetVaults(offlineCachedNotes)
                    val q = homeState.searchQuery.trim().lowercase()
                    if (q.isEmpty()) synthetic else synthetic.filter { it.name.lowercase().contains(q) }
                }
            }

            PullToRefreshBox(
                isRefreshing = homeState.isLoading,
                onRefresh = {
                    scope.launch {
                        homeStore.refresh(profile = profile)
                        usageStore?.refresh(profile = profile, knownHosts = homeStore.currentState.hosts, silent = true)
                        val hostId = if (profile.kind == ServerKind.HUB) homeState.selectedHostId else null
                        docWorkspacesStore?.refreshWorkspaces(
                            profile = profile,
                            hostId = hostId,
                            hostLabel = homeState.selectedHostLabel,
                        )
                    }
                },
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
            ) {
                val approvals = homeState.filteredPendingApprovals
                val sessions = homeState.filteredSessions
                val shells = homeState.filteredShells
                val plannerChats = homeState.filteredPlannerChats
                val projects = homeState.filteredProjects
                val browsers = homeState.filteredBrowsers
                val docWorkspaces = docsState?.filteredWorkspaces(homeState.searchQuery).orEmpty()
                val shortWorkspaceByRaw = remember(homeState.sessions, homeState.shells) {
                    FleetSessionRowFormatter.shortWorkspaceLabels(
                        (homeState.sessions + homeState.shells).map { it.cwd.ifBlank { it.workspaceLabel } },
                    )
                }
                val sessionAutoApproveMode = FleetSessionRowFormatter.autoApproveDisclosure(
                    homeState.sessions.map { it.skipPermissionsEnabled },
                )
                val plannerAutoApproveMode = FleetSessionRowFormatter.autoApproveDisclosure(
                    homeState.plannerChats.map { it.skipToolApprovalsEnabled },
                )
                val nowMs = System.currentTimeMillis()

                LazyColumn(
                    modifier = Modifier
                        .fillMaxSize()
                        .testTag("fastpath.home.list"),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (editorState != null &&
                        editorState.hasUnsavedChanges &&
                        (selectedTarget !is FastPathTargetSelection.NotesVault ||
                            selectedTarget.vaultId != editorState.vaultId ||
                            selectedTarget.hostId != editorState.hostId)
                    ) {
                        item(key = "home.unsavedDraft") {
                            NativeUnsavedDraftBanner(
                                editorState = editorState,
                                onResume = {
                                    val vId = editorState.vaultId ?: return@NativeUnsavedDraftBanner
                                    val nPath = editorState.notePath ?: return@NativeUnsavedDraftBanner
                                    val vName = editorState.vaultName?.ifBlank { vId } ?: vId
                                    onSelectTarget(
                                        FastPathTargetSelection.NotesVault(
                                            vaultId = vId,
                                            hostId = editorState.hostId,
                                            name = vName,
                                            initialNotePath = nPath,
                                        ),
                                    )
                                },
                                onDiscardConfirmed = { noteEditorStore.clearAll() },
                            )
                        }
                    }
                    if (!homeState.errorMessage.isNullOrBlank()) {
                        item(key = "home.error") {
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = PocketColors.Danger.copy(alpha = 0.10f),
                                border = BorderStroke(1.dp, PocketColors.Danger.copy(alpha = 0.3f)),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Row(
                                    modifier = Modifier.padding(12.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.WarningAmber,
                                        contentDescription = null,
                                        tint = PocketColors.Danger,
                                        modifier = Modifier.size(18.dp),
                                    )
                                    Text(
                                        text = homeState.errorMessage.orEmpty(),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = PocketColors.Danger,
                                        modifier = Modifier.weight(1f),
                                    )
                                }
                            }
                        }
                    }

                    // 0. Header summary cards (Mission Control Kanban + 120 Hz Usage & Quota rings)
                    if (!isLocked) {
                        if (onOpenMissionControl != null && AppLockPolicy.allowsMissionControlPresentation(isLocked = false)) {
                            val runningCount = homeState.sessions.count { it.isLive && it.isBusy } +
                                homeState.plannerChats.count { it.isBusy }
                            val approvalCount = homeState.pendingApprovals.size
                            item(key = "header.missionControl") {
                                Surface(
                                    onClick = {
                                        onHaptic(NativeHapticStyle.SELECTION)
                                        onOpenMissionControl()
                                    },
                                    shape = RoundedCornerShape(12.dp),
                                    color = PocketColors.Background,
                                    border = BorderStroke(
                                        1.dp,
                                        if (approvalCount > 0) PocketColors.Warn.copy(alpha = 0.5f) else PocketColors.Border,
                                    ),
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .testTag("nativeHome.missionControlCard"),
                                ) {
                                    Row(
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        Box(
                                            contentAlignment = Alignment.Center,
                                            modifier = Modifier
                                                .size(32.dp)
                                                .clip(RoundedCornerShape(8.dp))
                                                .background(PocketColors.Accent),
                                        ) {
                                            Icon(
                                                imageVector = Icons.Rounded.Dashboard,
                                                contentDescription = null,
                                                tint = Color.White,
                                                modifier = Modifier.size(18.dp),
                                            )
                                        }
                                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                            Text(
                                                text = "Agent Mission Control",
                                                style = MaterialTheme.typography.bodyMedium,
                                                fontWeight = FontWeight.SemiBold,
                                                color = PocketColors.Text,
                                            )
                                            Text(
                                                text = when {
                                                    approvalCount > 0 -> "$approvalCount need you · $runningCount running"
                                                    runningCount > 0 -> "$runningCount running · Kanban board"
                                                    else -> "Kanban board for live agents"
                                                },
                                                style = MaterialTheme.typography.labelSmall,
                                                color = if (approvalCount > 0) PocketColors.Warn else PocketColors.TextDim,
                                            )
                                        }
                                        if (approvalCount > 0) {
                                            Surface(shape = CircleShape, color = PocketColors.Warn) {
                                                Text(
                                                    text = approvalCount.toString(),
                                                    style = MaterialTheme.typography.labelSmall,
                                                    fontWeight = FontWeight.Bold,
                                                    fontFamily = FontFamily.Monospace,
                                                    color = Color.White,
                                                    modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                                                )
                                            }
                                        }
                                        Icon(
                                            imageVector = Icons.Rounded.ChevronRight,
                                            contentDescription = null,
                                            tint = PocketColors.TextDim,
                                            modifier = Modifier.size(18.dp),
                                        )
                                    }
                                }
                            }
                        }

                        if (usageState != null &&
                            onOpenUsageDetail != null &&
                            AppLockPolicy.allowsUsagePresentation(isLocked = false)
                        ) {
                            val usageProviders = usageState.renderableProvidersForHost(
                                if (profile.kind == ServerKind.HUB) homeState.selectedHostId else null,
                            )
                            if (usageProviders.isNotEmpty()) {
                                item(key = "header.usage") {
                                    NativeUsageSummaryCard(
                                        providers = usageProviders,
                                        hostLabel = if (profile.kind == ServerKind.HUB) homeState.selectedHostLabel else null,
                                        isLoading = usageState.isLoading,
                                        onTapExpand = {
                                            onHaptic(NativeHapticStyle.LIGHT)
                                            onOpenUsageDetail()
                                        },
                                    )
                                }
                            }
                        }
                    }

                    // 1. Pending Approvals
                    if (approvals.isNotEmpty()) {
                        item(key = "header.approvals") {
                            HomeSectionHeader(
                                title = "Pending Approvals",
                                count = approvals.size,
                                accentColor = PocketColors.Warn,
                            )
                        }
                        items(approvals, key = { "appr:${it.id}" }) { approval ->
                            val browserHelpReq = approval.browserOpenRequest
                            if (approval.isBrowserHelp && browserHelpReq != null) {
                                NativeBrowserHelpInlineCard(
                                    title = approval.title.ifBlank { "Shared Browser" },
                                    reason = approval.browserHelpReason
                                        ?: "An agent is waiting for you in the shared browser.",
                                    subtitle = approval.hostLabel,
                                    hostBadge = HostColorTagResolver.resolveBadge(
                                        profile = profile,
                                        hostId = approval.hostId,
                                        hostLabel = approval.hostLabel,
                                    ),
                                    pendingCount = approval.safePendingCount,
                                    onOpenBrowser = {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        if (onOpenBrowser != null) {
                                            onOpenBrowser(browserHelpReq)
                                        } else {
                                            onOpenWebViewRoute(browserHelpReq.fullWebHashRoute, WebViewHandoffReason.FULL_WEB_VIEW)
                                        }
                                    },
                                    onOpenFullWeb = {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        onOpenWebViewRoute(browserHelpReq.fullWebHashRoute, WebViewHandoffReason.FULL_WEB_VIEW)
                                    },
                                    testTagPrefix = "fastpath.home.browserHelp.${approval.id}",
                                )
                            } else {
                                HomePendingApprovalRow(
                                    item = approval,
                                    colorBadge = HostColorTagResolver.resolveBadge(
                                        profile = profile,
                                        hostId = approval.hostId,
                                        hostLabel = approval.hostLabel,
                                    ),
                                    isBusy = approval.id in homeState.inFlightActionIds,
                                    onOpenNativeChat = { onSelectTarget(approval.nativeChatTarget) },
                                    onOpenFullView = {
                                        onOpenWebViewRoute(approval.route, WebViewHandoffReason.FULL_WEB_VIEW)
                                    },
                                    onDecide = { allow ->
                                        scope.launch {
                                            val outcome = homeStore.resolveApproval(
                                                itemId = approval.id,
                                                allow = allow,
                                                explicitUserAction = true,
                                                profile = profile,
                                            )
                                            when (outcome) {
                                                is AttentionApprovalActionOutcome.Resolved ->
                                                    onHaptic(if (allow) NativeHapticStyle.SUCCESS else NativeHapticStyle.WARNING)
                                                is AttentionApprovalActionOutcome.RequiresInApp ->
                                                    onOpenWebViewRoute(outcome.route, WebViewHandoffReason.FULL_WEB_VIEW)
                                                else -> Unit
                                            }
                                        }
                                    },
                                )
                            }
                        }
                    }

                    // 2. Coding Agents / Sessions
                    if (sessions.isNotEmpty()) {
                        item(key = "header.sessions") {
                            HomeSectionHeader(
                                title = "Coding Agents",
                                count = sessions.size,
                                showAutoApproveBadge = sessionAutoApproveMode == FleetAutoApproveDisclosure.SECTION_HEADER,
                            )
                        }
                        items(sessions, key = { "sess:${it.id}" }) { session ->
                            val sessionTargetId = session.nativeChatTarget?.id
                                ?: if (canUseNativeTerminal) session.nativeTerminalTarget?.id else null
                            val rawPath = session.cwd.ifBlank { session.workspaceLabel }
                            HomeSessionRow(
                                session = session,
                                isSelected = sessionTargetId != null && selectedTarget?.id == sessionTargetId,
                                supportsMultiWindow = layoutProfile.supportsMultiWindow,
                                shortWorkspace = shortWorkspaceByRaw[rawPath]
                                    ?: FleetSessionRowFormatter.shortWorkspaceName(rawPath),
                                showAutoApproveShield = sessionAutoApproveMode == FleetAutoApproveDisclosure.PER_ROW &&
                                    session.skipPermissionsEnabled,
                                relativeTime = FleetSessionRowFormatter.compactRelativeTime(
                                    fromMs = session.updatedAtMs,
                                    nowMs = nowMs,
                                ),
                                onTap = {
                                    val nativeTarget = session.nativeChatTarget
                                        ?: if (canUseNativeTerminal) session.nativeTerminalTarget else null
                                    if (nativeTarget != null) {
                                        onSelectTarget(nativeTarget)
                                    } else {
                                        onOpenWebViewRoute(session.hashRoute, WebViewHandoffReason.TERMINAL)
                                    }
                                },
                                onTogglePin = {
                                    scope.launch { homeStore.togglePinSession(session, profile) }
                                    onHaptic(NativeHapticStyle.LIGHT)
                                },
                                onRequestStop = { confirmingStopSession = session },
                                onOpenFullWeb = {
                                    onOpenWebViewRoute(session.hashRoute, WebViewHandoffReason.FULL_WEB_VIEW)
                                },
                                onOpenTerminal = {
                                    val termTarget = if (canUseNativeTerminal) session.nativeTerminalTarget else null
                                    if (termTarget != null) {
                                        onSelectTarget(termTarget)
                                    } else {
                                        onOpenWebViewRoute(session.hashRoute, WebViewHandoffReason.TERMINAL)
                                    }
                                },
                                onOpenAdjacent = { onOpenAdjacentWindow(session.hashRoute) },
                                onViewDiff = { session.diffViewerRequest?.let(onOpenDiffViewer) },
                                onBrowseFiles = onOpenFileBrowser?.let { cb ->
                                    {
                                        cb(
                                            FileBrowserOpenRequest.forSession(
                                                sessionId = session.sessionId,
                                                hostId = session.hostId,
                                                title = session.title.ifBlank { session.agentDisplayName },
                                                cwd = session.cwd.ifBlank { null },
                                                transport = if (session.isTerminal) {
                                                    DiffViewerSessionTransport.TERMINAL
                                                } else {
                                                    DiffViewerSessionTransport.STRUCTURED
                                                },
                                            ),
                                        )
                                    }
                                },
                            )
                        }
                    }

                    // 4. Pocket Agents
                    if (plannerChats.isNotEmpty()) {
                        val plannerPartition = homeState.partitionedPlannerChats
                        val showScheduled = homeState.isSearching || scheduledChatsExpanded
                        val pendingPlannerApprovalIds = homeState.pendingApprovals
                            .filter { it.agentKind == NativeApprovalAgentKind.POCKET }
                            .mapTo(HashSet()) { it.sessionId }
                        val scheduledDot = NativeChatStatusDotState.forCollapsedScheduledFolder(
                            partition = plannerPartition,
                            isExpanded = showScheduled,
                            pendingApprovalChatIds = pendingPlannerApprovalIds,
                        )
                        item(key = "header.planner") {
                            HomeSectionHeader(
                                title = "Pocket Agents",
                                count = plannerChats.size,
                                showAutoApproveBadge = plannerAutoApproveMode == FleetAutoApproveDisclosure.SECTION_HEADER,
                            )
                        }
                        items(plannerPartition.regular, key = { "planner:${it.id}" }) { chat ->
                            HomePlannerChatRow(
                                chat = chat,
                                isSelected = selectedTarget?.id == chat.nativeChatTarget.id,
                                supportsMultiWindow = layoutProfile.supportsMultiWindow,
                                showAutoApproveShield = plannerAutoApproveMode == FleetAutoApproveDisclosure.PER_ROW &&
                                    chat.skipToolApprovalsEnabled,
                                hasPendingApprovalOverride = chat.chatId in pendingPlannerApprovalIds,
                                relativeTime = FleetSessionRowFormatter.compactRelativeTime(
                                    fromMs = chat.lastActivityAtMs,
                                    nowMs = nowMs,
                                ),
                                onTap = { onSelectTarget(chat.nativeChatTarget) },
                                onTogglePin = {
                                    scope.launch { homeStore.togglePinPlannerChat(chat, profile) }
                                    onHaptic(NativeHapticStyle.LIGHT)
                                },
                                onOpenFullWeb = {
                                    onOpenWebViewRoute(chat.hashRoute, WebViewHandoffReason.FULL_WEB_VIEW)
                                },
                                onOpenAdjacent = { onOpenAdjacentWindow(chat.hashRoute) },
                                onViewDiff = { chat.diffViewerRequest?.let(onOpenDiffViewer) },
                            )
                        }
                        if (plannerPartition.scheduled.isNotEmpty()) {
                            item(key = "planner.scheduled.folder") {
                                Surface(
                                    onClick = {
                                        onHaptic(NativeHapticStyle.SELECTION)
                                        scheduledChatsExpanded = !showScheduled
                                    },
                                    shape = RoundedCornerShape(10.dp),
                                    color = PocketColors.Elevated.copy(alpha = 0.7f),
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .testTag("fastpath.home.planner.scheduledFolder"),
                                ) {
                                    Row(
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.Schedule,
                                            contentDescription = null,
                                            tint = PocketColors.TextDim,
                                            modifier = Modifier.size(16.dp),
                                        )
                                        Text(
                                            text = "Scheduled",
                                            style = MaterialTheme.typography.bodyMedium.copy(fontWeight = FontWeight.Medium),
                                            color = PocketColors.Text,
                                            modifier = Modifier.weight(1f),
                                        )
                                        NativeChatStatusDot(state = scheduledDot, size = 8.dp)
                                        Text(
                                            text = plannerPartition.scheduled.size.toString(),
                                            style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                            color = PocketColors.TextDim,
                                            modifier = Modifier
                                                .background(PocketColors.Background, CircleShape)
                                                .padding(horizontal = 7.dp, vertical = 2.dp),
                                        )
                                        Icon(
                                            imageVector = if (showScheduled) Icons.Rounded.KeyboardArrowDown else Icons.Rounded.ChevronRight,
                                            contentDescription = if (showScheduled) "Collapse scheduled" else "Expand scheduled",
                                            tint = PocketColors.TextDim,
                                            modifier = Modifier.size(18.dp),
                                        )
                                    }
                                }
                            }
                            if (showScheduled) {
                                items(plannerPartition.scheduled, key = { "planner:${it.id}" }) { chat ->
                                    Box(modifier = Modifier.fillMaxWidth().padding(start = 14.dp)) {
                                        HomePlannerChatRow(
                                            chat = chat,
                                            isSelected = selectedTarget?.id == chat.nativeChatTarget.id,
                                            supportsMultiWindow = layoutProfile.supportsMultiWindow,
                                            showAutoApproveShield = plannerAutoApproveMode == FleetAutoApproveDisclosure.PER_ROW &&
                                                chat.skipToolApprovalsEnabled,
                                            hasPendingApprovalOverride = chat.chatId in pendingPlannerApprovalIds,
                                            relativeTime = FleetSessionRowFormatter.compactRelativeTime(
                                                fromMs = chat.lastActivityAtMs,
                                                nowMs = nowMs,
                                            ),
                                            onTap = { onSelectTarget(chat.nativeChatTarget) },
                                            onTogglePin = {
                                                scope.launch { homeStore.togglePinPlannerChat(chat, profile) }
                                                onHaptic(NativeHapticStyle.LIGHT)
                                            },
                                            onOpenFullWeb = {
                                                onOpenWebViewRoute(chat.hashRoute, WebViewHandoffReason.FULL_WEB_VIEW)
                                            },
                                            onOpenAdjacent = { onOpenAdjacentWindow(chat.hashRoute) },
                                            onViewDiff = { chat.diffViewerRequest?.let(onOpenDiffViewer) },
                                        )
                                    }
                                }
                            }
                        }
                    }

                    // 5. Terminals / Shells
                    if (shells.isNotEmpty()) {
                        item(key = "header.shells") {
                            HomeSectionHeader(title = "Terminals", count = shells.size)
                        }
                        items(shells, key = { "shell:${it.id}" }) { shell ->
                            val shellTarget = if (canUseNativeTerminal) shell.nativeTerminalTarget else null
                            val rawPath = shell.cwd.ifBlank { shell.workspaceLabel }
                            HomeSessionRow(
                                session = shell,
                                isSelected = shellTarget != null && selectedTarget?.id == shellTarget.id,
                                supportsMultiWindow = layoutProfile.supportsMultiWindow,
                                shortWorkspace = shortWorkspaceByRaw[rawPath]
                                    ?: FleetSessionRowFormatter.shortWorkspaceName(rawPath),
                                relativeTime = FleetSessionRowFormatter.compactRelativeTime(
                                    fromMs = shell.updatedAtMs,
                                    nowMs = nowMs,
                                ),
                                onTap = {
                                    if (shellTarget != null) {
                                        onSelectTarget(shellTarget)
                                    } else {
                                        onOpenWebViewRoute(shell.hashRoute, WebViewHandoffReason.TERMINAL)
                                    }
                                },
                                onTogglePin = {
                                    scope.launch { homeStore.togglePinSession(shell, profile) }
                                    onHaptic(NativeHapticStyle.LIGHT)
                                },
                                onRequestStop = { confirmingStopSession = shell },
                                onRequestReattach = if (!shell.isLive && !shell.adoptTargetId.isNullOrBlank()) {
                                    {
                                        onHaptic(NativeHapticStyle.SELECTION)
                                        scope.launch {
                                            when (val outcome = homeStore.reattachAdoptedSession(shell, profile)) {
                                                is NativeHomeStore.FleetReattachOutcome.Attached -> {
                                                    val created = outcome.session
                                                    onShowToast?.invoke(NativeToastPayload(NativeToastKind.INFO, "Re-attached to \"${created.title}\""))
                                                    onSelectTarget(
                                                        FastPathTargetSelection.TerminalSession(
                                                            sessionId = created.id,
                                                            hostId = shell.hostId,
                                                            title = created.title.ifBlank { shell.displayTitle },
                                                            agentDisplayName = shell.agentDisplayName,
                                                            cwd = created.cwd.ifBlank { shell.cwd }.ifBlank { null },
                                                            isLive = true,
                                                            adopted = created.adopted,
                                                            skipPermissionsEnabled = created.skipPermissionsEnabled,
                                                        ),
                                                    )
                                                }
                                                is NativeHomeStore.FleetReattachOutcome.MissingTarget -> {
                                                    pendingRecreateShell = shell to outcome.prompt
                                                }
                                                is NativeHomeStore.FleetReattachOutcome.Failed -> {
                                                    onShowToast?.invoke(NativeToastPayload(NativeToastKind.INFO, outcome.message))
                                                }
                                                else -> Unit
                                            }
                                        }
                                    }
                                } else {
                                    null
                                },
                                onOpenFullWeb = {
                                    onOpenWebViewRoute(shell.hashRoute, WebViewHandoffReason.TERMINAL)
                                },
                                onOpenTerminal = {
                                    if (shellTarget != null) {
                                        onSelectTarget(shellTarget)
                                    } else {
                                        onOpenWebViewRoute(shell.hashRoute, WebViewHandoffReason.TERMINAL)
                                    }
                                },
                                onOpenAdjacent = { onOpenAdjacentWindow(shell.hashRoute) },
                                onViewDiff = { shell.diffViewerRequest?.let(onOpenDiffViewer) },
                                onBrowseFiles = onOpenFileBrowser?.let { cb ->
                                    {
                                        cb(
                                            FileBrowserOpenRequest.forSession(
                                                sessionId = shell.sessionId,
                                                hostId = shell.hostId,
                                                title = shell.title.ifBlank { shell.agentDisplayName },
                                                cwd = shell.cwd.ifBlank { null },
                                                transport = DiffViewerSessionTransport.TERMINAL,
                                            ),
                                        )
                                    }
                                },
                            )
                        }
                    }

                    // 6. Notes Vaults
                    if (vaults.isNotEmpty()) {
                        item(key = "header.vaults") {
                            HomeSectionHeader(title = "Notes Vaults", count = vaults.size)
                        }
                        items(vaults, key = { "vault:${it.id}" }) { vault ->
                            val vaultTarget = FastPathTargetSelection.NotesVault(
                                vaultId = vault.vaultId,
                                hostId = vault.hostId,
                                name = vault.name,
                            )
                            HomeVaultRow(
                                vault = vault,
                                isSelected = selectedTarget?.id == vaultTarget.id,
                                supportsMultiWindow = layoutProfile.supportsMultiWindow,
                                canOpenNativeReader = notesStore != null && captureQueueCoordinator != null,
                                onTap = {
                                    if (notesStore != null && captureQueueCoordinator != null) {
                                        onSelectTarget(vaultTarget)
                                    } else {
                                        onOpenWebViewRoute(vault.hashRoute, WebViewHandoffReason.NOTES)
                                    }
                                },
                                onOpenFullWeb = {
                                    onOpenWebViewRoute(vault.hashRoute, WebViewHandoffReason.NOTES)
                                },
                                onStartFlashcardStudy = onStartFlashcardStudy?.let { cb ->
                                    { cb(vault.vaultId, vault.name, vault.hostId, null) }
                                },
                                onOpenAdjacent = { onOpenAdjacentWindow(vault.hashRoute) },
                            )
                        }
                    }

                    // 6b. Document Workspaces (PA-414)
                    if (docWorkspaces.isNotEmpty() && docWorkspacesStore != null) {
                        item(key = "header.docWorkspaces") {
                            HomeSectionHeader(title = "Document Workspaces", count = docWorkspaces.size)
                        }
                        items(docWorkspaces, key = { "docws:${it.id}" }) { ws ->
                            val wsTarget = FastPathTargetSelection.DocWorkspace(
                                workspaceId = ws.workspaceId,
                                hostId = ws.hostId,
                                name = ws.name,
                            )
                            HomeDocWorkspaceRow(
                                workspace = ws,
                                isSelected = selectedTarget?.id == wsTarget.id,
                                onTap = {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    onSelectTarget(wsTarget)
                                },
                            )
                        }
                    }

                    // 7. Projects
                    if (projects.isNotEmpty()) {
                        val allSessionsForRollup = homeState.sessions + homeState.shells
                        item(key = "header.projects") {
                            HomeSectionHeader(title = "Projects", count = projects.size)
                        }
                        items(projects, key = { "proj:${it.id}" }) { project ->
                            HomeProjectRow(
                                project = project,
                                allSessions = allSessionsForRollup,
                                supportsMultiWindow = layoutProfile.supportsMultiWindow,
                                isLocked = isLocked,
                                useNativeTerminal = canUseNativeTerminal,
                                onOpenChatTarget = { target -> onSelectTarget(target) },
                                onOpenWebRoute = { route, reason -> onOpenWebViewRoute(route, reason) },
                                onOpenAdjacent = onOpenAdjacentWindow,
                                onViewDiff = onOpenDiffViewer,
                                onBrowseFiles = onOpenFileBrowser?.let { cb ->
                                    {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        cb(projectFileBrowserRequest(project))
                                    }
                                },
                                onNewSessionHere = onOpenNewSession?.let { cb ->
                                    {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        cb(
                                            NativeSessionLaunchKind.CODING_SESSION,
                                            project.hostId ?: homeState.selectedHostId,
                                            project.cwd,
                                        )
                                    }
                                },
                                onManageWorktrees = if (onOpenWorktreeManager != null && project.isGitRepo) {
                                    {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        onOpenWorktreeManager(
                                            project.hostId ?: homeState.selectedHostId,
                                            project.cwd,
                                        )
                                    }
                                } else {
                                    null
                                },
                                onOpenBrowser = project.browserId?.let { bid ->
                                    {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        val req = NativeBrowserOpenRequest(
                                            browserId = bid,
                                            hostId = project.hostId ?: homeState.selectedHostId,
                                            hostLabel = project.hostLabel,
                                            label = project.name,
                                        )
                                        if (onOpenBrowser != null) {
                                            onOpenBrowser(req)
                                        } else {
                                            onOpenWebViewRoute(req.fullWebHashRoute, WebViewHandoffReason.FULL_WEB_VIEW)
                                        }
                                    }
                                },
                            )
                        }
                    }

                    if (browsers.isNotEmpty()) {
                        item(key = "header.browsers") {
                            HomeSectionHeader(
                                title = "Shared Browsers",
                                count = browsers.size,
                                accentColor = if (browsers.any { it.safePendingHelp > 0 }) PocketColors.Warn else PocketColors.Accent,
                            )
                        }
                        items(browsers, key = { "browser:${it.stableId}" }) { browser ->
                            HomeBrowserRow(
                                entry = browser,
                                onClick = {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    if (onOpenBrowser != null) {
                                        onOpenBrowser(browser.openRequest)
                                    } else {
                                        onOpenWebViewRoute(browser.openRequest.fullWebHashRoute, WebViewHandoffReason.FULL_WEB_VIEW)
                                    }
                                },
                            )
                        }
                    }

                    if (homeState.isEffectivelyEmpty && vaults.isEmpty() && docWorkspaces.isEmpty() && !homeState.isLoading) {
                        item(key = "home.empty") {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(vertical = 36.dp, horizontal = 16.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = if (homeState.searchQuery.isNotBlank()) {
                                        "No matching sessions, chats, or projects."
                                    } else {
                                        "No active sessions or chats yet."
                                    },
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = PocketColors.TextDim,
                                )
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    if (onOpenNewSession != null) {
                                        Button(
                                            onClick = {
                                                onOpenNewSession(
                                                    NativeSessionLaunchKind.CODING_SESSION,
                                                    homeState.selectedHostId,
                                                    null,
                                                )
                                            },
                                            shape = RoundedCornerShape(10.dp),
                                            colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Accent),
                                        ) {
                                            Text("New Session", color = Color.White)
                                        }
                                    }
                                    OutlinedButton(
                                        onClick = {
                                            onOpenWebViewRoute(
                                                FastPathRouteBuilder.composeHash(hostId = homeState.selectedHostId),
                                                WebViewHandoffReason.COMPOSE,
                                            )
                                        },
                                        shape = RoundedCornerShape(10.dp),
                                    ) {
                                        Text("Full View")
                                    }
                                }
                            }
                        }
                    }
                }
            }
            // Compact non-overlapping bottom navigation bar (Home / Agents / Notes)
            if (!isLocked && (onOpenMissionControl != null || (notesStore != null && vaults.isNotEmpty()))) {
                HorizontalDivider(color = PocketColors.Border)
                Surface(
                    color = PocketColors.Background,
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("fastpath.home.bottomBar"),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 8.dp, vertical = 6.dp),
                        horizontalArrangement = Arrangement.SpaceEvenly,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        NativeHomeDockTab(
                            icon = Icons.Rounded.Home,
                            label = "Home",
                            selected = selectedTarget == null ||
                                (selectedTarget !is FastPathTargetSelection.NotesVault &&
                                    selectedTarget !is FastPathTargetSelection.DocWorkspace),
                            badgeCount = 0,
                            onClick = {
                                onHaptic(NativeHapticStyle.SELECTION)
                                if (selectedTarget is FastPathTargetSelection.NotesVault ||
                                    selectedTarget is FastPathTargetSelection.DocWorkspace
                                ) {
                                    onSelectTarget(null)
                                }
                            },
                            tag = "fastpath.home.tab.home",
                            modifier = Modifier.weight(1f),
                        )
                        if (onOpenMissionControl != null) {
                            NativeHomeDockTab(
                                icon = Icons.Rounded.Dashboard,
                                label = "Agents",
                                selected = false,
                                badgeCount = homeState.pendingApprovals.size,
                                onClick = {
                                    onHaptic(NativeHapticStyle.SELECTION)
                                    onOpenMissionControl()
                                },
                                tag = "fastpath.home.tab.agents",
                                modifier = Modifier.weight(1f),
                            )
                        }
                        if (notesStore != null && captureQueueCoordinator != null && vaults.isNotEmpty()) {
                            NativeHomeDockTab(
                                icon = Icons.AutoMirrored.Rounded.MenuBook,
                                label = "Notes",
                                selected = selectedTarget is FastPathTargetSelection.NotesVault,
                                badgeCount = 0,
                                onClick = {
                                    onHaptic(NativeHapticStyle.SELECTION)
                                    val first = vaults.first()
                                    onSelectTarget(
                                        FastPathTargetSelection.NotesVault(
                                            vaultId = first.vaultId,
                                            hostId = first.hostId,
                                            name = first.name,
                                        ),
                                    )
                                },
                                tag = "fastpath.home.tab.notes",
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }
                }
            }
        }

        // ---- Right Detail Pane (Dual-Pane Tablet / Unfolded Fold) ----
        if (isDualPane) {
            if (!inspectorCollapsedSidebar) {
                VerticalDivider(color = PocketColors.Border)
            }
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxHeight()
                    .testTag("fastpath.home.detailPane"),
            ) {
                if (selectedTarget != null) {
                    if (selectedTarget is FastPathTargetSelection.TerminalSession &&
                        terminalStore != null &&
                        macroStore != null &&
                        keepAwakeManager != null
                    ) {
                        val termTabId = selectedTarget.id
                        wrapWithInspectorIfSupported(
                            target = selectedTarget,
                            allowCollapseOuterSidebar = !inspectorCollapsedSidebar,
                            wrapModifier = Modifier.fillMaxSize(),
                        ) {
                            androidx.compose.runtime.key(termTabId) {
                                val matchingShell = homeState.sessions.firstOrNull {
                                    it.sessionId == selectedTarget.sessionId && it.hostId == selectedTarget.hostId
                                }
                                NativeTerminalScreen(
                                    terminalStore = terminalStore,
                                    macroStore = macroStore,
                                    keepAwakeManager = keepAwakeManager,
                                    profile = profile,
                                    sessionId = selectedTarget.sessionId,
                                    hostId = selectedTarget.hostId,
                                    initialTitle = selectedTarget.title,
                                    agentDisplayName = selectedTarget.agentDisplayName,
                                    cwd = selectedTarget.cwd,
                                    isLive = selectedTarget.isLive,
                                    adopted = selectedTarget.adopted,
                                    adoptTargetId = matchingShell?.adoptTargetId,
                                    adoptSessionName = matchingShell?.adoptSessionName,
                                    skipPermissionsEnabled = selectedTarget.skipPermissionsEnabled,
                                    layoutProfile = layoutProfile,
                                    isLocked = isLocked,
                                    showBackButton = inspectorCollapsedSidebar,
                                    showSummarizeAction = showSummarizeAction,
                                    tabletopNav = tabletopNav,
                                    onBack = {
                                        if (inspectorCollapsedSidebar) {
                                            inspectorCollapsedSidebar = false
                                            workspaceInspectorHandle?.inspectorStore?.closeInspector()
                                        } else {
                                            onSelectTarget(null)
                                        }
                                    },
                                    onOpenWebFallback = { hash -> onOpenWebViewRoute(hash, WebViewHandoffReason.TERMINAL) },
                                    onOpenDiffViewer = onOpenDiffViewer,
                                    onOpenFileBrowser = onOpenFileBrowser,
                                    onOpenMacroEditor = { onOpenMacroEditor?.invoke() },
                                    onShareRouteQr = onShareHashRouteQr,
                                    onSummarizeTerminalLog = onSummarizeTerminalLog,
                                    onShowToast = { toast -> onShowToast?.invoke(toast) },
                                    onSessionStopped = {
                                        onSelectTarget(null)
                                        scope.launch { homeStore.refresh(profile = profile) }
                                    },
                                    onSessionReattached = { created ->
                                        scope.launch { homeStore.refresh(profile = profile) }
                                        onSelectTarget(
                                            FastPathTargetSelection.TerminalSession(
                                                sessionId = created.id,
                                                hostId = selectedTarget.hostId,
                                                title = created.title.ifBlank { selectedTarget.title },
                                                agentDisplayName = selectedTarget.agentDisplayName,
                                                cwd = created.cwd.ifBlank { selectedTarget.cwd.orEmpty() }.ifBlank { null },
                                                isLive = true,
                                                adopted = created.adopted,
                                                skipPermissionsEnabled = created.skipPermissions,
                                            ),
                                        )
                                    },
                                    isInspectorOpen = isInspectorOpen,
                                    onToggleInspector = toggleWorkspaceInspector,
                                    onTerminalFocusChanged = onPrimaryTerminalFocusChanged,
                                    shouldKeepConnectionOnDisappear = shouldKeepTerminalConnectionOnDisappear?.let { cb ->
                                        { cb(termTabId) }
                                    },
                                    onHaptic = onHaptic,
                                    modifier = Modifier.fillMaxSize(),
                                )
                            }
                        }
                    } else if (selectedTarget is FastPathTargetSelection.NotesVault &&
                        notesStore != null &&
                        captureQueueCoordinator != null
                    ) {
                        androidx.compose.runtime.key(selectedTarget.id) {
                            NativeNotesBrowserScreen(
                                notesStore = notesStore,
                                captureQueueCoordinator = captureQueueCoordinator,
                                profile = profile,
                                vaultId = selectedTarget.vaultId,
                                vaultName = selectedTarget.name,
                                hostId = selectedTarget.hostId,
                                initialNotePath = selectedTarget.initialNotePath,
                                isOnline = isOnline,
                                isLocked = isLocked,
                                treePreferences = notesTreePreferences,
                                showBackButton = false,
                                isManagedByTabPool = isManagedByTabPool,
                                audioFocusManager = audioFocusManager,
                                onBack = { onSelectTarget(null) },
                                onOpenFullWebView = { hash -> onOpenWebViewRoute(hash, WebViewHandoffReason.NOTES) },
                                onStartFlashcardStudy = { vId, vName, hId, fPath ->
                                    onStartFlashcardStudy?.invoke(vId, vName, hId, fPath)
                                },
                                onShareRouteQr = onShareHashRouteQr,
                                showSummarizeAction = showSummarizeAction,
                                onSummarizeNote = onSummarizeNote,
                                editorStore = noteEditorStore,
                                annotationsStore = annotationsStore,
                                onOpenImportTriage = onOpenImportTriage,
                                onOpenPdfAnnotator = onOpenPdfAnnotator,
                                onAskVaultAI = onAskVaultAI,
                                onResumeDraftTarget = { vId, vName, hId, nPath ->
                                    onSelectTarget(
                                        FastPathTargetSelection.NotesVault(
                                            vaultId = vId,
                                            hostId = hId,
                                            name = vName,
                                            initialNotePath = nPath,
                                        ),
                                    )
                                },
                                quickLookTempStaging = quickLookTempStaging,
                                cookieHeaderProvider = cookieHeaderProvider,
                                onHaptic = onHaptic,
                                modifier = Modifier.fillMaxSize(),
                            )
                        }
                    } else if (selectedTarget is FastPathTargetSelection.DocWorkspace &&
                        docWorkspacesStore != null &&
                        quickLookTempStaging != null &&
                        cookieHeaderProvider != null
                    ) {
                        androidx.compose.runtime.key(selectedTarget.id) {
                            NativeDocWorkspacesScreen(
                                store = docWorkspacesStore,
                                profile = profile,
                                workspaceId = selectedTarget.workspaceId,
                                workspaceName = selectedTarget.name,
                                hostId = selectedTarget.hostId,
                                showBackButton = false,
                                isLocked = isLocked,
                                quickLookTempStaging = quickLookTempStaging,
                                cookieHeaderProvider = cookieHeaderProvider,
                                onBack = { onSelectTarget(null) },
                                onHaptic = onHaptic,
                                modifier = Modifier.fillMaxSize(),
                            )
                        }
                    } else {
                        val chatTabId = selectedTarget.id
                        wrapWithInspectorIfSupported(
                            target = selectedTarget,
                            allowCollapseOuterSidebar = !inspectorCollapsedSidebar,
                            wrapModifier = Modifier.fillMaxSize(),
                        ) {
                            androidx.compose.runtime.key(chatTabId) {
                                NativeChatScreen(
                                    activity = activity,
                                    chatStore = chatStore,
                                    target = selectedTarget,
                                    profile = profile,
                                    isLocked = isLocked,
                                    showBackButton = inspectorCollapsedSidebar,
                                    isManagedByTabPool = isManagedByTabPool,
                                    shouldKeepStreamOnDisappear = shouldKeepChatStreamOnDisappear?.let { cb ->
                                        { cb(chatTabId) }
                                    },
                                    onDraftDidBecomeNonEmpty = onChatDraftDidBecomeNonEmpty?.let { cb ->
                                        { cb(chatTabId) }
                                    },
                                    scrollMemory = scrollMemory,
                                    audioFocusManager = audioFocusManager,
                                    onBack = {
                                        if (inspectorCollapsedSidebar) {
                                            inspectorCollapsedSidebar = false
                                            workspaceInspectorHandle?.inspectorStore?.closeInspector()
                                        } else {
                                            onSelectTarget(null)
                                        }
                                    },
                                    onOpenFullWebView = { hash -> onOpenWebViewRoute(hash, WebViewHandoffReason.FULL_WEB_VIEW) },
                                    onOpenDiffViewer = onOpenDiffViewer,
                                    onOpenFileBrowser = onOpenFileBrowser,
                                    onOpenBrowser = onOpenBrowser,
                                    onOpenVoiceMode = onOpenVoiceMode,
                                    onRequestLiveTextOcr = onRequestLiveTextOcrForComposer,
                                    onShareRouteQr = onShareRouteQr?.let { cb -> { cb(selectedTarget) } },
                                    isInspectorOpen = isInspectorOpen,
                                    onToggleInspector = toggleWorkspaceInspector,
                                    onTurnCompleted = notifyInspectorTurnCompleted,
                                    onSessionResumed = { resumed -> onSelectTarget(resumed) },
                                    cookieHeaderProvider = cookieHeaderProvider,
                                    quickLookTempStaging = quickLookTempStaging,
                                    usageProviders = usageState?.providers.orEmpty(),
                                    isPhone = !isDualPane,
                                    onHaptic = onHaptic,
                                    modifier = Modifier.fillMaxSize(),
                                )
                            }
                        }
                    }
                } else {
                    Column(
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(32.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.Center,
                    ) {
                        PocketAgentBrandMark(size = 56.dp)
                        Spacer(Modifier.height(14.dp))
                        Text(
                            text = "Native Fast-Path Ready",
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                        )
                        Spacer(Modifier.height(6.dp))
                        Text(
                            text = "Select a Coding Agent, Pocket Agent chat, or Notes vault on the left for instant 120 Hz reading and streaming, or open a terminal / full editor in pre-warmed WebView.",
                            style = MaterialTheme.typography.bodySmall,
                            color = PocketColors.TextDim,
                        )
                        Spacer(Modifier.height(14.dp))
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (onOpenNewSession != null) {
                                Button(
                                    onClick = {
                                        if (!isLocked) {
                                            onHaptic(NativeHapticStyle.LIGHT)
                                            onOpenNewSession(
                                                NativeSessionLaunchKind.CODING_SESSION,
                                                homeState.selectedHostId,
                                                null,
                                            )
                                        }
                                    },
                                    enabled = !isLocked,
                                    shape = RoundedCornerShape(10.dp),
                                    colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Accent),
                                    modifier = Modifier.testTag("fastpath.home.detailNewSessionButton"),
                                ) {
                                    Icon(Icons.Rounded.Add, contentDescription = null, tint = Color.White, modifier = Modifier.size(16.dp))
                                    Spacer(Modifier.width(4.dp))
                                    Text("New Session", color = Color.White, maxLines = 1, softWrap = false)
                                }
                            }
                            if (onOpenMissionControl != null) {
                                OutlinedButton(
                                    onClick = {
                                        if (!isLocked) {
                                            onHaptic(NativeHapticStyle.LIGHT)
                                            onOpenMissionControl()
                                        }
                                    },
                                    enabled = !isLocked,
                                    shape = RoundedCornerShape(10.dp),
                                    modifier = Modifier.testTag("fastpath.home.detailMissionControlButton"),
                                ) {
                                    Icon(Icons.Rounded.Dashboard, contentDescription = null, tint = PocketColors.Accent, modifier = Modifier.size(16.dp))
                                    Spacer(Modifier.width(4.dp))
                                    Text("Mission Control", color = PocketColors.Text, maxLines = 1, softWrap = false)
                                }
                            }
                            if (onOpenOpsConsole != null) {
                                OutlinedButton(
                                    onClick = {
                                        if (!isLocked) {
                                            onHaptic(NativeHapticStyle.LIGHT)
                                            onOpenOpsConsole(NativeOpsConsoleTab.CRON, homeState.selectedHostId)
                                        }
                                    },
                                    enabled = !isLocked,
                                    shape = RoundedCornerShape(10.dp),
                                    modifier = Modifier.testTag("fastpath.home.detailOpsConsoleButton"),
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.Schedule,
                                        contentDescription = null,
                                        tint = PocketColors.Accent,
                                        modifier = Modifier.size(16.dp),
                                    )
                                    Spacer(Modifier.width(6.dp))
                                    Text("Ops Console", color = PocketColors.Text, maxLines = 1, softWrap = false)
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Per-Hub-host Safety Color Tag picker dialog
    val colorTarget = editingHostColor
    if (colorTarget != null && onSetHostColorTag != null && !isLocked) {
        HostColorTagPickerDialog(
            hostLabel = colorTarget.label,
            currentTag = profile.hostColorTags[colorTarget.id],
            serverFallbackTag = profile.colorTag,
            onSelect = { tag ->
                onSetHostColorTag(colorTarget.id, tag)
                onHaptic(NativeHapticStyle.SELECTION)
            },
            onDismiss = { editingHostColor = null },
        )
    }

    // Explicit Stop/Detach Session confirmation dialog
    val stopTarget = confirmingStopSession
    if (stopTarget != null) {
        AlertDialog(
            onDismissRequest = { confirmingStopSession = null },
            title = {
                Text(if (stopTarget.adopted) "Detach from tmux session?" else "Stop Session?")
            },
            text = {
                Text(
                    if (stopTarget.adopted) {
                        "Detach from \"${stopTarget.displayTitle}\"? The underlying tmux pane will stay alive on the host so you can re-attach later."
                    } else {
                        "Terminate \"${stopTarget.displayTitle}\"? Running commands in this session will stop."
                    },
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmingStopSession = null
                        scope.launch {
                            homeStore.stopSession(stopTarget, profile)
                            if (selectedTarget?.id == stopTarget.nativeChatTarget?.id) {
                                onSelectTarget(null)
                            }
                        }
                        onHaptic(NativeHapticStyle.WARNING)
                    },
                    modifier = Modifier.testTag("fastpath.home.confirmStopButton"),
                ) {
                    Text(
                        if (stopTarget.adopted) "Detach" else "Stop Session",
                        color = PocketColors.Danger,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmingStopSession = null }) {
                    Text("Cancel")
                }
            },
        )
    }

    val recreateShell = pendingRecreateShell
    if (recreateShell != null && !isLocked) {
        val (origItem, prompt) = recreateShell
        AlertDialog(
            onDismissRequest = { pendingRecreateShell = null },
            title = { Text("Recreate tmux session") },
            text = {
                Text(
                    "The tmux session \"${prompt.sessionName}\" is no longer running on this host. Recreate it in ${prompt.displayLocation} and attach?",
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        pendingRecreateShell = null
                        onHaptic(NativeHapticStyle.SELECTION)
                        scope.launch {
                            when (val outcome = homeStore.recreateAndAttachAdoptedSession(origItem, prompt, profile)) {
                                is NativeHomeStore.FleetReattachOutcome.Attached -> {
                                    val created = outcome.session
                                    onShowToast?.invoke(NativeToastPayload(NativeToastKind.INFO, "Re-attached to \"${created.title}\""))
                                    onSelectTarget(
                                        FastPathTargetSelection.TerminalSession(
                                            sessionId = created.id,
                                            hostId = origItem.hostId,
                                            title = created.title.ifBlank { origItem.displayTitle },
                                            agentDisplayName = origItem.agentDisplayName,
                                            cwd = created.cwd.ifBlank { origItem.cwd }.ifBlank { null },
                                            isLive = true,
                                            adopted = created.adopted,
                                            skipPermissionsEnabled = created.skipPermissionsEnabled,
                                        ),
                                    )
                                }
                                is NativeHomeStore.FleetReattachOutcome.Failed -> {
                                    onShowToast?.invoke(NativeToastPayload(NativeToastKind.INFO, outcome.message))
                                }
                                else -> Unit
                            }
                        }
                    },
                ) {
                    Text("Recreate & Attach", fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingRecreateShell = null }) {
                    Text("Cancel")
                }
            },
        )
    }
}

@Composable
private fun HomeSectionHeader(
    title: String,
    count: Int,
    accentColor: Color = PocketColors.TextDim,
    showAutoApproveBadge: Boolean = false,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 6.dp, bottom = 2.dp, start = 4.dp, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(
            text = title.uppercase(),
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.SemiBold,
            color = accentColor,
        )
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (showAutoApproveBadge) {
                Row(
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(PocketColors.Warn.copy(alpha = 0.12f))
                        .padding(horizontal = 6.dp, vertical = 1.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Shield,
                        contentDescription = null,
                        tint = PocketColors.Warn,
                        modifier = Modifier.size(10.dp),
                    )
                    Text(
                        text = "Auto-approve",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Warn,
                    )
                }
            }
            Text(
                text = count.toString(),
                style = MaterialTheme.typography.labelSmall,
                color = accentColor,
            )
        }
    }
}

@Composable
private fun HomePendingApprovalRow(
    item: FleetPendingApprovalItem,
    colorBadge: HostColorBadgeInfo? = null,
    isBusy: Boolean,
    onOpenNativeChat: () -> Unit,
    onOpenFullView: () -> Unit,
    onDecide: (allow: Boolean) -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = PocketColors.Background,
        border = BorderStroke(1.5.dp, PocketColors.Warn),
        onClick = onOpenNativeChat,
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.home.approval.${item.id}"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.WarningAmber,
                    contentDescription = null,
                    tint = PocketColors.Warn,
                    modifier = Modifier.size(18.dp),
                )
                Column(modifier = Modifier.weight(1f)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = item.title,
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        if (colorBadge != null) {
                            HostColorBadgePill(
                                badge = colorBadge,
                                isDarkSurface = false,
                                compact = true,
                            )
                        }
                    }
                    val meta = buildList {
                        add(item.subtitle)
                        item.toolName?.let { add(it) }
                        item.hostLabel?.let { add(it) }
                    }.joinToString(" · ")
                    Text(
                        text = meta,
                        style = MaterialTheme.typography.labelSmall,
                        color = PocketColors.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            val inputPrev = item.inputPreview
            if (!inputPrev.isNullOrBlank()) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 160.dp)
                        .clip(RoundedCornerShape(8.dp))
                        .background(PocketColors.Console)
                        .verticalScroll(rememberScrollState())
                        .padding(8.dp),
                ) {
                    Text(
                        text = inputPrev,
                        fontFamily = FontFamily.Monospace,
                        style = MaterialTheme.typography.labelSmall,
                        color = PocketColors.ConsoleText,
                    )
                }
            }

            if (!item.allowsInlineApproval) {
                val inspectReason = when {
                    !item.isPreviewLoaded ->
                        "Open chat or Full View to inspect command before allowing."
                    item.hasQuestions ->
                        "Interactive prompt — tap Inspect to answer in Full View."
                    item.isInputTruncated ->
                        "Command was truncated (${item.inputTotalChars ?: 0} chars) — tap Inspect to review in Full View before allowing."
                    !item.fitsHomeInlinePreview ->
                        "Command is too long for quick Home approval — tap Inspect to review in full before allowing."
                    else ->
                        "Tap Inspect to review this approval before allowing."
                }
                Text(
                    text = inspectReason,
                    style = MaterialTheme.typography.labelSmall,
                    color = PocketColors.Warn,
                )
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (item.canDecideDirectly) {
                    OutlinedButton(
                        enabled = !isBusy,
                        onClick = { onDecide(false) },
                        shape = RoundedCornerShape(10.dp),
                        border = BorderStroke(1.dp, PocketColors.Danger),
                        modifier = Modifier
                            .weight(1f)
                            .testTag("fastpath.home.approval.deny.${item.sessionId}"),
                    ) {
                        Text("Deny", color = PocketColors.Danger, fontWeight = FontWeight.SemiBold)
                    }
                }
                if (item.allowsInlineApproval) {
                    Button(
                        enabled = !isBusy,
                        onClick = { onDecide(true) },
                        shape = RoundedCornerShape(10.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Ok),
                        modifier = Modifier
                            .weight(1f)
                            .testTag("fastpath.home.approval.allow.${item.sessionId}"),
                    ) {
                        Text("Allow", color = Color.White, fontWeight = FontWeight.SemiBold)
                    }
                } else {
                    Button(
                        onClick = onOpenFullView,
                        shape = RoundedCornerShape(10.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Accent),
                        modifier = Modifier.weight(1f),
                    ) {
                        Text("Inspect", color = Color.White, fontWeight = FontWeight.SemiBold)
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)
@Composable
private fun HomeSessionRow(
    session: FleetSessionItem,
    isSelected: Boolean,
    supportsMultiWindow: Boolean,
    shortWorkspace: String = FleetSessionRowFormatter.shortWorkspaceName(
        session.cwd.ifBlank { session.workspaceLabel },
    ),
    showAutoApproveShield: Boolean = false,
    relativeTime: String = "",
    onTap: () -> Unit,
    onTogglePin: () -> Unit,
    onRequestStop: () -> Unit,
    onRequestReattach: (() -> Unit)? = null,
    onOpenFullWeb: () -> Unit,
    onOpenTerminal: () -> Unit,
    onOpenAdjacent: () -> Unit,
    onViewDiff: () -> Unit,
    onBrowseFiles: (() -> Unit)? = null,
) {
    var menuExpanded by remember { mutableStateOf(false) }

    val swipeState = rememberSwipeToDismissBoxState(
        confirmValueChange = { value ->
            when (value) {
                SwipeToDismissBoxValue.StartToEnd -> {
                    onTogglePin()
                    false
                }
                SwipeToDismissBoxValue.EndToStart -> {
                    if (session.isLive) {
                        onRequestStop()
                    } else {
                        onOpenTerminal()
                    }
                    false
                }
                SwipeToDismissBoxValue.Settled -> false
            }
        },
    )

    SwipeToDismissBox(
        state = swipeState,
        backgroundContent = {
            if (swipeState.dismissDirection == SwipeToDismissBoxValue.Settled) {
                Spacer(Modifier.fillMaxSize())
            } else {
                val isStart = swipeState.dismissDirection == SwipeToDismissBoxValue.StartToEnd
                val bg = if (isStart) {
                    Color(0xFFE5F0FF)
                } else if (session.isLive) {
                    Color(0xFFFDECEB)
                } else {
                    PocketColors.Elevated
                }
                Row(
                    modifier = Modifier
                        .fillMaxSize()
                        .clip(RoundedCornerShape(12.dp))
                        .background(bg)
                        .padding(horizontal = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = if (isStart) Arrangement.Start else Arrangement.End,
                ) {
                    if (isStart) {
                        Icon(Icons.Rounded.PushPin, contentDescription = null, tint = PocketColors.Accent, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text(if (session.pinned) "Unpin" else "Pin", color = PocketColors.Accent, style = MaterialTheme.typography.labelMedium)
                    } else {
                        Text(
                            if (session.isLive) "Stop" else "Terminal",
                            color = if (session.isLive) PocketColors.Danger else PocketColors.Text,
                            style = MaterialTheme.typography.labelMedium,
                        )
                        Spacer(Modifier.width(6.dp))
                        Icon(
                            if (session.isLive) Icons.Rounded.Stop else Icons.Rounded.Terminal,
                            contentDescription = null,
                            tint = if (session.isLive) PocketColors.Danger else PocketColors.Text,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }
        },
    ) {
        Surface(
            shape = RoundedCornerShape(12.dp),
            color = if (isSelected) Color(0xFFEEF4FF) else PocketColors.Background,
            border = BorderStroke(1.dp, if (isSelected) PocketColors.Accent else PocketColors.Border),
            modifier = Modifier
                .fillMaxWidth()
                .combinedClickable(
                    onClick = onTap,
                    onLongClick = { menuExpanded = true },
                )
                .testTag("fastpath.home.session.${session.sessionId}"),
        ) {
            Row(
                modifier = Modifier.padding(start = 12.dp, end = 4.dp, top = 10.dp, bottom = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                val icon: ImageVector = if (session.isTerminal) Icons.Rounded.Terminal else Icons.Rounded.Code
                val dotState = NativeChatStatusDotState.forSession(session)
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    tint = PocketColors.Text,
                    modifier = Modifier.size(20.dp),
                )
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        NativeChatStatusDot(state = dotState, size = 8.dp)
                        if (session.pinned) {
                            Icon(
                                imageVector = Icons.Rounded.PushPin,
                                contentDescription = "Pinned",
                                tint = PocketColors.Accent,
                                modifier = Modifier.size(12.dp),
                            )
                        }
                        Text(
                            text = session.displayTitle,
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = if (session.unread || isSelected) FontWeight.SemiBold else FontWeight.Medium,
                            color = PocketColors.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        if (relativeTime.isNotEmpty()) {
                            Text(
                                text = relativeTime,
                                style = MaterialTheme.typography.labelSmall,
                                color = PocketColors.TextDim,
                                maxLines = 1,
                            )
                        }
                    }
                    val meta = buildList {
                        if (shortWorkspace.isNotBlank()) add(shortWorkspace)
                        add(
                            FleetSessionRowFormatter.shortAgentName(
                                agent = session.agent,
                                displayName = session.agentDisplayName,
                            ),
                        )
                        if (session.effectiveAwaitingApproval) add("Approval needed")
                    }.joinToString(" · ")
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = meta,
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.TextDim,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        if (showAutoApproveShield) {
                            Icon(
                                imageVector = Icons.Rounded.Shield,
                                contentDescription = "Auto-approve enabled",
                                tint = PocketColors.Warn,
                                modifier = Modifier.size(12.dp),
                            )
                        }
                    }
                }
                Box {
                    IconButton(
                        onClick = { menuExpanded = true },
                        modifier = Modifier
                            .size(34.dp)
                            .testTag("fastpath.home.sessionMenu.${session.sessionId}"),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.MoreVert,
                            contentDescription = "Session options",
                            tint = PocketColors.TextDim,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                    DropdownMenu(
                        expanded = menuExpanded,
                        onDismissRequest = { menuExpanded = false },
                    ) {
                        if (!session.isTerminal) {
                            DropdownMenuItem(
                                text = { Text("Open Native Chat") },
                                onClick = {
                                    menuExpanded = false
                                    onTap()
                                },
                            )
                        }
                        DropdownMenuItem(
                            leadingIcon = { Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null) },
                            text = { Text("Open Full Web View") },
                            onClick = {
                                menuExpanded = false
                                onOpenFullWeb()
                            },
                        )
                        DropdownMenuItem(
                            leadingIcon = { Icon(Icons.Rounded.Terminal, contentDescription = null) },
                            text = { Text("Open in Terminal") },
                            onClick = {
                                menuExpanded = false
                                onOpenTerminal()
                            },
                        )
                        if (supportsMultiWindow) {
                            DropdownMenuItem(
                                leadingIcon = { Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null) },
                                text = { Text("Open Adjacent Multi-Window") },
                                onClick = {
                                    menuExpanded = false
                                    onOpenAdjacent()
                                },
                            )
                        }
                        if (onBrowseFiles != null) {
                            DropdownMenuItem(
                                leadingIcon = { Icon(Icons.Rounded.FolderOpen, contentDescription = null) },
                                text = { Text("Browse Workspace Files") },
                                onClick = {
                                    menuExpanded = false
                                    onBrowseFiles()
                                },
                            )
                        }
                        if (session.diffViewerRequest != null) {
                            DropdownMenuItem(
                                leadingIcon = { Icon(Icons.Rounded.Difference, contentDescription = null) },
                                text = { Text("View Diff") },
                                onClick = {
                                    menuExpanded = false
                                    onViewDiff()
                                },
                            )
                        }
                        DropdownMenuItem(
                            leadingIcon = { Icon(Icons.Rounded.PushPin, contentDescription = null) },
                            text = { Text(if (session.pinned) "Unpin" else "Pin") },
                            onClick = {
                                menuExpanded = false
                                onTogglePin()
                            },
                        )
                        if (session.isLive) {
                            DropdownMenuItem(
                                leadingIcon = { Icon(Icons.Rounded.Stop, contentDescription = null, tint = PocketColors.Danger) },
                                text = { Text(if (session.adopted) "Detach" else "Stop Session", color = PocketColors.Danger) },
                                onClick = {
                                    menuExpanded = false
                                    onRequestStop()
                                },
                            )
                        } else if (onRequestReattach != null) {
                            DropdownMenuItem(
                                leadingIcon = { Icon(Icons.Rounded.Refresh, contentDescription = null, tint = PocketColors.Accent) },
                                text = { Text("Re-attach", color = PocketColors.Accent) },
                                onClick = {
                                    menuExpanded = false
                                    onRequestReattach()
                                },
                            )
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class, ExperimentalFoundationApi::class)
@Composable
private fun HomePlannerChatRow(
    chat: FleetPlannerChatItem,
    isSelected: Boolean,
    supportsMultiWindow: Boolean,
    showAutoApproveShield: Boolean = false,
    hasPendingApprovalOverride: Boolean = false,
    relativeTime: String = "",
    onTap: () -> Unit,
    onTogglePin: () -> Unit,
    onOpenFullWeb: () -> Unit,
    onOpenAdjacent: () -> Unit,
    onViewDiff: () -> Unit,
) {
    var menuExpanded by remember { mutableStateOf(false) }

    val swipeState = rememberSwipeToDismissBoxState(
        confirmValueChange = { value ->
            when (value) {
                SwipeToDismissBoxValue.StartToEnd -> {
                    onTogglePin()
                    false
                }
                SwipeToDismissBoxValue.EndToStart -> {
                    onOpenFullWeb()
                    false
                }
                SwipeToDismissBoxValue.Settled -> false
            }
        },
    )

    SwipeToDismissBox(
        state = swipeState,
        backgroundContent = {
            if (swipeState.dismissDirection == SwipeToDismissBoxValue.Settled) {
                Spacer(Modifier.fillMaxSize())
            } else {
                val isStart = swipeState.dismissDirection == SwipeToDismissBoxValue.StartToEnd
                Row(
                    modifier = Modifier
                        .fillMaxSize()
                        .clip(RoundedCornerShape(12.dp))
                        .background(Color(0xFFE5F0FF))
                        .padding(horizontal = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = if (isStart) Arrangement.Start else Arrangement.End,
                ) {
                    Text(
                        if (isStart) (if (chat.pinned) "Unpin" else "Pin") else "Full View",
                        color = PocketColors.Accent,
                        style = MaterialTheme.typography.labelMedium,
                    )
                }
            }
        },
    ) {
        Surface(
            shape = RoundedCornerShape(12.dp),
            color = if (isSelected) Color(0xFFEEF4FF) else PocketColors.Background,
            border = BorderStroke(1.dp, if (isSelected) PocketColors.Accent else PocketColors.Border),
            modifier = Modifier
                .fillMaxWidth()
                .combinedClickable(
                    onClick = onTap,
                    onLongClick = { menuExpanded = true },
                )
                .testTag("fastpath.home.planner.${chat.chatId}"),
        ) {
            Row(
                modifier = Modifier.padding(start = 12.dp, end = 4.dp, top = 10.dp, bottom = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                val dotState = NativeChatStatusDotState.forPlannerChat(
                    chat = chat,
                    hasPendingApprovalOverride = hasPendingApprovalOverride,
                )
                Icon(
                    imageVector = Icons.Rounded.AutoAwesome,
                    contentDescription = null,
                    tint = PocketColors.Accent,
                    modifier = Modifier.size(20.dp),
                )
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        NativeChatStatusDot(state = dotState, size = 8.dp)
                        if (chat.pinned) {
                            Icon(
                                imageVector = Icons.Rounded.PushPin,
                                contentDescription = "Pinned",
                                tint = PocketColors.Accent,
                                modifier = Modifier.size(12.dp),
                            )
                        }
                        Text(
                            text = chat.displayTitle,
                            style = MaterialTheme.typography.bodyMedium,
                            fontWeight = if (chat.unread || isSelected) FontWeight.SemiBold else FontWeight.Medium,
                            color = PocketColors.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        if (relativeTime.isNotEmpty()) {
                            Text(
                                text = relativeTime,
                                style = MaterialTheme.typography.labelSmall,
                                color = PocketColors.TextDim,
                                maxLines = 1,
                            )
                        }
                    }
                    val sub = buildList {
                        add(chat.workspaceName)
                        if (chat.awaitingApproval) add("Approval needed")
                        else if (chat.isBusy) add("Thinking…")
                    }.joinToString(" · ")
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = sub,
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.TextDim,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        if (showAutoApproveShield) {
                            Icon(
                                imageVector = Icons.Rounded.Shield,
                                contentDescription = "Auto-approve enabled",
                                tint = PocketColors.Warn,
                                modifier = Modifier.size(12.dp),
                            )
                        }
                    }
                }
                Box {
                    IconButton(
                        onClick = { menuExpanded = true },
                        modifier = Modifier.size(34.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.MoreVert,
                            contentDescription = "Pocket Agent options",
                            tint = PocketColors.TextDim,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                    DropdownMenu(
                        expanded = menuExpanded,
                        onDismissRequest = { menuExpanded = false },
                    ) {
                        DropdownMenuItem(
                            text = { Text("Open Native Chat") },
                            onClick = {
                                menuExpanded = false
                                onTap()
                            },
                        )
                        DropdownMenuItem(
                            leadingIcon = { Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null) },
                            text = { Text("Open Full Web View") },
                            onClick = {
                                menuExpanded = false
                                onOpenFullWeb()
                            },
                        )
                        if (supportsMultiWindow) {
                            DropdownMenuItem(
                                leadingIcon = { Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null) },
                                text = { Text("Open Adjacent Multi-Window") },
                                onClick = {
                                    menuExpanded = false
                                    onOpenAdjacent()
                                },
                            )
                        }
                        if (chat.diffViewerRequest != null) {
                            DropdownMenuItem(
                                leadingIcon = { Icon(Icons.Rounded.Difference, contentDescription = null) },
                                text = { Text("View Artifacts") },
                                onClick = {
                                    menuExpanded = false
                                    onViewDiff()
                                },
                            )
                        }
                        DropdownMenuItem(
                            leadingIcon = { Icon(Icons.Rounded.PushPin, contentDescription = null) },
                            text = { Text(if (chat.pinned) "Unpin" else "Pin") },
                            onClick = {
                                menuExpanded = false
                                onTogglePin()
                            },
                        )
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun HomeVaultRow(
    vault: FleetVaultItem,
    isSelected: Boolean = false,
    supportsMultiWindow: Boolean,
    canOpenNativeReader: Boolean = true,
    onTap: () -> Unit,
    onOpenFullWeb: () -> Unit = onTap,
    onStartFlashcardStudy: (() -> Unit)? = null,
    onOpenAdjacent: () -> Unit,
) {
    var menuExpanded by remember { mutableStateOf(false) }
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = if (isSelected) PocketColors.Accent.copy(alpha = 0.10f) else PocketColors.Background,
        border = BorderStroke(
            1.dp,
            if (isSelected) PocketColors.Accent.copy(alpha = 0.55f) else PocketColors.Border,
        ),
        modifier = Modifier
            .fillMaxWidth()
            .combinedClickable(
                onClick = onTap,
                onLongClick = { menuExpanded = true },
            )
            .testTag("fastpath.home.vault.${vault.vaultId}"),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.MenuBook,
                contentDescription = null,
                tint = PocketColors.Accent,
                modifier = Modifier.size(18.dp),
            )
            Text(
                text = vault.name,
                style = MaterialTheme.typography.bodyMedium,
                fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Medium,
                color = if (isSelected) PocketColors.Accent else PocketColors.Text,
                modifier = Modifier.weight(1f),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = if (canOpenNativeReader) "Reader" else "Notes / Ink",
                style = MaterialTheme.typography.labelSmall,
                color = if (isSelected) PocketColors.Accent else PocketColors.TextDim,
            )
            Icon(
                imageVector = Icons.Rounded.ChevronRight,
                contentDescription = null,
                tint = PocketColors.TextDim,
                modifier = Modifier.size(18.dp),
            )
            DropdownMenu(
                expanded = menuExpanded,
                onDismissRequest = { menuExpanded = false },
            ) {
                if (canOpenNativeReader) {
                    DropdownMenuItem(
                        text = { Text("Open Native Notes Reader") },
                        onClick = {
                            menuExpanded = false
                            onTap()
                        },
                    )
                }
                if (onStartFlashcardStudy != null) {
                    DropdownMenuItem(
                        text = { Text("Flashcard Study Mode") },
                        onClick = {
                            menuExpanded = false
                            onStartFlashcardStudy()
                        },
                    )
                }
                DropdownMenuItem(
                    text = { Text("Open Full Editor / Ink") },
                    onClick = {
                        menuExpanded = false
                        onOpenFullWeb()
                    },
                )
                if (supportsMultiWindow) {
                    DropdownMenuItem(
                        text = { Text("Open Adjacent Multi-Window") },
                        onClick = {
                            menuExpanded = false
                            onOpenAdjacent()
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun HomeDocWorkspaceRow(
    workspace: NativeDocWorkspace,
    isSelected: Boolean,
    onTap: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = if (isSelected) PocketColors.Accent.copy(alpha = 0.10f) else PocketColors.Background,
        border = BorderStroke(
            1.dp,
            if (isSelected) PocketColors.Accent.copy(alpha = 0.55f) else PocketColors.Border,
        ),
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .combinedClickable(onClick = onTap)
            .testTag("fastpath.home.docWorkspace.${workspace.workspaceId}"),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(
                imageVector = Icons.Rounded.FolderOpen,
                contentDescription = null,
                tint = PocketColors.Warn,
                modifier = Modifier.size(18.dp),
            )
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = workspace.name,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Medium,
                    color = if (isSelected) PocketColors.Accent else PocketColors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                workspace.hostLabel?.takeIf { it.isNotBlank() }?.let { hl ->
                    Text(
                        text = hl,
                        style = MaterialTheme.typography.labelSmall,
                        color = PocketColors.TextDim,
                        maxLines = 1,
                    )
                }
            }
            Text(
                text = "Files",
                style = MaterialTheme.typography.labelSmall,
                color = if (isSelected) PocketColors.Accent else PocketColors.TextDim,
            )
            Icon(
                imageVector = Icons.Rounded.ChevronRight,
                contentDescription = null,
                tint = PocketColors.TextDim,
                modifier = Modifier.size(18.dp),
            )
        }
    }
}

@Composable
private fun HomeProjectRow(
    project: FleetProjectItem,
    allSessions: List<FleetSessionItem> = emptyList(),
    supportsMultiWindow: Boolean,
    isLocked: Boolean = false,
    useNativeTerminal: Boolean = false,
    onOpenChatTarget: (FastPathTargetSelection) -> Unit,
    onOpenWebRoute: (String, WebViewHandoffReason) -> Unit,
    onOpenAdjacent: (String) -> Unit,
    onViewDiff: (DiffViewerOpenRequest) -> Unit,
    onBrowseFiles: (() -> Unit)? = null,
    onNewSessionHere: (() -> Unit)? = null,
    onManageWorktrees: (() -> Unit)? = null,
    onOpenBrowser: (() -> Unit)? = null,
) {
    var expanded by remember(project.id) { mutableStateOf(false) }
    var menuExpanded by remember(project.id) { mutableStateOf(false) }
    val collapsedDot = NativeChatStatusDotState.forCollapsedProject(
        project = project,
        sessions = allSessions,
        isExpanded = expanded,
    )

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = PocketColors.Elevated.copy(alpha = 0.6f),
        border = BorderStroke(1.dp, PocketColors.Border),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.home.project.${project.name}"),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .combinedClickable(
                        onClick = {
                            if (project.chats.isNotEmpty()) {
                                expanded = !expanded
                            } else if (onNewSessionHere != null) {
                                onNewSessionHere()
                            } else {
                                onOpenWebRoute(project.composeHashRoute, WebViewHandoffReason.COMPOSE)
                            }
                        },
                        onLongClick = { menuExpanded = true },
                    )
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Folder,
                    contentDescription = null,
                    tint = PocketColors.TextDim,
                    modifier = Modifier.size(18.dp),
                )
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = project.name,
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.Medium,
                        color = PocketColors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    val meta = buildList {
                        project.gitBranch?.takeIf { it.isNotBlank() }?.let { add(it) }
                        if (project.liveChatCount > 0) add("${project.liveChatCount} live")
                        if (project.totalChatCount > 0) add("${project.totalChatCount} chats")
                    }.joinToString(" · ")
                    if (meta.isNotEmpty()) {
                        Text(
                            text = meta,
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.TextDim,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                NativeChatStatusDot(state = collapsedDot, size = 8.dp)
                if (onBrowseFiles != null && project.cwd.isNotBlank()) {
                    IconButton(
                        onClick = onBrowseFiles,
                        enabled = !isLocked,
                        modifier = Modifier
                            .size(32.dp)
                            .testTag("fastpath.home.project.files.${project.name}")
                            .semantics { contentDescription = "Browse files in ${project.name}" },
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.FolderOpen,
                            contentDescription = "Browse files",
                            tint = PocketColors.Accent,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
                Box {
                    IconButton(
                        onClick = { menuExpanded = true },
                        enabled = !isLocked,
                        modifier = Modifier
                            .size(32.dp)
                            .testTag("fastpath.home.project.menu.${project.name}"),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.MoreVert,
                            contentDescription = "Project options",
                            tint = PocketColors.TextDim,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                    DropdownMenu(
                        expanded = menuExpanded,
                        onDismissRequest = { menuExpanded = false },
                    ) {
                        if (onNewSessionHere != null) {
                            DropdownMenuItem(
                                leadingIcon = { Icon(Icons.Rounded.Add, contentDescription = null) },
                                text = { Text("New Session Here…") },
                                onClick = {
                                    menuExpanded = false
                                    onNewSessionHere()
                                },
                            )
                        }
                        if (onBrowseFiles != null && project.cwd.isNotBlank()) {
                            DropdownMenuItem(
                                leadingIcon = { Icon(Icons.Rounded.FolderOpen, contentDescription = null) },
                                text = { Text("Browse Files") },
                                onClick = {
                                    menuExpanded = false
                                    onBrowseFiles()
                                },
                            )
                        }
                        if (onManageWorktrees != null && project.isGitRepo) {
                            DropdownMenuItem(
                                leadingIcon = { Icon(Icons.Rounded.AccountTree, contentDescription = null) },
                                text = { Text("Manage Worktrees…") },
                                onClick = {
                                    menuExpanded = false
                                    onManageWorktrees()
                                },
                                modifier = Modifier.testTag("fastpath.home.project.manageWorktrees.${project.name}"),
                            )
                        }
                        if (onOpenBrowser != null) {
                            DropdownMenuItem(
                                leadingIcon = { Icon(Icons.Rounded.Public, contentDescription = null) },
                                text = { Text("Open Shared Browser") },
                                onClick = {
                                    menuExpanded = false
                                    onOpenBrowser()
                                },
                                modifier = Modifier.testTag("fastpath.home.project.openBrowser.${project.name}"),
                            )
                        }
                        DropdownMenuItem(
                            leadingIcon = { Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null) },
                            text = { Text("New Session in Web View") },
                            onClick = {
                                menuExpanded = false
                                onOpenWebRoute(project.composeHashRoute, WebViewHandoffReason.COMPOSE)
                            },
                        )
                        if (supportsMultiWindow) {
                            DropdownMenuItem(
                                leadingIcon = { Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null) },
                                text = { Text("Open Adjacent Multi-Window") },
                                onClick = {
                                    menuExpanded = false
                                    onOpenAdjacent(project.composeHashRoute)
                                },
                            )
                        }
                    }
                }
            }

            if (expanded && project.chats.isNotEmpty()) {
                HorizontalDivider(color = PocketColors.Border)
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(PocketColors.Background)
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    project.chats.take(6).forEach { chat ->
                        val matchedSession = allSessions.firstOrNull { sess ->
                            sess.hostId == chat.hostId && (
                                (chat.sessionId != null && sess.sessionId == chat.sessionId) ||
                                    (chat.conversationId != null && sess.conversationId == chat.conversationId)
                                )
                        }
                        val chatDot = matchedSession?.let(NativeChatStatusDotState::forSession)
                            ?: NativeChatStatusDotState.forProjectChat(chat)
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(8.dp))
                                .combinedClickable(
                                    onClick = {
                                        val nativeTarget = chat.nativeChatTarget
                                            ?: if (useNativeTerminal) chat.nativeTerminalTarget else null
                                        if (nativeTarget != null) {
                                            onOpenChatTarget(nativeTarget)
                                        } else {
                                            onOpenWebRoute(chat.hashRoute, WebViewHandoffReason.TERMINAL)
                                        }
                                    },
                                    onLongClick = {
                                        val diff = chat.diffViewerRequest
                                        if (diff != null) {
                                            onViewDiff(diff)
                                        } else if (supportsMultiWindow) {
                                            onOpenAdjacent(chat.hashRoute)
                                        }
                                    },
                                )
                                .padding(horizontal = 8.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            NativeChatStatusDot(state = chatDot, size = 8.dp)
                            Text(
                                text = chat.title,
                                style = MaterialTheme.typography.bodySmall,
                                color = PocketColors.Text,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            Text(
                                text = chat.agentDisplayName,
                                style = MaterialTheme.typography.labelSmall,
                                color = PocketColors.TextDim,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun NativeHomeDockTab(
    icon: ImageVector,
    label: String,
    selected: Boolean,
    badgeCount: Int,
    onClick: () -> Unit,
    tag: String,
    modifier: Modifier = Modifier,
) {
    val tint = if (selected) PocketColors.Accent else PocketColors.TextDim
    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(10.dp),
        color = if (selected) PocketColors.Accent.copy(alpha = 0.10f) else Color.Transparent,
        modifier = modifier.testTag(tag),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 7.dp),
            horizontalArrangement = Arrangement.Center,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            BadgedBox(
                badge = {
                    if (badgeCount > 0) {
                        Badge(containerColor = PocketColors.Warn) {
                            Text(badgeCount.toString(), color = Color.White)
                        }
                    }
                },
            ) {
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    tint = tint,
                    modifier = Modifier.size(18.dp),
                )
            }
            Spacer(Modifier.width(if (badgeCount > 0) 9.dp else 5.dp))
            Text(
                text = label,
                style = MaterialTheme.typography.labelMedium,
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                color = tint,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

private fun projectFileBrowserRequest(project: FleetProjectItem): FileBrowserOpenRequest {
    val linked = project.chats.firstOrNull { it.isLive && !it.isTerminal && !it.sessionId.isNullOrBlank() }
        ?: project.chats.firstOrNull { it.isLive && !it.sessionId.isNullOrBlank() }
        ?: project.worktrees.asSequence()
            .flatMap { it.chats.asSequence() }
            .firstOrNull { it.isLive && !it.isTerminal && !it.sessionId.isNullOrBlank() }
    val transport = when {
        linked == null -> null
        linked.isTerminal -> DiffViewerSessionTransport.TERMINAL
        else -> DiffViewerSessionTransport.STRUCTURED
    }
    return FileBrowserOpenRequest.forWorkspace(
        cwd = project.cwd,
        hostId = project.hostId,
        name = project.name,
        askAgentSessionId = linked?.sessionId,
        askAgentTransport = transport,
    )
}

internal fun buildWorkspaceSplitContext(target: FastPathTargetSelection): WorkspaceSplitContext? =
    when (target) {
        is FastPathTargetSelection.CodingSession -> {
            val safeHost = target.hostId?.takeIf { NativeChromeValidator.isValidOpaqueId(it) }
            val fileReq = if (NativeChromeValidator.isValidOpaqueId(target.sessionId)) {
                FileBrowserOpenRequest.forSession(
                    sessionId = target.sessionId,
                    hostId = safeHost,
                    title = target.displayTitle,
                    cwd = target.cwd,
                    transport = DiffViewerSessionTransport.STRUCTURED,
                )
            } else {
                target.cwd?.takeIf { it.isNotBlank() }?.let {
                    FileBrowserOpenRequest.forWorkspace(cwd = it, hostId = safeHost, name = target.displayTitle)
                }
            }
            WorkspaceSplitContext(
                primaryKind = WorkspaceSplitContext.PrimaryKind.CHAT,
                sessionId = target.sessionId,
                hostId = target.hostId,
                title = target.displayTitle,
                cwd = target.cwd,
                diffRequest = target.diffViewerRequest,
                fileBrowserRequest = fileReq,
                supportsArtifacts = true,
            )
        }

        is FastPathTargetSelection.PlannerChat -> WorkspaceSplitContext(
            primaryKind = WorkspaceSplitContext.PrimaryKind.CHAT,
            sessionId = target.chatId,
            hostId = target.hostId,
            title = target.displayTitle,
            cwd = null,
            diffRequest = target.diffViewerRequest,
            fileBrowserRequest = null,
            supportsArtifacts = true,
        )

        is FastPathTargetSelection.Conversation -> {
            val fileReq = target.cwd?.takeIf { it.isNotBlank() }?.let {
                FileBrowserOpenRequest.forWorkspace(cwd = it, hostId = target.hostId, name = target.displayTitle)
            }
            WorkspaceSplitContext(
                primaryKind = WorkspaceSplitContext.PrimaryKind.CHAT,
                sessionId = target.conversationId,
                hostId = target.hostId,
                title = target.displayTitle,
                cwd = target.cwd,
                diffRequest = null,
                fileBrowserRequest = fileReq,
                supportsArtifacts = false,
            )
        }

        is FastPathTargetSelection.TerminalSession -> {
            val safeHost = target.hostId?.takeIf { NativeChromeValidator.isValidOpaqueId(it) }
            val fileReq = if (NativeChromeValidator.isValidOpaqueId(target.sessionId)) {
                FileBrowserOpenRequest.forSession(
                    sessionId = target.sessionId,
                    hostId = safeHost,
                    title = target.displayTitle,
                    cwd = target.cwd,
                    transport = DiffViewerSessionTransport.TERMINAL,
                )
            } else {
                target.cwd?.takeIf { it.isNotBlank() }?.let {
                    FileBrowserOpenRequest.forWorkspace(cwd = it, hostId = safeHost, name = target.displayTitle)
                }
            }
            WorkspaceSplitContext(
                primaryKind = WorkspaceSplitContext.PrimaryKind.TERMINAL,
                sessionId = target.sessionId,
                hostId = target.hostId,
                title = target.displayTitle,
                cwd = target.cwd,
                diffRequest = target.diffViewerRequest,
                fileBrowserRequest = fileReq,
                supportsArtifacts = true,
            )
        }

        is FastPathTargetSelection.NotesVault,
        is FastPathTargetSelection.DocWorkspace,
        -> null
    }

@Composable
private fun HomeBrowserRow(
    entry: NativeBrowserTreeEntry,
    onClick: () -> Unit,
) {
    val dotColor = when {
        entry.safePendingHelp > 0 -> PocketColors.Warn
        entry.state.isActive -> PocketColors.Ok
        else -> PocketColors.TextDim
    }
    val statusText = when {
        entry.safePendingHelp > 0 -> "Waiting for help (${entry.safePendingHelp})"
        else -> entry.state.displayLabel
    }
    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(12.dp),
        color = PocketColors.Background,
        border = BorderStroke(
            width = 1.dp,
            color = if (entry.safePendingHelp > 0) PocketColors.Warn.copy(alpha = 0.45f) else PocketColors.Border,
        ),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.home.browser.${entry.id}"),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(
                imageVector = Icons.Rounded.Public,
                contentDescription = null,
                tint = dotColor,
                modifier = Modifier.size(20.dp),
            )
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = entry.label,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                    color = PocketColors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Box(modifier = Modifier.size(6.dp).background(dotColor, CircleShape))
                    Text(
                        text = listOfNotNull(entry.hostLabel, statusText).joinToString(" · "),
                        style = MaterialTheme.typography.labelSmall,
                        color = if (entry.safePendingHelp > 0) PocketColors.Warn else PocketColors.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}
