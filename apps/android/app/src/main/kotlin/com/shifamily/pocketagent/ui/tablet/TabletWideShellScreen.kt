package com.shifamily.pocketagent.ui.tablet

import androidx.activity.compose.BackHandler
import androidx.activity.compose.PredictiveBackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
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
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.MonitorHeart
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Terminal
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.semantics.isTraversalGroup
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.traversalIndex
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
import com.shifamily.pocketagent.audio.AudioFocusManager
import com.shifamily.pocketagent.capture.CaptureQueueCoordinator
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.AttentionInboxSection
import com.shifamily.pocketagent.core.AttentionInboxStore
import com.shifamily.pocketagent.core.DeviceLayoutProfile
import com.shifamily.pocketagent.core.DiffViewerAskAgentDeliveryOutcome
import com.shifamily.pocketagent.core.DiffViewerAskAgentPayload
import com.shifamily.pocketagent.core.DiffViewerOpenRequest
import com.shifamily.pocketagent.core.DiffViewerStore
import com.shifamily.pocketagent.core.FastPathRouteBuilder
import com.shifamily.pocketagent.core.FastPathRouterState
import com.shifamily.pocketagent.core.FastPathSurface
import com.shifamily.pocketagent.core.FastPathTargetSelection
import com.shifamily.pocketagent.core.FileBrowserOpenRequest
import com.shifamily.pocketagent.core.FleetSessionItem
import com.shifamily.pocketagent.core.HardwareKeyAction
import com.shifamily.pocketagent.core.HostColorTag
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.NativeAnnotationsStore
import com.shifamily.pocketagent.core.NativeBrowserOpenRequest
import com.shifamily.pocketagent.core.NativeBrowserState
import com.shifamily.pocketagent.core.NativeChatSharedBrowserScope
import com.shifamily.pocketagent.core.NativeChatStore
import com.shifamily.pocketagent.core.NativeDocWorkspacesStore
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeHomeAutoRefreshPolicy
import com.shifamily.pocketagent.core.NativeHomeStore
import com.shifamily.pocketagent.core.NativeMissionControlStore
import com.shifamily.pocketagent.core.NativeNoteEditorStore
import com.shifamily.pocketagent.core.NativeNoteSaveOutcome
import com.shifamily.pocketagent.core.NativeNotesBrowserStore
import com.shifamily.pocketagent.core.NativeNotesTreePreferences
import com.shifamily.pocketagent.core.NativeOpsConsoleTab
import com.shifamily.pocketagent.core.NativeSessionLaunchKind
import com.shifamily.pocketagent.core.NativeSessionLauncherService
import com.shifamily.pocketagent.core.NativeTerminalStore
import com.shifamily.pocketagent.core.NativeToastKind
import com.shifamily.pocketagent.core.NativeToastPayload
import com.shifamily.pocketagent.core.NativeUsageStore
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.PdfAnnotatorOpenRequest
import com.shifamily.pocketagent.core.PendingTabClosePrompt
import com.shifamily.pocketagent.core.PredictiveBackDecision
import com.shifamily.pocketagent.core.PredictiveBackPolicy
import com.shifamily.pocketagent.core.QuickLookTempStaging
import com.shifamily.pocketagent.core.RouteHandoffQRBuilder
import com.shifamily.pocketagent.core.RouteHandoffQRResult
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.SessionTabClosePlanner
import com.shifamily.pocketagent.core.SessionTabStore
import com.shifamily.pocketagent.core.SingleTabBackToHomeOutcome
import com.shifamily.pocketagent.core.TabCloseActionPlan
import com.shifamily.pocketagent.core.TabUnsavedNoteSnapshot
import com.shifamily.pocketagent.core.TabletChatScrollMemory
import com.shifamily.pocketagent.core.TabletSidebarVisibilityState
import com.shifamily.pocketagent.core.TabletToolbarModel
import com.shifamily.pocketagent.core.TabletToolbarSurfaceKind
import com.shifamily.pocketagent.core.TabletWideLayoutPolicy
import com.shifamily.pocketagent.core.TerminalMacroStore
import com.shifamily.pocketagent.core.WebViewHandoffReason
import com.shifamily.pocketagent.core.WideTabletPredictiveBackDecision
import com.shifamily.pocketagent.core.WindowTitlePayload
import com.shifamily.pocketagent.core.WorkspaceInspectorDeferredAction
import com.shifamily.pocketagent.core.WorkspaceInspectorTab
import com.shifamily.pocketagent.core.WorkspaceInspectorWindowHandle
import com.shifamily.pocketagent.core.WorkspaceSplitPresentationMode
import com.shifamily.pocketagent.display.KeepAwakeManager
import com.shifamily.pocketagent.meeting.MeetingRecorderUiState
import com.shifamily.pocketagent.offline.OfflineNotesUiState
import com.shifamily.pocketagent.ui.docs.NativeDocWorkspacesScreen
import com.shifamily.pocketagent.ui.fastpath.NativeChatScreen
import com.shifamily.pocketagent.ui.fastpath.NativeHomeAutoRefreshEffect
import com.shifamily.pocketagent.ui.fastpath.NativeMissionControlScreen
import com.shifamily.pocketagent.ui.notes.NativeNotesBrowserScreen
import com.shifamily.pocketagent.ui.screens.PredictiveBackEdgeIndicator
import com.shifamily.pocketagent.ui.screens.PredictiveBackProgressState
import com.shifamily.pocketagent.ui.terminal.NativeTerminalScreen
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing
import com.shifamily.pocketagent.ui.workspace.NativeWorkspaceSplitScreen
import com.shifamily.pocketagent.ui.workspace.WorkspaceSplitStyle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import java.util.UUID

/** One-shot hardware keyboard command routed from `RootShellScreen` into [TabletWideShellScreen] (`PA-454`). */
@Immutable
data class TabletWideShellKeyCommand(
    val id: String = UUID.randomUUID().toString(),
    val action: HardwareKeyAction,
)

/** Stable bundle of long-lived stores passed into [TabletWideShellScreen] (DEX hygiene). */
@Stable
class TabletWideShellStores(
    val homeStore: NativeHomeStore,
    val tabStore: SessionTabStore,
    val chatStore: NativeChatStore,
    val terminalStore: NativeTerminalStore,
    val notesStore: NativeNotesBrowserStore,
    val notesTreePreferences: NativeNotesTreePreferences,
    val noteEditorStore: NativeNoteEditorStore,
    val annotationsStore: NativeAnnotationsStore,
    val docWorkspacesStore: NativeDocWorkspacesStore,
    val missionControlStore: NativeMissionControlStore,
    val usageStore: NativeUsageStore,
    val attentionInboxStore: AttentionInboxStore,
    val macroStore: TerminalMacroStore,
    val keepAwakeManager: KeepAwakeManager,
    val audioFocusManager: AudioFocusManager,
    val captureQueueCoordinator: CaptureQueueCoordinator,
    val quickLookTempStaging: QuickLookTempStaging,
    val sessionLauncherService: NativeSessionLauncherService,
    val workspaceInspectorHandle: WorkspaceInspectorWindowHandle,
    val inspectorDiffStore: DiffViewerStore,
    val chatScrollMemory: TabletChatScrollMemory,
    val cookieHeaderProvider: (Origin) -> String?,
)

/** Immutable callback bundle routing wide-shell actions back to `RootShellViewport`. */
@Immutable
data class TabletWideShellCallbacks(
    val onDockedLeadingInsetChanged: (Int) -> Unit,
    val onDockedTrailingInsetChanged: (Int) -> Unit = {},
    val onSelectTarget: (FastPathTargetSelection?) -> Unit,
    val onOpenMissionControl: () -> Unit,
    val onCloseMissionControl: () -> Unit,
    val onReturnToNativeHome: () -> Unit,
    val onReloadWebView: () -> Unit,
    val onOpenWebRoute: (String, WebViewHandoffReason) -> Unit,
    val onOpenInNewWindow: (String) -> Unit,
    val onOpenDiffViewer: (DiffViewerOpenRequest) -> Unit,
    val onOpenFileBrowser: (FileBrowserOpenRequest) -> Unit,
    val onOpenBrowser: (NativeBrowserOpenRequest) -> Unit,
    val onAskAgent: (DiffViewerAskAgentPayload) -> DiffViewerAskAgentDeliveryOutcome,
    val onOpenWorktreeManager: (String?, String?) -> Unit,
    val onOpenOpsConsole: (NativeOpsConsoleTab, String?) -> Unit,
    val onOpenNewSession: (NativeSessionLaunchKind, String?, String?) -> Unit,
    val onOpenServerSwitcher: () -> Unit,
    val onOpenQuickCapture: (String?) -> Unit,
    val onOpenAttentionInbox: (AttentionInboxSection?) -> Unit,
    val onOpenCommandPalette: () -> Unit,
    val onOpenGlobalSearch: (String?) -> Unit,
    val onOpenOfflineReader: () -> Unit,
    val onOpenFleetAdmin: (String?) -> Unit,
    val onOpenVoiceMode: () -> Unit,
    val onOpenMeetingRecorder: (String?) -> Unit,
    val onStartFlashcardStudy: (String, String, String?, String?) -> Unit,
    val onOpenImportTriage: (String, String, String?) -> Unit,
    val onOpenPdfAnnotator: ((PdfAnnotatorOpenRequest) -> Unit)?,
    val onAskVaultAI: (String, String, String?) -> Unit,
    val onRequestLiveTextOcrForComposer: () -> Unit,
    val onOpenMacroEditor: () -> Unit,
    val onSummarizeTerminalLog: (String) -> Unit,
    val onSummarizeNote: (String, String) -> Unit,
    val onShareRouteQrResult: (RouteHandoffQRResult) -> Unit,
    val onToggleKeepAwake: () -> Unit,
    val onSetHostColorTag: (String, HostColorTag?) -> Unit,
    val onShowToast: (NativeToastPayload) -> Unit,
    val onPrimaryTerminalFocusChanged: (Boolean) -> Unit,
    val onHaptic: (NativeHapticStyle) -> Unit,
)

/**
 * Unified wide tablet / unfolded foldable / DeX shell frame (`PA-452`, mirroring iOS
 * `IPadWideShellView`):
 *
 * - Single stable `BoxWithConstraints` container hosting both Native Fast-Path surfaces
 *   (Chat, Terminal, Notes, Doc Workspaces, Activity) and Full Web pass-through without
 *   unmounting detail state across rotations or sidebar toggles.
 * - Landscape (`>= 760 dp`): sidebar docks open on the left (`252–288 dp`, hideable).
 * - Portrait and narrow windows (`< 760 dp`): sidebar overlays detail over a dimmed scrim,
 *   opens from the toolbar button or a safe left-edge swipe, and auto-closes on selection.
 * - Unified 56 dp one-row [TabletWideToolbar] replaces child screen headers,
 *   `NativeBottomDock`, `DesktopCollapsibleSidebar`, `DesktopWindowHeaderBar`, and
 *   `NativeHomeReturnBar`.
 */
@Composable
fun TabletWideShellScreen(
    activity: FragmentActivity,
    profile: ServerProfile,
    stores: TabletWideShellStores,
    fastPathState: FastPathRouterState,
    layoutProfile: DeviceLayoutProfile,
    offlineNotesState: OfflineNotesUiState,
    meetingRecorderState: MeetingRecorderUiState,
    webWindowTitle: WindowTitlePayload,
    currentWebUrl: String?,
    isKeepAwakeActive: Boolean,
    canEnableKeepAwake: Boolean,
    isDesktopOrFreeform: Boolean,
    isOnline: Boolean,
    isLocked: Boolean,
    hasModalOverlay: Boolean,
    showSummarizeAction: Boolean,
    reducedMotion: Boolean,
    callbacks: TabletWideShellCallbacks,
    webBackDecision: PredictiveBackDecision = PredictiveBackDecision.ALLOW_SYSTEM_BACK,
    externalKeyCommand: TabletWideShellKeyCommand? = null,
    onExternalKeyCommandHandled: (String) -> Unit = {},
    onSidebarSearchFocusChanged: (Boolean) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val colors = LocalPocketColors.current
    val scope = rememberCoroutineScope()
    val density = LocalDensity.current

    val homeState by stores.homeStore.state.collectAsState()
    val tabState by stores.tabStore.state.collectAsState()
    // Observe filtered chromeRevision instead of raw chat/terminal state so high-frequency
    // streaming ticks and 120 Hz PTY frames never trigger outer shell/toolbar/tab-bar recompositions.
    val chromeRevision by stores.tabStore.chromeRevision.collectAsState()
    val noteEditorState by stores.noteEditorStore.state.collectAsState()
    val usageState by stores.usageStore.state.collectAsState()
    val inspectorState by stores.workspaceInspectorHandle.inspectorStore.state.collectAsState()

    var sidebarVisibility by remember { mutableStateOf(TabletSidebarVisibilityState()) }
    var collapsedProjectIds by remember { mutableStateOf(emptySet<String>()) }
    var showAllChatsProjectIds by remember { mutableStateOf(emptySet<String>()) }
    var showsAllProjects by remember { mutableStateOf(false) }
    var isScheduledChatsExpanded by remember { mutableStateOf(false) }
    var isDocWorkspacesExpanded by remember { mutableStateOf(true) }

    var sessionPendingStop by remember { mutableStateOf<FleetSessionItem?>(null) }
    var pendingRecreateShell by remember {
        mutableStateOf<Pair<FleetSessionItem, com.shifamily.pocketagent.core.AdoptedTmuxRecreatePrompt>?>(null)
    }
    var confirmingStopActiveSession by remember { mutableStateOf(false) }
    var showingDiscardNoteDraftDialog by remember { mutableStateOf(false) }
    var pendingTabClosePrompt by remember { mutableStateOf<PendingTabClosePrompt?>(null) }
    var isInspectorDocked by remember { mutableStateOf(false) }

    // One-shot coordination tokens forwarded from the unified toolbar More menu into embedded screens
    var chatCopyTranscriptToken by remember { mutableIntStateOf(0) }
    var chatExportTranscriptToken by remember { mutableIntStateOf(0) }
    var notesToggleTreeToken by remember { mutableIntStateOf(0) }
    var notesRefreshToken by remember { mutableIntStateOf(0) }
    var docsRefreshToken by remember { mutableIntStateOf(0) }
    var missionControlRefreshToken by remember { mutableIntStateOf(0) }
    var terminalToggleSelectToken by remember { mutableIntStateOf(0) }
    var terminalToggleTrackpadToken by remember { mutableIntStateOf(0) }
    var terminalSummarizeToken by remember { mutableIntStateOf(0) }
    var isTerminalTrackpadActive by remember { mutableStateOf(false) }
    var isTerminalSelectionModeActive by remember { mutableStateOf(false) }

    val isShowingFullWeb = !fastPathState.shouldShowNativeSurface
    val isShowingNativeFastPath = fastPathState.shouldShowNativeSurface
    val routerSelectedTarget = fastPathState.selectedTarget
    val activeNativeTarget = if (isLocked) null else (tabState.activeTarget ?: routerSelectedTarget)
    val selectedTarget = activeNativeTarget
    val isShowingMissionControl = fastPathState.isShowingMissionControl
    val useNativeTerminal = fastPathState.shouldUseNativeTerminal
    val webHandoffReason = (fastPathState.activeSurface as? FastPathSurface.WebView)?.reason

    val activeChatStore = remember(stores.tabStore, activeNativeTarget?.id, chromeRevision) {
        stores.tabStore.resolveChatStore(activeNativeTarget, useTabPool = true)
    }
    val activeTerminalStore = remember(stores.tabStore, activeNativeTarget?.id, chromeRevision) {
        stores.tabStore.resolveTerminalStore(activeNativeTarget, useTabPool = true)
    }
    val activeNotesStore = remember(stores.tabStore, activeNativeTarget?.id, chromeRevision) {
        stores.tabStore.resolveNotesStore(activeNativeTarget, useTabPool = true)
    }
    val activeDocsStore = remember(stores.tabStore, activeNativeTarget?.id, chromeRevision) {
        stores.tabStore.resolveDocWorkspacesStore(activeNativeTarget, useTabPool = true)
    }
    val chatState = remember(activeChatStore, chromeRevision) { activeChatStore.currentState }
    val terminalState = remember(activeTerminalStore, chromeRevision) { activeTerminalStore.currentState }
    val notesState = remember(activeNotesStore, chromeRevision) { activeNotesStore.currentState }
    val docsState = remember(activeDocsStore, chromeRevision) { activeDocsStore.currentState }

    // Wire Full View handoff & approval haptics on the active pooled chat store.
    DisposableEffect(activeChatStore) {
        activeChatStore.onRequiresFullView = { route ->
            callbacks.onOpenWebRoute(route, WebViewHandoffReason.FULL_WEB_VIEW)
        }
        activeChatStore.onApprovalHaptic = { style ->
            callbacks.onHaptic(style)
        }
        onDispose {
            activeChatStore.onRequiresFullView = null
            activeChatStore.onApprovalHaptic = null
        }
    }

    // Reconcile external router selections (deep links, global search, inbox, new session) into tabStore.
    LaunchedEffect(routerSelectedTarget, isLocked, isShowingMissionControl, isShowingFullWeb) {
        if (isLocked) return@LaunchedEffect
        if (routerSelectedTarget != null) {
            if (stores.tabStore.activeTarget != routerSelectedTarget) {
                stores.tabStore.openPermanent(routerSelectedTarget)
            }
        } else if (!isShowingMissionControl && !isShowingFullWeb) {
            val activeTabTarget = stores.tabStore.activeTarget
            if (activeTabTarget != null) {
                callbacks.onSelectTarget(activeTabTarget)
            }
        }
    }

    // Auto-pin an active preview Notes tab the moment the user starts editing a note.
    LaunchedEffect(noteEditorState.isEditing, noteEditorState.vaultId, noteEditorState.hostId, isLocked) {
        if (!noteEditorState.isEditing || isLocked) return@LaunchedEffect
        val activeTab = stores.tabStore.activeTab ?: return@LaunchedEffect
        val vaultTarget = activeTab.target as? FastPathTargetSelection.NotesVault ?: return@LaunchedEffect
        if (activeTab.isPreview &&
            vaultTarget.vaultId == noteEditorState.vaultId &&
            vaultTarget.hostId == noteEditorState.hostId
        ) {
            stores.tabStore.pinPreviewTab(activeTab.id)
        }
    }

    fun currentUnsavedNoteSnapshot(): TabUnsavedNoteSnapshot? {
        val ed = stores.noteEditorStore.currentState
        val vId = ed.vaultId
        if (isLocked || !ed.hasUnsavedChanges || vId.isNullOrBlank()) return null
        return TabUnsavedNoteSnapshot(
            vaultId = vId,
            hostId = ed.hostId,
            summary = ed.unsavedDraftSummary ?: "unsaved note",
            canSave = ed.canSave,
            hasConflict = ed.parkedConflict != null,
        )
    }

    fun syncRouterToActiveTab() {
        callbacks.onSelectTarget(stores.tabStore.activeTarget)
    }

    fun openPreviewTarget(target: FastPathTargetSelection) {
        if (isLocked) return
        val unsaved = currentUnsavedNoteSnapshot()
        val protectedPreviewIds = if (unsaved != null) {
            stores.tabStore.currentState.tabs
                .filter { SessionTabClosePlanner.tabMatchesUnsavedNote(it, unsaved) }
                .mapTo(HashSet()) { it.id }
        } else {
            emptySet()
        }
        stores.tabStore.openPreview(target = target, protectedPreviewIds = protectedPreviewIds)
        callbacks.onSelectTarget(target)
    }

    fun openPermanentTarget(target: FastPathTargetSelection) {
        if (isLocked) return
        stores.tabStore.openPermanent(target = target)
        callbacks.onSelectTarget(target)
    }

    fun selectTabById(tabId: String) {
        if (isLocked) return
        stores.tabStore.selectTab(tabId)
        stores.tabStore.activeTarget?.let { callbacks.onSelectTarget(it) }
    }

    fun requestCloseTab(tabId: String) {
        if (isLocked) return
        when (
            val plan = SessionTabClosePlanner.planClose(
                candidateTabIds = listOf(tabId),
                state = stores.tabStore.currentState,
                unsavedNote = currentUnsavedNoteSnapshot(),
            )
        ) {
            is TabCloseActionPlan.CloseImmediately -> {
                plan.tabIds.forEach { closeId ->
                    stores.chatScrollMemory.clear(closeId)
                    stores.tabStore.closeTab(id = closeId, profileId = profile.id, clearDraft = true)
                }
                syncRouterToActiveTab()
            }

            is TabCloseActionPlan.CloseCleanThenPrompt -> {
                plan.cleanTabIds.forEach { closeId ->
                    stores.chatScrollMemory.clear(closeId)
                    stores.tabStore.closeTab(id = closeId, profileId = profile.id, clearDraft = true)
                }
                selectTabById(plan.dirtyTabId)
                pendingTabClosePrompt = PendingTabClosePrompt(
                    dirtyTabId = plan.dirtyTabId,
                    unsavedNote = plan.unsavedNote,
                    mode = PendingTabClosePrompt.Mode.CloseTabs(
                        remainingAfterDirty = plan.remainingAfterDirty,
                        keepFocusId = null,
                    ),
                )
            }
        }
    }

    fun requestCloseOtherTabs(keepingId: String) {
        if (isLocked) return
        val candidates = stores.tabStore.currentState.closeableOtherTabIds(keepingId)
        when (
            val plan = SessionTabClosePlanner.planClose(
                candidateTabIds = candidates,
                state = stores.tabStore.currentState,
                unsavedNote = currentUnsavedNoteSnapshot(),
            )
        ) {
            is TabCloseActionPlan.CloseImmediately -> {
                candidates.forEach { stores.chatScrollMemory.clear(it) }
                stores.tabStore.closeOtherTabs(keepingId = keepingId, profileId = profile.id)
                syncRouterToActiveTab()
            }

            is TabCloseActionPlan.CloseCleanThenPrompt -> {
                plan.cleanTabIds.forEach { closeId ->
                    stores.chatScrollMemory.clear(closeId)
                    stores.tabStore.closeTab(id = closeId, profileId = profile.id, clearDraft = true)
                }
                selectTabById(plan.dirtyTabId)
                pendingTabClosePrompt = PendingTabClosePrompt(
                    dirtyTabId = plan.dirtyTabId,
                    unsavedNote = plan.unsavedNote,
                    mode = PendingTabClosePrompt.Mode.CloseTabs(
                        remainingAfterDirty = plan.remainingAfterDirty,
                        keepFocusId = keepingId,
                    ),
                )
            }
        }
    }

    fun requestOpenTabInNewWindow(tabId: String) {
        if (isLocked || !layoutProfile.supportsMultiWindow) return
        val tab = stores.tabStore.currentState.tab(tabId) ?: return
        callbacks.onOpenInNewWindow(tab.effectiveFullWebHashRoute)
    }

    fun continueAfterResolvedDirtyTab(prompt: PendingTabClosePrompt) {
        if (isLocked) return
        when (val mode = prompt.mode) {
            is PendingTabClosePrompt.Mode.CloseTabs -> {
                stores.chatScrollMemory.clear(prompt.dirtyTabId)
                stores.tabStore.closeTab(id = prompt.dirtyTabId, profileId = profile.id, clearDraft = true)
                mode.remainingAfterDirty.forEach { nextId ->
                    stores.chatScrollMemory.clear(nextId)
                    stores.tabStore.closeTab(id = nextId, profileId = profile.id, clearDraft = true)
                }
                val keepId = mode.keepFocusId
                if (keepId != null && stores.tabStore.currentState.tab(keepId) != null) {
                    stores.tabStore.selectTab(keepId)
                }
                syncRouterToActiveTab()
            }

            PendingTabClosePrompt.Mode.MoveToNewWindow -> {
                requestOpenTabInNewWindow(prompt.dirtyTabId)
            }
        }
    }

    fun executeDeferredInspectorAction(action: WorkspaceInspectorDeferredAction) {
        if (isLocked) return
        when (action) {
            is WorkspaceInspectorDeferredAction.OpenWorktreeManager -> {
                if (AppLockPolicy.allowsWorktreeManagerPresentation(isLocked = isLocked)) {
                    callbacks.onOpenWorktreeManager(action.hostId, action.cwd)
                }
            }

            is WorkspaceInspectorDeferredAction.OpenFullDiffViewer -> callbacks.onOpenDiffViewer(action.request)
            is WorkspaceInspectorDeferredAction.OpenFullFileBrowser -> callbacks.onOpenFileBrowser(action.request)
            is WorkspaceInspectorDeferredAction.OpenRouteInWindow -> {
                val reason = FastPathRouteBuilder.classifyWebHandoffReason(action.hashRoute)
                callbacks.onOpenWebRoute(action.hashRoute, reason)
            }

            is WorkspaceInspectorDeferredAction.SelectTarget -> openPermanentTarget(action.target)
            is WorkspaceInspectorDeferredAction.OpenDocWorkspace -> {
                openPermanentTarget(
                    FastPathTargetSelection.DocWorkspace(
                        workspaceId = action.workspaceId,
                        hostId = action.hostId,
                        name = action.workspaceName,
                    ),
                )
            }

            WorkspaceInspectorDeferredAction.OpenVoiceMode -> callbacks.onOpenVoiceMode()
            is WorkspaceInspectorDeferredAction.OpenBrowser -> callbacks.onOpenBrowser(action.request)
            WorkspaceInspectorDeferredAction.OpenMacroEditor -> callbacks.onOpenMacroEditor()
        }
    }

    fun performInspectorAction(action: WorkspaceInspectorDeferredAction, fromSheet: Boolean) {
        if (isLocked || !AppLockPolicy.allowsWorkspaceInspectorPresentation(isLocked = isLocked)) {
            stores.workspaceInspectorHandle.inspectorStore.clearPendingAction()
            return
        }
        if (fromSheet) {
            stores.workspaceInspectorHandle.inspectorStore.requestDeferredActionFromSheet(
                action = action,
                profileId = profile.id,
                isLockedOverride = isLocked,
                isAuthenticatedOverride = inspectorState.isAuthenticated,
            )
        } else {
            executeDeferredInspectorAction(action)
        }
    }

    // Clear transient UI state & scroll memory on App Lock, server switch, or URL edit.
    LaunchedEffect(isLocked) {
        if (isLocked) {
            sessionPendingStop = null
            confirmingStopActiveSession = false
            showingDiscardNoteDraftDialog = false
            pendingTabClosePrompt = null
            isInspectorDocked = false
            isTerminalTrackpadActive = false
            isTerminalSelectionModeActive = false
            stores.chatScrollMemory.clearAll()
            stores.usageStore.clearAll()
            callbacks.onDockedLeadingInsetChanged(0)
            callbacks.onDockedTrailingInsetChanged(0)
        }
    }
    LaunchedEffect(profile.id, profile.urlString) {
        sessionPendingStop = null
        confirmingStopActiveSession = false
        showingDiscardNoteDraftDialog = false
        pendingTabClosePrompt = null
        isInspectorDocked = false
        collapsedProjectIds = emptySet()
        showAllChatsProjectIds = emptySet()
        showsAllProjects = false
        isScheduledChatsExpanded = false
        isDocWorkspacesExpanded = true
        stores.chatScrollMemory.clearAll()
        callbacks.onDockedTrailingInsetChanged(0)
    }

    // Auto-refresh fleet + usage on unlocked profile load.
    LaunchedEffect(profile.id, profile.urlString, isLocked) {
        if (!isLocked) {
            stores.homeStore.refresh(profile = profile)
            stores.usageStore.refresh(
                profile = profile,
                knownHosts = stores.homeStore.currentState.hosts,
                silent = true,
            )
        } else {
            stores.homeStore.stopPolling()
        }
    }

    // PA-462: Lifecycle-aware foreground resume, periodic silent polling, and connectivity recovery.
    val isSidebarOrNativeVisible = !isShowingMissionControl && (isShowingNativeFastPath || sidebarVisibility.isOpen)
    NativeHomeAutoRefreshEffect(
        homeStore = stores.homeStore,
        usageStore = stores.usageStore,
        profile = profile,
        isLocked = isLocked,
        isOnline = isOnline,
        isHomeListVisible = isSidebarOrNativeVisible,
        requiresWebLogin = homeState.requiresWebLogin,
        isDesktopOrFreeform = isDesktopOrFreeform,
    )

    // Refresh silently if stale (> 5 s) when the portrait/overlay sidebar is opened.
    var previousSidebarOpen by remember { mutableStateOf(sidebarVisibility.isOpen) }
    LaunchedEffect(sidebarVisibility.isOpen, isLocked, isOnline, homeState.requiresWebLogin) {
        val opened = !previousSidebarOpen && sidebarVisibility.isOpen
        previousSidebarOpen = sidebarVisibility.isOpen
        if (opened &&
            !isLocked &&
            AppLockPolicy.allowsFastPathNetworkActivity(isLocked = isLocked) &&
            isOnline &&
            !homeState.requiresWebLogin
        ) {
            stores.homeStore.refreshIfStale(
                profile = profile,
                minAgeMs = NativeHomeAutoRefreshPolicy.DETAIL_RETURN_STALE_THRESHOLD_MS,
            )
        }
    }
    LaunchedEffect(profile.id, profile.kind, isLocked) {
        if (!isLocked &&
            profile.kind == ServerKind.HUB &&
            stores.homeStore.currentState.hosts.isEmpty() &&
            !stores.homeStore.currentState.isLoading
        ) {
            stores.homeStore.refresh(profile = profile)
        }
    }
    LaunchedEffect(profile.id, profile.kind, homeState.selectedHostId, isLocked) {
        if (!isLocked) {
            val hostId = if (profile.kind == ServerKind.HUB) homeState.selectedHostId else null
            stores.noteEditorStore.handleHostChanged(hostId)
            stores.docWorkspacesStore.refreshWorkspaces(
                profile = profile,
                hostId = hostId,
                hostLabel = homeState.selectedHostLabel,
            )
            if (profile.kind == ServerKind.HUB) {
                stores.usageStore.refresh(
                    profile = profile,
                    knownHosts = stores.homeStore.currentState.hosts,
                    silent = true,
                )
            }
        }
    }

    LaunchedEffect(selectedTarget?.id, isLocked) {
        if (isLocked || selectedTarget !is FastPathTargetSelection.TerminalSession) {
            callbacks.onPrimaryTerminalFocusChanged(false)
            isTerminalTrackpadActive = false
            isTerminalSelectionModeActive = false
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            callbacks.onDockedLeadingInsetChanged(0)
            callbacks.onDockedTrailingInsetChanged(0)
        }
    }

    fun refreshSidebarAndUsage() {
        if (isLocked) return
        scope.launch {
            stores.homeStore.refresh(profile = profile)
            stores.usageStore.refresh(
                profile = profile,
                knownHosts = stores.homeStore.currentState.hosts,
                silent = true,
            )
            stores.docWorkspacesStore.refreshWorkspaces(
                profile = profile,
                hostId = if (profile.kind == ServerKind.HUB) stores.homeStore.currentState.selectedHostId else null,
                hostLabel = stores.homeStore.currentState.selectedHostLabel,
            )
        }
    }

    val activeToolbarSurface = remember(isShowingNativeFastPath, isShowingMissionControl, selectedTarget) {
        TabletToolbarModel.resolveSurface(
            hasActiveProfile = true,
            isShowingNativeFastPath = isShowingNativeFastPath,
            isShowingMissionControl = isShowingMissionControl,
            selectedTarget = selectedTarget,
        )
    }

    val resolvedToolbarTitle = remember(
        isLocked,
        profile,
        homeState.selectedHostLabel,
        homeState.projects,
        isShowingNativeFastPath,
        isShowingMissionControl,
        selectedTarget,
        chatState.sessionMetadata,
        chatState.plannerMetadata,
        chatState.attachedDocWorkspace,
        terminalState.activeSessionId,
        terminalState.title,
        notesState.activeVault,
        notesState.activeDocument,
        docsState.activeWorkspace,
        docsState.currentFolderPath,
        webWindowTitle,
        webHandoffReason,
    ) {
        TabletToolbarModel.resolveTitle(
            isLocked = isLocked,
            hasActiveProfile = true,
            profileName = profile.name,
            profileHost = profile.origin?.host ?: profile.urlString,
            selectedHostLabel = homeState.selectedHostLabel,
            isHub = profile.kind == ServerKind.HUB,
            isShowingNativeFastPath = isShowingNativeFastPath,
            isShowingMissionControl = isShowingMissionControl,
            selectedTarget = selectedTarget,
            sessionMetadata = chatState.sessionMetadata,
            plannerMetadata = chatState.plannerMetadata,
            attachedDocWorkspace = chatState.attachedDocWorkspace,
            terminalSessionId = terminalState.activeSessionId,
            terminalTitle = terminalState.title,
            activeNoteVaultId = notesState.activeVault?.vaultId,
            activeNoteHostId = notesState.activeVault?.hostId,
            activeNoteTitle = notesState.activeDocument?.title,
            activeVaultName = notesState.activeVault?.name,
            activeVaultGitBranch = null,
            activeDocWorkspaceId = docsState.activeWorkspace?.workspaceId,
            activeDocWorkspaceName = docsState.activeWorkspace?.name,
            activeDocWorkspaceFolder = docsState.currentFolderPath.ifBlank { null },
            projects = homeState.projects,
            webWindowTitle = webWindowTitle,
            webHandoffReason = webHandoffReason,
        )
    }

    val resolvedToolbarHostBadge = remember(profile, selectedTarget?.hostId, homeState.selectedHostId, homeState.selectedHostLabel) {
        HostColorTagResolver.resolveBadge(
            profile = profile,
            hostId = selectedTarget?.hostId ?: homeState.selectedHostId,
            hostLabel = homeState.selectedHostLabel,
        )
    }

    val activeSharedBrowser = remember(
        selectedTarget,
        chatState.pendingBrowserHelps,
        homeState.browsers,
    ) {
        val pendingHelp = chatState.pendingBrowserHelps.firstOrNull()
        val matchingTree = when {
            pendingHelp != null -> homeState.browsers.firstOrNull { it.id == pendingHelp.browserId }
            selectedTarget != null -> homeState.browsers.firstOrNull {
                it.hostId == selectedTarget.hostId && (it.state == NativeBrowserState.RUNNING || it.safePendingHelp > 0)
            }
            else -> null
        }
        matchingTree?.let { b ->
            NativeChatSharedBrowserScope(
                id = b.id,
                label = b.label,
                state = b.state.wireValue,
                pendingHelp = b.safePendingHelp,
            )
        }
    }

    val currentModeLabel = remember(chatState.effectiveModeId, chatState.availableModes) {
        val id = chatState.effectiveModeId ?: return@remember null
        chatState.availableModes.firstOrNull { it.id == id }?.name ?: id
    }

    val toolbarAttentionItems = remember(
        isLocked,
        activeToolbarSurface,
        selectedTarget,
        chatState.sessionMetadata,
        chatState.effectiveModeId,
        currentModeLabel,
        terminalState.activeSessionId,
        terminalState.skipPermissionsEnabled,
        stores.audioFocusManager.hasWebVoiceLease,
        stores.audioFocusManager.activeMicOwner,
        meetingRecorderState.isRecording,
        meetingRecorderState.isPaused,
        meetingRecorderState.formattedElapsedTotal,
    ) {
        TabletToolbarModel.buildAttentionItems(
            isLocked = isLocked,
            surface = activeToolbarSurface,
            selectedTarget = selectedTarget,
            sessionMetadata = chatState.sessionMetadata,
            effectiveModeId = chatState.effectiveModeId,
            currentModeLabel = currentModeLabel,
            terminalSessionId = terminalState.activeSessionId,
            terminalSkipPermissionsEnabled = terminalState.skipPermissionsEnabled,
            hasActiveWebVoiceLease = stores.audioFocusManager.hasWebVoiceLease,
            activeMicOwner = stores.audioFocusManager.activeMicOwner,
            isMeetingRecording = meetingRecorderState.isRecording,
            isMeetingRecordingPaused = meetingRecorderState.isPaused,
            meetingElapsedText = meetingRecorderState.formattedElapsedTotal,
        )
    }

    val toolbarCapabilities = remember(
        isLocked,
        fastPathState.isFastPathEnabled,
        isShowingNativeFastPath,
        fastPathState.canReturnToNativeHome,
        isShowingMissionControl,
        selectedTarget,
        currentWebUrl,
        profile.origin,
        chatState.sessionMetadata,
        chatState.sessionIsLive,
        chatState.plannerMetadata,
        activeSharedBrowser,
        chatState.artifactsSupported,
        chatState.artifactsTotalCount,
        terminalState.activeSessionId,
        terminalState.isSessionAlive,
    ) {
        TabletToolbarModel.resolveCapabilities(
            isLocked = isLocked,
            hasActiveProfile = true,
            isFastPathEnabled = fastPathState.isFastPathEnabled,
            isShowingNativeFastPath = isShowingNativeFastPath,
            canReturnToNativeHome = fastPathState.canReturnToNativeHome,
            isShowingMissionControl = isShowingMissionControl,
            selectedTarget = selectedTarget,
            currentWebUrl = currentWebUrl,
            allowedOrigin = profile.origin,
            sessionMetadata = chatState.sessionMetadata,
            sessionIsLive = chatState.sessionIsLive,
            plannerMetadata = chatState.plannerMetadata,
            sharedBrowser = activeSharedBrowser,
            artifactsSupported = chatState.artifactsSupported,
            artifactsTotalCount = chatState.artifactsTotalCount,
            primaryArtifactCount = chatState.artifactsTotalCount,
            terminalSessionId = terminalState.activeSessionId,
            terminalIsAlive = terminalState.isSessionAlive,
            terminalAdopted = terminalState.adopted,
        )
    }

    val currentFullWebRoute = remember(
        isShowingMissionControl,
        selectedTarget,
        profile.kind,
        homeState.selectedHostId,
        notesState.activeDocument?.path,
    ) {
        when {
            isShowingMissionControl -> FastPathRouteBuilder.agentsHash(
                serverKind = profile.kind,
                hostId = homeState.selectedHostId,
            )

            selectedTarget is FastPathTargetSelection.NotesVault -> {
                val notePath = notesState.activeDocument?.path
                if (!notePath.isNullOrBlank()) {
                    FastPathRouteBuilder.notesDocumentHash(
                        vaultId = selectedTarget.vaultId,
                        notePath = notePath,
                        hostId = selectedTarget.hostId,
                    )
                } else {
                    selectedTarget.fullWebHashRoute
                }
            }

            selectedTarget != null -> selectedTarget.fullWebHashRoute
            else -> FastPathRouteBuilder.homeHash(hostId = homeState.selectedHostId)
        }
    }

    val inspectorSupported = TabletWideLayoutPolicy.supportsInspector(activeToolbarSurface)
    val activeSplitContext = remember(
        profile,
        isShowingNativeFastPath,
        selectedTarget,
        currentWebUrl,
        resolvedToolbarTitle.title,
        homeState.sessions,
        homeState.shells,
        homeState.selectedHostId,
        terminalState.cwd,
    ) {
        buildWideWorkspaceSplitContext(
            profile = profile,
            isShowingNativeFastPath = isShowingNativeFastPath,
            activeNativeTarget = selectedTarget,
            currentWebUrl = currentWebUrl,
            resolvedToolbarTitle = resolvedToolbarTitle.title,
            homeState = homeState,
            terminalCwd = terminalState.cwd,
        )
    }

    val toolbarContextState = TabletWideToolbarContextState(
        isSidebarOpen = sidebarVisibility.isOpen,
        isInspectorOpen = inspectorState.isInspectorOpen,
        isInspectorSupported = inspectorSupported,
        showsInspectorToggleButton = !isInspectorDocked,
        isLocked = isLocked,
        isMultiWindowSupported = layoutProfile.supportsMultiWindow,
        isKeepAwakeActive = isKeepAwakeActive,
        canEnableKeepAwake = canEnableKeepAwake,
        isMeetingRecording = meetingRecorderState.isRecording,
        meetingElapsedText = meetingRecorderState.formattedElapsedTotal,
        isStoppingSession = chatState.isStoppingSession || terminalState.isStopping,
        availableAgentModes = chatState.availableModes,
        currentAgentModeId = chatState.effectiveModeId,
        isChatConnected = chatState.isConnectedStream,
        canShowTerminalSummarize = showSummarizeAction,
        isTerminalTrackpadEnabled = isTerminalTrackpadActive,
        isTerminalSelectionModeActive = isTerminalSelectionModeActive,
        hasActiveNotesVault = selectedTarget is FastPathTargetSelection.NotesVault,
        canShareRouteQr = !isLocked,
        canOpenInNewWindow = layoutProfile.supportsMultiWindow,
    )

    val toolbarCallbacks = TabletWideToolbarCallbacks(
        onToggleSidebar = { sidebarVisibility = sidebarVisibility.toggle() },
        onNewCodingSession = {
            callbacks.onOpenNewSession(NativeSessionLaunchKind.CODING_SESSION, homeState.selectedHostId, null)
        },
        onNewPocketAgentChat = {
            callbacks.onOpenNewSession(NativeSessionLaunchKind.POCKET_AGENT, homeState.selectedHostId, null)
        },
        onOpenQuickCapture = { callbacks.onOpenQuickCapture(homeState.selectedHostId) },
        onOpenVoiceMode = callbacks.onOpenVoiceMode,
        onOpenMeetingRecorder = { callbacks.onOpenMeetingRecorder(homeState.selectedHostId) },
        onOpenDiff = {
            val diffReq = toolbarCapabilities.diffRequest
            if (diffReq != null) {
                if (inspectorSupported) {
                    stores.workspaceInspectorHandle.inspectorStore.openInspector(
                        tab = if (diffReq.initialTab == com.shifamily.pocketagent.core.DiffViewerTab.ARTIFACTS) {
                            WorkspaceInspectorTab.ARTIFACTS
                        } else {
                            WorkspaceInspectorTab.DIFF
                        },
                    )
                } else {
                    callbacks.onOpenDiffViewer(diffReq)
                }
            }
        },
        onBrowseFiles = {
            val fileReq = toolbarCapabilities.fileBrowserRequest
            if (fileReq != null) {
                if (inspectorSupported) {
                    stores.workspaceInspectorHandle.inspectorStore.openInspector(tab = WorkspaceInspectorTab.CODE)
                } else {
                    callbacks.onOpenFileBrowser(fileReq)
                }
            }
        },
        onViewArtifacts = {
            val artifactsReq = toolbarCapabilities.artifactsRequest
            if (artifactsReq != null) {
                if (inspectorSupported) {
                    stores.workspaceInspectorHandle.inspectorStore.openInspector(tab = WorkspaceInspectorTab.ARTIFACTS)
                } else {
                    callbacks.onOpenDiffViewer(artifactsReq)
                }
            }
        },
        onOpenSharedBrowser = { browser ->
            callbacks.onOpenBrowser(
                browser.openRequest(
                    hostId = selectedTarget?.hostId ?: homeState.selectedHostId,
                    hostLabel = homeState.selectedHostLabel,
                ),
            )
        },
        onOpenParentChat = { parentId ->
            val hostId = selectedTarget?.hostId ?: homeState.selectedHostId
            val parent = homeState.plannerChats.firstOrNull {
                it.chatId == parentId && it.hostId == hostId
            }
            val parentTarget = parent?.nativeChatTarget ?: FastPathTargetSelection.PlannerChat(
                chatId = parentId,
                hostId = hostId,
                title = "Pocket Agent",
                workspaceName = null,
            )
            openPermanentTarget(parentTarget)
        },
        onSelectAgentMode = { modeId ->
            scope.launch { activeChatStore.setAgentMode(modeId) }
        },
        onCopyConversationMarkdown = { chatCopyTranscriptToken += 1 },
        onExportConversationMarkdown = { chatExportTranscriptToken += 1 },
        onToggleTerminalSelect = { terminalToggleSelectToken += 1 },
        onToggleTerminalTrackpad = { terminalToggleTrackpadToken += 1 },
        onOpenTerminalMacros = callbacks.onOpenMacroEditor,
        onSummarizeTerminalLog = { terminalSummarizeToken += 1 },
        onToggleNotesTree = { notesToggleTreeToken += 1 },
        onStartFlashcardStudy = {
            val vault = selectedTarget as? FastPathTargetSelection.NotesVault
            if (vault != null) {
                callbacks.onStartFlashcardStudy(vault.vaultId, vault.name, vault.hostId, notesState.activeDocument?.path)
            }
        },
        onOpenImportTriage = {
            val vault = selectedTarget as? FastPathTargetSelection.NotesVault
            if (vault != null) {
                callbacks.onOpenImportTriage(vault.vaultId, vault.name, vault.hostId)
            }
        },
        onOpenInkBreakout = {
            callbacks.onOpenWebRoute(currentFullWebRoute, WebViewHandoffReason.NOTES)
        },
        onRefreshDocuments = { docsRefreshToken += 1 },
        onRefreshMissionControl = { missionControlRefreshToken += 1 },
        onReloadWebPage = callbacks.onReloadWebView,
        onOpenFullWeb = {
            val reason = when (activeToolbarSurface) {
                TabletToolbarSurfaceKind.TERMINAL -> WebViewHandoffReason.TERMINAL
                TabletToolbarSurfaceKind.NOTES -> WebViewHandoffReason.NOTES
                else -> WebViewHandoffReason.FULL_WEB_VIEW
            }
            callbacks.onOpenWebRoute(currentFullWebRoute, reason)
        },
        onReturnToNativeHome = callbacks.onReturnToNativeHome,
        onOpenInNewWindow = { callbacks.onOpenInNewWindow(currentFullWebRoute) },
        onShareRouteQr = {
            val result = if (isShowingFullWeb && !currentWebUrl.isNullOrBlank()) {
                RouteHandoffQRBuilder.buildFromCurrentUrl(currentUrl = currentWebUrl, profile = profile)
            } else {
                RouteHandoffQRBuilder.build(profile = profile, hashRoute = currentFullWebRoute)
            }
            callbacks.onShareRouteQrResult(result)
        },
        onToggleKeepAwake = callbacks.onToggleKeepAwake,
        onOpenWorktreeManager = {
            val cwd = (selectedTarget as? FastPathTargetSelection.CodingSession)?.cwd
                ?: (selectedTarget as? FastPathTargetSelection.TerminalSession)?.cwd
            callbacks.onOpenWorktreeManager(selectedTarget?.hostId ?: homeState.selectedHostId, cwd)
        },
        onOpenCommandPalette = callbacks.onOpenCommandPalette,
        onOpenGlobalSearch = { callbacks.onOpenGlobalSearch(null) },
        onOpenOpsConsole = { callbacks.onOpenOpsConsole(NativeOpsConsoleTab.CRON, homeState.selectedHostId) },
        onOpenServerSwitcher = callbacks.onOpenServerSwitcher,
        onRequestStopSession = { confirmingStopActiveSession = true },
        onToggleInspector = {
            if (!isLocked && inspectorSupported) {
                stores.workspaceInspectorHandle.inspectorStore.toggleInspector()
            }
        },
        onHaptic = callbacks.onHaptic,
    )

    val sidebarTreeState = TabletWideSidebarTreeState(
        collapsedProjectIds = collapsedProjectIds,
        showAllChatsProjectIds = showAllChatsProjectIds,
        showsAllProjects = showsAllProjects,
        isScheduledChatsExpanded = isScheduledChatsExpanded,
        isDocWorkspacesExpanded = isDocWorkspacesExpanded,
        onToggleProjectCollapsed = { id ->
            collapsedProjectIds = if (id in collapsedProjectIds) collapsedProjectIds - id else collapsedProjectIds + id
        },
        onExpandProjectChats = { id -> showAllChatsProjectIds = showAllChatsProjectIds + id },
        onShowAllProjects = { showsAllProjects = true },
        onToggleScheduledChats = { isScheduledChatsExpanded = !isScheduledChatsExpanded },
        onToggleDocWorkspaces = { isDocWorkspacesExpanded = !isDocWorkspacesExpanded },
    )

    // Handle wide-tablet hardware keyboard commands dispatched from RootShellScreen (`PA-454`).
    LaunchedEffect(externalKeyCommand?.id) {
        val cmd = externalKeyCommand ?: return@LaunchedEffect
        if (!isLocked) {
            when (cmd.action) {
                HardwareKeyAction.ToggleSidebar -> {
                    callbacks.onHaptic(NativeHapticStyle.LIGHT)
                    sidebarVisibility = sidebarVisibility.toggle()
                }

                HardwareKeyAction.CloseTab -> {
                    val activeId = stores.tabStore.activeTab?.id
                    if (activeId != null) {
                        callbacks.onHaptic(NativeHapticStyle.LIGHT)
                        requestCloseTab(activeId)
                    }
                }

                HardwareKeyAction.CloseOtherTabs -> {
                    val activeId = stores.tabStore.activeTab?.id
                    if (activeId != null && stores.tabStore.currentState.tabs.size > 1) {
                        callbacks.onHaptic(NativeHapticStyle.LIGHT)
                        requestCloseOtherTabs(activeId)
                    }
                }

                HardwareKeyAction.PreviousTab -> {
                    if (stores.tabStore.currentState.tabs.size > 1) {
                        callbacks.onHaptic(NativeHapticStyle.SELECTION)
                        stores.tabStore.selectPreviousTab()
                        syncRouterToActiveTab()
                    }
                }

                HardwareKeyAction.NextTab -> {
                    if (stores.tabStore.currentState.tabs.size > 1) {
                        callbacks.onHaptic(NativeHapticStyle.SELECTION)
                        stores.tabStore.selectNextTab()
                        syncRouterToActiveTab()
                    }
                }

                HardwareKeyAction.KeepTabOpen -> {
                    val activeTab = stores.tabStore.activeTab
                    if (activeTab != null && activeTab.isPreview) {
                        callbacks.onHaptic(NativeHapticStyle.SELECTION)
                        stores.tabStore.pinPreviewTab(activeTab.id)
                    }
                }

                HardwareKeyAction.OpenDiff -> {
                    val diffReq = toolbarCapabilities.diffRequest
                    if (diffReq != null) {
                        callbacks.onHaptic(NativeHapticStyle.SELECTION)
                        if (inspectorSupported) {
                            stores.workspaceInspectorHandle.inspectorStore.openInspector(
                                tab = if (diffReq.initialTab == com.shifamily.pocketagent.core.DiffViewerTab.ARTIFACTS) {
                                    WorkspaceInspectorTab.ARTIFACTS
                                } else {
                                    WorkspaceInspectorTab.DIFF
                                },
                            )
                        } else {
                            callbacks.onOpenDiffViewer(diffReq)
                        }
                    }
                }

                HardwareKeyAction.OpenFiles -> {
                    val fileReq = toolbarCapabilities.fileBrowserRequest
                    if (fileReq != null) {
                        callbacks.onHaptic(NativeHapticStyle.SELECTION)
                        if (inspectorSupported) {
                            stores.workspaceInspectorHandle.inspectorStore.openInspector(
                                tab = WorkspaceInspectorTab.CODE,
                            )
                        } else {
                            callbacks.onOpenFileBrowser(fileReq)
                        }
                    }
                }

                HardwareKeyAction.ToggleFullWeb -> {
                    callbacks.onHaptic(NativeHapticStyle.SELECTION)
                    if (isShowingFullWeb) {
                        if (fastPathState.canReturnToNativeHome) {
                            callbacks.onReturnToNativeHome()
                        }
                    } else {
                        val reason = when (activeToolbarSurface) {
                            TabletToolbarSurfaceKind.TERMINAL -> WebViewHandoffReason.TERMINAL
                            TabletToolbarSurfaceKind.NOTES -> WebViewHandoffReason.NOTES
                            else -> WebViewHandoffReason.FULL_WEB_VIEW
                        }
                        callbacks.onOpenWebRoute(currentFullWebRoute, reason)
                    }
                }

                else -> Unit
            }
        }
        onExternalKeyCommandHandled(cmd.id)
    }

    BoxWithConstraints(
        modifier = modifier
            .fillMaxSize()
            .semantics { isTraversalGroup = true }
            .testTag("tabletWide.shell"),
    ) {
        val containerWidthDp = maxWidth.value.toInt()
        val containerHeightDp = maxHeight.value.toInt()
        val canDockSidebar = TabletWideLayoutPolicy.canDockSidebar(containerWidthDp, containerHeightDp)
        val sidebarWidthDp = TabletWideLayoutPolicy.sidebarWidthDp(containerWidthDp)
        val isSidebarOpen = sidebarVisibility.isOpen
        val dockedInsetDp = TabletWideLayoutPolicy.dockedLeadingInsetDp(
            widthDp = containerWidthDp,
            heightDp = containerHeightDp,
            isSidebarOpen = isSidebarOpen,
        )

        val isLandscape = containerWidthDp > containerHeightDp
        val hasSeparatingVerticalHinge = layoutProfile.foldingFeature?.let {
            it.isSeparating && it.hasValidVerticalHingeBounds
        } == true
        val inspectorModeOverride = if (hasSeparatingVerticalHinge) {
            null
        } else {
            TabletWideLayoutPolicy.inspectorPresentationMode(
                widthDp = containerWidthDp,
                heightDp = containerHeightDp,
                isSidebarOpen = isSidebarOpen,
            )
        }
        val isInspectorSheet = inspectorSupported &&
            inspectorState.isInspectorOpen &&
            (inspectorModeOverride == WorkspaceSplitPresentationMode.SHEET || !isInspectorDocked)

        LaunchedEffect(canDockSidebar) {
            sidebarVisibility = sidebarVisibility.applyDockCapability(canDockSidebar)
        }
        LaunchedEffect(dockedInsetDp) {
            callbacks.onDockedLeadingInsetChanged(dockedInsetDp)
        }
        // Keep portrait overlay sidebar and inspector sheet mutually exclusive so neither overlaps.
        LaunchedEffect(isInspectorSheet, canDockSidebar) {
            if (isInspectorSheet && !canDockSidebar && sidebarVisibility.isOpen) {
                sidebarVisibility = sidebarVisibility.close()
            }
        }

        val animatedDockedInset by animateDpAsState(
            targetValue = dockedInsetDp.dp,
            animationSpec = tween(durationMillis = if (reducedMotion) 0 else 220),
            label = "tabletWideDockedInset",
        )

        val hasAnyWideModal = hasModalOverlay ||
            sessionPendingStop != null ||
            confirmingStopActiveSession ||
            showingDiscardNoteDraftDialog ||
            pendingTabClosePrompt != null
        val wideBackDecision = remember(
            isLocked,
            hasAnyWideModal,
            canDockSidebar,
            isSidebarOpen,
            inspectorState.isInspectorOpen,
            inspectorSupported,
            isInspectorSheet,
            isShowingFullWeb,
            fastPathState.canReturnToNativeHome,
            isShowingMissionControl,
            activeToolbarSurface,
            tabState.tabs.size,
            selectedTarget,
            noteEditorState.isEditing,
            webBackDecision,
        ) {
            PredictiveBackPolicy.evaluateWideTablet(
                isLocked = isLocked,
                hasNativeModal = hasAnyWideModal,
                canDockSidebar = canDockSidebar,
                isSidebarOpen = isSidebarOpen,
                isInspectorOpen = inspectorState.isInspectorOpen && inspectorSupported,
                isInspectorSheet = isInspectorSheet,
                isShowingFullWeb = isShowingFullWeb,
                canReturnToNativeHome = fastPathState.canReturnToNativeHome,
                isShowingMissionControl = isShowingMissionControl,
                activeSurface = activeToolbarSurface,
                openTabCount = tabState.tabs.size,
                hasSelectedTarget = selectedTarget != null,
                isNotesEditing = noteEditorState.isEditing,
                webBackDecision = webBackDecision,
            )
        }

        var sidebarBackProgress by remember { mutableFloatStateOf(0f) }
        var detailBackProgress by remember { mutableStateOf<PredictiveBackProgressState?>(null) }

        LaunchedEffect(wideBackDecision) {
            if (wideBackDecision != WideTabletPredictiveBackDecision.DISMISS_OVERLAY_SIDEBAR) {
                sidebarBackProgress = 0f
            }
            if (wideBackDecision != WideTabletPredictiveBackDecision.CLOSE_MISSION_CONTROL &&
                wideBackDecision != WideTabletPredictiveBackDecision.RETURN_TO_NATIVE_HOME &&
                wideBackDecision != WideTabletPredictiveBackDecision.SELECT_PREVIOUS_TAB &&
                wideBackDecision != WideTabletPredictiveBackDecision.CLEAR_DETAIL_TO_HOME
            ) {
                detailBackProgress = null
            }
        }

        // 1) Android 14+ Predictive Back: dismiss portrait/narrow overlay sidebar scrim FIRST.
        PredictiveBackHandler(
            enabled = wideBackDecision == WideTabletPredictiveBackDecision.DISMISS_OVERLAY_SIDEBAR,
        ) { progressFlow ->
            var didTriggerHaptic = false
            try {
                progressFlow.collect { backEvent ->
                    val clamped = backEvent.progress.coerceIn(0f, 1f)
                    sidebarBackProgress = clamped
                    if (PredictiveBackPolicy.shouldTriggerThresholdHaptic(
                            progress = clamped,
                            alreadyTriggered = didTriggerHaptic,
                            isLocked = isLocked,
                        )
                    ) {
                        didTriggerHaptic = true
                        callbacks.onHaptic(NativeHapticStyle.SELECTION)
                    }
                }
                sidebarBackProgress = 0f
                sidebarVisibility = sidebarVisibility.close()
                if (!didTriggerHaptic) {
                    callbacks.onHaptic(NativeHapticStyle.LIGHT)
                }
            } catch (cancelled: CancellationException) {
                sidebarBackProgress = 0f
                throw cancelled
            }
        }

        // 2) Inspector sheet fallback dismissal (ModalBottomSheet handles Back in its own Dialog,
        //    this guards any transition frame before dialog attachment).
        BackHandler(
            enabled = wideBackDecision == WideTabletPredictiveBackDecision.DISMISS_INSPECTOR_SHEET,
        ) {
            stores.workspaceInspectorHandle.inspectorStore.closeInspector()
        }

        // 3) Android 14+ Predictive Back for detail/tab/Mission-Control/Full-Web-return navigation.
        val isDetailPredictiveBackEnabled =
            wideBackDecision == WideTabletPredictiveBackDecision.CLOSE_MISSION_CONTROL ||
                wideBackDecision == WideTabletPredictiveBackDecision.RETURN_TO_NATIVE_HOME ||
                wideBackDecision == WideTabletPredictiveBackDecision.SELECT_PREVIOUS_TAB ||
                wideBackDecision == WideTabletPredictiveBackDecision.CLEAR_DETAIL_TO_HOME
        PredictiveBackHandler(enabled = isDetailPredictiveBackEnabled) { progressFlow ->
            var didTriggerHaptic = false
            try {
                progressFlow.collect { backEvent ->
                    val clamped = backEvent.progress.coerceIn(0f, 1f)
                    detailBackProgress = PredictiveBackProgressState(
                        progress = clamped,
                        swipeEdge = backEvent.swipeEdge,
                        touchY = backEvent.touchY,
                    )
                    if (PredictiveBackPolicy.shouldTriggerThresholdHaptic(
                            progress = clamped,
                            alreadyTriggered = didTriggerHaptic,
                            isLocked = isLocked,
                        )
                    ) {
                        didTriggerHaptic = true
                        callbacks.onHaptic(NativeHapticStyle.SELECTION)
                    }
                }
                detailBackProgress = null
                when (wideBackDecision) {
                    WideTabletPredictiveBackDecision.CLOSE_MISSION_CONTROL -> callbacks.onCloseMissionControl()
                    WideTabletPredictiveBackDecision.RETURN_TO_NATIVE_HOME -> callbacks.onReturnToNativeHome()
                    WideTabletPredictiveBackDecision.SELECT_PREVIOUS_TAB -> {
                        stores.tabStore.selectPreviousTab()
                        syncRouterToActiveTab()
                    }

                    WideTabletPredictiveBackDecision.CLEAR_DETAIL_TO_HOME -> {
                        when (
                            val outcome = stores.tabStore.navigateBackToHomeFromActiveTab(
                                unsavedNote = currentUnsavedNoteSnapshot(),
                                profileId = profile.id,
                            )
                        ) {
                            SingleTabBackToHomeOutcome.NoOpLocked -> Unit
                            SingleTabBackToHomeOutcome.ClearedSelectionOnly -> {
                                callbacks.onSelectTarget(null)
                            }

                            is SingleTabBackToHomeOutcome.PromptDirtyNote -> {
                                selectTabById(outcome.dirtyTabId)
                                pendingTabClosePrompt = PendingTabClosePrompt(
                                    dirtyTabId = outcome.dirtyTabId,
                                    unsavedNote = outcome.unsavedNote,
                                    mode = PendingTabClosePrompt.Mode.CloseTabs(
                                        remainingAfterDirty = emptyList(),
                                        keepFocusId = null,
                                    ),
                                )
                            }

                            is SingleTabBackToHomeOutcome.KeptProtectedTabInPool -> {
                                // Navigate Home while keeping the protected tab and its live
                                // pooled store, draft, attachments, queue, and scroll intact.
                                syncRouterToActiveTab()
                            }

                            is SingleTabBackToHomeOutcome.ClosedCleanTab -> {
                                stores.chatScrollMemory.clear(outcome.tabId)
                                syncRouterToActiveTab()
                            }
                        }
                    }

                    else -> Unit
                }
                if (!didTriggerHaptic) {
                    callbacks.onHaptic(NativeHapticStyle.LIGHT)
                }
            } catch (cancelled: CancellationException) {
                detailBackProgress = null
                throw cancelled
            }
        }

        // 4) Protected interactive native surfaces (live terminal or active note editor) absorb
        //    accidental edge-swipe back so PTY output or unsaved edits are never disrupted.
        BackHandler(
            enabled = wideBackDecision == WideTabletPredictiveBackDecision.ABSORB_PROTECTED_WORKSPACE &&
                !isShowingFullWeb,
        ) {
            // Intentionally absorbed; user exits via tab bar, sidebar, or explicit controls.
        }

        val sidebarCallbacks = TabletWideSidebarCallbacks(
            onToggleSidebar = { sidebarVisibility = sidebarVisibility.toggle() },
            onSelectTarget = { target ->
                openPreviewTarget(target)
                sidebarVisibility = sidebarVisibility.handleNavigationSelection(canDockSidebar)
            },
            onOpenTargetInNewTab = { target ->
                openPermanentTarget(target)
                sidebarVisibility = sidebarVisibility.handleNavigationSelection(canDockSidebar)
            },
            onOpenAttentionInbox = { section ->
                callbacks.onOpenAttentionInbox(section)
                sidebarVisibility = sidebarVisibility.handleNavigationSelection(canDockSidebar)
            },
            onOpenActivity = {
                callbacks.onOpenMissionControl()
                sidebarVisibility = sidebarVisibility.handleNavigationSelection(canDockSidebar)
            },
            onOpenWebRoute = { route, reason ->
                callbacks.onOpenWebRoute(route, reason)
                sidebarVisibility = sidebarVisibility.handleNavigationSelection(canDockSidebar)
            },
            onOpenInNewWindow = callbacks.onOpenInNewWindow,
            onOpenDiffViewer = callbacks.onOpenDiffViewer,
            onOpenFileBrowser = callbacks.onOpenFileBrowser,
            onOpenBrowser = { req ->
                callbacks.onOpenBrowser(req)
                sidebarVisibility = sidebarVisibility.handleNavigationSelection(canDockSidebar)
            },
            onOpenWorktreeManager = callbacks.onOpenWorktreeManager,
            onOpenOpsConsole = { tab, hostId ->
                callbacks.onOpenOpsConsole(tab, hostId)
                sidebarVisibility = sidebarVisibility.handleNavigationSelection(canDockSidebar)
            },
            onOpenNewSession = callbacks.onOpenNewSession,
            onOpenServerSwitcher = callbacks.onOpenServerSwitcher,
            onOpenCommandPalette = callbacks.onOpenCommandPalette,
            onOpenGlobalSearch = callbacks.onOpenGlobalSearch,
            onOpenOfflineReader = {
                callbacks.onOpenOfflineReader()
                sidebarVisibility = sidebarVisibility.handleNavigationSelection(canDockSidebar)
            },
            onOpenFleetAdmin = callbacks.onOpenFleetAdmin,
            onStartFlashcardStudy = callbacks.onStartFlashcardStudy,
            onOpenImportTriage = callbacks.onOpenImportTriage,
            onTogglePinSession = { item ->
                scope.launch { stores.homeStore.togglePinSession(item, profile) }
            },
            onTogglePinPlannerChat = { item ->
                scope.launch { stores.homeStore.togglePinPlannerChat(item, profile) }
            },
            onRequestStopSession = { session -> sessionPendingStop = session },
            onRequestReattachSession = { shell ->
                scope.launch {
                    when (val outcome = stores.homeStore.reattachAdoptedSession(shell, profile)) {
                        is com.shifamily.pocketagent.core.NativeHomeStore.FleetReattachOutcome.Attached -> {
                            val created = outcome.session
                            callbacks.onShowToast(
                                NativeToastPayload(NativeToastKind.INFO, "Re-attached to \"${created.title}\""),
                            )
                            callbacks.onSelectTarget(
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
                        is com.shifamily.pocketagent.core.NativeHomeStore.FleetReattachOutcome.MissingTarget -> {
                            pendingRecreateShell = shell to outcome.prompt
                        }
                        is com.shifamily.pocketagent.core.NativeHomeStore.FleetReattachOutcome.Failed -> {
                            callbacks.onShowToast(NativeToastPayload(NativeToastKind.INFO, outcome.message))
                        }
                        else -> Unit
                    }
                }
            },
            onRequestDiscardNoteDraft = { showingDiscardNoteDraftDialog = true },
            onResumeUnsavedNoteDraft = { vId, hId, vName, notePath ->
                val target = FastPathTargetSelection.NotesVault(
                    vaultId = vId,
                    hostId = hId,
                    name = vName,
                    initialNotePath = notePath,
                )
                stores.tabStore.notesStore(target.id).bumpOpenNoteRequestNonce()
                openPermanentTarget(target)
                sidebarVisibility = sidebarVisibility.handleNavigationSelection(canDockSidebar)
            },
            onSetHostColorTag = callbacks.onSetHostColorTag,
            onSelectHost = { hostId ->
                val sameHost = hostId == stores.homeStore.currentState.selectedHostId
                scope.launch {
                    stores.homeStore.selectHost(hostId, profile)
                    if (sameHost) {
                        stores.usageStore.refresh(
                            profile = profile,
                            knownHosts = stores.homeStore.currentState.hosts,
                            silent = true,
                        )
                        stores.docWorkspacesStore.refreshWorkspaces(
                            profile = profile,
                            hostId = hostId,
                            hostLabel = stores.homeStore.currentState.selectedHostLabel,
                        )
                    }
                }
            },
            onRefreshAll = ::refreshSidebarAndUsage,
            onHaptic = callbacks.onHaptic,
        )

        val showTabBar = isShowingNativeFastPath &&
            !isShowingMissionControl &&
            tabState.shouldShowTabBar &&
            !isLocked
        val isDetailOccludedByOverlaySidebar = !canDockSidebar && isSidebarOpen && !isLocked

        // Single stable detail + 5-tab Inspector container covering Chat, Terminal, AND Full Web:
        // NEVER unmounts across landscape <-> portrait rotations, tab switches, or sidebar toggles.
        NativeWorkspaceSplitScreen(
            windowHandle = stores.workspaceInspectorHandle,
            diffStore = stores.inspectorDiffStore,
            homeStore = stores.homeStore,
            macroStore = stores.macroStore,
            keepAwakeManager = stores.keepAwakeManager,
            quickLookTempStaging = stores.quickLookTempStaging,
            cookieHeaderProvider = stores.cookieHeaderProvider,
            launcherService = stores.sessionLauncherService,
            profile = profile,
            context = activeSplitContext,
            layoutProfile = layoutProfile,
            isDesktopOrFreeform = isDesktopOrFreeform,
            isLocked = isLocked,
            style = WorkspaceSplitStyle.WIDE_TABLET,
            isWideTabletLandscape = isLandscape,
            widePresentationModeOverride = inspectorModeOverride,
            isInspectorSupported = inspectorSupported,
            reducedMotion = reducedMotion,
            infoTabContent = { isSheet, initialScrollPx, onScrollPxChanged ->
                TabletWideInspectorInfoHost(
                    profile = profile,
                    isLocked = isLocked,
                    isSheet = isSheet,
                    isShowingNativeFastPath = isShowingNativeFastPath,
                    activeNativeTarget = selectedTarget,
                    currentWebUrl = currentWebUrl,
                    splitContext = activeSplitContext,
                    tabStore = stores.tabStore,
                    inspectorStore = stores.workspaceInspectorHandle.inspectorStore,
                    diffStore = stores.inspectorDiffStore,
                    homeState = homeState,
                    usageProviders = usageState.providers,
                    resolvedHostBadgeLabel = resolvedToolbarHostBadge?.label,
                    initialScrollPx = initialScrollPx,
                    onScrollPxChanged = onScrollPxChanged,
                    onPerformInspectorAction = ::performInspectorAction,
                    onShowToast = callbacks.onShowToast,
                    onHaptic = callbacks.onHaptic,
                )
            },
            onDockedInspectorInsetChanged = callbacks.onDockedTrailingInsetChanged,
            onDockedPresentationChanged = { docked ->
                if (isInspectorDocked != docked) {
                    isInspectorDocked = docked
                }
            },
            onPerformDeferredInspectorAction = ::executeDeferredInspectorAction,
            onAskAgent = callbacks.onAskAgent,
            onOpenWorktreeManager = callbacks.onOpenWorktreeManager,
            onOpenWebRoute = callbacks.onOpenWebRoute,
            onOpenMacroEditor = callbacks.onOpenMacroEditor,
            onShowToast = callbacks.onShowToast,
            onRequestCollapseOuterSidebar = null,
            onHaptic = callbacks.onHaptic,
            modifier = Modifier
                .fillMaxSize()
                .padding(start = animatedDockedInset)
                .then(
                    if (isDetailOccludedByOverlaySidebar) {
                        Modifier.clearAndSetSemantics { hideFromAccessibility() }
                    } else {
                        Modifier.semantics {
                            isTraversalGroup = true
                            traversalIndex = 1f
                        }
                    },
                ),
        ) {
            Column(modifier = Modifier.fillMaxSize()) {
                TabletWideToolbar(
                    titlePresentation = resolvedToolbarTitle,
                    capabilities = toolbarCapabilities,
                    attentionItems = toolbarAttentionItems,
                    hostColorBadge = resolvedToolbarHostBadge,
                    state = toolbarContextState,
                    callbacks = toolbarCallbacks,
                )

                if (showTabBar) {
                    TabletSessionTabBar(
                        tabStore = stores.tabStore,
                        homeStore = stores.homeStore,
                        noteEditorStore = stores.noteEditorStore,
                        attentionInboxStore = stores.attentionInboxStore,
                        isLocked = isLocked,
                        isMultiWindowSupported = layoutProfile.supportsMultiWindow,
                        reducedMotion = reducedMotion,
                        onSelectTab = ::selectTabById,
                        onPinPreviewTab = { tabId -> stores.tabStore.pinPreviewTab(tabId) },
                        onRequestCloseTab = ::requestCloseTab,
                        onRequestCloseOtherTabs = ::requestCloseOtherTabs,
                        onRequestOpenTabInNewWindow = ::requestOpenTabInNewWindow,
                        onMoveTab = { tabId, destIdx -> stores.tabStore.moveTab(tabId, destIdx) },
                        onHaptic = callbacks.onHaptic,
                    )
                }

                if (isShowingNativeFastPath) {
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .background(colors.Background),
                    ) {
                        TabletWideDetailSurface(
                            activity = activity,
                            profile = profile,
                            stores = stores,
                            selectedTarget = selectedTarget,
                            isShowingMissionControl = isShowingMissionControl,
                            isShowingNativeFastPath = isShowingNativeFastPath,
                            isTabBarVisible = showTabBar,
                            useNativeTerminal = useNativeTerminal,
                            layoutProfile = layoutProfile,
                            isOnline = isOnline,
                            isLocked = isLocked,
                            showSummarizeAction = showSummarizeAction,
                            usageProviders = usageState.providers,
                            knownHosts = homeState.hosts,
                            isInspectorOpen = inspectorState.isInspectorOpen,
                            chatCopyTranscriptToken = chatCopyTranscriptToken,
                            chatExportTranscriptToken = chatExportTranscriptToken,
                            notesToggleTreeToken = notesToggleTreeToken,
                            notesRefreshToken = notesRefreshToken,
                            docsRefreshToken = docsRefreshToken,
                            missionControlRefreshToken = missionControlRefreshToken,
                            terminalToggleSelectToken = terminalToggleSelectToken,
                            terminalToggleTrackpadToken = terminalToggleTrackpadToken,
                            terminalSummarizeToken = terminalSummarizeToken,
                            onTerminalTrackpadChanged = { isTerminalTrackpadActive = it },
                            onTerminalSelectionModeChanged = { isTerminalSelectionModeActive = it },
                            onOpenPermanentTarget = ::openPermanentTarget,
                            onSessionResumedInTab = { oldTargetId, newTarget, prompt, attachmentIds ->
                                if (!isLocked) {
                                    stores.chatScrollMemory.clear(oldTargetId)
                                    stores.tabStore.replaceTabWithResumedSession(
                                        oldTabId = oldTargetId,
                                        newTarget = newTarget,
                                        initialPrompt = prompt,
                                        initialAttachmentIds = attachmentIds,
                                        profileId = profile.id,
                                        profile = profile,
                                    )
                                    syncRouterToActiveTab()
                                    refreshSidebarAndUsage()
                                }
                            },
                            onRefreshAfterSessionStopped = {
                                selectedTarget?.id?.let { id ->
                                    stores.chatScrollMemory.clear(id)
                                    stores.tabStore.closeTab(id = id, profileId = profile.id, clearDraft = true)
                                }
                                syncRouterToActiveTab()
                                refreshSidebarAndUsage()
                            },
                            callbacks = callbacks,
                        )
                    }
                } else {
                    // Transparent pass-through viewport letting touches go directly to PocketWebViewHost underneath.
                    Spacer(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth(),
                    )
                }
            }
        }

        // Safe left-edge swipe strip to open hidden sidebar (strictly disabled on Terminal/Full Web/Notes/locked/modal).
        val allowsEdgeSwipe = TabletWideLayoutPolicy.allowsSidebarEdgeSwipe(
            surface = activeToolbarSurface,
            isLocked = isLocked,
            isSidebarOpen = isSidebarOpen,
            hasModalOverlay = hasModalOverlay,
        )
        if (allowsEdgeSwipe) {
            val commitPx = with(density) { TabletWideLayoutPolicy.EDGE_SWIPE_COMMIT_DISTANCE_DP.dp.toPx() }
            var dragTotal by remember { mutableFloatStateOf(0f) }
            Box(
                modifier = Modifier
                    .align(Alignment.CenterStart)
                    .padding(top = TabletWideLayoutPolicy.TOOLBAR_HEIGHT_DP.dp)
                    .fillMaxHeight()
                    .width(TabletWideLayoutPolicy.EDGE_SWIPE_ACTIVATION_WIDTH_DP.dp)
                    .pointerInput(commitPx) {
                        detectHorizontalDragGestures(
                            onDragStart = { dragTotal = 0f },
                            onDragEnd = {
                                if (dragTotal >= commitPx) {
                                    sidebarVisibility = sidebarVisibility.open()
                                }
                                dragTotal = 0f
                            },
                            onDragCancel = { dragTotal = 0f },
                            onHorizontalDrag = { _, dragAmount ->
                                dragTotal += dragAmount
                            },
                        )
                    },
            )
        }

        // Dimmed scrim behind overlaid portrait / narrow sidebar
        AnimatedVisibility(
            visible = !canDockSidebar && isSidebarOpen && !isLocked,
            enter = if (reducedMotion) EnterTransition.None else fadeIn(tween(180)),
            exit = if (reducedMotion) ExitTransition.None else fadeOut(tween(150)),
        ) {
            val scrimAlpha = (0.32f * (1f - sidebarBackProgress * 0.55f)).coerceIn(0.08f, 0.32f)
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Color.Black.copy(alpha = scrimAlpha))
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        role = Role.Button,
                    ) {
                        sidebarVisibility = sidebarVisibility.close()
                    }
                    .testTag("tabletWide.sidebar.scrim")
                    .semantics {
                        contentDescription = "Dismiss Sidebar"
                        traversalIndex = 1f
                    },
            )
        }

        // Floating rounded sidebar (docked in landscape >= 760 dp, overlaid in portrait / < 760 dp)
        AnimatedVisibility(
            visible = isSidebarOpen && !isLocked,
            enter = if (reducedMotion) {
                EnterTransition.None
            } else {
                slideInHorizontally(animationSpec = tween(220)) { -it } + fadeIn(tween(180))
            },
            exit = if (reducedMotion) {
                ExitTransition.None
            } else {
                slideOutHorizontally(animationSpec = tween(180)) { -it } + fadeOut(tween(140))
            },
            modifier = Modifier.align(Alignment.CenterStart),
        ) {
            val closeCommitPx = with(density) { TabletWideLayoutPolicy.EDGE_SWIPE_COMMIT_DISTANCE_DP.dp.toPx() }
            val sidebarWidthPx = with(density) { sidebarWidthDp.dp.toPx() }
            var closeDragTotal by remember { mutableFloatStateOf(0f) }
            Box(
                modifier = Modifier
                    .padding(
                        start = TabletWideLayoutPolicy.SIDEBAR_LEADING_PADDING_DP.dp,
                        top = TabletWideLayoutPolicy.SIDEBAR_TOP_PADDING_DP.dp,
                        bottom = TabletWideLayoutPolicy.SIDEBAR_BOTTOM_PADDING_DP.dp,
                    )
                    .width(sidebarWidthDp.dp)
                    .fillMaxHeight()
                    .graphicsLayer {
                        if (!canDockSidebar && !reducedMotion && sidebarBackProgress > 0f) {
                            translationX = -sidebarWidthPx * 0.45f * sidebarBackProgress
                        }
                    }
                    .semantics {
                        isTraversalGroup = true
                        traversalIndex = 0f
                    }
                    .then(
                        if (!canDockSidebar) {
                            Modifier.pointerInput(closeCommitPx) {
                                detectHorizontalDragGestures(
                                    onDragStart = { closeDragTotal = 0f },
                                    onDragEnd = {
                                        if (closeDragTotal <= -closeCommitPx) {
                                            sidebarVisibility = sidebarVisibility.close()
                                        }
                                        closeDragTotal = 0f
                                    },
                                    onDragCancel = { closeDragTotal = 0f },
                                    onHorizontalDrag = { _, dragAmount ->
                                        closeDragTotal += dragAmount
                                    },
                                )
                            }
                        } else {
                            Modifier
                        },
                    ),
            ) {
                TabletWideSidebar(
                    profile = profile,
                    homeStore = stores.homeStore,
                    activeChatSessionMetadata = chatState.sessionMetadata,
                    activeChatPlannerMetadata = chatState.plannerMetadata,
                    activeChatObservedSpend = chatState.observedSessionSpend,
                    noteEditorStore = stores.noteEditorStore,
                    docWorkspacesStore = stores.docWorkspacesStore,
                    usageStore = stores.usageStore,
                    attentionInboxStore = stores.attentionInboxStore,
                    offlineNotesState = offlineNotesState,
                    selectedTarget = selectedTarget,
                    isShowingMissionControl = isShowingMissionControl,
                    isShowingFullWeb = isShowingFullWeb,
                    useNativeTerminal = useNativeTerminal,
                    isOnline = isOnline,
                    isLocked = isLocked,
                    isMultiWindowSupported = layoutProfile.supportsMultiWindow,
                    reducedMotion = reducedMotion,
                    treeState = sidebarTreeState,
                    callbacks = sidebarCallbacks,
                    onSearchFocusChanged = onSidebarSearchFocusChanged,
                    modifier = Modifier.fillMaxSize(),
                )
            }
        }

        if (!isLocked && detailBackProgress != null) {
            PredictiveBackEdgeIndicator(
                state = detailBackProgress,
                reducedMotion = reducedMotion,
                modifier = Modifier.fillMaxSize(),
            )
        }
    }

    // Explicit Stop/Detach Session confirmation from sidebar swipe / context menu
    val stopTarget = sessionPendingStop
    if (stopTarget != null && !isLocked) {
        AlertDialog(
            onDismissRequest = { sessionPendingStop = null },
            title = {
                Text(
                    text = if (stopTarget.adopted) {
                        "Detach from \"${stopTarget.displayTitle}\"?"
                    } else {
                        "Stop \"${stopTarget.displayTitle}\"?"
                    },
                    color = colors.Text,
                    fontWeight = FontWeight.SemiBold,
                )
            },
            text = {
                Text(
                    text = if (stopTarget.adopted) {
                        "The underlying tmux pane will stay alive on the host so you can re-attach later."
                    } else {
                        "This terminates the running session on the host."
                    },
                    color = colors.TextDim,
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        sessionPendingStop = null
                        callbacks.onHaptic(NativeHapticStyle.WARNING)
                        scope.launch {
                            val stopped = stores.homeStore.stopSession(stopTarget, profile)
                            if (stopped) {
                                callbacks.onShowToast(
                                    NativeToastPayload(
                                        NativeToastKind.INFO,
                                        if (stopTarget.adopted) {
                                            "Detached from \"${stopTarget.displayTitle}\""
                                        } else {
                                            "Stopped \"${stopTarget.displayTitle}\""
                                        },
                                    ),
                                )
                            }
                        }
                    },
                ) {
                    Text(
                        if (stopTarget.adopted) "Detach" else "Stop Session",
                        color = colors.Danger,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            },
            dismissButton = {
                TextButton(onClick = { sessionPendingStop = null }) {
                    Text("Cancel", color = colors.TextDim)
                }
            },
        )
    }

    val recreateShell = pendingRecreateShell
    if (recreateShell != null && !isLocked) {
        val (origItem, prompt) = recreateShell
        AlertDialog(
            onDismissRequest = { pendingRecreateShell = null },
            title = { Text("Recreate tmux session", color = colors.Text, fontWeight = FontWeight.SemiBold) },
            text = {
                Text(
                    text = "The tmux session \"${prompt.sessionName}\" is no longer running on this host. Recreate it in ${prompt.displayLocation} and attach?",
                    color = colors.TextDim,
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        pendingRecreateShell = null
                        callbacks.onHaptic(NativeHapticStyle.SELECTION)
                        scope.launch {
                            when (val outcome = stores.homeStore.recreateAndAttachAdoptedSession(origItem, prompt, profile)) {
                                is com.shifamily.pocketagent.core.NativeHomeStore.FleetReattachOutcome.Attached -> {
                                    val created = outcome.session
                                    callbacks.onShowToast(
                                        NativeToastPayload(NativeToastKind.INFO, "Re-attached to \"${created.title}\""),
                                    )
                                    callbacks.onSelectTarget(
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
                                is com.shifamily.pocketagent.core.NativeHomeStore.FleetReattachOutcome.Failed -> {
                                    callbacks.onShowToast(NativeToastPayload(NativeToastKind.INFO, outcome.message))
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
                    Text("Cancel", color = colors.TextDim)
                }
            },
        )
    }

    // Explicit Stop/Detach Active Session confirmation from toolbar More menu
    if (confirmingStopActiveSession && !isLocked) {
        val isTerminalTarget = selectedTarget is FastPathTargetSelection.TerminalSession
        val isAdoptedTerminal = isTerminalTarget && activeTerminalStore.currentState.adopted
        AlertDialog(
            onDismissRequest = { confirmingStopActiveSession = false },
            title = {
                Text(
                    text = when {
                        isAdoptedTerminal -> "Detach from tmux session?"
                        isTerminalTarget -> "Stop terminal session?"
                        else -> "Stop coding session?"
                    },
                    color = colors.Text,
                    fontWeight = FontWeight.SemiBold,
                )
            },
            text = {
                Text(
                    text = if (isAdoptedTerminal) {
                        "The underlying tmux pane will stay alive on the host so you can re-attach later."
                    } else {
                        "This terminates the active process on the host."
                    },
                    color = colors.TextDim,
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmingStopActiveSession = false
                        callbacks.onHaptic(NativeHapticStyle.WARNING)
                        scope.launch {
                            val stopped = if (isTerminalTarget) {
                                activeTerminalStore.stopActiveSession()
                            } else {
                                activeChatStore.stopActiveCodingSession(profile)
                            }
                            if (stopped) {
                                refreshSidebarAndUsage()
                            }
                        }
                    },
                ) {
                    Text(
                        text = when {
                            isAdoptedTerminal -> "Detach"
                            isTerminalTarget -> "Stop Terminal"
                            else -> "Stop Session"
                        },
                        color = colors.Danger,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmingStopActiveSession = false }) {
                    Text("Cancel", color = colors.TextDim)
                }
            },
        )
    }

    // Explicit Discard Unsaved Note Draft confirmation
    if (showingDiscardNoteDraftDialog && !isLocked) {
        AlertDialog(
            onDismissRequest = { showingDiscardNoteDraftDialog = false },
            title = {
                Text(
                    text = "Discard unsaved note draft?",
                    color = colors.Text,
                    fontWeight = FontWeight.SemiBold,
                )
            },
            text = {
                Text(
                    text = "Your local edits to this note have not been saved and will be permanently lost.",
                    color = colors.TextDim,
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        showingDiscardNoteDraftDialog = false
                        stores.noteEditorStore.exitEditMode()
                    },
                ) {
                    Text("Discard Draft", color = colors.Danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { showingDiscardNoteDraftDialog = false }) {
                    Text("Cancel", color = colors.TextDim)
                }
            },
        )
    }
    // Explicit Unsaved Note Changes close guard when closing a dirty Notes tab
    val closePrompt = pendingTabClosePrompt
    if (closePrompt != null && !isLocked) {
        AlertDialog(
            onDismissRequest = { pendingTabClosePrompt = null },
            title = {
                Text(
                    text = "Unsaved Note Changes",
                    color = colors.Text,
                    fontWeight = FontWeight.SemiBold,
                )
            },
            text = {
                Text(
                    text = "Save or discard unsaved edits in \"${closePrompt.unsavedNote.summary}\" before closing this tab?",
                    color = colors.TextDim,
                )
            },
            confirmButton = {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    TextButton(
                        onClick = {
                            val resolved = closePrompt
                            pendingTabClosePrompt = null
                            stores.noteEditorStore.exitEditMode()
                            continueAfterResolvedDirtyTab(resolved)
                        },
                    ) {
                        Text("Discard Changes", color = colors.Danger, fontWeight = FontWeight.SemiBold)
                    }
                    if (closePrompt.unsavedNote.canSave) {
                        TextButton(
                            onClick = {
                                val resolved = closePrompt
                                pendingTabClosePrompt = null
                                scope.launch {
                                    when (val outcome = stores.noteEditorStore.save(profile)) {
                                        is NativeNoteSaveOutcome.Saved -> {
                                            val snap = outcome.snapshot
                                            stores.tabStore.notesStore(resolved.dirtyTabId).applyQuickEditorSave(
                                                vaultId = snap.vaultId,
                                                hostId = snap.hostId,
                                                path = snap.path,
                                                content = snap.content,
                                                version = snap.version,
                                                size = snap.size,
                                                mtimeMs = snap.mtimeMs,
                                                profile = profile,
                                            )
                                            stores.noteEditorStore.exitEditMode()
                                            continueAfterResolvedDirtyTab(resolved)
                                        }

                                        is NativeNoteSaveOutcome.VersionConflict -> callbacks.onShowToast(
                                            NativeToastPayload(
                                                NativeToastKind.INFO,
                                                "Save conflict detected — resolve it before closing.",
                                            ),
                                        )

                                        is NativeNoteSaveOutcome.ForbiddenPath -> callbacks.onShowToast(
                                            NativeToastPayload(
                                                NativeToastKind.INFO,
                                                "Cannot save ${outcome.path} — protected path.",
                                            ),
                                        )

                                        is NativeNoteSaveOutcome.Offline -> callbacks.onShowToast(
                                            NativeToastPayload(NativeToastKind.INFO, outcome.message),
                                        )

                                        is NativeNoteSaveOutcome.Failed -> callbacks.onShowToast(
                                            NativeToastPayload(NativeToastKind.INFO, outcome.message),
                                        )

                                        NativeNoteSaveOutcome.Unauthorized -> callbacks.onShowToast(
                                            NativeToastPayload(
                                                NativeToastKind.INFO,
                                                "Session expired — sign in to save.",
                                            ),
                                        )
                                    }
                                }
                            },
                        ) {
                            Text("Save & Close", color = colors.Accent, fontWeight = FontWeight.SemiBold)
                        }
                    }
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingTabClosePrompt = null }) {
                    Text("Cancel", color = colors.TextDim)
                }
            },
        )
    }
}

@Composable
private fun TabletWideDetailSurface(
    activity: FragmentActivity,
    profile: ServerProfile,
    stores: TabletWideShellStores,
    selectedTarget: FastPathTargetSelection?,
    isShowingMissionControl: Boolean,
    isShowingNativeFastPath: Boolean,
    isTabBarVisible: Boolean,
    useNativeTerminal: Boolean,
    layoutProfile: DeviceLayoutProfile,
    isOnline: Boolean,
    isLocked: Boolean,
    showSummarizeAction: Boolean,
    usageProviders: List<com.shifamily.pocketagent.core.NativeUsageProviderSnapshot>,
    knownHosts: List<com.shifamily.pocketagent.core.FleetHostItem>,
    isInspectorOpen: Boolean,
    chatCopyTranscriptToken: Int,
    chatExportTranscriptToken: Int,
    notesToggleTreeToken: Int,
    notesRefreshToken: Int,
    docsRefreshToken: Int,
    missionControlRefreshToken: Int,
    terminalToggleSelectToken: Int,
    terminalToggleTrackpadToken: Int,
    terminalSummarizeToken: Int,
    onTerminalTrackpadChanged: (Boolean) -> Unit,
    onTerminalSelectionModeChanged: (Boolean) -> Unit,
    onOpenPermanentTarget: (FastPathTargetSelection) -> Unit,
    onSessionResumedInTab: (String, FastPathTargetSelection.CodingSession, String, List<String>) -> Unit,
    onRefreshAfterSessionStopped: () -> Unit,
    callbacks: TabletWideShellCallbacks,
) {
    if (isShowingMissionControl && AppLockPolicy.allowsMissionControlPresentation(isLocked = isLocked)) {
        NativeMissionControlScreen(
            missionStore = stores.missionControlStore,
            profile = profile,
            knownHosts = knownHosts,
            layoutProfile = layoutProfile,
            useNativeTerminal = useNativeTerminal,
            isLocked = isLocked,
            embeddedInWideShell = true,
            refreshToken = missionControlRefreshToken,
            onBackToHome = callbacks.onCloseMissionControl,
            onOpenNativeTarget = onOpenPermanentTarget,
            onOpenWebRoute = callbacks.onOpenWebRoute,
            onOpenDiffViewer = callbacks.onOpenDiffViewer,
            onOpenBrowser = callbacks.onOpenBrowser,
            onOpenNewSession = { kind, hostId ->
                callbacks.onOpenNewSession(kind, hostId, null)
            },
            onHaptic = callbacks.onHaptic,
            modifier = Modifier.fillMaxSize(),
        )
        return
    }

    when (selectedTarget) {
        null -> TabletWideEmptyHomeView(
            profileName = profile.name,
            onNewCodingSession = {
                callbacks.onOpenNewSession(
                    NativeSessionLaunchKind.CODING_SESSION,
                    stores.homeStore.currentState.selectedHostId,
                    null,
                )
            },
            onNewPocketAgentChat = {
                callbacks.onOpenNewSession(
                    NativeSessionLaunchKind.POCKET_AGENT,
                    stores.homeStore.currentState.selectedHostId,
                    null,
                )
            },
            onOpenActivity = callbacks.onOpenMissionControl,
            onOpenGlobalSearch = { callbacks.onOpenGlobalSearch(null) },
        )

        is FastPathTargetSelection.NotesVault -> {
            val tabId = selectedTarget.id
            val savedScroll = stores.tabStore.scrollState(tabId)
            key(tabId) {
                NativeNotesBrowserScreen(
                    notesStore = stores.tabStore.notesStore(tabId),
                    captureQueueCoordinator = stores.captureQueueCoordinator,
                    profile = profile,
                    vaultId = selectedTarget.vaultId,
                    vaultName = selectedTarget.name,
                    hostId = selectedTarget.hostId,
                    initialNotePath = selectedTarget.initialNotePath ?: savedScroll.normalizedActiveNotePath,
                    isOnline = isOnline,
                    isLocked = isLocked,
                    treePreferences = stores.notesTreePreferences,
                    showBackButton = false,
                    embeddedInWideShell = true,
                    isManagedByTabPool = true,
                    initialShowsSidebar = savedScroll.showsNotesSidebar,
                    onActiveNotePathChanged = { updatedPath ->
                        stores.tabStore.updateActiveNotePath(updatedPath, tabId)
                    },
                    onShowsSidebarChanged = { shown ->
                        stores.tabStore.updateNotesSidebarVisible(shown, tabId)
                    },
                    toggleTreeSidebarToken = notesToggleTreeToken,
                    refreshToken = notesRefreshToken,
                    audioFocusManager = stores.audioFocusManager,
                    onBack = { callbacks.onSelectTarget(null) },
                    onOpenFullWebView = { hash -> callbacks.onOpenWebRoute(hash, WebViewHandoffReason.NOTES) },
                    onStartFlashcardStudy = { vId, vName, hId, fPath ->
                        callbacks.onStartFlashcardStudy(vId, vName, hId, fPath)
                    },
                    onShareRouteQr = { hash ->
                        callbacks.onShareRouteQrResult(RouteHandoffQRBuilder.build(profile, hash))
                    },
                    showSummarizeAction = showSummarizeAction,
                    onSummarizeNote = callbacks.onSummarizeNote,
                    editorStore = stores.noteEditorStore,
                    annotationsStore = stores.tabStore.annotationsStore(tabId),
                    onOpenImportTriage = callbacks.onOpenImportTriage,
                    onOpenPdfAnnotator = callbacks.onOpenPdfAnnotator,
                    onAskVaultAI = callbacks.onAskVaultAI,
                    onResumeDraftTarget = { vId, vName, hId, nPath ->
                        val draftTarget = FastPathTargetSelection.NotesVault(
                            vaultId = vId,
                            hostId = hId,
                            name = vName,
                            initialNotePath = nPath,
                        )
                        stores.tabStore.notesStore(draftTarget.id).bumpOpenNoteRequestNonce()
                        onOpenPermanentTarget(draftTarget)
                    },
                    quickLookTempStaging = stores.quickLookTempStaging,
                    cookieHeaderProvider = stores.cookieHeaderProvider,
                    onHaptic = callbacks.onHaptic,
                    modifier = Modifier.fillMaxSize(),
                )
            }
        }

        is FastPathTargetSelection.DocWorkspace -> {
            val tabId = selectedTarget.id
            key(tabId) {
                NativeDocWorkspacesScreen(
                    store = stores.tabStore.docWorkspacesStore(tabId),
                    profile = profile,
                    workspaceId = selectedTarget.workspaceId,
                    workspaceName = selectedTarget.name,
                    hostId = selectedTarget.hostId,
                    showBackButton = false,
                    embeddedInWideShell = true,
                    refreshToken = docsRefreshToken,
                    isLocked = isLocked,
                    quickLookTempStaging = stores.quickLookTempStaging,
                    cookieHeaderProvider = stores.cookieHeaderProvider,
                    onBack = { callbacks.onSelectTarget(null) },
                    onHaptic = callbacks.onHaptic,
                    modifier = Modifier.fillMaxSize(),
                )
            }
        }

        is FastPathTargetSelection.TerminalSession -> {
            val tabId = selectedTarget.id
            key(tabId) {
                val matchingShell = stores.homeStore.state.value.sessions.firstOrNull {
                    it.sessionId == selectedTarget.sessionId && it.hostId == selectedTarget.hostId
                }
                NativeTerminalScreen(
                    terminalStore = stores.tabStore.terminalStore(tabId),
                    macroStore = stores.macroStore,
                    keepAwakeManager = stores.keepAwakeManager,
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
                    showBackButton = false,
                    embeddedInWideShell = true,
                    toggleSelectToken = terminalToggleSelectToken,
                    toggleTrackpadToken = terminalToggleTrackpadToken,
                    summarizeToken = terminalSummarizeToken,
                    onTrackpadEnabledChanged = onTerminalTrackpadChanged,
                    onSelectionModeChanged = onTerminalSelectionModeChanged,
                    showSummarizeAction = showSummarizeAction,
                    tabletopNav = null,
                    onBack = { callbacks.onSelectTarget(null) },
                    onOpenWebFallback = { hash -> callbacks.onOpenWebRoute(hash, WebViewHandoffReason.TERMINAL) },
                    onOpenDiffViewer = {
                        stores.workspaceInspectorHandle.inspectorStore.openInspector(tab = WorkspaceInspectorTab.DIFF)
                    },
                    onOpenFileBrowser = {
                        stores.workspaceInspectorHandle.inspectorStore.openInspector(tab = WorkspaceInspectorTab.CODE)
                    },
                    onOpenMacroEditor = callbacks.onOpenMacroEditor,
                    onShareRouteQr = { hash ->
                        callbacks.onShareRouteQrResult(RouteHandoffQRBuilder.build(profile, hash))
                    },
                    onSummarizeTerminalLog = callbacks.onSummarizeTerminalLog,
                    onShowToast = callbacks.onShowToast,
                    onSessionStopped = onRefreshAfterSessionStopped,
                    onSessionReattached = { created ->
                        onRefreshAfterSessionStopped()
                        callbacks.onSelectTarget(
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
                    onToggleInspector = {
                        if (!isLocked) stores.workspaceInspectorHandle.inspectorStore.toggleInspector()
                    },
                    onTerminalFocusChanged = callbacks.onPrimaryTerminalFocusChanged,
                    shouldKeepConnectionOnDisappear = {
                        stores.tabStore.currentState.isConnected(tabId) &&
                            !isLocked &&
                            isShowingNativeFastPath
                    },
                    onHaptic = callbacks.onHaptic,
                    modifier = Modifier.fillMaxSize(),
                )
            }
        }

        is FastPathTargetSelection.CodingSession,
        is FastPathTargetSelection.PlannerChat,
        is FastPathTargetSelection.Conversation,
        -> {
            val tabId = selectedTarget.id
            key(tabId) {
                NativeChatScreen(
                    activity = activity,
                    chatStore = stores.tabStore.chatStore(tabId),
                    target = selectedTarget,
                    profile = profile,
                    isLocked = isLocked,
                    showBackButton = false,
                    embeddedInWideShell = true,
                    isManagedByTabPool = true,
                    isTabBarVisible = isTabBarVisible,
                    shouldKeepStreamOnDisappear = {
                        stores.tabStore.currentState.isConnected(tabId) &&
                            !isLocked &&
                            isShowingNativeFastPath
                    },
                    onDraftDidBecomeNonEmpty = {
                        stores.tabStore.pinPreviewTab(tabId)
                    },
                    onOpenChangedFileInInspector = { entry ->
                        stores.workspaceInspectorHandle.inspectorStore.openDiffFile(entry.relPath)
                    },
                    onOpenArtifacts = {
                        stores.workspaceInspectorHandle.inspectorStore.openInspector(
                            tab = WorkspaceInspectorTab.ARTIFACTS,
                        )
                    },
                    scrollMemory = stores.chatScrollMemory,
                    copyTranscriptToken = chatCopyTranscriptToken,
                    exportTranscriptToken = chatExportTranscriptToken,
                    audioFocusManager = stores.audioFocusManager,
                    onBack = { callbacks.onSelectTarget(null) },
                    onOpenFullWebView = { hash -> callbacks.onOpenWebRoute(hash, WebViewHandoffReason.FULL_WEB_VIEW) },
                    onOpenDiffViewer = { req ->
                        val initPath = req.initialPath?.trim()
                        if (req.initialTab == com.shifamily.pocketagent.core.DiffViewerTab.ARTIFACTS) {
                            stores.workspaceInspectorHandle.inspectorStore.openInspector(
                                tab = WorkspaceInspectorTab.ARTIFACTS,
                            )
                        } else if (!initPath.isNullOrEmpty()) {
                            stores.workspaceInspectorHandle.inspectorStore.openDiffFile(initPath)
                        } else {
                            stores.workspaceInspectorHandle.inspectorStore.openInspector(
                                tab = WorkspaceInspectorTab.DIFF,
                            )
                        }
                    },
                    onOpenFileBrowser = { req ->
                        val initPath = req.initialPath?.trim()
                        if (!initPath.isNullOrEmpty()) {
                            stores.workspaceInspectorHandle.inspectorStore.openCodeFile(initPath)
                        } else {
                            stores.workspaceInspectorHandle.inspectorStore.openInspector(
                                tab = WorkspaceInspectorTab.CODE,
                            )
                        }
                    },
                    onOpenBrowser = callbacks.onOpenBrowser,
                    onOpenVoiceMode = callbacks.onOpenVoiceMode,
                    onRequestLiveTextOcr = callbacks.onRequestLiveTextOcrForComposer,
                    onShareRouteQr = {
                        callbacks.onShareRouteQrResult(
                            RouteHandoffQRBuilder.build(profile, selectedTarget.fullWebHashRoute),
                        )
                    },
                    isInspectorOpen = isInspectorOpen,
                    onToggleInspector = {
                        if (!isLocked) stores.workspaceInspectorHandle.inspectorStore.toggleInspector()
                    },
                    onTurnCompleted = {
                        stores.workspaceInspectorHandle.inspectorStore.notifyAdjacentTurnCompleted()
                    },
                    onSessionResumedWithPrompt = onSessionResumedInTab,
                    cookieHeaderProvider = stores.cookieHeaderProvider,
                    quickLookTempStaging = stores.quickLookTempStaging,
                    usageProviders = usageProviders,
                    isPhone = false,
                    onHaptic = callbacks.onHaptic,
                    modifier = Modifier.fillMaxSize(),
                )
            }
        }
    }
}

@Composable
private fun TabletWideEmptyHomeView(
    profileName: String,
    onNewCodingSession: () -> Unit,
    onNewPocketAgentChat: () -> Unit,
    onOpenActivity: () -> Unit,
    onOpenGlobalSearch: () -> Unit,
) {
    val colors = LocalPocketColors.current
    Box(
        contentAlignment = Alignment.Center,
        modifier = Modifier
            .fillMaxSize()
            .padding(24.dp)
            .testTag("tabletWide.emptyHome"),
    ) {
        Surface(
            shape = RoundedCornerShape(16.dp),
            color = colors.Elevated,
            border = BorderStroke(1.dp, colors.Border),
            modifier = Modifier.widthIn(max = 440.dp),
        ) {
            Column(
                modifier = Modifier.padding(24.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    text = profileName,
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.Text,
                )
                Text(
                    text = "Pick a session, Pocket Agent chat, terminal, or vault from the sidebar — or start a new one.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.TextDim,
                    textAlign = TextAlign.Center,
                )
                Spacer(Modifier.height(4.dp))
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Button(
                        onClick = onNewCodingSession,
                        shape = RoundedCornerShape(12.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = colors.Accent,
                            contentColor = colors.OnAccent,
                        ),
                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp),
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                            .pocketHoverAndFocusRing(
                                shape = RoundedCornerShape(12.dp),
                                isDarkSurface = colors.isDark,
                            )
                            .testTag("tabletWide.emptyHome.newSessionButton"),
                    ) {
                        Icon(Icons.Rounded.Terminal, contentDescription = null, tint = colors.OnAccent, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text(
                            text = "New Session",
                            color = colors.OnAccent,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    OutlinedButton(
                        onClick = onNewPocketAgentChat,
                        shape = RoundedCornerShape(12.dp),
                        border = BorderStroke(1.dp, colors.Accent.copy(alpha = 0.5f)),
                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp),
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                            .pocketHoverAndFocusRing(
                                shape = RoundedCornerShape(12.dp),
                                isDarkSurface = colors.isDark,
                            )
                            .testTag("tabletWide.emptyHome.newChatButton"),
                    ) {
                        Icon(Icons.Rounded.AutoAwesome, contentDescription = null, tint = colors.Accent, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text(
                            text = "New Chat",
                            color = colors.Accent,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    OutlinedButton(
                        onClick = onOpenActivity,
                        shape = RoundedCornerShape(12.dp),
                        border = BorderStroke(1.dp, colors.BorderStrong),
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                            .pocketHoverAndFocusRing(
                                shape = RoundedCornerShape(12.dp),
                                isDarkSurface = colors.isDark,
                            ),
                    ) {
                        Icon(Icons.Rounded.MonitorHeart, contentDescription = null, tint = colors.Text, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text(
                            text = "Activity",
                            color = colors.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    OutlinedButton(
                        onClick = onOpenGlobalSearch,
                        shape = RoundedCornerShape(12.dp),
                        border = BorderStroke(1.dp, colors.BorderStrong),
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                            .pocketHoverAndFocusRing(
                                shape = RoundedCornerShape(12.dp),
                                isDarkSurface = colors.isDark,
                            ),
                    ) {
                        Icon(Icons.Rounded.Search, contentDescription = null, tint = colors.Text, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text(
                            text = "Search",
                            color = colors.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    }
}
