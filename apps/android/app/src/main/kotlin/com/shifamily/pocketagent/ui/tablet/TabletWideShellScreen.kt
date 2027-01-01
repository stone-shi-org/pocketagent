package com.shifamily.pocketagent.ui.tablet

import androidx.activity.compose.BackHandler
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
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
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
import com.shifamily.pocketagent.core.HostColorTag
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.NativeAnnotationsStore
import com.shifamily.pocketagent.core.NativeBrowserOpenRequest
import com.shifamily.pocketagent.core.NativeBrowserState
import com.shifamily.pocketagent.core.NativeChatSharedBrowserScope
import com.shifamily.pocketagent.core.NativeChatStore
import com.shifamily.pocketagent.core.NativeDocWorkspacesStore
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeHomeStore
import com.shifamily.pocketagent.core.NativeMissionControlStore
import com.shifamily.pocketagent.core.NativeNoteEditorStore
import com.shifamily.pocketagent.core.NativeNotesBrowserStore
import com.shifamily.pocketagent.core.NativeNotesTreePreferences
import com.shifamily.pocketagent.core.NativeOpsConsoleTab
import com.shifamily.pocketagent.core.NativeSessionLaunchKind
import com.shifamily.pocketagent.core.NativeSessionLauncherService
import com.shifamily.pocketagent.core.NativeTerminalStore
import com.shifamily.pocketagent.core.NativeToastPayload
import com.shifamily.pocketagent.core.NativeUsageStore
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.PdfAnnotatorOpenRequest
import com.shifamily.pocketagent.core.QuickLookTempStaging
import com.shifamily.pocketagent.core.RouteHandoffQRBuilder
import com.shifamily.pocketagent.core.RouteHandoffQRResult
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.SessionTabStore
import com.shifamily.pocketagent.core.TabletChatScrollMemory
import com.shifamily.pocketagent.core.TabletSidebarVisibilityState
import com.shifamily.pocketagent.core.TabletToolbarModel
import com.shifamily.pocketagent.core.TabletToolbarSurfaceKind
import com.shifamily.pocketagent.core.TabletWideLayoutPolicy
import com.shifamily.pocketagent.core.TerminalMacroStore
import com.shifamily.pocketagent.core.WebViewHandoffReason
import com.shifamily.pocketagent.core.WindowTitlePayload
import com.shifamily.pocketagent.core.WorkspaceInspectorWindowHandle
import com.shifamily.pocketagent.display.KeepAwakeManager
import com.shifamily.pocketagent.meeting.MeetingRecorderUiState
import com.shifamily.pocketagent.offline.OfflineNotesUiState
import com.shifamily.pocketagent.ui.docs.NativeDocWorkspacesScreen
import com.shifamily.pocketagent.ui.fastpath.NativeChatScreen
import com.shifamily.pocketagent.ui.fastpath.NativeMissionControlScreen
import com.shifamily.pocketagent.ui.fastpath.buildWorkspaceSplitContext
import com.shifamily.pocketagent.ui.notes.NativeNotesBrowserScreen
import com.shifamily.pocketagent.ui.terminal.NativeTerminalScreen
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.ui.workspace.NativeWorkspaceSplitScreen
import kotlinx.coroutines.launch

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
    modifier: Modifier = Modifier,
) {
    val colors = LocalPocketColors.current
    val scope = rememberCoroutineScope()
    val density = LocalDensity.current

    val homeState by stores.homeStore.state.collectAsState()
    val chatState by stores.chatStore.state.collectAsState()
    val terminalState by stores.terminalStore.state.collectAsState()
    val notesState by stores.notesStore.state.collectAsState()
    val docsState by stores.docWorkspacesStore.state.collectAsState()
    val usageState by stores.usageStore.state.collectAsState()
    val inspectorState by stores.workspaceInspectorHandle.inspectorStore.state.collectAsState()

    var sidebarVisibility by remember { mutableStateOf(TabletSidebarVisibilityState()) }
    var collapsedProjectIds by remember { mutableStateOf(emptySet<String>()) }
    var showAllChatsProjectIds by remember { mutableStateOf(emptySet<String>()) }
    var showsAllProjects by remember { mutableStateOf(false) }
    var isScheduledChatsExpanded by remember { mutableStateOf(false) }
    var isDocWorkspacesExpanded by remember { mutableStateOf(true) }

    var sessionPendingStop by remember { mutableStateOf<FleetSessionItem?>(null) }
    var confirmingStopActiveSession by remember { mutableStateOf(false) }
    var showingDiscardNoteDraftDialog by remember { mutableStateOf(false) }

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
    val selectedTarget = fastPathState.selectedTarget
    val isShowingMissionControl = fastPathState.isShowingMissionControl
    val useNativeTerminal = fastPathState.shouldUseNativeTerminal
    val webHandoffReason = (fastPathState.activeSurface as? FastPathSurface.WebView)?.reason

    // Clear transient UI state & scroll memory on App Lock, server switch, or URL edit.
    LaunchedEffect(isLocked) {
        if (isLocked) {
            sessionPendingStop = null
            confirmingStopActiveSession = false
            showingDiscardNoteDraftDialog = false
            isTerminalTrackpadActive = false
            isTerminalSelectionModeActive = false
            stores.chatScrollMemory.clearAll()
            stores.usageStore.clearAll()
        }
    }
    LaunchedEffect(profile.id, profile.urlString) {
        sessionPendingStop = null
        confirmingStopActiveSession = false
        showingDiscardNoteDraftDialog = false
        collapsedProjectIds = emptySet()
        showAllChatsProjectIds = emptySet()
        showsAllProjects = false
        isScheduledChatsExpanded = false
        isDocWorkspacesExpanded = true
        stores.chatScrollMemory.clearAll()
    }

    // Auto-refresh fleet + usage on unlocked profile load.
    LaunchedEffect(profile.id, isLocked) {
        if (!isLocked) {
            stores.homeStore.refresh(profile = profile)
            stores.usageStore.refresh(
                profile = profile,
                knownHosts = stores.homeStore.currentState.hosts,
                silent = true,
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
    val isInspectorSupportedForTarget = inspectorSupported &&
        !isShowingFullWeb &&
        selectedTarget != null &&
        buildWorkspaceSplitContext(selectedTarget) != null

    val toolbarContextState = TabletWideToolbarContextState(
        isSidebarOpen = sidebarVisibility.isOpen,
        isInspectorOpen = inspectorState.isInspectorOpen,
        isInspectorSupported = isInspectorSupportedForTarget,
        showsInspectorToggleButton = true,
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
        onOpenDiff = { toolbarCapabilities.diffRequest?.let(callbacks.onOpenDiffViewer) },
        onBrowseFiles = { toolbarCapabilities.fileBrowserRequest?.let(callbacks.onOpenFileBrowser) },
        onViewArtifacts = { toolbarCapabilities.artifactsRequest?.let(callbacks.onOpenDiffViewer) },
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
            if (parent != null) {
                callbacks.onSelectTarget(parent.nativeChatTarget)
            } else {
                callbacks.onSelectTarget(
                    FastPathTargetSelection.PlannerChat(
                        chatId = parentId,
                        hostId = hostId,
                        title = "Pocket Agent",
                        workspaceName = null,
                    ),
                )
            }
        },
        onSelectAgentMode = { modeId ->
            scope.launch { stores.chatStore.setAgentMode(modeId) }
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
            if (!isLocked && isInspectorSupportedForTarget) {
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

    BoxWithConstraints(
        modifier = modifier
            .fillMaxSize()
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

        LaunchedEffect(canDockSidebar) {
            sidebarVisibility = sidebarVisibility.applyDockCapability(canDockSidebar)
        }
        LaunchedEffect(dockedInsetDp) {
            callbacks.onDockedLeadingInsetChanged(dockedInsetDp)
        }

        val animatedDockedInset by animateDpAsState(
            targetValue = dockedInsetDp.dp,
            animationSpec = tween(durationMillis = if (reducedMotion) 0 else 220),
            label = "tabletWideDockedInset",
        )

        // System back closes overlaid portrait sidebar before navigating away.
        BackHandler(enabled = !canDockSidebar && isSidebarOpen && !isLocked) {
            sidebarVisibility = sidebarVisibility.close()
        }

        val sidebarCallbacks = TabletWideSidebarCallbacks(
            onToggleSidebar = { sidebarVisibility = sidebarVisibility.toggle() },
            onSelectTarget = { target ->
                callbacks.onSelectTarget(target)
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
            onRequestDiscardNoteDraft = { showingDiscardNoteDraftDialog = true },
            onResumeUnsavedNoteDraft = { vId, hId, vName, notePath ->
                callbacks.onSelectTarget(
                    FastPathTargetSelection.NotesVault(
                        vaultId = vId,
                        hostId = hId,
                        name = vName,
                        initialNotePath = notePath,
                    ),
                )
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

        // Single stable detail pane — NEVER unmounts across landscape <-> portrait rotations or sidebar toggles.
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(start = animatedDockedInset),
        ) {
            TabletWideToolbar(
                titlePresentation = resolvedToolbarTitle,
                capabilities = toolbarCapabilities,
                attentionItems = toolbarAttentionItems,
                hostColorBadge = resolvedToolbarHostBadge,
                state = toolbarContextState,
                callbacks = toolbarCallbacks,
            )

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
                        useNativeTerminal = useNativeTerminal,
                        layoutProfile = layoutProfile,
                        isDesktopOrFreeform = isDesktopOrFreeform,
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
                        onRefreshAfterSessionStopped = {
                            callbacks.onSelectTarget(null)
                            refreshSidebarAndUsage()
                        },
                        onRequestCollapseOuterSidebarForInspector = {
                            if (canDockSidebar && sidebarVisibility.isOpen) {
                                sidebarVisibility = sidebarVisibility.close()
                            }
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
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Color.Black.copy(alpha = 0.32f))
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        role = Role.Button,
                    ) {
                        sidebarVisibility = sidebarVisibility.close()
                    }
                    .testTag("tabletWide.sidebar.scrim")
                    .semantics { contentDescription = "Dismiss Sidebar" },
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
                    chatStore = stores.chatStore,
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
                    modifier = Modifier.fillMaxSize(),
                )
            }
        }
    }

    // Explicit Stop Session confirmation from sidebar swipe / context menu
    val stopTarget = sessionPendingStop
    if (stopTarget != null && !isLocked) {
        AlertDialog(
            onDismissRequest = { sessionPendingStop = null },
            title = {
                Text(
                    text = "Stop \"${stopTarget.displayTitle}\"?",
                    color = colors.Text,
                    fontWeight = FontWeight.SemiBold,
                )
            },
            text = {
                Text(
                    text = "This terminates the running session on the host.",
                    color = colors.TextDim,
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        sessionPendingStop = null
                        callbacks.onHaptic(NativeHapticStyle.WARNING)
                        scope.launch {
                            stores.homeStore.stopSession(stopTarget, profile)
                            if (selectedTarget is FastPathTargetSelection.CodingSession &&
                                selectedTarget.sessionId == stopTarget.sessionId
                            ) {
                                callbacks.onSelectTarget(null)
                            } else if (selectedTarget is FastPathTargetSelection.TerminalSession &&
                                selectedTarget.sessionId == stopTarget.sessionId
                            ) {
                                callbacks.onSelectTarget(null)
                            }
                        }
                    },
                ) {
                    Text("Stop Session", color = colors.Danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { sessionPendingStop = null }) {
                    Text("Cancel", color = colors.TextDim)
                }
            },
        )
    }

    // Explicit Stop Active Session confirmation from toolbar More menu
    if (confirmingStopActiveSession && !isLocked) {
        val isTerminalTarget = selectedTarget is FastPathTargetSelection.TerminalSession
        AlertDialog(
            onDismissRequest = { confirmingStopActiveSession = false },
            title = {
                Text(
                    text = if (isTerminalTarget) "Stop terminal session?" else "Stop coding session?",
                    color = colors.Text,
                    fontWeight = FontWeight.SemiBold,
                )
            },
            text = {
                Text(
                    text = "This terminates the active process on the host.",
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
                                stores.terminalStore.stopActiveSession()
                            } else {
                                stores.chatStore.stopActiveCodingSession(profile)
                            }
                            if (stopped) {
                                refreshSidebarAndUsage()
                            }
                        }
                    },
                ) {
                    Text(
                        text = if (isTerminalTarget) "Stop Terminal" else "Stop Session",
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
}

@Composable
private fun TabletWideDetailSurface(
    activity: FragmentActivity,
    profile: ServerProfile,
    stores: TabletWideShellStores,
    selectedTarget: FastPathTargetSelection?,
    isShowingMissionControl: Boolean,
    useNativeTerminal: Boolean,
    layoutProfile: DeviceLayoutProfile,
    isDesktopOrFreeform: Boolean,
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
    onRefreshAfterSessionStopped: () -> Unit,
    onRequestCollapseOuterSidebarForInspector: () -> Unit,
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
            onOpenNativeTarget = { target -> callbacks.onSelectTarget(target) },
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
            NativeNotesBrowserScreen(
                notesStore = stores.notesStore,
                captureQueueCoordinator = stores.captureQueueCoordinator,
                profile = profile,
                vaultId = selectedTarget.vaultId,
                vaultName = selectedTarget.name,
                hostId = selectedTarget.hostId,
                initialNotePath = selectedTarget.initialNotePath,
                isOnline = isOnline,
                isLocked = isLocked,
                treePreferences = stores.notesTreePreferences,
                showBackButton = false,
                embeddedInWideShell = true,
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
                annotationsStore = stores.annotationsStore,
                onOpenImportTriage = callbacks.onOpenImportTriage,
                onOpenPdfAnnotator = callbacks.onOpenPdfAnnotator,
                onAskVaultAI = callbacks.onAskVaultAI,
                onResumeDraftTarget = { vId, vName, hId, nPath ->
                    callbacks.onSelectTarget(
                        FastPathTargetSelection.NotesVault(
                            vaultId = vId,
                            hostId = hId,
                            name = vName,
                            initialNotePath = nPath,
                        ),
                    )
                },
                onHaptic = callbacks.onHaptic,
                modifier = Modifier.fillMaxSize(),
            )
        }

        is FastPathTargetSelection.DocWorkspace -> {
            NativeDocWorkspacesScreen(
                store = stores.docWorkspacesStore,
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

        is FastPathTargetSelection.TerminalSession -> {
            val splitContext = remember(selectedTarget) { buildWorkspaceSplitContext(selectedTarget) }
            val terminalContent: @Composable () -> Unit = {
                NativeTerminalScreen(
                    terminalStore = stores.terminalStore,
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
                    onOpenDiffViewer = callbacks.onOpenDiffViewer,
                    onOpenFileBrowser = callbacks.onOpenFileBrowser,
                    onOpenMacroEditor = callbacks.onOpenMacroEditor,
                    onShareRouteQr = { hash ->
                        callbacks.onShareRouteQrResult(RouteHandoffQRBuilder.build(profile, hash))
                    },
                    onSummarizeTerminalLog = callbacks.onSummarizeTerminalLog,
                    onShowToast = callbacks.onShowToast,
                    onSessionStopped = onRefreshAfterSessionStopped,
                    isInspectorOpen = isInspectorOpen,
                    onToggleInspector = {
                        if (!isLocked) stores.workspaceInspectorHandle.inspectorStore.toggleInspector()
                    },
                    onTerminalFocusChanged = callbacks.onPrimaryTerminalFocusChanged,
                    onHaptic = callbacks.onHaptic,
                    modifier = Modifier.fillMaxSize(),
                )
            }
            if (splitContext != null) {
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
                    context = splitContext,
                    layoutProfile = layoutProfile,
                    isDesktopOrFreeform = isDesktopOrFreeform,
                    isLocked = isLocked,
                    onAskAgent = callbacks.onAskAgent,
                    onOpenWorktreeManager = callbacks.onOpenWorktreeManager,
                    onOpenWebRoute = callbacks.onOpenWebRoute,
                    onOpenMacroEditor = callbacks.onOpenMacroEditor,
                    onShowToast = callbacks.onShowToast,
                    onRequestCollapseOuterSidebar = onRequestCollapseOuterSidebarForInspector,
                    onHaptic = callbacks.onHaptic,
                    modifier = Modifier.fillMaxSize(),
                    primaryContent = terminalContent,
                )
            } else {
                terminalContent()
            }
        }

        is FastPathTargetSelection.CodingSession,
        is FastPathTargetSelection.PlannerChat,
        is FastPathTargetSelection.Conversation,
        -> {
            val splitContext = remember(selectedTarget) { buildWorkspaceSplitContext(selectedTarget) }
            val chatContent: @Composable () -> Unit = {
                NativeChatScreen(
                    activity = activity,
                    chatStore = stores.chatStore,
                    target = selectedTarget,
                    profile = profile,
                    isLocked = isLocked,
                    showBackButton = false,
                    embeddedInWideShell = true,
                    scrollMemory = stores.chatScrollMemory,
                    copyTranscriptToken = chatCopyTranscriptToken,
                    exportTranscriptToken = chatExportTranscriptToken,
                    audioFocusManager = stores.audioFocusManager,
                    onBack = { callbacks.onSelectTarget(null) },
                    onOpenFullWebView = { hash -> callbacks.onOpenWebRoute(hash, WebViewHandoffReason.FULL_WEB_VIEW) },
                    onOpenDiffViewer = callbacks.onOpenDiffViewer,
                    onOpenFileBrowser = callbacks.onOpenFileBrowser,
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
                    onSessionResumed = { resumed -> callbacks.onSelectTarget(resumed) },
                    cookieHeaderProvider = stores.cookieHeaderProvider,
                    quickLookTempStaging = stores.quickLookTempStaging,
                    usageProviders = usageProviders,
                    isPhone = false,
                    onHaptic = callbacks.onHaptic,
                    modifier = Modifier.fillMaxSize(),
                )
            }
            if (splitContext != null) {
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
                    context = splitContext,
                    layoutProfile = layoutProfile,
                    isDesktopOrFreeform = isDesktopOrFreeform,
                    isLocked = isLocked,
                    onAskAgent = callbacks.onAskAgent,
                    onOpenWorktreeManager = callbacks.onOpenWorktreeManager,
                    onOpenWebRoute = callbacks.onOpenWebRoute,
                    onOpenMacroEditor = callbacks.onOpenMacroEditor,
                    onShowToast = callbacks.onShowToast,
                    onRequestCollapseOuterSidebar = onRequestCollapseOuterSidebarForInspector,
                    onHaptic = callbacks.onHaptic,
                    modifier = Modifier.fillMaxSize(),
                    primaryContent = chatContent,
                )
            } else {
                chatContent()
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
                            .testTag("tabletWide.emptyHome.newSessionButton"),
                    ) {
                        Icon(Icons.Rounded.Terminal, contentDescription = null, tint = colors.OnAccent, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("New Session", color = colors.OnAccent, fontWeight = FontWeight.SemiBold, maxLines = 1)
                    }
                    OutlinedButton(
                        onClick = onNewPocketAgentChat,
                        shape = RoundedCornerShape(12.dp),
                        border = BorderStroke(1.dp, colors.Accent.copy(alpha = 0.5f)),
                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp),
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp)
                            .testTag("tabletWide.emptyHome.newChatButton"),
                    ) {
                        Icon(Icons.Rounded.AutoAwesome, contentDescription = null, tint = colors.Accent, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("New Chat", color = colors.Accent, maxLines = 1)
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
                            .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp),
                    ) {
                        Icon(Icons.Rounded.MonitorHeart, contentDescription = null, tint = colors.Text, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("Activity", color = colors.Text, maxLines = 1)
                    }
                    OutlinedButton(
                        onClick = onOpenGlobalSearch,
                        shape = RoundedCornerShape(12.dp),
                        border = BorderStroke(1.dp, colors.BorderStrong),
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = TabletWideLayoutPolicy.MIN_TAP_TARGET_DP.dp),
                    ) {
                        Icon(Icons.Rounded.Search, contentDescription = null, tint = colors.Text, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("Search", color = colors.Text, maxLines = 1)
                    }
                }
            }
        }
    }
}
