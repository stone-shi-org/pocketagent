package com.shifamily.pocketagent.core

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.net.URLEncoder

/**
 * Active top-level presentation mode when Native Fast-Path mode is enabled vs disabled (PA-387).
 */
sealed class FastPathSurface {
    /** Zero-WebView pure Compose ListDetail Home/Fleet browser + 120 Hz streaming Chat. */
    data object Native : FastPathSurface()

    /** Full pre-warmed Chromium WebView surface (terminals, Notes/Ink, Excalidraw, `/code/`, login). */
    data class WebView(val reason: WebViewHandoffReason) : FastPathSurface()

    val isNative: Boolean
        get() = this is Native

    val isWebView: Boolean
        get() = !isNative
}

/** Explains why the shell is currently presenting WebView so returning to Native Home is seamless. */
enum class WebViewHandoffReason(val wireValue: String) {
    FAST_PATH_DISABLED("fastPathDisabled"),
    AUTH_REQUIRED("authRequired"),
    TERMINAL("terminal"),
    NOTES("notes"),
    FULL_WEB_VIEW("fullWebView"),
    COMPOSE("compose"),
    ROUTE("route"),
}

/** Lifecycle of silent off-screen WebView pre-warming while Native Fast-Path is active. */
enum class FastPathWebWarmupState(val wireValue: String) {
    IDLE("idle"),
    WARMING("warming"),
    READY("ready"),
}

/** Detail selection inside `NativeHomeScreen`'s adaptive ListDetailPane layout. */
sealed class FastPathTargetSelection {
    abstract val id: String
    abstract val hostId: String?
    abstract val displayTitle: String
    abstract val subtitle: String
    abstract val fullWebHashRoute: String
    abstract val diffViewerRequest: DiffViewerOpenRequest?

    data class PlannerChat(
        val chatId: String,
        override val hostId: String?,
        val title: String,
        val workspaceName: String?,
        val skipToolApprovalsEnabled: Boolean = false,
    ) : FastPathTargetSelection() {
        override val id: String = "planner:${hostId ?: "local"}:$chatId"
        override val displayTitle: String
            get() {
                val trimmed = title.trim()
                if (trimmed.isNotEmpty()) return trimmed
                if (!workspaceName.isNullOrBlank()) return workspaceName.trim()
                return "Pocket Agent"
            }
        override val subtitle: String
            get() {
                val base = workspaceName?.takeIf { it.isNotBlank() } ?: "Pocket Agent"
                return hostId?.let { "$it · $base" } ?: base
            }
        override val fullWebHashRoute: String
            get() = FastPathRouteBuilder.plannerChatHash(chatId = chatId, hostId = hostId)
        override val diffViewerRequest: DiffViewerOpenRequest?
            get() {
                if (!NativeChromeValidator.isValidOpaqueId(chatId)) return null
                val safeHost = hostId?.takeIf { NativeChromeValidator.isValidOpaqueId(it) }
                return DiffViewerOpenRequest(
                    sessionId = chatId,
                    hostId = safeHost,
                    kind = DiffViewerTargetKind.PLANNER_CHAT,
                    initialTab = DiffViewerTab.ARTIFACTS,
                )
            }
    }

    data class CodingSession(
        val sessionId: String,
        override val hostId: String?,
        val title: String,
        val agentDisplayName: String,
        val cwd: String?,
        val isLive: Boolean,
        val skipPermissionsEnabled: Boolean = false,
    ) : FastPathTargetSelection() {
        override val id: String = "session:${hostId ?: "local"}:$sessionId"
        override val displayTitle: String
            get() = title.trim().ifEmpty { agentDisplayName }
        override val subtitle: String
            get() {
                val state = if (isLive) "Live" else "Finished"
                val base = "$agentDisplayName · $state"
                return hostId?.let { "$it · $base" } ?: base
            }
        override val fullWebHashRoute: String
            get() = FastPathRouteBuilder.sessionHash(sessionId = sessionId, hostId = hostId)
        override val diffViewerRequest: DiffViewerOpenRequest?
            get() {
                if (!NativeChromeValidator.isValidOpaqueId(sessionId)) return null
                val safeHost = hostId?.takeIf { NativeChromeValidator.isValidOpaqueId(it) }
                return DiffViewerOpenRequest(
                    sessionId = sessionId,
                    hostId = safeHost,
                    kind = DiffViewerTargetKind.SESSION,
                    initialTab = DiffViewerTab.DIFF,
                    transport = DiffViewerSessionTransport.STRUCTURED,
                )
            }
    }

    data class TerminalSession(
        val sessionId: String,
        override val hostId: String?,
        val title: String,
        val agentDisplayName: String = "Shell",
        val cwd: String? = null,
        val isLive: Boolean = true,
        val adopted: Boolean = false,
        val skipPermissionsEnabled: Boolean = false,
    ) : FastPathTargetSelection() {
        override val id: String = "terminal:${hostId ?: "local"}:$sessionId"
        override val displayTitle: String
            get() = title.trim().ifEmpty { agentDisplayName }
        override val subtitle: String
            get() {
                val state = if (isLive) "Live" else "Finished"
                val base = "$agentDisplayName · $state"
                return hostId?.let { "$it · $base" } ?: base
            }
        override val fullWebHashRoute: String
            get() = FastPathRouteBuilder.sessionHash(sessionId = sessionId, hostId = hostId)
        override val diffViewerRequest: DiffViewerOpenRequest?
            get() {
                if (!NativeChromeValidator.isValidOpaqueId(sessionId)) return null
                val safeHost = hostId?.takeIf { NativeChromeValidator.isValidOpaqueId(it) }
                return DiffViewerOpenRequest(
                    sessionId = sessionId,
                    hostId = safeHost,
                    kind = DiffViewerTargetKind.SESSION,
                    initialTab = DiffViewerTab.DIFF,
                    transport = DiffViewerSessionTransport.TERMINAL,
                )
            }
    }

    data class Conversation(
        val conversationId: String,
        override val hostId: String?,
        val title: String,
        val agentDisplayName: String,
        val cwd: String?,
    ) : FastPathTargetSelection() {
        override val id: String = "conv:${hostId ?: "local"}:$conversationId"
        override val displayTitle: String
            get() = title.trim().ifEmpty { agentDisplayName }
        override val subtitle: String
            get() {
                val base = "$agentDisplayName · Transcript"
                return hostId?.let { "$it · $base" } ?: base
            }
        override val fullWebHashRoute: String
            get() = FastPathRouteBuilder.conversationHash(conversationId = conversationId, hostId = hostId)
        override val diffViewerRequest: DiffViewerOpenRequest? = null
    }

    data class NotesVault(
        val vaultId: String,
        override val hostId: String?,
        val name: String,
        val initialNotePath: String? = null,
    ) : FastPathTargetSelection() {
        override val id: String = "vault:${hostId ?: "local"}:$vaultId"
        override val displayTitle: String
            get() = name.trim().ifEmpty { "Notes Vault" }
        override val subtitle: String
            get() = hostId?.let { "$it · Notes Vault" } ?: "Notes Vault"
        override val fullWebHashRoute: String
            get() {
                val note = initialNotePath?.trim()?.takeIf { it.isNotEmpty() }
                return if (note != null) {
                    FastPathRouteBuilder.notesDocumentHash(
                        vaultId = vaultId,
                        notePath = note,
                        hostId = hostId,
                    )
                } else {
                    FastPathRouteBuilder.notesVaultHash(vaultId = vaultId, hostId = hostId)
                }
            }
        override val diffViewerRequest: DiffViewerOpenRequest? = null
    }

    data class DocWorkspace(
        val workspaceId: String,
        override val hostId: String?,
        val name: String,
    ) : FastPathTargetSelection() {
        override val id: String = "docws:${hostId ?: "local"}:$workspaceId"
        override val displayTitle: String
            get() = name.trim().ifEmpty { "Document Workspace" }
        override val subtitle: String
            get() = hostId?.let { "$it · Document Workspace" } ?: "Document Workspace"
        override val fullWebHashRoute: String
            get() = FastPathRouteBuilder.homeHash(hostId = hostId)
        override val diffViewerRequest: DiffViewerOpenRequest? = null
    }

    val isCodingSession: Boolean
        get() = this is CodingSession

    val isPlannerChat: Boolean
        get() = this is PlannerChat

    val isNotesVault: Boolean
        get() = this is NotesVault

    val isDocWorkspace: Boolean
        get() = this is DocWorkspace

    val isTerminalSession: Boolean
        get() = this is TerminalSession

    /**
     * Returns true strictly when this native target matches [payload]'s session, host, and kind
     * identity (building on PA-388's `DiffViewerUiState.matchesRequest`), preventing cross-session
     * Ask Agent delivery.
     */
    fun matchesDiffAskAgentPayload(payload: DiffViewerAskAgentPayload): Boolean {
        val req = diffViewerRequest ?: return false
        return req.sessionId == payload.sessionId &&
            normalizeHostId(req.hostId) == normalizeHostId(payload.hostId) &&
            req.kind == payload.kind
    }

    private fun normalizeHostId(raw: String?): String? = raw?.trim()?.ifEmpty { null }
}

/** Pure hash-route builders matching `apps/web/src/hooks/useHashRoute.ts`. */
object FastPathRouteBuilder {
    fun homeHash(hostId: String? = null): String {
        val safeHost = sanitizeSegment(hostId) ?: return "#/"
        return "#/h/${encodeSegment(safeHost)}"
    }

    fun sessionHash(sessionId: String, hostId: String? = null): String {
        val leaf = "s/${encodeSegment(sessionId)}"
        val safeHost = sanitizeSegment(hostId) ?: return "#/$leaf"
        return "#/h/${encodeSegment(safeHost)}/$leaf"
    }

    fun conversationHash(conversationId: String, hostId: String? = null): String {
        val leaf = "c/${encodeSegment(conversationId)}"
        val safeHost = sanitizeSegment(hostId) ?: return "#/$leaf"
        return "#/h/${encodeSegment(safeHost)}/$leaf"
    }

    fun plannerChatHash(chatId: String, hostId: String? = null): String {
        val leaf = "planner/${encodeSegment(chatId)}"
        val safeHost = sanitizeSegment(hostId) ?: return "#/$leaf"
        return "#/h/${encodeSegment(safeHost)}/$leaf"
    }

    fun notesVaultHash(vaultId: String, hostId: String? = null): String {
        val leaf = "notes/${encodeSegment(vaultId)}"
        val safeHost = sanitizeSegment(hostId) ?: return "#/$leaf"
        return "#/h/${encodeSegment(safeHost)}/$leaf"
    }

    fun notesDocumentHash(vaultId: String, notePath: String, hostId: String? = null): String =
        AttentionInboxRequestBuilder.buildNoteHashRoute(
            vaultId = vaultId,
            notePath = notePath,
            hostId = sanitizeSegment(hostId),
        )

    fun composeHash(cwd: String? = null, hostId: String? = null): String {
        val leaf = if (!cwd.isNullOrEmpty()) "new/${encodeSegment(cwd)}" else "new"
        val safeHost = sanitizeSegment(hostId) ?: return "#/$leaf"
        return "#/h/${encodeSegment(safeHost)}/$leaf"
    }

    fun agentsHash(serverKind: ServerKind, hostId: String? = null): String {
        val safeHost = sanitizeSegment(hostId)
        if (safeHost != null) {
            return "#/h/${encodeSegment(safeHost)}/agents"
        }
        return if (serverKind == ServerKind.HUB) "#/hub/agents" else "#/agents"
    }

    fun browserHash(browserId: String, hostId: String? = null): String {
        val leaf = "browser/${encodeSegment(browserId)}"
        val safeHost = sanitizeSegment(hostId) ?: return "#/$leaf"
        return "#/h/${encodeSegment(safeHost)}/$leaf"
    }

    /**
     * Appends `?turn=<n>&event=<id>` jump parameters to a chat/session hash route
     * matching `apps/web/src/components/TranscriptSearch.tsx` (`PA-411`).
     */
    fun withJumpParams(
        baseHash: String,
        turnIndex: Int?,
        eventId: String?,
    ): String {
        val params = ArrayList<String>(2)
        if (turnIndex != null && turnIndex >= 0) {
            params.add("turn=$turnIndex")
        }
        val trimmedEvent = eventId?.trim()
        if (!trimmedEvent.isNullOrEmpty() && trimmedEvent.none { Character.isISOControl(it) }) {
            params.add("event=${AttentionInboxRequestBuilder.encodeQueryValue(trimmedEvent)}")
        }
        if (params.isEmpty()) return baseHash
        val separator = if ('?' in baseHash) '&' else '?'
        return "$baseHash$separator${params.joinToString("&")}"
    }

    fun classifyWebHandoffReason(hashRoute: String): WebViewHandoffReason {
        val normalized = DeepLinkRouter.normalizeHashRoute(hashRoute) ?: hashRoute
        val withoutHost = if (normalized.startsWith("#/h/")) {
            val after = normalized.removePrefix("#/h/")
            val slash = after.indexOf('/')
            if (slash >= 0) "#${after.substring(slash)}" else "#/"
        } else {
            normalized
        }
        return when {
            withoutHost.startsWith("#/notes/") ||
                withoutHost.startsWith("#/breakout/notes/") ||
                withoutHost.startsWith("#/breakout/ink/") ||
                withoutHost.startsWith("#/hub/notes") -> WebViewHandoffReason.NOTES
            withoutHost.startsWith("#/new") -> WebViewHandoffReason.COMPOSE
            withoutHost.startsWith("#/s/") ||
                withoutHost.startsWith("#/browser/") -> WebViewHandoffReason.FULL_WEB_VIEW
            else -> WebViewHandoffReason.ROUTE
        }
    }

    fun hostPrefix(hostId: String?): String {
        val safe = sanitizeSegment(hostId) ?: return ""
        return "/h/${encodeSegment(safe)}"
    }

    fun sanitizeSegment(raw: String?): String? {
        val trimmed = raw?.trim() ?: return null
        if (trimmed.isEmpty() ||
            trimmed == "." ||
            trimmed == ".." ||
            trimmed.contains('/') ||
            trimmed.contains('\\') ||
            trimmed.contains('?') ||
            trimmed.contains('#') ||
            trimmed.any { it.code < 0x20 || it.code == 0x7F }
        ) {
            return null
        }
        return trimmed
    }

    fun encodeSegment(value: String): String =
        URLEncoder.encode(value, Charsets.UTF_8.name())
            .replace("+", "%20")
            .replace("%7E", "~")
}

/**
 * Persistence seam for ONLY the boolean opt-in Fast-Path preferences.
 * Never persists home lists, chat transcripts, terminal buffers, selections, or secrets.
 */
interface FastPathPreferenceStore {
    /**
     * Returns the explicitly persisted user choice, or `null` when the preference key has never
     * been written (allowing hardware defaults such as Android tablet default-ON to apply while
     * strictly honoring an explicit `false`).
     */
    fun loadEnabledOrNull(): Boolean? = loadEnabled()

    fun loadEnabled(): Boolean
    fun saveEnabled(enabled: Boolean)

    /** Opt-in Native PTY Terminal preference (defaults `true` when Fast-Path is enabled, PA-407). */
    fun loadNativeTerminalEnabled(): Boolean = true

    fun saveNativeTerminalEnabled(enabled: Boolean) {}
}

class InMemoryFastPathPreferenceStore(
    initialEnabled: Boolean? = null,
    initialNativeTerminalEnabled: Boolean = true,
) : FastPathPreferenceStore {
    @Volatile
    private var enabled: Boolean? = initialEnabled

    @Volatile
    private var nativeTerminalEnabled: Boolean = initialNativeTerminalEnabled

    override fun loadEnabledOrNull(): Boolean? = enabled

    override fun loadEnabled(): Boolean = enabled ?: false

    override fun saveEnabled(enabled: Boolean) {
        this.enabled = enabled
    }

    override fun loadNativeTerminalEnabled(): Boolean = nativeTerminalEnabled

    override fun saveNativeTerminalEnabled(enabled: Boolean) {
        this.nativeTerminalEnabled = enabled
    }
}

/** Immutable snapshot published by [FastPathRouter]. */
data class FastPathRouterState(
    val isFastPathEnabled: Boolean = false,
    val isNativeTerminalEnabled: Boolean = true,
    val activeSurface: FastPathSurface = FastPathSurface.WebView(WebViewHandoffReason.FAST_PATH_DISABLED),
    val selectedTarget: FastPathTargetSelection? = null,
    /** True when the full-width 120 Hz Native Agent Mission Control Kanban board is active (`PA-406`). */
    val isShowingMissionControl: Boolean = false,
    val warmupState: FastPathWebWarmupState = FastPathWebWarmupState.IDLE,
    val isLocked: Boolean = false,
) {
    /** True when the pure Compose Home/Chat/Terminal surface should be presented on top. */
    val shouldShowNativeSurface: Boolean
        get() = isFastPathEnabled &&
            activeSurface.isNative &&
            AppLockPolicy.allowsFastPathPresentation(isLocked = isLocked)

    /**
     * True when PTY terminal sessions should open in the 120 Hz native Compose/Canvas renderer
     * instead of handing off to WebView `xterm.js` (PA-407, mirroring iOS PA-394).
     */
    val shouldUseNativeTerminal: Boolean
        get() = isFastPathEnabled &&
            isNativeTerminalEnabled &&
            AppLockPolicy.allowsNativeTerminalPresentation(isLocked = isLocked)

    /**
     * True once Chromium WebView should be mounted in the hierarchy:
     * immediately when fast-path is OFF or handing off to WebView;
     * deferred until after frame 1 (`beginDeferredWebViewPrewarm`) when cold-starting in fast-path mode.
     */
    val shouldMountWebView: Boolean
        get() = if (!isFastPathEnabled || activeSurface.isWebView) {
            true
        } else {
            warmupState != FastPathWebWarmupState.IDLE
        }

    /** True when WebView is mounted off-screen solely for silent pre-warming. */
    val isPrewarmingOffscreen: Boolean
        get() = shouldShowNativeSurface && warmupState != FastPathWebWarmupState.IDLE

    /**
     * True when a compact "Native Home" return pill should be available while viewing
     * a terminal, Notes vault, or full web view launched from fast-path mode.
     */
    val canReturnToNativeHome: Boolean
        get() {
            if (!isFastPathEnabled || isLocked) return false
            val webSurface = activeSurface as? FastPathSurface.WebView ?: return false
            return webSurface.reason != WebViewHandoffReason.FAST_PATH_DISABLED &&
                webSurface.reason != WebViewHandoffReason.AUTH_REQUIRED
        }
}

/**
 * Router coordinating zero-WebView cold-start native Compose Home & Chat alongside silent
 * off-screen Chromium WebView pre-warming (`PA-387`, tablet default-ON in `PA-454`).
 *
 * Privacy & App Lock invariants:
 * - Persists **only** the single boolean `isFastPathEnabled` preference (distinguishing unset
 *   from explicit `false`; defaults ON for Android tablets only via [defaultFastPathEnabled],
 *   default OFF for phones, foldables, and non-tablet devices).
 *   Never persists home lists, transcripts, session titles, or chat selections.
 * - Strictly obeys [AppLockPolicy]: hides and clears in-memory selection while locked,
 *   on logout, or on server switch/deletion, and refuses interactive native routing while locked.
 */
class FastPathRouter(
    private val preferenceStore: FastPathPreferenceStore = InMemoryFastPathPreferenceStore(),
    initialLocked: Boolean = false,
    startInWebView: Boolean = false,
    defaultEnabled: Boolean = false,
) {
    private val lock = Any()
    private val _state: MutableStateFlow<FastPathRouterState>

    val state: StateFlow<FastPathRouterState>
        get() = _state.asStateFlow()

    val currentState: FastPathRouterState
        get() = _state.value

    init {
        val enabled = preferenceStore.loadEnabledOrNull() ?: defaultEnabled
        val nativeTerminalEnabled = preferenceStore.loadNativeTerminalEnabled()
        val initialSurface = if (startInWebView) {
            FastPathSurface.WebView(
                if (enabled) WebViewHandoffReason.ROUTE else WebViewHandoffReason.FAST_PATH_DISABLED,
            )
        } else if (enabled) {
            FastPathSurface.Native
        } else {
            FastPathSurface.WebView(WebViewHandoffReason.FAST_PATH_DISABLED)
        }
        _state = MutableStateFlow(
            FastPathRouterState(
                isFastPathEnabled = enabled,
                isNativeTerminalEnabled = nativeTerminalEnabled,
                activeSurface = initialSurface,
                selectedTarget = null,
                warmupState = FastPathWebWarmupState.IDLE,
                isLocked = initialLocked,
            ),
        )
    }

    /** Toggles the opt-in Native PTY Terminal renderer on or off at any time (PA-407). */
    fun setNativeTerminalEnabled(enabled: Boolean) = synchronized(lock) {
        val cur = _state.value
        if (cur.isNativeTerminalEnabled == enabled) return@synchronized
        preferenceStore.saveNativeTerminalEnabled(enabled)
        _state.value = cur.copy(
            isNativeTerminalEnabled = enabled,
            selectedTarget = if (!enabled && cur.selectedTarget?.isTerminalSession == true) null else cur.selectedTarget,
        )
    }

    /** Toggles opt-in Native Fast-Path mode on or off at any time (from `ServerSwitcherSheet`). */
    fun setFastPathEnabled(enabled: Boolean) = synchronized(lock) {
        val cur = _state.value
        if (cur.isFastPathEnabled == enabled) return@synchronized
        preferenceStore.saveEnabled(enabled)
        _state.value = if (enabled) {
            cur.copy(
                isFastPathEnabled = true,
                activeSurface = if (!cur.isLocked) FastPathSurface.Native else cur.activeSurface,
            )
        } else {
            cur.copy(
                isFastPathEnabled = false,
                selectedTarget = null,
                isShowingMissionControl = false,
                activeSurface = FastPathSurface.WebView(WebViewHandoffReason.FAST_PATH_DISABLED),
            )
        }
    }

    /** Opens the full-width native 120 Hz Agent Mission Control Kanban board (`PA-406`). */
    fun openMissionControl() = synchronized(lock) {
        val cur = _state.value
        if (!cur.isFastPathEnabled || !AppLockPolicy.allowsMissionControlPresentation(isLocked = cur.isLocked)) {
            return@synchronized
        }
        _state.value = cur.copy(
            activeSurface = FastPathSurface.Native,
            isShowingMissionControl = true,
        )
    }

    /** Closes Mission Control and returns to the Native Home sidebar/detail view (`PA-406`). */
    fun closeMissionControl() = synchronized(lock) {
        val cur = _state.value
        if (!cur.isShowingMissionControl) return@synchronized
        _state.value = cur.copy(isShowingMissionControl = false)
    }

    /**
     * Invoked after the first Compose fast-path frame has rendered so `PocketWebView`
     * begins pre-warming silently off-screen without blocking cold-start frame 0.
     */
    fun beginDeferredWebViewPrewarm(hasActiveProfile: Boolean) = synchronized(lock) {
        val cur = _state.value
        if (!hasActiveProfile || cur.isLocked) return@synchronized
        if (cur.warmupState == FastPathWebWarmupState.IDLE) {
            _state.value = cur.copy(warmupState = FastPathWebWarmupState.WARMING)
        }
    }

    /** Called by `RootShellScreen` once the WebView initial document has finished painting. */
    fun markWebViewReady() = synchronized(lock) {
        val cur = _state.value
        if (cur.warmupState != FastPathWebWarmupState.READY) {
            _state.value = cur.copy(warmupState = FastPathWebWarmupState.READY)
        }
    }

    /** Selects a Pocket Agent chat or structured coding session in the adaptive ListDetail layout. */
    fun selectNativeTarget(target: FastPathTargetSelection?) = synchronized(lock) {
        val cur = _state.value
        if (!AppLockPolicy.allowsFastPathPresentation(isLocked = cur.isLocked)) {
            _state.value = cur.copy(selectedTarget = null, isShowingMissionControl = false)
            return@synchronized
        }
        _state.value = cur.copy(
            selectedTarget = target,
            isShowingMissionControl = if (target != null) false else cur.isShowingMissionControl,
            activeSurface = if (cur.isFastPathEnabled) FastPathSurface.Native else cur.activeSurface,
        )
    }

    /** Transitions immediately into the pre-warmed WebView surface. */
    fun handoffToWebView(reason: WebViewHandoffReason) = synchronized(lock) {
        val cur = _state.value
        if (reason != WebViewHandoffReason.AUTH_REQUIRED &&
            reason != WebViewHandoffReason.FAST_PATH_DISABLED &&
            !AppLockPolicy.allowsFastPathPresentation(isLocked = cur.isLocked)
        ) {
            return@synchronized
        }
        val nextWarmup = if (cur.warmupState == FastPathWebWarmupState.IDLE) {
            FastPathWebWarmupState.WARMING
        } else {
            cur.warmupState
        }
        _state.value = cur.copy(
            warmupState = nextWarmup,
            isShowingMissionControl = false,
            activeSurface = FastPathSurface.WebView(reason),
        )
    }

    /** Returns from a WebView handoff (terminal, Notes, Full View) back to Native Home/Chat. */
    fun returnToNativeHome() = synchronized(lock) {
        val cur = _state.value
        if (!cur.isFastPathEnabled || !AppLockPolicy.allowsFastPathPresentation(isLocked = cur.isLocked)) {
            return@synchronized
        }
        _state.value = cur.copy(activeSurface = FastPathSurface.Native)
    }

    /**
     * Invoked when any native API call receives HTTP 401 (or lacks a session cookie)
     * so the user signs in via the real WebView login / passkey flow.
     */
    fun handleUnauthorizedHandoff() = synchronized(lock) {
        val cur = _state.value
        val nextWarmup = if (cur.warmupState == FastPathWebWarmupState.IDLE) {
            FastPathWebWarmupState.WARMING
        } else {
            cur.warmupState
        }
        _state.value = cur.copy(
            selectedTarget = null,
            isShowingMissionControl = false,
            warmupState = nextWarmup,
            activeSurface = FastPathSurface.WebView(WebViewHandoffReason.AUTH_REQUIRED),
        )
    }

    /** Syncs authentication changes reported by WebView (`SetAuthenticated`). */
    fun handleAuthenticatedChanged(authenticated: Boolean) = synchronized(lock) {
        val cur = _state.value
        if (!authenticated) {
            _state.value = cur.copy(
                selectedTarget = null,
                isShowingMissionControl = false,
                activeSurface = if (cur.isFastPathEnabled) {
                    FastPathSurface.WebView(WebViewHandoffReason.AUTH_REQUIRED)
                } else {
                    cur.activeSurface
                },
            )
        } else if (cur.isFastPathEnabled &&
            !cur.isLocked &&
            cur.activeSurface == FastPathSurface.WebView(WebViewHandoffReason.AUTH_REQUIRED)
        ) {
            _state.value = cur.copy(activeSurface = FastPathSurface.Native)
        }
    }

    /** Enforces [AppLockPolicy] on lock/unlock transitions. */
    fun setLocked(locked: Boolean) = synchronized(lock) {
        val cur = _state.value
        _state.value = cur.copy(
            isLocked = locked,
            selectedTarget = if (locked) null else cur.selectedTarget,
            isShowingMissionControl = if (locked) false else cur.isShowingMissionControl,
        )
    }

    /** Clears transient in-memory routing state when switching servers. */
    fun handleServerSwitched() = synchronized(lock) {
        val cur = _state.value
        _state.value = cur.copy(
            selectedTarget = null,
            isShowingMissionControl = false,
            warmupState = FastPathWebWarmupState.IDLE,
            activeSurface = if (cur.isFastPathEnabled) {
                FastPathSurface.Native
            } else {
                FastPathSurface.WebView(WebViewHandoffReason.FAST_PATH_DISABLED)
            },
        )
    }

    /** Clears transient in-memory routing state when deleting a server. */
    fun handleServerDeleted(remainingEmpty: Boolean) = synchronized(lock) {
        val cur = _state.value
        _state.value = cur.copy(
            selectedTarget = null,
            isShowingMissionControl = false,
            warmupState = FastPathWebWarmupState.IDLE,
            activeSurface = if (remainingEmpty || !cur.isFastPathEnabled) {
                FastPathSurface.WebView(WebViewHandoffReason.FAST_PATH_DISABLED)
            } else {
                FastPathSurface.Native
            },
        )
    }

    companion object {
        const val PREFS_FILE_NAME: String = "pocketagent_fast_path_prefs"
        const val PREF_KEY_ENABLED: String = "fast_path_enabled_v1"
        const val PREF_KEY_NATIVE_TERMINAL_ENABLED: String = "native_terminal_enabled_v1"

        /**
         * Defaults Native Fast-Path Home & Chat to ON for Android tablets only (`PA-454`).
         * Phones, foldables, and non-tablet devices remain default OFF unless opted in.
         */
        fun defaultFastPathEnabled(formFactor: DeviceFormFactor): Boolean =
            formFactor == DeviceFormFactor.TABLET
    }
}

/**
 * Pure-JVM routing outcome for a line-level Diff Viewer **Ask Agent** action (`PA-387` + `PA-388`).
 * Never auto-sends; never routes into a mismatched chat or a hidden off-screen WebView.
 */
sealed class FastPathAskAgentResolution {
    /** Active native chat matches the diff's `(sessionId, hostId, kind)` -> pre-fill in place. */
    data object PrefillActiveNativeComposer : FastPathAskAgentResolution()

    /**
     * Fast-Path native surface is active, the matching chat is not currently open, and a matching
     * native structured session / Pocket Agent chat exists in Home -> select it and stage a
     * single-use target-bound pre-fill (never auto-sending).
     */
    data class OpenMatchingNativeTargetAndPrefill(
        val target: FastPathTargetSelection,
    ) : FastPathAskAgentResolution()

    /** Fast-Path native surface is not shown (WebView is visible) -> dispatch to WebView. */
    data object DispatchToVisibleWebView : FastPathAskAgentResolution()

    /** Locked, or Fast-Path is showing and no matching native composer can be opened. */
    data class Unavailable(val reason: String) : FastPathAskAgentResolution()
}

/**
 * Pure-JVM matcher deciding how `NativeDiffViewerScreen`'s **Ask Agent** action should be
 * delivered without ever pre-filling the wrong chat or dispatching to a hidden WebView.
 */
object FastPathAskAgentRouter {
    fun resolve(
        isLocked: Boolean,
        fastPathState: FastPathRouterState,
        chatTarget: FastPathTargetSelection?,
        homeState: NativeHomeUiState,
        payload: DiffViewerAskAgentPayload,
    ): FastPathAskAgentResolution {
        if (isLocked || !AppLockPolicy.allowsDiffViewerPresentation(isLocked = isLocked)) {
            return FastPathAskAgentResolution.Unavailable("Unlock PocketAgent to ask the agent.")
        }
        if (!fastPathState.shouldShowNativeSurface) {
            return FastPathAskAgentResolution.DispatchToVisibleWebView
        }
        val selected = fastPathState.selectedTarget
        if (selected != null &&
            chatTarget != null &&
            selected.id == chatTarget.id &&
            selected.matchesDiffAskAgentPayload(payload) &&
            chatTarget.matchesDiffAskAgentPayload(payload)
        ) {
            return FastPathAskAgentResolution.PrefillActiveNativeComposer
        }
        val matchingTarget = findMatchingNativeTarget(homeState, payload)
        if (matchingTarget != null) {
            return FastPathAskAgentResolution.OpenMatchingNativeTargetAndPrefill(matchingTarget)
        }
        return FastPathAskAgentResolution.Unavailable(
            "Open this session's chat first to pre-fill Ask Agent — or copy the line.",
        )
    }

    fun findMatchingNativeTarget(
        homeState: NativeHomeUiState,
        payload: DiffViewerAskAgentPayload,
    ): FastPathTargetSelection? {
        if (homeState.isLocked) return null
        val targetHost = payload.hostId?.trim()?.ifEmpty { null }
        return when (payload.kind) {
            DiffViewerTargetKind.SESSION -> {
                homeState.sessions.firstOrNull { s ->
                    s.sessionId == payload.sessionId &&
                        s.hostId?.trim()?.ifEmpty { null } == targetHost &&
                        !s.isTerminal
                }?.nativeChatTarget ?: homeState.projects.asSequence()
                    .flatMap { project ->
                        project.chats.asSequence() +
                            project.worktrees.asSequence().flatMap { wt -> wt.chats.asSequence() }
                    }
                    .firstOrNull { c ->
                        c.sessionId == payload.sessionId &&
                            c.hostId?.trim()?.ifEmpty { null } == targetHost &&
                            !c.isTerminal
                    }?.nativeChatTarget
            }

            DiffViewerTargetKind.PLANNER_CHAT -> {
                homeState.plannerChats.firstOrNull { c ->
                    c.chatId == payload.sessionId &&
                        c.hostId?.trim()?.ifEmpty { null } == targetHost
                }?.nativeChatTarget
            }
        }
    }
}
