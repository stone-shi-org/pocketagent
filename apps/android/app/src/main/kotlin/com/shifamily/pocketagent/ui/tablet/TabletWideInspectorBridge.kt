package com.shifamily.pocketagent.ui.tablet

import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import com.shifamily.pocketagent.core.DiffViewerSessionTransport
import com.shifamily.pocketagent.core.DiffViewerStore
import com.shifamily.pocketagent.core.DiffViewerTargetKind
import com.shifamily.pocketagent.core.FastPathTargetSelection
import com.shifamily.pocketagent.core.FileBrowserOpenRequest
import com.shifamily.pocketagent.core.NativeBrowserState
import com.shifamily.pocketagent.core.NativeChatGeminiLiveStatus
import com.shifamily.pocketagent.core.NativeChatSharedBrowserScope
import com.shifamily.pocketagent.core.NativeChatUiState
import com.shifamily.pocketagent.core.NativeChromeValidator
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeHomeUiState
import com.shifamily.pocketagent.core.NativeTerminalUiState
import com.shifamily.pocketagent.core.NativeToastKind
import com.shifamily.pocketagent.core.NativeToastPayload
import com.shifamily.pocketagent.core.NativeUsageProviderSnapshot
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.SessionTabStore
import com.shifamily.pocketagent.core.WorkspaceInspectorDeferredAction
import com.shifamily.pocketagent.core.WorkspaceInspectorInfoBuilder
import com.shifamily.pocketagent.core.WorkspaceInspectorInfoSnapshot
import com.shifamily.pocketagent.core.WorkspaceInspectorRouteParser
import com.shifamily.pocketagent.core.WorkspaceInspectorStore
import com.shifamily.pocketagent.core.WorkspaceInspectorTab
import com.shifamily.pocketagent.ui.workspace.WorkspaceSplitContext
import kotlinx.coroutines.launch

/**
 * Pure context and snapshot builders + isolated Info-tab Compose host for the wide tablet
 * 5-tab Inspector (`PA-453`). Extracted into its own file so `TabletWideShellScreen` stays
 * compact for ART release DEX verification and streaming updates never recompose the outer shell.
 */
internal fun buildWideWorkspaceSplitContext(
    profile: ServerProfile,
    isShowingNativeFastPath: Boolean,
    activeNativeTarget: FastPathTargetSelection?,
    currentWebUrl: String?,
    resolvedToolbarTitle: String,
    homeState: NativeHomeUiState,
    terminalCwd: String?,
): WorkspaceSplitContext {
    if (!isShowingNativeFastPath) {
        val parsed = WorkspaceInspectorRouteParser.parseUrl(currentWebUrl, allowedOrigin = profile.origin)
        val matchedSession = parsed.sessionId?.let { sid ->
            (homeState.sessions + homeState.shells).firstOrNull {
                it.sessionId == sid && (profile.kind != ServerKind.HUB || it.hostId == parsed.hostId)
            }
        }
        val cwd = matchedSession?.cwd?.takeIf { it.isNotBlank() }
        val parsedSessionId = parsed.sessionId
        val fileReq = if (parsedSessionId != null &&
            parsed.kind == DiffViewerTargetKind.SESSION &&
            NativeChromeValidator.isValidOpaqueId(parsedSessionId)
        ) {
            FileBrowserOpenRequest.forSession(
                sessionId = parsedSessionId,
                hostId = parsed.hostId,
                title = matchedSession?.displayTitle ?: "Workspace Files",
                cwd = cwd,
                transport = if (matchedSession?.isTerminal == true) {
                    DiffViewerSessionTransport.TERMINAL
                } else {
                    DiffViewerSessionTransport.STRUCTURED
                },
            )
        } else {
            null
        }
        return WorkspaceSplitContext(
            primaryKind = WorkspaceSplitContext.PrimaryKind.WEB,
            sessionId = parsed.sessionId,
            hostId = parsed.hostId ?: homeState.selectedHostId,
            title = resolvedToolbarTitle,
            cwd = cwd,
            diffRequest = parsed.diffRequest,
            fileBrowserRequest = fileReq,
            supportsArtifacts = parsed.diffRequest != null,
        )
    }

    return when (activeNativeTarget) {
        is FastPathTargetSelection.CodingSession -> WorkspaceSplitContext(
            primaryKind = WorkspaceSplitContext.PrimaryKind.CHAT,
            sessionId = activeNativeTarget.sessionId,
            hostId = activeNativeTarget.hostId,
            title = activeNativeTarget.title,
            cwd = activeNativeTarget.cwd,
            diffRequest = activeNativeTarget.diffViewerRequest,
            fileBrowserRequest = if (NativeChromeValidator.isValidOpaqueId(activeNativeTarget.sessionId)) {
                FileBrowserOpenRequest.forSession(
                    sessionId = activeNativeTarget.sessionId,
                    hostId = activeNativeTarget.hostId,
                    title = activeNativeTarget.title,
                    cwd = activeNativeTarget.cwd,
                    transport = DiffViewerSessionTransport.STRUCTURED,
                )
            } else {
                null
            },
            supportsArtifacts = true,
        )

        is FastPathTargetSelection.PlannerChat -> WorkspaceSplitContext(
            primaryKind = WorkspaceSplitContext.PrimaryKind.CHAT,
            sessionId = activeNativeTarget.chatId,
            hostId = activeNativeTarget.hostId,
            title = activeNativeTarget.displayTitle,
            cwd = null,
            diffRequest = activeNativeTarget.diffViewerRequest,
            fileBrowserRequest = null,
            supportsArtifacts = true,
        )

        is FastPathTargetSelection.Conversation -> WorkspaceSplitContext(
            primaryKind = WorkspaceSplitContext.PrimaryKind.CHAT,
            sessionId = null,
            hostId = activeNativeTarget.hostId,
            title = activeNativeTarget.displayTitle,
            cwd = activeNativeTarget.cwd,
            diffRequest = null,
            fileBrowserRequest = activeNativeTarget.cwd?.takeIf { it.isNotBlank() }?.let { cwd ->
                FileBrowserOpenRequest.forWorkspace(
                    cwd = cwd,
                    hostId = activeNativeTarget.hostId,
                    name = activeNativeTarget.displayTitle,
                )
            },
            supportsArtifacts = false,
        )

        is FastPathTargetSelection.TerminalSession -> {
            val resolvedCwd = terminalCwd?.takeIf { it.isNotBlank() } ?: activeNativeTarget.cwd
            WorkspaceSplitContext(
                primaryKind = WorkspaceSplitContext.PrimaryKind.TERMINAL,
                sessionId = activeNativeTarget.sessionId,
                hostId = activeNativeTarget.hostId,
                title = activeNativeTarget.title,
                cwd = resolvedCwd,
                diffRequest = activeNativeTarget.diffViewerRequest,
                fileBrowserRequest = if (NativeChromeValidator.isValidOpaqueId(activeNativeTarget.sessionId)) {
                    FileBrowserOpenRequest.forSession(
                        sessionId = activeNativeTarget.sessionId,
                        hostId = activeNativeTarget.hostId,
                        title = activeNativeTarget.title,
                        cwd = resolvedCwd,
                        transport = DiffViewerSessionTransport.TERMINAL,
                    )
                } else {
                    null
                },
                supportsArtifacts = true,
            )
        }

        is FastPathTargetSelection.NotesVault,
        is FastPathTargetSelection.DocWorkspace,
        -> WorkspaceSplitContext(
            primaryKind = WorkspaceSplitContext.PrimaryKind.CHAT,
            sessionId = null,
            hostId = activeNativeTarget.hostId,
            title = activeNativeTarget.displayTitle,
            cwd = null,
            diffRequest = null,
            fileBrowserRequest = null,
            supportsArtifacts = false,
        )

        null -> WorkspaceSplitContext(
            primaryKind = WorkspaceSplitContext.PrimaryKind.CHAT,
            sessionId = null,
            hostId = homeState.selectedHostId,
            title = profile.name,
            cwd = null,
            diffRequest = null,
            fileBrowserRequest = null,
            supportsArtifacts = false,
        )
    }
}

internal fun resolveWideSharedBrowserScope(
    targetHostId: String?,
    pendingHelpBrowserId: String?,
    homeState: NativeHomeUiState,
): NativeChatSharedBrowserScope? {
    val matching = when {
        !pendingHelpBrowserId.isNullOrBlank() ->
            homeState.browsers.firstOrNull { it.id == pendingHelpBrowserId }
        targetHostId != null || homeState.browsers.isNotEmpty() ->
            homeState.browsers.firstOrNull {
                it.hostId == targetHostId && (it.state == NativeBrowserState.RUNNING || it.safePendingHelp > 0)
            }
        else -> null
    } ?: return null
    return NativeChatSharedBrowserScope(
        id = matching.id,
        label = matching.label,
        state = matching.state.wireValue,
        pendingHelp = matching.safePendingHelp,
    )
}

internal fun buildWideInspectorInfoSnapshot(
    profile: ServerProfile,
    isLocked: Boolean,
    isShowingNativeFastPath: Boolean,
    activeNativeTarget: FastPathTargetSelection?,
    currentWebUrl: String?,
    splitContext: WorkspaceSplitContext,
    homeState: NativeHomeUiState,
    chatState: NativeChatUiState,
    terminalState: NativeTerminalUiState,
    diffState: com.shifamily.pocketagent.core.DiffViewerUiState,
    usageProviders: List<NativeUsageProviderSnapshot>,
): WorkspaceInspectorInfoSnapshot {
    if (isLocked) return WorkspaceInspectorInfoSnapshot.EMPTY

    val hostId = splitContext.hostId
    val hostLabel = if (profile.kind == ServerKind.HUB) {
        if (!hostId.isNullOrBlank()) {
            homeState.hosts.firstOrNull { it.id == hostId }?.label ?: hostId
        } else {
            homeState.selectedHostLabel ?: profile.name
        }
    } else {
        profile.name
    }
    val sharedBrowser = resolveWideSharedBrowserScope(
        targetHostId = hostId,
        pendingHelpBrowserId = chatState.pendingBrowserHelps.firstOrNull()?.browserId,
        homeState = homeState,
    )

    if (isShowingNativeFastPath && activeNativeTarget != null) {
        return when (activeNativeTarget) {
            is FastPathTargetSelection.CodingSession -> {
                val sid = activeNativeTarget.sessionId
                val hid = activeNativeTarget.hostId
                val fallbackItem = homeState.sessions.firstOrNull { it.sessionId == sid && it.hostId == hid }
                val meta = chatState.sessionMetadata?.takeIf { it.id == sid }
                val isLiveChat = chatState.target?.id == activeNativeTarget.id
                val currentModeLabel = if (isLiveChat) {
                    chatState.currentModeInfo?.name ?: chatState.effectiveModeId
                } else {
                    meta?.agentMode
                }
                WorkspaceInspectorInfoBuilder.buildCodingSessionSnapshot(
                    profile = profile,
                    hostLabel = hostLabel,
                    selectedHostId = hid,
                    session = meta,
                    fallbackSessionItem = fallbackItem,
                    projects = homeState.projects,
                    availableModels = if (isLiveChat) chatState.availableModels else emptyList(),
                    activeModelId = if (isLiveChat) chatState.activeModelId else (meta?.model ?: fallbackItem?.model),
                    currentModeId = if (isLiveChat) chatState.effectiveModeId else meta?.agentMode,
                    currentModeLabel = currentModeLabel,
                    contextUsage = if (isLiveChat) chatState.contextUsage else null,
                    usageProviders = usageProviders,
                    rateLimit = if (isLiveChat) chatState.effectiveRateLimit else meta?.rateLimit,
                    observedSpend = if (isLiveChat) chatState.observedSessionSpend else null,
                    backgroundTasks = if (isLiveChat) chatState.backgroundTasks else emptyList(),
                    diffFiles = diffState.document.files,
                    touchedFiles = if (isLiveChat) chatState.touchedFiles else emptyList(),
                    artifactsCount = maxOf(chatState.artifactsTotalCount, diffState.artifacts.size),
                    primaryArtifactsCount = maxOf(chatState.primaryArtifactsCount, diffState.artifacts.count { !it.scratch }),
                    artifactsSupported = chatState.artifactsSupported || diffState.artifactsSupported,
                    sharedBrowser = if (isLiveChat) sharedBrowser else null,
                    sessionStatusLabel = if (isLiveChat) chatState.sessionStatusBadge.label else null,
                )
            }

            is FastPathTargetSelection.PlannerChat -> {
                val cid = activeNativeTarget.chatId
                val hid = activeNativeTarget.hostId
                val fallbackItem = homeState.plannerChats.firstOrNull { it.chatId == cid && it.hostId == hid }
                val meta = chatState.plannerMetadata?.takeIf { it.id == cid }
                val isLiveChat = chatState.target?.id == activeNativeTarget.id
                WorkspaceInspectorInfoBuilder.buildPlannerChatSnapshot(
                    profile = profile,
                    hostLabel = hostLabel,
                    selectedHostId = hid,
                    planner = meta,
                    fallbackPlannerItem = fallbackItem,
                    availableModels = if (isLiveChat) chatState.availableModels else emptyList(),
                    activeModelId = if (isLiveChat) chatState.activeModelId else (meta?.lastModelId ?: fallbackItem?.lastModelId),
                    attachedDocWorkspace = if (isLiveChat) chatState.attachedDocWorkspace else null,
                    attachedDocWorkspaceFileCount = if (isLiveChat) chatState.attachedDocWorkspaceFileCount else 0,
                    docWorkspaces = if (isLiveChat) chatState.docWorkspaces else emptyList(),
                    artifactsCount = maxOf(chatState.artifactsTotalCount, diffState.artifacts.size),
                    geminiLiveStatus = if (isLiveChat) chatState.geminiLiveStatus else NativeChatGeminiLiveStatus.DEFAULT,
                    contextUsage = if (isLiveChat) chatState.contextUsage else null,
                    usageProviders = usageProviders,
                    observedSpend = if (isLiveChat) chatState.observedSessionSpend else null,
                    backgroundTasks = if (isLiveChat) chatState.backgroundTasks else emptyList(),
                    sharedBrowser = if (isLiveChat) sharedBrowser else null,
                    sessionStatusLabel = if (isLiveChat) chatState.sessionStatusBadge.label else null,
                )
            }

            is FastPathTargetSelection.TerminalSession -> {
                val sid = activeNativeTarget.sessionId
                val hid = activeNativeTarget.hostId
                val fallbackItem = (homeState.shells + homeState.sessions).firstOrNull {
                    it.sessionId == sid && it.hostId == hid
                }
                WorkspaceInspectorInfoBuilder.buildCodingSessionSnapshot(
                    profile = profile,
                    hostLabel = hostLabel,
                    selectedHostId = hid,
                    session = null,
                    fallbackSessionItem = fallbackItem,
                    projects = homeState.projects,
                    availableModels = emptyList(),
                    activeModelId = fallbackItem?.model,
                    currentModeId = null,
                    currentModeLabel = null,
                    contextUsage = null,
                    usageProviders = usageProviders,
                    rateLimit = null,
                    observedSpend = null,
                    backgroundTasks = emptyList(),
                    diffFiles = diffState.document.files,
                    touchedFiles = emptyList(),
                    artifactsCount = diffState.artifacts.size,
                    primaryArtifactsCount = diffState.artifacts.count { !it.scratch },
                    artifactsSupported = diffState.artifactsSupported,
                    sharedBrowser = null,
                    sessionStatusLabel = if (terminalState.isSessionAlive) "Running" else "Exited",
                )
            }

            is FastPathTargetSelection.Conversation -> {
                val isLiveChat = chatState.target?.id == activeNativeTarget.id
                WorkspaceInspectorInfoBuilder.buildCodingSessionSnapshot(
                    profile = profile,
                    hostLabel = hostLabel,
                    selectedHostId = activeNativeTarget.hostId,
                    session = if (isLiveChat) chatState.sessionMetadata else null,
                    fallbackSessionItem = null,
                    projects = homeState.projects,
                    availableModels = if (isLiveChat) chatState.availableModels else emptyList(),
                    activeModelId = if (isLiveChat) chatState.activeModelId else null,
                    currentModeId = if (isLiveChat) chatState.effectiveModeId else null,
                    currentModeLabel = if (isLiveChat) (chatState.currentModeInfo?.name ?: chatState.effectiveModeId) else null,
                    contextUsage = if (isLiveChat) chatState.contextUsage else null,
                    usageProviders = usageProviders,
                    rateLimit = if (isLiveChat) chatState.effectiveRateLimit else null,
                    observedSpend = if (isLiveChat) chatState.observedSessionSpend else null,
                    backgroundTasks = emptyList(),
                    diffFiles = diffState.document.files,
                    touchedFiles = if (isLiveChat) chatState.touchedFiles else emptyList(),
                    artifactsCount = diffState.artifacts.size,
                    primaryArtifactsCount = diffState.artifacts.count { !it.scratch },
                    artifactsSupported = diffState.artifactsSupported,
                    sharedBrowser = null,
                    sessionStatusLabel = "Saved",
                )
            }

            is FastPathTargetSelection.NotesVault,
            is FastPathTargetSelection.DocWorkspace,
            -> WorkspaceInspectorInfoSnapshot.EMPTY
        }
    }

    // Full Web route fallback: build snapshot from parsed web URL if it points to a session/planner chat.
    val parsed = WorkspaceInspectorRouteParser.parseUrl(currentWebUrl, allowedOrigin = profile.origin)
    val sid = parsed.sessionId ?: return WorkspaceInspectorInfoSnapshot.EMPTY
    val kind = parsed.kind ?: return WorkspaceInspectorInfoSnapshot.EMPTY
    return when (kind) {
        DiffViewerTargetKind.SESSION -> {
            val fallbackItem = (homeState.sessions + homeState.shells).firstOrNull {
                it.sessionId == sid && (profile.kind != ServerKind.HUB || it.hostId == parsed.hostId)
            }
            WorkspaceInspectorInfoBuilder.buildCodingSessionSnapshot(
                profile = profile,
                hostLabel = hostLabel,
                selectedHostId = parsed.hostId,
                session = null,
                fallbackSessionItem = fallbackItem,
                projects = homeState.projects,
                availableModels = emptyList(),
                activeModelId = fallbackItem?.model,
                currentModeId = null,
                currentModeLabel = null,
                contextUsage = null,
                usageProviders = usageProviders,
                rateLimit = null,
                observedSpend = null,
                backgroundTasks = emptyList(),
                diffFiles = diffState.document.files,
                touchedFiles = emptyList(),
                artifactsCount = diffState.artifacts.size,
                primaryArtifactsCount = diffState.artifacts.count { !it.scratch },
                artifactsSupported = diffState.artifactsSupported,
                sharedBrowser = null,
                sessionStatusLabel = fallbackItem?.let {
                    if (it.isLive) {
                        if (it.isBusy) "Running" else "Idle"
                    } else {
                        "Exited"
                    }
                },
            )
        }

        DiffViewerTargetKind.PLANNER_CHAT -> {
            val fallbackItem = homeState.plannerChats.firstOrNull {
                it.chatId == sid && (profile.kind != ServerKind.HUB || it.hostId == parsed.hostId)
            }
            WorkspaceInspectorInfoBuilder.buildPlannerChatSnapshot(
                profile = profile,
                hostLabel = hostLabel,
                selectedHostId = parsed.hostId,
                planner = null,
                fallbackPlannerItem = fallbackItem,
                availableModels = emptyList(),
                activeModelId = fallbackItem?.lastModelId,
                attachedDocWorkspace = null,
                attachedDocWorkspaceFileCount = 0,
                docWorkspaces = emptyList(),
                artifactsCount = diffState.artifacts.size,
                geminiLiveStatus = NativeChatGeminiLiveStatus.DEFAULT,
                contextUsage = null,
                usageProviders = usageProviders,
                observedSpend = null,
                backgroundTasks = emptyList(),
                sharedBrowser = null,
                sessionStatusLabel = if (fallbackItem?.isBusy == true) "Running" else null,
            )
        }
    }
}

/**
 * Isolated Compose host for the Inspector Info tab so observing live `chatStore`, `diffStore`,
 * and `terminalStore` state stays strictly scoped inside the Info pane (never recomposing the
 * outer shell, toolbar, or tab bar during streaming).
 */
@Composable
internal fun TabletWideInspectorInfoHost(
    profile: ServerProfile,
    isLocked: Boolean,
    isSheet: Boolean,
    isShowingNativeFastPath: Boolean,
    activeNativeTarget: FastPathTargetSelection?,
    currentWebUrl: String?,
    splitContext: WorkspaceSplitContext,
    tabStore: SessionTabStore,
    inspectorStore: WorkspaceInspectorStore,
    diffStore: DiffViewerStore,
    homeState: NativeHomeUiState,
    usageProviders: List<NativeUsageProviderSnapshot>,
    resolvedHostBadgeLabel: String?,
    initialScrollPx: Int,
    onScrollPxChanged: (Int) -> Unit,
    onPerformInspectorAction: (WorkspaceInspectorDeferredAction, Boolean) -> Unit,
    onShowToast: (NativeToastPayload) -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val chromeRevision by tabStore.chromeRevision.collectAsState()
    val diffState by diffStore.state.collectAsState()

    val activeChatStore = remember(tabStore, activeNativeTarget?.id, chromeRevision) {
        tabStore.resolveChatStore(activeNativeTarget, useTabPool = true)
    }
    val activeTerminalStore = remember(tabStore, activeNativeTarget?.id, chromeRevision) {
        tabStore.resolveTerminalStore(activeNativeTarget, useTabPool = true)
    }
    // Reading currentState keyed on chromeRevision keeps the Info tab synced with every metadata,
    // usage, mode, task, and touched-file change without recomposing on raw streaming text deltas.
    val chatState = remember(activeChatStore, chromeRevision) { activeChatStore.currentState }
    val terminalState = remember(activeTerminalStore, chromeRevision) { activeTerminalStore.currentState }

    var isSchedulingRateLimit by remember(activeNativeTarget?.id) { mutableStateOf(false) }
    var rateLimitScheduled by remember(activeNativeTarget?.id) { mutableStateOf(false) }
    var isCancellingWake by remember(activeNativeTarget?.id) { mutableStateOf(false) }
    var isUpdatingDocWs by remember(activeNativeTarget?.id) { mutableStateOf(false) }

    val snapshot = remember(
        profile,
        isLocked,
        isShowingNativeFastPath,
        activeNativeTarget,
        currentWebUrl,
        splitContext,
        homeState,
        chromeRevision,
        diffState,
        usageProviders,
    ) {
        buildWideInspectorInfoSnapshot(
            profile = profile,
            isLocked = isLocked,
            isShowingNativeFastPath = isShowingNativeFastPath,
            activeNativeTarget = activeNativeTarget,
            currentWebUrl = currentWebUrl,
            splitContext = splitContext,
            homeState = homeState,
            chatState = chatState,
            terminalState = terminalState,
            diffState = diffState,
            usageProviders = usageProviders,
        )
    }

    val isLiveActiveChat = isShowingNativeFastPath &&
        activeNativeTarget != null &&
        chatState.target?.id == activeNativeTarget.id

    val infoCallbacks = TabletWorkspaceInspectorInfoCallbacks(
        onPickAgentMode = if (isLiveActiveChat) {
            { modeId -> scope.launch { activeChatStore.setAgentMode(modeId) } }
        } else {
            null
        },
        onScheduleContinueAfterLimit = if (isLiveActiveChat) {
            {
                scope.launch {
                    isSchedulingRateLimit = true
                    try {
                        val ok = activeChatStore.scheduleContinueAfterLimit(profile)
                        if (ok) {
                            rateLimitScheduled = true
                            onShowToast(NativeToastPayload(NativeToastKind.SUCCESS, "Continuation scheduled"))
                        }
                    } finally {
                        isSchedulingRateLimit = false
                    }
                }
            }
        } else {
            null
        },
        onInterruptBackgroundTasks = if (isLiveActiveChat) {
            { scope.launch { activeChatStore.interrupt(profile) } }
        } else {
            null
        },
        onCancelWakeTimer = if (isLiveActiveChat) {
            {
                scope.launch {
                    isCancellingWake = true
                    try {
                        activeChatStore.cancelPlannerWakeTimer(profile)
                    } finally {
                        isCancellingWake = false
                    }
                }
            }
        } else {
            null
        },
        onSelectTarget = { target ->
            onPerformInspectorAction(WorkspaceInspectorDeferredAction.SelectTarget(target), isSheet)
        },
        onOpenParentChat = { parentChatId ->
            val hostId = splitContext.hostId
            val knownParent = homeState.plannerChats.firstOrNull {
                it.chatId == parentChatId && it.hostId == hostId
            }
            val parentTarget = knownParent?.nativeChatTarget ?: FastPathTargetSelection.PlannerChat(
                chatId = parentChatId,
                hostId = hostId,
                title = "Parent Chat",
                workspaceName = chatState.plannerMetadata?.workspaceName,
            )
            onPerformInspectorAction(WorkspaceInspectorDeferredAction.SelectTarget(parentTarget), isSheet)
        },
        onOpenFileInDiff = { relPath ->
            inspectorStore.openDiffFile(relPath)
        },
        onOpenFileInCodeReader = { relPath ->
            inspectorStore.openCodeFile(relPath)
        },
        onOpenArtifactsTab = {
            inspectorStore.selectTab(WorkspaceInspectorTab.ARTIFACTS)
        },
        onOpenDocWorkspace = { wsId, wsName ->
            onPerformInspectorAction(
                WorkspaceInspectorDeferredAction.OpenDocWorkspace(
                    workspaceId = wsId,
                    workspaceName = wsName,
                    hostId = splitContext.hostId,
                ),
                isSheet,
            )
        },
        onAttachDocWorkspace = if (isLiveActiveChat) {
            { wsId ->
                scope.launch {
                    isUpdatingDocWs = true
                    try {
                        activeChatStore.attachDocWorkspace(wsId, profile)
                    } finally {
                        isUpdatingDocWs = false
                    }
                }
            }
        } else {
            null
        },
        onOpenVoiceMode = {
            onPerformInspectorAction(WorkspaceInspectorDeferredAction.OpenVoiceMode, isSheet)
        },
        onOpenSharedBrowser = { browser ->
            val req = browser.openRequest(
                hostId = splitContext.hostId,
                hostLabel = resolvedHostBadgeLabel ?: homeState.selectedHostLabel,
            )
            onPerformInspectorAction(WorkspaceInspectorDeferredAction.OpenBrowser(req), isSheet)
        },
        onToast = onShowToast,
        onHaptic = onHaptic,
    )

    TabletWorkspaceInspectorInfoView(
        snapshot = snapshot,
        isLoading = isLiveActiveChat && chatState.isLoadingHistory,
        isLocked = isLocked,
        availableModes = if (isLiveActiveChat) chatState.availableModes else emptyList(),
        currentModeId = if (isLiveActiveChat) chatState.effectiveModeId else null,
        currentModeLabel = if (isLiveActiveChat) {
            chatState.currentModeInfo?.name ?: chatState.effectiveModeId
        } else {
            null
        },
        canChangeMode = isLiveActiveChat && chatState.isConnectedStream && chatState.sessionIsLive,
        skipPermissionsEnabled = chatState.sessionMetadata?.skipPermissionsEnabled == true,
        isSchedulingRateLimitContinue = isSchedulingRateLimit || chatState.isSchedulingRateLimitContinue,
        rateLimitScheduledSuccess = rateLimitScheduled || chatState.rateLimitScheduledSuccess,
        isCancellingWakeTimer = isCancellingWake || chatState.isCancellingWakeTimer,
        isUpdatingDocWorkspace = isUpdatingDocWs || chatState.isUpdatingDocWorkspace,
        initialScrollPx = initialScrollPx,
        onScrollPxChanged = onScrollPxChanged,
        callbacks = infoCallbacks,
    )
}
