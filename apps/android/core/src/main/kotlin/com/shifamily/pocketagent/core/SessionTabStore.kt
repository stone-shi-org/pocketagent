package com.shifamily.pocketagent.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import java.util.UUID

// ---- Filtered Chrome Signatures (Prevent Streaming / PTY Recomposition Storms, PA-453) ----

/**
 * Lightweight chrome-only fingerprint for pooled [NativeChatStore]s so high-frequency
 * streaming tokens (`streamTick` / `timeline` text deltas) and composer keystrokes
 * (`draftText`) do not trigger outer shell, toolbar, or tab-bar recompositions while
 * every field read by the toolbar, tab bar, and Info inspector stays up to date (`PA-453`).
 */
data class TabChatChromeSignature(
    val targetId: String?,
    val isStreaming: Boolean,
    val pendingApprovalsCount: Int,
    val pendingBrowserHelpsCount: Int,
    val isConnectedStream: Boolean,
    val isReconnecting: Boolean,
    val sessionIsLive: Boolean,
    val isLoadingHistory: Boolean,
    val isStoppingSession: Boolean,
    val isResumingSession: Boolean,
    val isSchedulingRateLimitContinue: Boolean,
    val rateLimitScheduledSuccess: Boolean,
    val isCancellingWakeTimer: Boolean,
    val isUpdatingDocWorkspace: Boolean,
    val sessionMetadata: NativeChatSessionMetadata?,
    val plannerMetadata: NativeChatPlannerMetadata?,
    val effectiveModeId: String?,
    val availableModes: List<NativeAgentModeInfo>,
    val availableModels: List<NativeChatModelInfo>,
    val activeModelId: String?,
    val artifactsSupported: Boolean,
    val artifactsTotalCount: Int,
    val primaryArtifactsCount: Int,
    val observedSessionSpend: NativeUsageSpendBreakdown?,
    val hasTimelineItems: Boolean,
    val contextUsage: NativeContextUsage?,
    val backgroundTasks: List<NativeChatBackgroundTaskItem>,
    val touchedFiles: List<String>,
    val attachedDocWorkspace: NativeChatAttachedDocWorkspace?,
    val docWorkspaces: List<NativeChatAttachedDocWorkspace>,
    val attachedDocWorkspaceFileCount: Int,
    val geminiLiveStatus: NativeChatGeminiLiveStatus,
    val effectiveRateLimit: NativeRateLimitInfo?,
    val sessionStatusBadge: NativeChatSessionStatusBadge,
    val connectionBadgeState: NativeChatConnectionBadgeState,
    val turnChangedFilesByFooterId: Map<String, NativeTurnChangedFileRecord>,
) {
    companion object {
        fun from(state: NativeChatUiState): TabChatChromeSignature = TabChatChromeSignature(
            targetId = state.target?.id,
            isStreaming = state.isStreaming,
            pendingApprovalsCount = state.pendingApprovals.size,
            pendingBrowserHelpsCount = state.pendingBrowserHelps.size,
            isConnectedStream = state.isConnectedStream,
            isReconnecting = state.isReconnecting,
            sessionIsLive = state.sessionIsLive,
            isLoadingHistory = state.isLoadingHistory,
            isStoppingSession = state.isStoppingSession,
            isResumingSession = state.isResumingSession,
            isSchedulingRateLimitContinue = state.isSchedulingRateLimitContinue,
            rateLimitScheduledSuccess = state.rateLimitScheduledSuccess,
            isCancellingWakeTimer = state.isCancellingWakeTimer,
            isUpdatingDocWorkspace = state.isUpdatingDocWorkspace,
            sessionMetadata = state.sessionMetadata,
            plannerMetadata = state.plannerMetadata,
            effectiveModeId = state.effectiveModeId,
            availableModes = state.availableModes,
            availableModels = state.availableModels,
            activeModelId = state.activeModelId,
            artifactsSupported = state.artifactsSupported,
            artifactsTotalCount = state.artifactsTotalCount,
            primaryArtifactsCount = state.primaryArtifactsCount,
            observedSessionSpend = state.observedSessionSpend,
            hasTimelineItems = state.timeline.isNotEmpty(),
            contextUsage = state.contextUsage,
            backgroundTasks = state.backgroundTasks,
            touchedFiles = state.touchedFiles,
            attachedDocWorkspace = state.attachedDocWorkspace,
            docWorkspaces = state.docWorkspaces,
            attachedDocWorkspaceFileCount = state.attachedDocWorkspaceFileCount,
            geminiLiveStatus = state.geminiLiveStatus,
            effectiveRateLimit = state.effectiveRateLimit,
            sessionStatusBadge = state.sessionStatusBadge,
            connectionBadgeState = state.connectionBadgeState,
            turnChangedFilesByFooterId = state.turnChangedFilesByFooterId,
        )
    }
}

/**
 * Lightweight chrome-only fingerprint for pooled [NativeTerminalStore]s so 60–120 Hz PTY
 * `bufferRevision` ticks never trigger outer shell, toolbar, or tab-bar recompositions (`PA-453`).
 */
data class TabTerminalChromeSignature(
    val activeSessionId: String?,
    val activeHostId: String?,
    val title: String,
    val agentDisplayName: String,
    val cwd: String,
    val sessionStatus: String,
    val isSessionAlive: Boolean,
    val exitCode: Int?,
    val exitSignal: Int?,
    val isStopping: Boolean,
    val skipPermissionsEnabled: Boolean,
    val isSelectionModeActive: Boolean,
    val connectionState: NativeTerminalConnectionState,
    val cols: Int,
    val rows: Int,
    val adopted: Boolean,
    val takeOverAdoptedSize: Boolean,
) {
    companion object {
        fun from(state: NativeTerminalUiState): TabTerminalChromeSignature = TabTerminalChromeSignature(
            activeSessionId = state.activeSessionId,
            activeHostId = state.activeHostId,
            title = state.title,
            agentDisplayName = state.agentDisplayName,
            cwd = state.cwd,
            sessionStatus = state.sessionStatus,
            isSessionAlive = state.isSessionAlive,
            exitCode = state.exitCode,
            exitSignal = state.exitSignal,
            isStopping = state.isStopping,
            skipPermissionsEnabled = state.skipPermissionsEnabled,
            isSelectionModeActive = state.isSelectionModeActive,
            connectionState = state.connectionState,
            cols = state.cols,
            rows = state.rows,
            adopted = state.adopted,
            takeOverAdoptedSize = state.takeOverAdoptedSize,
        )
    }
}

/**
 * Security boundary triggering an immediate, fail-closed wipe across every window's
 * [SessionTabStore] (`PA-453`).
 */
enum class SessionTabSecurityBoundaryReason(val wireValue: String) {
    APP_LOCK("appLock"),
    LOGOUT("logout"),
    SERVER_SWITCH("serverSwitch"),
    ACTIVE_SERVER_URL_EDIT("activeServerUrlEdit"),
    SERVER_DELETE("serverDelete"),
}

/**
 * Pure-JVM outcome returned by [SessionTabStore.navigateBackToHomeFromActiveTab] (`PA-454`).
 */
sealed class SingleTabBackToHomeOutcome {
    data object NoOpLocked : SingleTabBackToHomeOutcome()
    data object ClearedSelectionOnly : SingleTabBackToHomeOutcome()
    data class PromptDirtyNote(
        val dirtyTabId: String,
        val unsavedNote: TabUnsavedNoteSnapshot,
    ) : SingleTabBackToHomeOutcome()
    data class KeptProtectedTabInPool(val tabId: String) : SingleTabBackToHomeOutcome()
    data class ClosedCleanTab(val tabId: String) : SingleTabBackToHomeOutcome()
}

private data class PendingTabLaunchPrompt(
    val profileId: String,
    val text: String,
    val attachmentIds: List<String>,
)

private data class PendingTabJumpTarget(
    val profileId: String,
    val turnIndex: Int?,
    val eventId: String?,
)

/**
 * Per-window strictly memory-only coordinator owning open session tabs ([SessionTabState])
 * and a bounded LRU pool of live stores (`maxConnectedTabs = 4`) across coding sessions,
 * Pocket Agent chats, conversations, PTY terminals, Notes vaults, and Document Workspaces
 * (`PA-453`, mirroring Swift `MacSessionTabStore`).
 *
 * Invariants:
 * - **Bounded connected LRU pool**: keeps active + up to 3 most-recently-used background tabs
 *   live-connected while protecting tabs with active streaming turns, drafts, staged/uploaded
 *   attachments, queued prompts, or in-flight resume/launch prompts from silent eviction.
 * - **Filtered chrome observation**: [chromeRevision] increments ONLY when [TabChatChromeSignature],
 *   [TabTerminalChromeSignature], or Notes/Docs chrome metadata changes — never on streaming ticks
 *   or PTY `bufferRevision` updates.
 * - **Strictly memory-only**: zero disk or `SharedPreferences` persistence; wiped immediately
 *   on App Lock, logout, server switch, active-server URL edit, or server deletion.
 */
class SessionTabStore(
    private val chatStoreFactory: (initialLocked: Boolean, promptQueueStore: NativePromptQueueStore) -> NativeChatStore,
    private val terminalStoreFactory: (initialLocked: Boolean) -> NativeTerminalStore,
    private val notesStoreFactory: (initialLocked: Boolean) -> NativeNotesBrowserStore,
    private val annotationsStoreFactory: (initialLocked: Boolean) -> NativeAnnotationsStore,
    private val docWorkspacesStoreFactory: (initialLocked: Boolean) -> NativeDocWorkspacesStore,
    initialLocked: Boolean = false,
    maxConnectedTabs: Int = SessionTabLimits.DEFAULT_MAX_CONNECTED_TABS,
    val protectsActiveTurnDraftAndQueueFromEviction: Boolean = true,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
) {
    private val lock = Any()

    /** Shared strictly in-memory draft, attachment, and prompt queue store for all chat tabs in this window. */
    val promptQueueStore: NativePromptQueueStore = NativePromptQueueStore(initialLocked = initialLocked)

    private val _state = MutableStateFlow(
        SessionTabState(
            maxConnectedTabs = maxConnectedTabs,
            isLocked = initialLocked,
        ),
    )
    val state: StateFlow<SessionTabState> = _state.asStateFlow()
    val currentState: SessionTabState get() = _state.value

    /**
     * Filtered revision counter incremented strictly when a tab's toolbar/tab-bar chrome
     * signature changes (never on high-frequency streaming deltas or PTY `bufferRevision` ticks).
     */
    private val _chromeRevision = MutableStateFlow(0L)
    val chromeRevision: StateFlow<Long> = _chromeRevision.asStateFlow()

    @Volatile
    var onUnauthorized: (() -> Unit)? = null
        set(value) {
            field = value
            val stores = synchronized(lock) {
                SnapshotOfAllStores(
                    chats = chatStores.values.toList() + fallbackChatStore,
                    terminals = terminalStores.values.toList() + fallbackTerminalStore,
                    notes = notesStores.values.toList() + fallbackNotesStore,
                    annotations = annotationsStores.values.toList() + fallbackAnnotationsStore,
                    docs = docWorkspacesStores.values.toList() + fallbackDocWorkspacesStore,
                )
            }
            stores.chats.forEach { it.onUnauthorized = value }
            stores.terminals.forEach { it.onUnauthorized = value }
            stores.notes.forEach { it.onUnauthorized = value }
            stores.annotations.forEach { it.onUnauthorized = value }
            stores.docs.forEach { it.onUnauthorized = value }
        }

    private var isAuthenticated: Boolean = true

    private val chatStores = LinkedHashMap<String, NativeChatStore>()
    private val terminalStores = LinkedHashMap<String, NativeTerminalStore>()
    private val notesStores = LinkedHashMap<String, NativeNotesBrowserStore>()
    private val annotationsStores = LinkedHashMap<String, NativeAnnotationsStore>()
    private val docWorkspacesStores = LinkedHashMap<String, NativeDocWorkspacesStore>()
    private val storeJobs = HashMap<String, MutableList<Job>>()

    val fallbackChatStore: NativeChatStore = chatStoreFactory(initialLocked, promptQueueStore)
    val fallbackTerminalStore: NativeTerminalStore = terminalStoreFactory(initialLocked)
    val fallbackNotesStore: NativeNotesBrowserStore = notesStoreFactory(initialLocked)
    val fallbackAnnotationsStore: NativeAnnotationsStore = annotationsStoreFactory(initialLocked)
    val fallbackDocWorkspacesStore: NativeDocWorkspacesStore = docWorkspacesStoreFactory(initialLocked)

    private val pendingLaunchPrompts = HashMap<String, PendingTabLaunchPrompt>()
    private val pendingJumpTargets = HashMap<String, PendingTabJumpTarget>()
    /** Non-emitting in-memory scroll state map so 60–120 Hz scroll updates never recompose chrome. */
    private val liveScrollStates = HashMap<String, TabScrollState>()

    private val fallbackJobs = mutableListOf<Job>()

    init {
        bindFallbackStoreObservations()
    }

    val activeTab: SessionTab? get() = _state.value.activeTab
    val activeTarget: FastPathTargetSelection? get() = _state.value.activeTarget

    val pooledChatStoreCount: Int get() = synchronized(lock) { chatStores.size }
    val pooledTerminalStoreCount: Int get() = synchronized(lock) { terminalStores.size }
    val pooledNotesStoreCount: Int get() = synchronized(lock) { notesStores.size }
    val pooledDocWorkspacesStoreCount: Int get() = synchronized(lock) { docWorkspacesStores.size }

    val activeChatStore: NativeChatStore
        get() {
            val tab = _state.value.activeTab ?: return fallbackChatStore
            return when (tab.kind) {
                SessionTabKind.PLANNER_CHAT,
                SessionTabKind.CODING_SESSION,
                SessionTabKind.CONVERSATION,
                -> chatStore(tab.id)
                else -> fallbackChatStore
            }
        }

    val activeTerminalStore: NativeTerminalStore
        get() {
            val tab = _state.value.activeTab
            return if (tab?.kind == SessionTabKind.TERMINAL_SESSION) terminalStore(tab.id) else fallbackTerminalStore
        }

    val activeNotesStore: NativeNotesBrowserStore
        get() {
            val tab = _state.value.activeTab
            return if (tab?.kind == SessionTabKind.NOTES_VAULT) notesStore(tab.id) else fallbackNotesStore
        }

    val activeAnnotationsStore: NativeAnnotationsStore
        get() {
            val tab = _state.value.activeTab
            return if (tab?.kind == SessionTabKind.NOTES_VAULT) annotationsStore(tab.id) else fallbackAnnotationsStore
        }

    val activeDocWorkspacesStore: NativeDocWorkspacesStore
        get() {
            val tab = _state.value.activeTab
            return if (tab?.kind == SessionTabKind.DOC_WORKSPACE) docWorkspacesStore(tab.id) else fallbackDocWorkspacesStore
        }

    fun chatStore(tabId: String): NativeChatStore = synchronized(lock) {
        chatStores[tabId] ?: ensureChatStoreLocked(tabId)
    }

    fun terminalStore(tabId: String): NativeTerminalStore = synchronized(lock) {
        terminalStores[tabId] ?: ensureTerminalStoreLocked(tabId)
    }

    fun notesStore(tabId: String): NativeNotesBrowserStore = synchronized(lock) {
        notesStores[tabId] ?: ensureNotesStoresLocked(tabId).first
    }

    fun annotationsStore(tabId: String): NativeAnnotationsStore = synchronized(lock) {
        annotationsStores[tabId] ?: ensureNotesStoresLocked(tabId).second
    }

    fun docWorkspacesStore(tabId: String): NativeDocWorkspacesStore = synchronized(lock) {
        docWorkspacesStores[tabId] ?: ensureDocWorkspacesStoreLocked(tabId)
    }

    fun resolveChatStore(target: FastPathTargetSelection?, useTabPool: Boolean = true): NativeChatStore {
        if (!useTabPool) return fallbackChatStore
        if (target == null) return activeChatStore
        return when (target) {
            is FastPathTargetSelection.PlannerChat,
            is FastPathTargetSelection.CodingSession,
            is FastPathTargetSelection.Conversation,
            -> chatStore(target.id)
            else -> activeChatStore
        }
    }

    fun resolveTerminalStore(target: FastPathTargetSelection?, useTabPool: Boolean = true): NativeTerminalStore {
        if (!useTabPool) return fallbackTerminalStore
        if (target == null) return activeTerminalStore
        return if (target is FastPathTargetSelection.TerminalSession) terminalStore(target.id) else activeTerminalStore
    }

    fun resolveNotesStore(target: FastPathTargetSelection?, useTabPool: Boolean = true): NativeNotesBrowserStore {
        if (!useTabPool) return fallbackNotesStore
        if (target == null) return activeNotesStore
        return if (target is FastPathTargetSelection.NotesVault) notesStore(target.id) else activeNotesStore
    }

    fun resolveAnnotationsStore(target: FastPathTargetSelection?, useTabPool: Boolean = true): NativeAnnotationsStore {
        if (!useTabPool) return fallbackAnnotationsStore
        if (target == null) return activeAnnotationsStore
        return if (target is FastPathTargetSelection.NotesVault) annotationsStore(target.id) else activeAnnotationsStore
    }

    fun resolveDocWorkspacesStore(target: FastPathTargetSelection?, useTabPool: Boolean = true): NativeDocWorkspacesStore {
        if (!useTabPool) return fallbackDocWorkspacesStore
        if (target == null) return activeDocWorkspacesStore
        return if (target is FastPathTargetSelection.DocWorkspace) docWorkspacesStore(target.id) else activeDocWorkspacesStore
    }

    /** Live status observed directly from a connected pooled chat store between fleet refreshes. */
    fun connectedLiveStatus(tabId: String): TabConnectedLiveStatus? = synchronized(lock) {
        if (_state.value.isLocked) return@synchronized null
        val chat = chatStores[tabId] ?: return@synchronized null
        val st = chat.currentState
        val needsYou = st.pendingApprovals.isNotEmpty() || st.pendingBrowserHelps.isNotEmpty()
        val isRunning = st.isStreaming
        if (needsYou || isRunning) {
            TabConnectedLiveStatus(needsYou = needsYou, isRunning = isRunning)
        } else {
            null
        }
    }

    /**
     * Tab IDs protected from silent LRU eviction (and preview replacement):
     * - Always protects tabs with pending launch prompts or in-flight resume/initial prompt.
     * - When [protectsActiveTurnDraftAndQueueFromEviction] is `true` (default on Android tablet),
     *   also protects tabs with active streaming turns, non-empty drafts, staged attachments,
     *   pre-uploaded attachment IDs, or queued prompts until idle/cleared.
     * - Always empty while locked.
     */
    val evictionProtectedTabIds: Set<String>
        get() = synchronized(lock) { evictionProtectedTabIdsLocked() }

    /**
     * Tab IDs holding unsent drafts, staged/uploaded attachments, queued prompts, running turns,
     * or in-flight resume/launch state that Predictive Back must never silently drop (`PA-454`).
     * Always empty while locked.
     */
    val backProtectedTabIds: Set<String>
        get() = synchronized(lock) { backProtectedTabIdsLocked() }

    private fun evictionProtectedTabIdsLocked(): Set<String> =
        protectedTabIdsLocked(includeActiveTurnDraftAndQueue = protectsActiveTurnDraftAndQueueFromEviction)

    private fun backProtectedTabIdsLocked(): Set<String> =
        protectedTabIdsLocked(includeActiveTurnDraftAndQueue = true)

    private fun protectedTabIdsLocked(includeActiveTurnDraftAndQueue: Boolean): Set<String> {
        val curState = _state.value
        if (curState.isLocked) return emptySet()
        val protected = LinkedHashSet<String>(pendingLaunchPrompts.keys)
        for ((tabId, store) in chatStores) {
            val st = store.currentState
            if (st.hasInFlightResumeOrInitialPrompt) {
                protected.add(tabId)
                continue
            }
            if (includeActiveTurnDraftAndQueue &&
                (st.isStreaming ||
                    st.draftText.trim().isNotEmpty() ||
                    st.stagedAttachments.isNotEmpty() ||
                    st.pendingUploadedAttachmentIds.isNotEmpty() ||
                    st.queuedPrompts.isNotEmpty())
            ) {
                protected.add(tabId)
            }
        }
        if (includeActiveTurnDraftAndQueue) {
            for (targetId in promptQueueStore.protectedTargetIds()) {
                if (curState.tab(targetId) != null) {
                    protected.add(targetId)
                }
            }
        }
        return protected
    }

    // ---- Tab Mutations ----

    fun openPreview(
        target: FastPathTargetSelection,
        protectedPreviewIds: Set<String> = emptySet(),
    ): SessionTabMutationResult = synchronized(lock) {
        val evictionProtected = evictionProtectedTabIdsLocked()
        val (nextState, result) = _state.value.openPreview(
            target = target,
            protectedPreviewIds = protectedPreviewIds + evictionProtected,
            evictionProtectedIds = evictionProtected,
        )
        _state.value = nextState
        applyMutationLocked(result)
        result
    }

    fun openPermanent(
        target: FastPathTargetSelection,
        initialScrollState: TabScrollState? = null,
    ): SessionTabMutationResult = synchronized(lock) {
        val (nextState, result) = _state.value.openPermanent(
            target = target,
            initialScrollState = initialScrollState,
            evictionProtectedIds = evictionProtectedTabIdsLocked(),
        )
        _state.value = nextState
        if (initialScrollState != null) {
            liveScrollStates[target.id] = initialScrollState
        }
        applyMutationLocked(result)
        result
    }

    fun pinPreviewTab(id: String): Boolean = synchronized(lock) {
        val (nextState, changed) = _state.value.pinPreviewTab(id)
        if (changed) _state.value = nextState
        changed
    }

    fun replaceTabWithResumedSession(
        oldTabId: String,
        newTarget: FastPathTargetSelection,
        initialPrompt: String,
        initialAttachmentIds: List<String> = emptyList(),
        profileId: String,
        profile: ServerProfile? = null,
    ): SessionTabMutationResult {
        var newStoreToStart: Pair<NativeChatStore, Boolean>? = null
        val result = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked)) {
                return@synchronized SessionTabMutationResult.EMPTY
            }
            val trimmed = initialPrompt.trim()
            if (trimmed.isNotEmpty() || initialAttachmentIds.isNotEmpty()) {
                pendingLaunchPrompts[newTarget.id] = PendingTabLaunchPrompt(
                    profileId = profileId,
                    text = trimmed,
                    attachmentIds = initialAttachmentIds,
                )
            }
            val protected = (evictionProtectedTabIdsLocked() - oldTabId) + newTarget.id
            val (nextState, mutation) = cur.replaceTab(
                oldId = oldTabId,
                newTarget = newTarget,
                evictionProtectedIds = protected,
                preserveActiveIfInactive = profile != null,
            )
            _state.value = nextState
            applyMutationLocked(mutation, profileIdForDraftCleanup = profileId)
            if (profile != null && nextState.tab(newTarget.id) != null) {
                val store = ensureChatStoreLocked(newTarget.id)
                val isForeground = nextState.activeTabId == newTarget.id
                newStoreToStart = store to isForeground
            }
            mutation
        }
        if (profile != null) {
            newStoreToStart?.let { (store, isForeground) ->
                store.ensureOpenForPendingInitialPrompt(
                    target = newTarget,
                    profile = profile,
                    attachView = isForeground,
                )
            }
        }
        return result
    }

    /** Trims connected tabs back to `maxConnectedTabs` once protected tabs become idle/cleared. */
    fun evictExcessConnectedTabsIfNeeded(): SessionTabMutationResult = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || cur.connectedTabIds.size <= cur.effectiveMaxConnectedTabs) {
            return@synchronized SessionTabMutationResult(cur.activeTabId, cur.connectedTabIds)
        }
        val (nextState, result) = cur.evictExcessConnectedTabs(
            evictionProtectedIds = evictionProtectedTabIdsLocked(),
        )
        _state.value = nextState
        applyMutationLocked(result)
        result
    }

    fun selectTab(id: String): SessionTabMutationResult = synchronized(lock) {
        val (nextState, result) = _state.value.selectTab(
            id = id,
            evictionProtectedIds = evictionProtectedTabIdsLocked(),
        )
        _state.value = nextState
        applyMutationLocked(result)
        result
    }

    fun selectNextTab(): SessionTabMutationResult = synchronized(lock) {
        val (nextState, result) = _state.value.selectNextTab(
            evictionProtectedIds = evictionProtectedTabIdsLocked(),
        )
        _state.value = nextState
        applyMutationLocked(result)
        result
    }

    fun selectPreviousTab(): SessionTabMutationResult = synchronized(lock) {
        val (nextState, result) = _state.value.selectPreviousTab(
            evictionProtectedIds = evictionProtectedTabIdsLocked(),
        )
        _state.value = nextState
        applyMutationLocked(result)
        result
    }

    fun closeTab(
        id: String,
        profileId: String? = null,
        clearDraft: Boolean = true,
    ): SessionTabMutationResult = synchronized(lock) {
        val (nextState, result) = _state.value.closeTab(
            id = id,
            evictionProtectedIds = evictionProtectedTabIdsLocked(),
        )
        _state.value = nextState
        applyMutationLocked(
            result = result,
            profileIdForDraftCleanup = if (clearDraft) profileId else null,
            preserveClosedTabDrafts = !clearDraft,
        )
        result
    }

    /**
     * Handles Predictive Back from the single active detail tab to Home (`PA-454`):
     * - Dirty Notes tab -> returns [SingleTabBackToHomeOutcome.PromptDirtyNote] (never closes silently).
     * - Protected tab (unsent draft, staged/uploaded attachments, queued prompts, running turn, or
     *   in-flight resume/launch) -> navigates Home (`activeTabId = null`) while keeping the tab and
     *   its warm pooled store intact in memory.
     * - Clean, unprotected tab -> closes cleanly with `clearDraft = false`.
     * Security-boundary wipes (`App Lock`, `logout`, `server switch`, `URL edit`, `server delete`)
     * continue to wipe parked tabs, pooled stores, and [promptQueueStore] completely.
     */
    fun navigateBackToHomeFromActiveTab(
        unsavedNote: TabUnsavedNoteSnapshot?,
        profileId: String? = null,
    ): SingleTabBackToHomeOutcome = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized SingleTabBackToHomeOutcome.NoOpLocked
        val active = cur.activeTab
        val hasDirtyNote = active != null && SessionTabClosePlanner.tabMatchesUnsavedNote(active, unsavedNote)
        val isProtected = active != null && active.id in backProtectedTabIdsLocked()
        when (
            PredictiveBackPolicy.evaluateSingleTabBackToHome(
                isLocked = cur.isLocked,
                hasActiveTab = active != null,
                hasUnsavedNote = hasDirtyNote,
                isProtectedInPool = isProtected,
            )
        ) {
            SingleTabBackToHomeAction.NAVIGATE_HOME_ONLY ->
                SingleTabBackToHomeOutcome.ClearedSelectionOnly

            SingleTabBackToHomeAction.PROMPT_DIRTY_NOTE ->
                SingleTabBackToHomeOutcome.PromptDirtyNote(
                    dirtyTabId = active!!.id,
                    unsavedNote = unsavedNote!!,
                )

            SingleTabBackToHomeAction.NAVIGATE_HOME_KEEP_TAB_POOLED -> {
                val tabId = active!!.id
                chatStores[tabId]?.detachViewKeepingStreamWarm(tabId)
                val (nextState, _) = cur.clearActiveSelection(promoteActivePreviewToPermanent = true)
                _state.value = nextState
                bumpChromeRevision()
                SingleTabBackToHomeOutcome.KeptProtectedTabInPool(tabId)
            }

            SingleTabBackToHomeAction.CLOSE_CLEAN_TAB -> {
                val tabId = active!!.id
                val (nextState, result) = cur.closeTab(
                    id = tabId,
                    evictionProtectedIds = evictionProtectedTabIdsLocked(),
                )
                _state.value = nextState
                applyMutationLocked(
                    result = result,
                    profileIdForDraftCleanup = null,
                    preserveClosedTabDrafts = true,
                )
                SingleTabBackToHomeOutcome.ClosedCleanTab(tabId)
            }
        }
    }

    fun closeOtherTabs(
        keepingId: String,
        protectedIds: Set<String> = emptySet(),
        profileId: String? = null,
    ): SessionTabMutationResult = synchronized(lock) {
        val (nextState, result) = _state.value.closeOtherTabs(
            keepingId = keepingId,
            protectedIds = protectedIds,
            evictionProtectedIds = evictionProtectedTabIdsLocked(),
        )
        _state.value = nextState
        applyMutationLocked(result, profileIdForDraftCleanup = profileId)
        result
    }

    fun closeTerminalTabs(): SessionTabMutationResult = synchronized(lock) {
        val (nextState, result) = _state.value.closeTerminalTabs(
            evictionProtectedIds = evictionProtectedTabIdsLocked(),
        )
        _state.value = nextState
        applyMutationLocked(result)
        result
    }

    fun reorder(orderedIds: List<String>) = synchronized(lock) {
        _state.value = _state.value.reorder(orderedIds)
    }

    fun moveTab(id: String, toIndex: Int): Boolean = synchronized(lock) {
        val (nextState, moved) = _state.value.moveTab(id, toIndex)
        if (moved) _state.value = nextState
        moved
    }

    fun moveTab(movingId: String, toTargetId: String): Boolean = synchronized(lock) {
        val (nextState, moved) = _state.value.moveTab(movingId, toTargetId)
        if (moved) _state.value = nextState
        moved
    }

    // ---- Non-Emitting Scroll & Metadata Helpers ----

    fun scrollState(id: String): TabScrollState = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized TabScrollState.DEFAULT
        val base = cur.tab(id)?.scrollState ?: TabScrollState.DEFAULT
        val live = liveScrollStates[id] ?: return@synchronized base
        live.copy(
            activeNotePath = live.normalizedActiveNotePath ?: base.normalizedActiveNotePath,
            showsNotesSidebar = live.showsNotesSidebar ?: base.showsNotesSidebar,
        )
    }

    fun updateScrollState(scrollState: TabScrollState, forId: String) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || cur.tab(forId) == null) return@synchronized
        val prev = liveScrollStates[forId] ?: cur.tab(forId)?.scrollState
        liveScrollStates[forId] = scrollState.copy(
            activeNotePath = scrollState.normalizedActiveNotePath ?: prev?.normalizedActiveNotePath,
            showsNotesSidebar = scrollState.showsNotesSidebar ?: prev?.showsNotesSidebar,
        )
    }

    fun updateActiveNotePath(notePath: String?, forId: String) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        val effective = notePath?.trim()?.takeIf { it.isNotEmpty() }
        liveScrollStates[forId]?.let { live ->
            liveScrollStates[forId] = live.copy(activeNotePath = effective)
        }
        if (cur.tab(forId)?.scrollState?.normalizedActiveNotePath != effective) {
            _state.value = cur.updateActiveNotePath(effective, forId)
        }
    }

    fun updateNotesSidebarVisible(showsSidebar: Boolean, forId: String) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        val existingLive = liveScrollStates[forId] ?: cur.tab(forId)?.scrollState ?: TabScrollState.DEFAULT
        liveScrollStates[forId] = existingLive.copy(showsNotesSidebar = showsSidebar)
        if (cur.tab(forId)?.scrollState?.showsNotesSidebar != showsSidebar) {
            _state.value = cur.updateNotesSidebarVisible(showsSidebar, forId)
        }
    }

    fun updateTitleOverride(title: String?, forId: String) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        val effective = title?.trim()?.takeIf { it.isNotEmpty() }
        if (cur.tab(forId)?.normalizedTitleOverride != effective) {
            _state.value = cur.updateTitleOverride(effective, forId)
        }
    }

    // ---- Drafts, Initial Prompts, Jumps, Network & Lifecycle ----

    fun queueInitialPromptForLaunch(
        text: String,
        profileId: String,
        targetId: String,
        attachmentIds: List<String> = emptyList(),
        useTabPool: Boolean = true,
    ) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked)) return@synchronized
        if (!useTabPool) {
            fallbackChatStore.queueInitialPromptForLaunch(text, profileId, targetId, attachmentIds)
            return@synchronized
        }
        val existing = chatStores[targetId]
        if (existing != null) {
            existing.queueInitialPromptForLaunch(text, profileId, targetId, attachmentIds)
        } else {
            pendingLaunchPrompts[targetId] = PendingTabLaunchPrompt(profileId, text, attachmentIds)
        }
    }

    fun prefillDraftInMemory(
        text: String,
        profileId: String,
        targetId: String,
        useTabPool: Boolean = true,
    ) = synchronized(lock) {
        if (_state.value.isLocked) return@synchronized
        if (!useTabPool) {
            fallbackChatStore.prefillDraftInMemory(text, profileId, targetId)
            return@synchronized
        }
        val existing = chatStores[targetId]
        if (existing != null) {
            existing.prefillDraftInMemory(text, profileId, targetId)
        } else {
            val key = NativePromptSessionKey(profileId = profileId, targetId = targetId)
            val prev = promptQueueStore.draft(key)
            val combined = if (prev.trim().isEmpty()) text else "$prev\n\n$text"
            promptQueueStore.saveDraft(combined, key)
        }
    }

    fun draftText(profileId: String, targetId: String): String? = synchronized(lock) {
        if (_state.value.isLocked) return@synchronized null
        val existing = chatStores[targetId]
        if (existing != null && existing.currentState.draftText.isNotEmpty()) {
            return@synchronized existing.currentState.draftText
        }
        val stored = promptQueueStore.draft(NativePromptSessionKey(profileId, targetId))
        stored.takeIf { it.isNotEmpty() }
    }

    fun prefillStagedAttachmentsInMemory(
        attachments: List<NativeChatComposerAttachment>,
        profileId: String,
        targetId: String,
    ) = synchronized(lock) {
        if (_state.value.isLocked || attachments.isEmpty()) return@synchronized
        val existing = chatStores[targetId]
        if (existing != null) {
            existing.prefillStagedAttachmentsInMemory(attachments, profileId, targetId)
        } else {
            val key = NativePromptSessionKey(profileId, targetId)
            val merged = promptQueueStore.stagedAttachments(key).toMutableList()
            for (att in attachments) {
                if (merged.none { it.id == att.id }) merged.add(att)
            }
            promptQueueStore.saveStagedAttachments(merged, key)
        }
    }

    fun stagedAttachments(profileId: String, targetId: String): List<NativeChatComposerAttachment> =
        synchronized(lock) {
            if (_state.value.isLocked) return@synchronized emptyList()
            val key = NativePromptSessionKey(profileId, targetId)
            val existing = chatStores[targetId]
            if (existing != null && existing.activeSessionKey == key) {
                return@synchronized existing.currentState.stagedAttachments
            }
            promptQueueStore.stagedAttachments(key)
        }

    fun prefillUploadedAttachmentIdsInMemory(
        ids: List<String>,
        profileId: String,
        targetId: String,
    ) = synchronized(lock) {
        if (_state.value.isLocked || ids.isEmpty()) return@synchronized
        val existing = chatStores[targetId]
        if (existing != null) {
            existing.prefillUploadedAttachmentIdsInMemory(ids, profileId, targetId)
        } else {
            val key = NativePromptSessionKey(profileId, targetId)
            val merged = promptQueueStore.uploadedAttachmentIds(key).toMutableList()
            for (raw in ids) {
                val cleaned = raw.trim()
                if (cleaned.isNotEmpty() && cleaned !in merged) merged.add(cleaned)
            }
            promptQueueStore.saveUploadedAttachmentIds(merged, key)
        }
    }

    fun pendingUploadedAttachmentIds(profileId: String, targetId: String): List<String> = synchronized(lock) {
        if (_state.value.isLocked) return@synchronized emptyList()
        val key = NativePromptSessionKey(profileId, targetId)
        val existing = chatStores[targetId]
        if (existing != null && existing.activeSessionKey == key) {
            return@synchronized existing.currentState.pendingUploadedAttachmentIds
        }
        promptQueueStore.uploadedAttachmentIds(key)
    }

    fun requestJumpToTurn(
        profileId: String,
        targetId: String,
        turnIndex: Int?,
        eventId: String?,
        useTabPool: Boolean = true,
    ) = synchronized(lock) {
        if (_state.value.isLocked) return@synchronized
        if (!useTabPool) {
            fallbackChatStore.requestJumpToTurn(profileId, targetId, turnIndex, eventId)
            return@synchronized
        }
        val existing = chatStores[targetId]
        if (existing != null) {
            existing.requestJumpToTurn(profileId, targetId, turnIndex, eventId)
        } else {
            pendingJumpTargets[targetId] = PendingTabJumpTarget(profileId, turnIndex, eventId)
        }
    }

    fun markBrowserHelpResolvedLocally(helpId: String, outcome: NativeBrowserHelpOutcome) {
        val chats = synchronized(lock) { chatStores.values.toList() + fallbackChatStore }
        chats.forEach { it.markBrowserHelpResolvedLocally(helpId, outcome) }
    }

    fun recordNetworkReachability(isOnline: Boolean, profile: ServerProfile? = null) {
        val (chats, terminals) = synchronized(lock) {
            (chatStores.values.toList() + fallbackChatStore) to
                (terminalStores.values.toList() + fallbackTerminalStore)
        }
        chats.forEach { it.handleNetworkPathChanged(isOnline, profile) }
        terminals.forEach { it.recordNetworkReachability(isOnline) }
    }

    fun stopAllVaultEvents() {
        val notes = synchronized(lock) { notesStores.values.toList() + fallbackNotesStore }
        notes.forEach { it.stopVaultEvents() }
    }

    // ---- Fail-Closed Security Boundary Wipes ----

    fun setLocked(locked: Boolean) {
        val toWipe: SnapshotOfAllStores?
        synchronized(lock) {
            val (nextState, _) = _state.value.setLocked(locked)
            _state.value = nextState
            if (locked) {
                toWipe = detachAllPooledStoresLocked()
                pendingLaunchPrompts.clear()
                pendingJumpTargets.clear()
                liveScrollStates.clear()
            } else {
                toWipe = null
            }
        }
        if (locked) {
            toWipe?.wipePooledForSecurityBoundary()
            promptQueueStore.setLocked(true)
            fallbackChatStore.setLocked(true)
            fallbackTerminalStore.setLocked(true)
            fallbackNotesStore.setLocked(true)
            fallbackAnnotationsStore.setLocked(true)
            fallbackDocWorkspacesStore.setLocked(true)
        } else {
            promptQueueStore.setLocked(false)
            fallbackChatStore.setLocked(false)
            fallbackTerminalStore.setLocked(false)
            fallbackNotesStore.setLocked(false)
            fallbackAnnotationsStore.setLocked(false)
            fallbackDocWorkspacesStore.setLocked(false)
            val pooled = synchronized(lock) { snapshotPooledStoresLocked() }
            pooled.chats.forEach { it.setLocked(false) }
            pooled.terminals.forEach { it.setLocked(false) }
            pooled.notes.forEach { it.setLocked(false) }
            pooled.annotations.forEach { it.setLocked(false) }
            pooled.docs.forEach { it.setLocked(false) }
        }
        bumpChromeRevision()
    }

    fun setAuthenticated(authenticated: Boolean) {
        val toWipe: SnapshotOfAllStores?
        synchronized(lock) {
            isAuthenticated = authenticated
            if (!authenticated) {
                val (wiped, _) = _state.value.wipeAll()
                _state.value = wiped
                toWipe = detachAllPooledStoresLocked()
                pendingLaunchPrompts.clear()
                pendingJumpTargets.clear()
                liveScrollStates.clear()
            } else {
                toWipe = null
            }
        }
        toWipe?.wipePooledForSecurityBoundary()
        promptQueueStore.setAuthenticated(authenticated)
        fallbackChatStore.setAuthenticated(authenticated)
        fallbackTerminalStore.setAuthenticated(authenticated)
        fallbackNotesStore.setAuthenticated(authenticated)
        fallbackAnnotationsStore.setAuthenticated(authenticated)
        fallbackDocWorkspacesStore.setAuthenticated(authenticated)
        if (authenticated) {
            val pooled = synchronized(lock) { snapshotPooledStoresLocked() }
            pooled.chats.forEach { it.setAuthenticated(true) }
            pooled.terminals.forEach { it.setAuthenticated(true) }
            pooled.notes.forEach { it.setAuthenticated(true) }
            pooled.annotations.forEach { it.setAuthenticated(true) }
            pooled.docs.forEach { it.setAuthenticated(true) }
        }
        bumpChromeRevision()
    }

    fun handleServerSwitched() {
        wipeAllForBoundary {
            promptQueueStore.handleServerSwitched()
            fallbackChatStore.handleServerSwitched()
            fallbackTerminalStore.handleServerSwitched()
            fallbackNotesStore.handleServerSwitched()
            fallbackAnnotationsStore.handleServerSwitched()
            fallbackDocWorkspacesStore.handleServerSwitched()
        }
    }

    fun handleServerDeleted() {
        wipeAllForBoundary {
            promptQueueStore.handleServerDeleted()
            fallbackChatStore.handleServerDeleted()
            fallbackTerminalStore.handleServerDeleted()
            fallbackNotesStore.handleServerDeleted()
            fallbackAnnotationsStore.handleServerDeleted()
            fallbackDocWorkspacesStore.handleServerDeleted()
        }
    }

    fun clearAll() {
        wipeAllForBoundary {
            promptQueueStore.clearAll()
            fallbackChatStore.clearAll()
            fallbackTerminalStore.disconnectAndWipe()
            fallbackNotesStore.clearAll()
            fallbackAnnotationsStore.clearAll()
            fallbackDocWorkspacesStore.clearAll()
        }
    }

    fun dispose() {
        clearAll()
        synchronized(lock) {
            fallbackJobs.forEach { it.cancel() }
            fallbackJobs.clear()
        }
    }

    /** Immediately purges all RAM-only cached transcripts for this window (`PA-466`). */
    fun handleMemoryWarning() {
        val chats = synchronized(lock) { chatStores.values.toList() }
        chats.forEach { it.handleMemoryWarning() }
        fallbackChatStore.handleMemoryWarning()
    }

    private fun wipeAllForBoundary(wipeFallbacks: () -> Unit) {
        val toWipe = synchronized(lock) {
            val (wiped, _) = _state.value.wipeAll()
            _state.value = wiped
            pendingLaunchPrompts.clear()
            pendingJumpTargets.clear()
            liveScrollStates.clear()
            detachAllPooledStoresLocked()
        }
        toWipe.wipePooledForSecurityBoundary()
        wipeFallbacks()
        bumpChromeRevision()
    }

    // ---- Pool Internals ----

    private fun applyMutationLocked(
        result: SessionTabMutationResult,
        profileIdForDraftCleanup: String? = null,
        preserveClosedTabDrafts: Boolean = false,
    ) {
        for (evictedId in result.evictedTabIds) {
            teardownPooledStoreLocked(
                id = evictedId,
                preserveDraft = true,
                profileIdForDraftCleanup = null,
            )
        }
        for (closedId in result.closedTabIds) {
            teardownPooledStoreLocked(
                id = closedId,
                preserveDraft = preserveClosedTabDrafts,
                profileIdForDraftCleanup = if (preserveClosedTabDrafts) null else profileIdForDraftCleanup,
            )
            pendingLaunchPrompts.remove(closedId)
            pendingJumpTargets.remove(closedId)
            liveScrollStates.remove(closedId)
        }
        val active = _state.value.activeTab
        if (active != null) {
            when (active.kind) {
                SessionTabKind.PLANNER_CHAT,
                SessionTabKind.CODING_SESSION,
                SessionTabKind.CONVERSATION,
                -> ensureChatStoreLocked(active.id)
                SessionTabKind.TERMINAL_SESSION -> ensureTerminalStoreLocked(active.id)
                SessionTabKind.NOTES_VAULT -> ensureNotesStoresLocked(active.id)
                SessionTabKind.DOC_WORKSPACE -> ensureDocWorkspacesStoreLocked(active.id)
            }
        }
        bumpChromeRevision()
    }

    private fun teardownPooledStoreLocked(
        id: String,
        preserveDraft: Boolean,
        profileIdForDraftCleanup: String?,
    ) {
        chatStores.remove(id)?.disconnectAndWipePreservingSharedDraftStore(saveActiveDraftFirst = preserveDraft)
        if (!preserveDraft && !profileIdForDraftCleanup.isNullOrBlank()) {
            val key = NativePromptSessionKey(profileId = profileIdForDraftCleanup, targetId = id)
            promptQueueStore.clearDraft(key)
            promptQueueStore.clearStagedAttachments(key)
            promptQueueStore.clearUploadedAttachmentIds(key)
        }
        terminalStores.remove(id)?.disconnectAndWipe()
        notesStores.remove(id)?.let { notes ->
            if (preserveDraft) {
                notes.currentState.activeDocument?.path?.let { path ->
                    _state.value = _state.value.updateActiveNotePath(path, id)
                }
            }
            notes.clearAll()
        }
        annotationsStores.remove(id)?.clearAll()
        docWorkspacesStores.remove(id)?.clearAll()
        storeJobs.remove(id)?.forEach { it.cancel() }
    }

    private fun detachAllPooledStoresLocked(): SnapshotOfAllStores {
        val snapshot = snapshotPooledStoresLocked()
        chatStores.clear()
        terminalStores.clear()
        notesStores.clear()
        annotationsStores.clear()
        docWorkspacesStores.clear()
        storeJobs.values.forEach { list -> list.forEach { it.cancel() } }
        storeJobs.clear()
        return snapshot
    }

    private fun snapshotPooledStoresLocked(): SnapshotOfAllStores = SnapshotOfAllStores(
        chats = chatStores.values.toList(),
        terminals = terminalStores.values.toList(),
        notes = notesStores.values.toList(),
        annotations = annotationsStores.values.toList(),
        docs = docWorkspacesStores.values.toList(),
    )

    private fun ensureChatStoreLocked(tabId: String): NativeChatStore {
        chatStores[tabId]?.let { return it }
        val store = chatStoreFactory(_state.value.isLocked, promptQueueStore)
        store.setLocked(_state.value.isLocked)
        store.setAuthenticated(isAuthenticated)
        store.onUnauthorized = onUnauthorized
        pendingLaunchPrompts.remove(tabId)?.let { launch ->
            store.queueInitialPromptForLaunch(
                prompt = launch.text,
                profileId = launch.profileId,
                targetId = tabId,
                attachmentIds = launch.attachmentIds,
            )
        }
        pendingJumpTargets.remove(tabId)?.let { jump ->
            store.requestJumpToTurn(
                profileId = jump.profileId,
                targetId = tabId,
                turnIndex = jump.turnIndex,
                eventId = jump.eventId,
            )
        }
        chatStores[tabId] = store
        observeChatStoreLocked(store, tabId)
        return store
    }

    private fun ensureTerminalStoreLocked(tabId: String): NativeTerminalStore {
        terminalStores[tabId]?.let { return it }
        val store = terminalStoreFactory(_state.value.isLocked)
        store.setLocked(_state.value.isLocked)
        store.setAuthenticated(isAuthenticated)
        store.onUnauthorized = onUnauthorized
        terminalStores[tabId] = store
        observeTerminalStoreLocked(store, tabId)
        return store
    }

    private fun ensureNotesStoresLocked(tabId: String): Pair<NativeNotesBrowserStore, NativeAnnotationsStore> {
        val existingNotes = notesStores[tabId]
        val existingAnn = annotationsStores[tabId]
        if (existingNotes != null && existingAnn != null) return existingNotes to existingAnn
        val notes = existingNotes ?: notesStoreFactory(_state.value.isLocked).also {
            it.setLocked(_state.value.isLocked)
            it.setAuthenticated(isAuthenticated)
            it.onUnauthorized = onUnauthorized
            notesStores[tabId] = it
        }
        val ann = existingAnn ?: annotationsStoreFactory(_state.value.isLocked).also {
            it.setLocked(_state.value.isLocked)
            it.setAuthenticated(isAuthenticated)
            it.onUnauthorized = onUnauthorized
            annotationsStores[tabId] = it
        }
        observeNotesStoreLocked(notes, tabId)
        return notes to ann
    }

    private fun ensureDocWorkspacesStoreLocked(tabId: String): NativeDocWorkspacesStore {
        docWorkspacesStores[tabId]?.let { return it }
        val store = docWorkspacesStoreFactory(_state.value.isLocked)
        store.setLocked(_state.value.isLocked)
        store.setAuthenticated(isAuthenticated)
        store.onUnauthorized = onUnauthorized
        docWorkspacesStores[tabId] = store
        observeDocWorkspacesStoreLocked(store, tabId)
        return store
    }

    private fun observeChatStoreLocked(store: NativeChatStore, tabId: String) {
        val jobs = storeJobs.getOrPut(tabId) { mutableListOf() }
        // Filtered chrome observation: ignores streamTick, timeline text deltas, and draftText!
        jobs.add(
            scope.launch {
                var first = true
                store.state
                    .map { TabChatChromeSignature.from(it) }
                    .distinctUntilChanged()
                    .collect {
                        if (first) {
                            first = false
                        } else {
                            bumpChromeRevision()
                        }
                    }
            },
        )
        // Auto-trim excess connected tabs once eviction-protected state clears.
        jobs.add(
            scope.launch {
                var prevProtected = true
                store.state
                    .map { st ->
                        st.hasInFlightResumeOrInitialPrompt ||
                            (protectsActiveTurnDraftAndQueueFromEviction &&
                                (st.isStreaming ||
                                    st.draftText.trim().isNotEmpty() ||
                                    st.stagedAttachments.isNotEmpty() ||
                                    st.pendingUploadedAttachmentIds.isNotEmpty() ||
                                    st.queuedPrompts.isNotEmpty()))
                    }
                    .distinctUntilChanged()
                    .collect { nowProtected ->
                        if (prevProtected && !nowProtected) {
                            evictExcessConnectedTabsIfNeeded()
                        }
                        prevProtected = nowProtected
                    }
            },
        )
    }

    private fun observeTerminalStoreLocked(store: NativeTerminalStore, tabId: String) {
        val jobs = storeJobs.getOrPut(tabId) { mutableListOf() }
        // Filtered chrome observation: ignores 60–120 Hz PTY bufferRevision updates!
        jobs.add(
            scope.launch {
                var first = true
                store.state
                    .map { TabTerminalChromeSignature.from(it) }
                    .distinctUntilChanged()
                    .collect {
                        if (first) {
                            first = false
                        } else {
                            bumpChromeRevision()
                        }
                    }
            },
        )
    }

    private fun observeNotesStoreLocked(store: NativeNotesBrowserStore, tabId: String) {
        val jobs = storeJobs.getOrPut(tabId) { mutableListOf() }
        jobs.add(
            scope.launch {
                var first = true
                store.state
                    .map { Triple(it.activeVault?.vaultId, it.activeVault?.name, it.activeDocument?.title) }
                    .distinctUntilChanged()
                    .collect {
                        if (first) first = false else bumpChromeRevision()
                    }
            },
        )
    }

    private fun observeDocWorkspacesStoreLocked(store: NativeDocWorkspacesStore, tabId: String) {
        val jobs = storeJobs.getOrPut(tabId) { mutableListOf() }
        jobs.add(
            scope.launch {
                var first = true
                store.state
                    .map { Triple(it.activeWorkspace?.workspaceId, it.activeWorkspace?.name, it.currentFolderPath) }
                    .distinctUntilChanged()
                    .collect {
                        if (first) first = false else bumpChromeRevision()
                    }
            },
        )
    }

    private fun bindFallbackStoreObservations() {
        fallbackJobs.add(
            scope.launch {
                var first = true
                fallbackChatStore.state
                    .map { TabChatChromeSignature.from(it) }
                    .distinctUntilChanged()
                    .collect { if (first) first = false else bumpChromeRevision() }
            },
        )
        fallbackJobs.add(
            scope.launch {
                var first = true
                fallbackTerminalStore.state
                    .map { TabTerminalChromeSignature.from(it) }
                    .distinctUntilChanged()
                    .collect { if (first) first = false else bumpChromeRevision() }
            },
        )
    }

    private fun bumpChromeRevision() {
        _chromeRevision.value = _chromeRevision.value + 1L
    }

    private data class SnapshotOfAllStores(
        val chats: List<NativeChatStore>,
        val terminals: List<NativeTerminalStore>,
        val notes: List<NativeNotesBrowserStore>,
        val annotations: List<NativeAnnotationsStore>,
        val docs: List<NativeDocWorkspacesStore>,
    ) {
        fun wipePooledForSecurityBoundary() {
            chats.forEach { it.disconnectAndWipePreservingSharedDraftStore(saveActiveDraftFirst = false) }
            terminals.forEach { it.disconnectAndWipe() }
            notes.forEach { it.clearAll() }
            annotations.forEach { it.clearAll() }
            docs.forEach { it.clearAll() }
        }
    }
}

/**
 * Process-scoped per-window registry keyed by `windowInstanceId` (mirroring
 * [WorkspaceInspectorStoreRegistry] and [DiffViewerStoreRegistry]) so sibling multi-window
 * Android instances maintain independent open session tab strips while security boundaries
 * (`App Lock`, `logout`, `server switch`, `active-server URL edit`, `server delete`) wipe
 * every window atomically via [wipeAllForSecurityBoundary] (`PA-453`).
 */
class SessionTabStoreRegistry(
    private val chatStoreFactory: (initialLocked: Boolean, promptQueueStore: NativePromptQueueStore) -> NativeChatStore,
    private val terminalStoreFactory: (initialLocked: Boolean) -> NativeTerminalStore,
    private val notesStoreFactory: (initialLocked: Boolean) -> NativeNotesBrowserStore,
    private val annotationsStoreFactory: (initialLocked: Boolean) -> NativeAnnotationsStore,
    private val docWorkspacesStoreFactory: (initialLocked: Boolean) -> NativeDocWorkspacesStore,
    initialLocked: Boolean = false,
    private val maxConnectedTabs: Int = SessionTabLimits.DEFAULT_MAX_CONNECTED_TABS,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
) {
    private val lock = Any()
    private val stores = LinkedHashMap<String, SessionTabStore>()

    @Volatile
    private var isLocked: Boolean = initialLocked

    @Volatile
    private var isAuthenticated: Boolean = true

    val activeWindowCount: Int
        get() = synchronized(lock) { stores.size }

    val locked: Boolean
        get() = isLocked

    fun acquireStore(windowInstanceId: String = "tabs-${UUID.randomUUID()}"): SessionTabStore {
        val replaced: SessionTabStore?
        val created = synchronized(lock) {
            stores[windowInstanceId]?.let { return it }
            val fresh = SessionTabStore(
                chatStoreFactory = chatStoreFactory,
                terminalStoreFactory = terminalStoreFactory,
                notesStoreFactory = notesStoreFactory,
                annotationsStoreFactory = annotationsStoreFactory,
                docWorkspacesStoreFactory = docWorkspacesStoreFactory,
                initialLocked = isLocked,
                maxConnectedTabs = maxConnectedTabs,
                scope = scope,
            ).also { it.setAuthenticated(isAuthenticated) }
            replaced = stores.put(windowInstanceId, fresh)
            fresh
        }
        replaced?.dispose()
        return created
    }

    fun getStore(windowInstanceId: String): SessionTabStore? =
        synchronized(lock) { stores[windowInstanceId] }

    fun releaseStore(windowInstanceId: String) {
        val removed = synchronized(lock) { stores.remove(windowInstanceId) }
        removed?.dispose()
    }

    /** Immediately purges all RAM-only cached transcripts across every pooled window (`PA-466`). */
    fun handleMemoryWarning() {
        val snapshot = synchronized(lock) { stores.values.toList() }
        for (store in snapshot) {
            store.handleMemoryWarning()
        }
        NativeTranscriptMemoryCache.shared.removeAll()
    }

    /**
     * Atomically wipes every open window's tabs, scroll states, drafts, staged attachments,
     * and pooled stores across App Lock, logout, server switch, URL edit, or server delete.
     */
    fun wipeAllForSecurityBoundary(reason: SessionTabSecurityBoundaryReason) {
        val snapshot = synchronized(lock) {
            when (reason) {
                SessionTabSecurityBoundaryReason.APP_LOCK -> isLocked = true
                SessionTabSecurityBoundaryReason.LOGOUT -> isAuthenticated = false
                SessionTabSecurityBoundaryReason.SERVER_SWITCH,
                SessionTabSecurityBoundaryReason.ACTIVE_SERVER_URL_EDIT,
                SessionTabSecurityBoundaryReason.SERVER_DELETE,
                -> Unit
            }
            stores.values.toList()
        }
        for (store in snapshot) {
            when (reason) {
                SessionTabSecurityBoundaryReason.APP_LOCK -> store.setLocked(true)
                SessionTabSecurityBoundaryReason.LOGOUT -> store.setAuthenticated(false)
                SessionTabSecurityBoundaryReason.SERVER_SWITCH,
                SessionTabSecurityBoundaryReason.ACTIVE_SERVER_URL_EDIT,
                -> store.handleServerSwitched()
                SessionTabSecurityBoundaryReason.SERVER_DELETE -> store.handleServerDeleted()
            }
        }
    }

    fun setLocked(locked: Boolean) {
        if (locked) {
            wipeAllForSecurityBoundary(SessionTabSecurityBoundaryReason.APP_LOCK)
            return
        }
        val snapshot = synchronized(lock) {
            isLocked = false
            stores.values.toList()
        }
        snapshot.forEach { it.setLocked(false) }
    }

    fun setAuthenticated(authenticated: Boolean) {
        if (!authenticated) {
            wipeAllForSecurityBoundary(SessionTabSecurityBoundaryReason.LOGOUT)
            return
        }
        val snapshot = synchronized(lock) {
            isAuthenticated = true
            stores.values.toList()
        }
        snapshot.forEach { it.setAuthenticated(true) }
    }

    fun recordNetworkReachability(isOnline: Boolean, profile: ServerProfile? = null) {
        val snapshot = synchronized(lock) { stores.values.toList() }
        snapshot.forEach { it.recordNetworkReachability(isOnline, profile) }
    }

    fun markBrowserHelpResolvedLocally(helpId: String, outcome: NativeBrowserHelpOutcome) {
        val snapshot = synchronized(lock) { stores.values.toList() }
        snapshot.forEach { it.markBrowserHelpResolvedLocally(helpId, outcome) }
    }

    fun stopAllVaultEvents() {
        val snapshot = synchronized(lock) { stores.values.toList() }
        snapshot.forEach { it.stopAllVaultEvents() }
    }
}
