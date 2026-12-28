package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.abs
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt

// ---- Browser Help Resolution Outcome ----

sealed class NativeBrowserHelpResolutionOutcome {
    data class Resolved(val chatId: String?) : NativeBrowserHelpResolutionOutcome()
    data object DeniedWhileLocked : NativeBrowserHelpResolutionOutcome()
    data object RequiresExplicitUserAction : NativeBrowserHelpResolutionOutcome()
    data object NotConfigured : NativeBrowserHelpResolutionOutcome()
    data class Failed(val message: String) : NativeBrowserHelpResolutionOutcome()
}

/**
 * Strictly memory-only immutable UI state snapshot emitted by [NativeBrowserStore].
 * Raw JPEG bytes live separately in the store's single-frame zeroable buffer behind
 * [NativeBrowserStore.withCurrentFrame] so bytes are never copied into logs/snapshots.
 */
data class NativeBrowserUiState(
    val activeRequest: NativeBrowserOpenRequest? = null,
    val connectionState: NativeBrowserConnectionState = NativeBrowserConnectionState.DISCONNECTED,
    val browserInfo: NativeBrowserInfo? = null,
    val sandboxAvailable: Boolean? = null,
    val hasFrame: Boolean = false,
    val frameSequence: Long = 0L,
    val currentFrameMetadata: NativeBrowserScreencastMetadata? = null,
    val currentFrameByteCount: Int = 0,
    val tabs: List<NativeBrowserTab> = emptyList(),
    val currentUrl: String = "",
    val pageTitle: String = "",
    val pendingHelp: List<NativeBrowserHelpPending> = emptyList(),
    val activeDialog: NativeBrowserDialogState? = null,
    val isRemoteEditable: Boolean = false,
    val agentActivityNotice: Boolean = false,
    val agentControlActive: Boolean = false,
    val agentControlTool: String? = null,
    val lastClipboardText: String? = null,
    val lastClipboardTruncated: Boolean = false,
    val errorMessage: String? = null,
    val fatalError: NativeBrowserError? = null,
    val requiresWebLogin: Boolean = false,
    val isLocked: Boolean = false,
    val isResolvingHelp: Boolean = false,
    val isStoppingBrowser: Boolean = false,
    val reconnectAttempt: Int = 0,
    val zoomScale: Double = NativeBrowserProtocolConstants.MIN_ZOOM_SCALE,
    val panOffset: NativeBrowserPoint = NativeBrowserPoint.ZERO,
    val availableBrowsers: List<NativeBrowserInfo> = emptyList(),
    val browsersAvailable: Boolean = true,
    val unavailableReason: String? = null,
    val isLoadingList: Boolean = false,
) {
    val displayLabel: String
        get() = browserInfo?.label?.takeIf { it.isNotEmpty() }
            ?: activeRequest?.label?.takeIf { it.isNotEmpty() }
            ?: activeRequest?.browserId
            ?: "Shared Browser"

    val hasActiveHelpRequest: Boolean
        get() = pendingHelp.isNotEmpty()

    val primaryHelpRequest: NativeBrowserHelpPending?
        get() {
            val initialId = activeRequest?.initialHelpId
            if (!initialId.isNullOrEmpty()) {
                pendingHelp.firstOrNull { it.helpId == initialId }?.let { return it }
            }
            return pendingHelp.firstOrNull()
        }

    override fun toString(): String =
        "NativeBrowserUiState(browser=${activeRequest?.browserId}, state=$connectionState, " +
            "hasFrame=$hasFrame, seq=$frameSequence, locked=$isLocked, " +
            "pendingHelp=${pendingHelp.size}, clipboardChars=${lastClipboardText?.length ?: 0})"
}

/**
 * Strictly memory-only observable store driving `NativeBrowserScreen` (`PA-412`, mirroring iOS PA-400).
 *
 * Security, privacy & anti-bypass invariants:
 * - **Bounded single-frame buffer in RAM only**: retains at most one decoded [NativeBrowserFrame]
 *   at a time. Previous frame bytes are zeroed in place when replaced, and frames are NEVER
 *   written to disk, SharedPreferences, cache, or logs.
 * - **Immediate wipe**: [disconnectAndWipe] closes the WebSocket, cancels pending reconnects,
 *   zeroes the single-frame JPEG `ByteArray` in place, and clears tabs, URL, pending handoffs,
 *   dialog state, and clipboard buffer immediately on dismiss, backgrounding while locked,
 *   App Lock, logout, server switch, or server delete, advancing a monotonic `stateGeneration`
 *   so stale async callbacks are discarded.
 * - **Serial FIFO outbound input queue**: each active connection owns one unbounded [Channel]
 *   drained sequentially by a single coroutine so pointer/key/text frames never reorder.
 * - **Explicit manual interactions only**: every pointer, scroll, keyboard, navigation, dialog,
 *   and "Done — Hand Back to Agent" action requires `explicitUserAction == true` and unlocked
 *   state. Never automates CAPTCHAs, logins, or clicks on behalf of the user.
 */
class NativeBrowserStore(
    private val service: NativeBrowserService,
    initialLocked: Boolean = false,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
    private val reconnectDelayMsProvider: (Int) -> Long = Companion::defaultReconnectDelayMs,
) {
    private val stateLock = Any()
    private val frameLock = Any()

    private val _state = MutableStateFlow(NativeBrowserUiState(isLocked = initialLocked))
    val state: StateFlow<NativeBrowserUiState> = _state.asStateFlow()
    val currentState: NativeBrowserUiState get() = _state.value

    @Volatile
    var onUnauthorized: (() -> Unit)? = null

    @Volatile
    var onHelpResolved: ((helpId: String, outcome: NativeBrowserHelpOutcome) -> Unit)? = null

    private var activeFrame: NativeBrowserFrame? = null
    private var activeProfile: ServerProfile? = null
    private var activeSocket: NativeBrowserSocket? = null
    private var outboundChannel: Channel<String>? = null
    private var outboundDrainJob: Job? = null
    private var connectJob: Job? = null
    private var reconnectJob: Job? = null
    private var agentActivityResetJob: Job? = null
    private var hasReceivedServerHandshake: Boolean = false
    private var stateGeneration: Long = 0L
    private var activeConnectionId: Long = 0L
    private var isViewerVisible: Boolean = true
    private var lastViewportSize: NativeBrowserSize = NativeBrowserSize(390.0, 640.0)
    private var lastDeviceScaleFactor: Double = 2.0
    private var lastIsMobile: Boolean = true

    private class TeardownResources(
        val socket: NativeBrowserSocket? = null,
        val outboundChannel: Channel<String>? = null,
        val outboundDrainJob: Job? = null,
        val connectJob: Job? = null,
        val reconnectJob: Job? = null,
        val agentActivityResetJob: Job? = null,
    ) {
        fun release() {
            reconnectJob?.cancel()
            connectJob?.cancel()
            agentActivityResetJob?.cancel()
            outboundChannel?.close()
            outboundDrainJob?.cancel()
            try {
                socket?.close()
            } catch (_: Exception) {
            }
        }
    }

    // ---- Single-Frame Memory-Only Buffer Access ----

    /**
     * Synchronously reads the active single-frame JPEG buffer under [frameLock] while
     * preventing concurrent replacement or wipe from zeroing bytes mid-decode.
     * Returns `null` when locked or no frame is buffered.
     */
    fun <T> withCurrentFrame(
        block: (sequence: Long, jpegData: ByteArray, metadata: NativeBrowserScreencastMetadata) -> T,
    ): T? {
        if (_state.value.isLocked) return null
        synchronized(frameLock) {
            if (_state.value.isLocked) return null
            val frame = activeFrame ?: return null
            return block(frame.sequence, frame.jpegData, frame.metadata)
        }
    }

    val hasActiveFrameBuffer: Boolean
        get() = synchronized(frameLock) { activeFrame != null }

    internal fun activeFrameByteArrayForTest(): ByteArray? =
        synchronized(frameLock) { activeFrame?.jpegData }

    private fun wipeFrameBufferLocked() {
        synchronized(frameLock) {
            activeFrame?.wipe()
            activeFrame = null
        }
    }

    private fun replaceFrameBuffer(sequence: Long, jpegData: ByteArray, metadata: NativeBrowserScreencastMetadata) {
        synchronized(frameLock) {
            val prev = activeFrame
            activeFrame = NativeBrowserFrame(sequence = sequence, jpegData = jpegData, metadata = metadata)
            prev?.wipe()
        }
    }

    // ---- Privacy Wipes & Lifecycle ----

    /**
     * Immediately tears down any live WebSocket, cancels pending reconnects, zeroes
     * the single-frame JPEG buffer in place, and clears all session state from RAM.
     */
    fun disconnectAndWipe() {
        val resources = synchronized(stateLock) {
            disconnectAndWipeLocked(keepLocked = _state.value.isLocked, markRequiresWebLogin = false)
        }
        resources.release()
    }

    fun clearAll() = disconnectAndWipe()

    fun setLocked(locked: Boolean) {
        val resources = synchronized(stateLock) {
            if (locked) {
                disconnectAndWipeLocked(keepLocked = true, markRequiresWebLogin = false)
            } else {
                if (_state.value.isLocked) {
                    _state.value = _state.value.copy(isLocked = false)
                }
                null
            }
        }
        resources?.release()
    }

    /**
     * Called when the activity/app transitions to background. Always pauses screencast
     * streaming; when locked (or App Lock activates on background), immediately zeroes
     * and wipes the frame buffer.
     */
    fun handleSceneBackgrounded(isLockedNow: Boolean) {
        if (isLockedNow || _state.value.isLocked) {
            setLocked(true)
            return
        }
        setVisible(false)
    }

    fun setAuthenticated(authenticated: Boolean) {
        val resources = synchronized(stateLock) {
            if (!authenticated) {
                disconnectAndWipeLocked(keepLocked = _state.value.isLocked, markRequiresWebLogin = true)
            } else {
                if (_state.value.requiresWebLogin) {
                    _state.value = _state.value.copy(requiresWebLogin = false)
                }
                null
            }
        }
        resources?.release()
    }

    fun handleServerSwitched() = disconnectAndWipe()

    fun handleServerDeleted() = disconnectAndWipe()

    private fun disconnectAndWipeLocked(
        keepLocked: Boolean,
        markRequiresWebLogin: Boolean,
        connectionState: NativeBrowserConnectionState = NativeBrowserConnectionState.DISCONNECTED,
        fatalError: NativeBrowserError? = null,
        errorMessage: String? = null,
    ): TeardownResources {
        stateGeneration += 1L
        activeConnectionId += 1L
        val resources = TeardownResources(
            socket = activeSocket,
            outboundChannel = outboundChannel,
            outboundDrainJob = outboundDrainJob,
            connectJob = connectJob,
            reconnectJob = reconnectJob,
            agentActivityResetJob = agentActivityResetJob,
        )
        activeSocket = null
        outboundChannel = null
        outboundDrainJob = null
        connectJob = null
        reconnectJob = null
        agentActivityResetJob = null
        hasReceivedServerHandshake = false
        activeProfile = null
        wipeFrameBufferLocked()

        _state.value = NativeBrowserUiState(
            isLocked = keepLocked,
            requiresWebLogin = markRequiresWebLogin,
            connectionState = connectionState,
            fatalError = fatalError,
            errorMessage = errorMessage,
        )
        return resources
    }

    // ---- REST Browser Discovery & Lifecycle ----

    suspend fun refreshBrowserList(
        profile: ServerProfile?,
        hostId: String?,
    ) {
        val (resolvedProfile, startGen) = synchronized(stateLock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeBrowserNetworkActivity(isLocked = cur.isLocked) ||
                !AppLockPolicy.allowsNativeBrowserPresentation(isLocked = cur.isLocked) ||
                profile == null
            ) {
                _state.value = cur.copy(availableBrowsers = emptyList(), isLoadingList = false)
                return
            }
            _state.value = cur.copy(isLoadingList = true)
            profile to stateGeneration
        }

        try {
            val response = service.listBrowsers(profile = resolvedProfile, hostId = hostId)
            synchronized(stateLock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return
                _state.value = cur.copy(
                    isLoadingList = false,
                    browsersAvailable = response.available,
                    unavailableReason = response.unavailableReason,
                    sandboxAvailable = response.sandbox,
                    availableBrowsers = response.browsers,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeBrowserError.Unauthorized) {
            handleUnauthorizedRest(startGen)
        } catch (err: Exception) {
            synchronized(stateLock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return
                _state.value = cur.copy(
                    isLoadingList = false,
                    errorMessage = (err as? NativeBrowserError)?.userMessage
                        ?: err.message?.ifBlank { null }
                        ?: "Could not load shared browsers.",
                )
            }
        }
    }

    suspend fun startBrowser(
        profile: ServerProfile,
        hostId: String?,
        browserId: String,
    ): NativeBrowserInfo? {
        val startGen = synchronized(stateLock) {
            if (!AppLockPolicy.allowsNativeBrowserNetworkActivity(isLocked = _state.value.isLocked)) {
                return null
            }
            stateGeneration
        }
        return try {
            val info = service.startBrowser(profile = profile, hostId = hostId, browserId = browserId)
            synchronized(stateLock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return null
                if (cur.activeRequest?.browserId == browserId) {
                    _state.value = cur.copy(browserInfo = info)
                }
            }
            info
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: NativeBrowserError.Unauthorized) {
            handleUnauthorizedRest(startGen)
            null
        } catch (err: Exception) {
            synchronized(stateLock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(
                        errorMessage = (err as? NativeBrowserError)?.userMessage
                            ?: err.message?.ifBlank { null }
                            ?: "Could not start shared browser.",
                    )
                }
            }
            null
        }
    }

    suspend fun stopActiveBrowser(explicitUserAction: Boolean): Boolean {
        if (!explicitUserAction) return false
        val (profile, request, startGen) = synchronized(stateLock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeBrowserNetworkActivity(isLocked = cur.isLocked)) {
                return false
            }
            val p = activeProfile ?: return false
            val r = cur.activeRequest ?: return false
            if (cur.pendingHelp.isNotEmpty()) {
                _state.value = cur.copy(errorMessage = NativeBrowserError.HelpPending().userMessage)
                return false
            }
            _state.value = cur.copy(isStoppingBrowser = true)
            Triple(p, r, stateGeneration)
        }

        return try {
            service.stopBrowser(profile = profile, hostId = request.hostId, browserId = request.browserId)
            val resources = synchronized(stateLock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return false
                disconnectAndWipeLocked(keepLocked = false, markRequiresWebLogin = false)
            }
            resources.release()
            true
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: NativeBrowserError.Unauthorized) {
            handleUnauthorizedRest(startGen)
            false
        } catch (err: Exception) {
            synchronized(stateLock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen) {
                    _state.value = cur.copy(
                        isStoppingBrowser = false,
                        errorMessage = (err as? NativeBrowserError)?.userMessage
                            ?: err.message?.ifBlank { null }
                            ?: "Could not stop shared browser.",
                    )
                }
            }
            false
        }
    }

    private fun handleUnauthorizedRest(startGen: Long) {
        val (resources, notify) = synchronized(stateLock) {
            val cur = _state.value
            if (cur.isLocked || stateGeneration != startGen) return
            val res = disconnectAndWipeLocked(
                keepLocked = false,
                markRequiresWebLogin = true,
                connectionState = NativeBrowserConnectionState.CLOSED,
                fatalError = NativeBrowserError.Unauthorized,
                errorMessage = NativeBrowserError.Unauthorized.userMessage,
            )
            res to onUnauthorized
        }
        resources.release()
        notify?.invoke()
    }

    // ---- WebSocket Connect & Reconnect ----

    fun connect(
        profile: ServerProfile,
        request: NativeBrowserOpenRequest,
        viewportSize: NativeBrowserSize,
        deviceScaleFactor: Double = 2.0,
        isMobile: Boolean = true,
    ) {
        val resources = synchronized(stateLock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeBrowserPresentation(isLocked = cur.isLocked) ||
                !AppLockPolicy.allowsNativeBrowserNetworkActivity(isLocked = cur.isLocked)
            ) {
                return@synchronized disconnectAndWipeLocked(keepLocked = cur.isLocked, markRequiresWebLogin = false)
            }
            if (!NativeBrowserIdValidator.isValid(request.browserId)) {
                return@synchronized disconnectAndWipeLocked(
                    keepLocked = false,
                    markRequiresWebLogin = false,
                    connectionState = NativeBrowserConnectionState.CLOSED,
                    fatalError = NativeBrowserError.InvalidBrowserId,
                    errorMessage = NativeBrowserError.InvalidBrowserId.userMessage,
                )
            }

            // Tear down prior connection and zero previous frame bytes before reconnecting.
            val prev = disconnectAndWipeLocked(keepLocked = false, markRequiresWebLogin = false)
            activeProfile = profile
            isViewerVisible = true
            if (viewportSize.width >= NativeBrowserProtocolConstants.MIN_VIEWPORT_DIMENSION &&
                viewportSize.height >= NativeBrowserProtocolConstants.MIN_VIEWPORT_DIMENSION
            ) {
                lastViewportSize = viewportSize
            }
            val safeScale = if (deviceScaleFactor.isFinite()) deviceScaleFactor else 1.0
            lastDeviceScaleFactor = safeScale.coerceIn(
                NativeBrowserProtocolConstants.MIN_DEVICE_SCALE_FACTOR,
                NativeBrowserProtocolConstants.MAX_RENDER_DEVICE_SCALE_FACTOR,
            )
            lastIsMobile = isMobile

            val seededHelp = if (!request.initialHelpId.isNullOrEmpty()) {
                listOf(
                    NativeBrowserHelpPending(
                        helpId = request.initialHelpId,
                        chatId = request.initialChatId.orEmpty(),
                        chatTitle = request.initialChatTitle ?: request.label ?: "Agent",
                        reason = request.initialHelpReason ?: "Browser input requested.",
                    ),
                )
            } else {
                emptyList()
            }
            _state.value = _state.value.copy(
                activeRequest = request,
                pendingHelp = seededHelp,
            )
            openSocketLocked(isReconnect = false)
            prev
        }
        resources.release()
    }

    fun reconnectNow() {
        val resources = synchronized(stateLock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeBrowserPresentation(isLocked = cur.isLocked) ||
                !AppLockPolicy.allowsNativeBrowserNetworkActivity(isLocked = cur.isLocked) ||
                activeProfile == null ||
                cur.activeRequest == null ||
                cur.fatalError?.isFatalClose == true
            ) {
                return
            }
            _state.value = cur.copy(reconnectAttempt = 0)
            openSocketLocked(isReconnect = true)
        }
        resources.release()
    }

    fun handleNetworkPathRecovered() {
        val cur = _state.value
        if (cur.isLocked || cur.activeRequest == null) return
        if (cur.connectionState == NativeBrowserConnectionState.RECONNECTING ||
            cur.connectionState == NativeBrowserConnectionState.DISCONNECTED
        ) {
            reconnectNow()
        }
    }

    private fun openSocketLocked(isReconnect: Boolean): TeardownResources {
        val cur = _state.value
        if (cur.isLocked || !AppLockPolicy.allowsNativeBrowserNetworkActivity(isLocked = cur.isLocked)) {
            return TeardownResources()
        }
        val profile = activeProfile ?: return TeardownResources()
        val request = cur.activeRequest ?: return TeardownResources()

        val prev = TeardownResources(
            socket = activeSocket,
            outboundChannel = outboundChannel,
            outboundDrainJob = outboundDrainJob,
            connectJob = connectJob,
            reconnectJob = reconnectJob,
        )
        activeSocket = null
        outboundChannel = null
        outboundDrainJob = null
        connectJob = null
        reconnectJob = null
        hasReceivedServerHandshake = false

        activeConnectionId += 1L
        val connId = activeConnectionId
        val startGen = stateGeneration
        _state.value = cur.copy(
            connectionState = if (isReconnect) {
                NativeBrowserConnectionState.RECONNECTING
            } else {
                NativeBrowserConnectionState.CONNECTING
            },
            errorMessage = null,
            fatalError = null,
        )

        val closedEarly = AtomicBoolean(false)
        connectJob = scope.launch {
            try {
                val socket = service.connectViewer(
                    profile = profile,
                    hostId = request.hostId,
                    browserId = request.browserId,
                    onMessage = { msg -> handleServerMessage(msg, connId, startGen) },
                    onClosed = { err ->
                        closedEarly.set(true)
                        handleSocketClosed(err, connId, startGen)
                    },
                )
                val stale = synchronized(stateLock) {
                    val now = _state.value
                    if (closedEarly.get() ||
                        now.isLocked ||
                        stateGeneration != startGen ||
                        activeConnectionId != connId
                    ) {
                        true
                    } else {
                        // Keep connectionState as CONNECTING/RECONNECTING and preserve reconnectAttempt
                        // until the server actually completes the handshake (`hello` or first `frame`),
                        // so consecutive failures grow exponential backoff instead of looping at base delay.
                        installActiveSocketLocked(socket)
                        sendResizeLocked(socket)
                        sendVisibleLocked(socket, isViewerVisible)
                        false
                    }
                }
                if (stale) {
                    try {
                        socket.close()
                    } catch (_: Exception) {
                    }
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: NativeBrowserError) {
                handleConnectionFailure(err, connId, startGen)
            } catch (err: Exception) {
                handleConnectionFailure(
                    NativeBrowserError.NetworkError(err.message.orEmpty()),
                    connId,
                    startGen,
                )
            }
        }
        return prev
    }

    private fun handleServerMessage(
        message: NativeBrowserServerMessage,
        connectionId: Long,
        generation: Long,
    ) {
        var cancelActivityJob: Job? = null
        var newActivityResetGen: Long? = null
        synchronized(stateLock) {
            val cur = _state.value
            if (cur.isLocked || stateGeneration != generation || activeConnectionId != connectionId) {
                if (message is NativeBrowserServerMessage.Frame) {
                    message.jpegData.fill(0)
                }
                return
            }

            when (message) {
                is NativeBrowserServerMessage.Hello -> {
                    markServerHandshakeEstablishedLocked()
                    val selectedTab = message.browser.tabs.firstOrNull { it.selected }
                        ?: message.browser.tabs.firstOrNull()
                    val updated = _state.value
                    _state.value = updated.copy(
                        browserInfo = message.browser,
                        sandboxAvailable = message.sandbox,
                        tabs = message.browser.tabs,
                        currentUrl = updated.currentUrl.ifEmpty { selectedTab?.url.orEmpty() },
                        pageTitle = updated.pageTitle.ifEmpty { selectedTab?.title.orEmpty() },
                    )
                }

                is NativeBrowserServerMessage.Frame -> {
                    markServerHandshakeEstablishedLocked()
                    val nextSeq = _state.value.frameSequence + 1L
                    val byteCount = message.jpegData.size
                    replaceFrameBuffer(nextSeq, message.jpegData, message.metadata)
                    _state.value = _state.value.copy(
                        hasFrame = true,
                        frameSequence = nextSeq,
                        currentFrameMetadata = message.metadata,
                        currentFrameByteCount = byteCount,
                    )
                }

                is NativeBrowserServerMessage.Tabs -> {
                    _state.value = cur.copy(tabs = message.tabs)
                }

                is NativeBrowserServerMessage.Url -> {
                    _state.value = cur.copy(currentUrl = message.url, pageTitle = message.title)
                }

                is NativeBrowserServerMessage.Dialog -> {
                    _state.value = cur.copy(activeDialog = message.dialog)
                }

                NativeBrowserServerMessage.DialogClosed -> {
                    _state.value = cur.copy(activeDialog = null)
                }

                is NativeBrowserServerMessage.AgentActivity -> {
                    cancelActivityJob = agentActivityResetJob
                    newActivityResetGen = stateGeneration
                    _state.value = cur.copy(agentActivityNotice = true)
                }

                is NativeBrowserServerMessage.AgentControl -> {
                    _state.value = cur.copy(
                        agentControlActive = message.active,
                        agentControlTool = if (message.active) message.tool else null,
                    )
                }

                is NativeBrowserServerMessage.Help -> {
                    _state.value = cur.copy(pendingHelp = message.pending)
                }

                is NativeBrowserServerMessage.Editable -> {
                    _state.value = cur.copy(isRemoteEditable = message.editable)
                }

                is NativeBrowserServerMessage.Clipboard -> {
                    _state.value = cur.copy(
                        lastClipboardText = message.text,
                        lastClipboardTruncated = message.truncated,
                    )
                }

                is NativeBrowserServerMessage.Error -> {
                    _state.value = cur.copy(errorMessage = message.message)
                }

                is NativeBrowserServerMessage.Closed -> {
                    _state.value = cur.copy(errorMessage = message.reason)
                }

                is NativeBrowserServerMessage.Unknown -> Unit
            }
        }
        cancelActivityJob?.cancel()
        val resetGen = newActivityResetGen
        if (resetGen != null) {
            val job = scope.launch {
                delay(6_000L)
                synchronized(stateLock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == resetGen) {
                        _state.value = cur.copy(agentActivityNotice = false)
                    }
                }
            }
            val shouldCancel = synchronized(stateLock) {
                if (stateGeneration != resetGen) {
                    true
                } else {
                    agentActivityResetJob = job
                    false
                }
            }
            if (shouldCancel) job.cancel()
        }
    }

    private fun handleSocketClosed(
        error: NativeBrowserError?,
        connectionId: Long,
        generation: Long,
    ) {
        val teardown = synchronized(stateLock) {
            val cur = _state.value
            if (cur.isLocked || stateGeneration != generation || activeConnectionId != connectionId) {
                return
            }
            teardownActiveSocketAndOutboundQueueLocked()
        }
        teardown.release()
        handleConnectionFailure(
            error = error ?: NativeBrowserError.NetworkError("Browser stream disconnected."),
            connectionId = connectionId,
            generation = generation,
        )
    }

    private fun handleConnectionFailure(
        error: NativeBrowserError,
        connectionId: Long,
        generation: Long,
    ) {
        var resourcesToRelease: TeardownResources? = null
        var notifyUnauthorized: (() -> Unit)? = null
        var scheduledReconnect: Triple<Long, Long, Long>? = null

        synchronized(stateLock) {
            val cur = _state.value
            if (cur.isLocked || stateGeneration != generation || activeConnectionId != connectionId) {
                return
            }

            if (error == NativeBrowserError.Unauthorized) {
                resourcesToRelease = disconnectAndWipeLocked(
                    keepLocked = false,
                    markRequiresWebLogin = true,
                    connectionState = NativeBrowserConnectionState.CLOSED,
                    fatalError = NativeBrowserError.Unauthorized,
                    errorMessage = error.userMessage,
                )
                notifyUnauthorized = onUnauthorized
                return@synchronized
            }

            if (error.isFatalClose) {
                resourcesToRelease = teardownActiveSocketAndOutboundQueueLocked()
                _state.value = cur.copy(
                    connectionState = NativeBrowserConnectionState.CLOSED,
                    fatalError = error,
                    errorMessage = error.userMessage,
                )
                return@synchronized
            }

            val nextAttempt = cur.reconnectAttempt + 1
            val delayMs = reconnectDelayMsProvider(nextAttempt).coerceAtLeast(0L)
            resourcesToRelease = TeardownResources(reconnectJob = reconnectJob)
            reconnectJob = null
            _state.value = cur.copy(
                errorMessage = error.userMessage,
                connectionState = NativeBrowserConnectionState.RECONNECTING,
                reconnectAttempt = nextAttempt,
            )
            scheduledReconnect = Triple(delayMs, stateGeneration, activeConnectionId)
        }

        resourcesToRelease?.release()
        notifyUnauthorized?.invoke()

        val sched = scheduledReconnect ?: return
        val (delayMs, targetGen, targetConn) = sched
        val job = scope.launch {
            if (delayMs > 0L) delay(delayMs)
            val prev = synchronized(stateLock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != targetGen || activeConnectionId != targetConn) {
                    return@synchronized null
                }
                openSocketLocked(isReconnect = true)
            }
            prev?.release()
        }
        val cancelNew = synchronized(stateLock) {
            if (stateGeneration != targetGen || activeConnectionId != targetConn) {
                true
            } else {
                reconnectJob = job
                false
            }
        }
        if (cancelNew) job.cancel()
    }

    // ---- Visibility, Resize & Zoom/Pan ----

    fun setVisible(visible: Boolean) {
        synchronized(stateLock) {
            isViewerVisible = visible
            val socket = activeSocket ?: return
            if (_state.value.isLocked) return
            sendVisibleLocked(socket, visible)
        }
    }

    fun updateViewport(
        size: NativeBrowserSize,
        deviceScaleFactor: Double,
        isMobile: Boolean,
    ) {
        if (size.width < NativeBrowserProtocolConstants.MIN_VIEWPORT_DIMENSION ||
            size.height < NativeBrowserProtocolConstants.MIN_VIEWPORT_DIMENSION
        ) {
            return
        }
        val safeScale = if (deviceScaleFactor.isFinite()) deviceScaleFactor else 1.0
        val clampedScale = safeScale.coerceIn(
            NativeBrowserProtocolConstants.MIN_DEVICE_SCALE_FACTOR,
            NativeBrowserProtocolConstants.MAX_RENDER_DEVICE_SCALE_FACTOR,
        )
        synchronized(stateLock) {
            val wChanged = abs(size.width.roundToInt() - lastViewportSize.width.roundToInt()) >= 2
            val hChanged = abs(size.height.roundToInt() - lastViewportSize.height.roundToInt()) >= 2
            val scaleChanged = abs(clampedScale - lastDeviceScaleFactor) >= 0.1
            val mobileChanged = isMobile != lastIsMobile
            if (!wChanged && !hChanged && !scaleChanged && !mobileChanged) return
            lastViewportSize = size
            lastDeviceScaleFactor = clampedScale
            lastIsMobile = isMobile
            val socket = activeSocket ?: return
            if (_state.value.isLocked) return
            sendResizeLocked(socket)
        }
    }

    fun applyZoomAndPan(
        scale: Double,
        pan: NativeBrowserPoint,
        viewportSize: NativeBrowserSize,
        contentSize: NativeBrowserSize? = null,
    ) {
        synchronized(stateLock) {
            val cur = _state.value
            val clampedZoom = NativeBrowserCoordinateTransform.clampZoom(scale)
            val effectiveContent = contentSize ?: cur.currentFrameMetadata?.let {
                NativeBrowserSize(it.deviceWidth, it.deviceHeight)
            } ?: viewportSize
            val fitted = NativeBrowserCoordinateTransform.aspectFitSize(effectiveContent, viewportSize)
            val clampedPan = NativeBrowserCoordinateTransform.clampedPanOffset(
                panOffset = pan,
                zoomScale = clampedZoom,
                viewportSize = viewportSize,
                fittedSize = fitted,
            )
            _state.value = cur.copy(zoomScale = clampedZoom, panOffset = clampedPan)
        }
    }

    fun resetZoomAndPan() {
        synchronized(stateLock) {
            _state.value = _state.value.copy(
                zoomScale = NativeBrowserProtocolConstants.MIN_ZOOM_SCALE,
                panOffset = NativeBrowserPoint.ZERO,
            )
        }
    }

    fun dismissErrorBanner() {
        synchronized(stateLock) {
            _state.value = _state.value.copy(errorMessage = null)
        }
    }

    fun clearClipboardFeedback() {
        synchronized(stateLock) {
            _state.value = _state.value.copy(lastClipboardText = null, lastClipboardTruncated = false)
        }
    }

    // ---- Explicit Manual User Interactions (Zero Automation / Anti-Bypass) ----

    fun sendTap(
        viewportPoint: NativeBrowserPoint,
        viewportSize: NativeBrowserSize,
        contentSize: NativeBrowserSize? = null,
        explicitUserAction: Boolean = true,
    ): NativeBrowserPoint? {
        if (!explicitUserAction) return null
        return synchronized(stateLock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeBrowserInput(isLocked = cur.isLocked)) return null
            val socket = activeSocket ?: return null
            val metadata = cur.currentFrameMetadata ?: return null
            val point = NativeBrowserCoordinateTransform.viewportPointToChromium(
                touchPoint = viewportPoint,
                viewportSize = viewportSize,
                metadata = metadata,
                zoomScale = cur.zoomScale,
                panOffset = cur.panOffset,
                contentSize = contentSize,
            ) ?: return null

            val frames = listOfNotNull(
                NativeBrowserRequestBuilder.encodeMouseFrame(
                    NativeBrowserMouseEvent.MOUSE_MOVED,
                    point.x,
                    point.y,
                    button = NativeBrowserMouseButton.NONE,
                ),
                NativeBrowserRequestBuilder.encodeMouseFrame(
                    NativeBrowserMouseEvent.MOUSE_PRESSED,
                    point.x,
                    point.y,
                    button = NativeBrowserMouseButton.LEFT,
                    clickCount = 1,
                ),
                NativeBrowserRequestBuilder.encodeMouseFrame(
                    NativeBrowserMouseEvent.MOUSE_RELEASED,
                    point.x,
                    point.y,
                    button = NativeBrowserMouseButton.LEFT,
                    clickCount = 1,
                ),
            )
            sendFramesOrderedLocked(frames, socket)
            point
        }
    }

    fun sendPointerDragEvent(
        event: NativeBrowserMouseEvent,
        viewportPoint: NativeBrowserPoint,
        viewportSize: NativeBrowserSize,
        contentSize: NativeBrowserSize? = null,
        button: NativeBrowserMouseButton = NativeBrowserMouseButton.LEFT,
        explicitUserAction: Boolean = true,
    ): NativeBrowserPoint? {
        if (!explicitUserAction) return null
        return synchronized(stateLock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeBrowserInput(isLocked = cur.isLocked)) return null
            val socket = activeSocket ?: return null
            val metadata = cur.currentFrameMetadata ?: return null
            val point = NativeBrowserCoordinateTransform.viewportPointToChromium(
                touchPoint = viewportPoint,
                viewportSize = viewportSize,
                metadata = metadata,
                zoomScale = cur.zoomScale,
                panOffset = cur.panOffset,
                contentSize = contentSize,
            ) ?: return null
            val clickCount = if (event == NativeBrowserMouseEvent.MOUSE_PRESSED ||
                event == NativeBrowserMouseEvent.MOUSE_RELEASED
            ) {
                1
            } else {
                null
            }
            val encoded = NativeBrowserRequestBuilder.encodeMouseFrame(
                event = event,
                x = point.x,
                y = point.y,
                button = button,
                clickCount = clickCount,
            )
            if (encoded != null) sendFramesOrderedLocked(listOf(encoded), socket)
            point
        }
    }

    fun sendScroll(
        viewportPoint: NativeBrowserPoint,
        deltaX: Double,
        deltaY: Double,
        viewportSize: NativeBrowserSize,
        contentSize: NativeBrowserSize? = null,
        explicitUserAction: Boolean = true,
    ): NativeBrowserPoint? {
        if (!explicitUserAction) return null
        return synchronized(stateLock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeBrowserInput(isLocked = cur.isLocked)) return null
            val socket = activeSocket ?: return null
            val metadata = cur.currentFrameMetadata ?: return null
            val effectiveContent = contentSize ?: NativeBrowserSize(metadata.deviceWidth, metadata.deviceHeight)
            val renderedRect = NativeBrowserCoordinateTransform.renderedFrameRect(
                viewportSize = viewportSize,
                contentSize = effectiveContent,
                zoomScale = cur.zoomScale,
                panOffset = cur.panOffset,
            )
            val point = NativeBrowserCoordinateTransform.framePointToChromium(
                touchPoint = viewportPoint,
                frameRect = renderedRect,
                metadata = metadata,
            ) ?: return null
            val wheel = NativeBrowserCoordinateTransform.wheelDeltaForDrag(
                deltaX = deltaX,
                deltaY = deltaY,
                metadata = metadata,
                renderedFrameWidth = renderedRect.width,
                renderedFrameHeight = renderedRect.height,
            )
            if (wheel.x == 0.0 && wheel.y == 0.0) return wheel
            val encoded = NativeBrowserRequestBuilder.encodeMouseFrame(
                event = NativeBrowserMouseEvent.MOUSE_WHEEL,
                x = point.x,
                y = point.y,
                deltaX = wheel.x,
                deltaY = wheel.y,
            )
            if (encoded != null) sendFramesOrderedLocked(listOf(encoded), socket)
            wheel
        }
    }

    fun sendInsertText(text: String, explicitUserAction: Boolean = true) {
        if (!explicitUserAction) return
        synchronized(stateLock) {
            if (!AppLockPolicy.allowsNativeBrowserInput(isLocked = _state.value.isLocked)) return
            val socket = activeSocket ?: return
            val encoded = NativeBrowserRequestBuilder.encodeInsertTextFrame(text) ?: return
            sendFramesOrderedLocked(listOf(encoded), socket)
        }
    }

    fun sendNavigationKey(
        key: NativeBrowserNavigationKey,
        modifiers: Int = 0,
        explicitUserAction: Boolean = true,
    ) {
        if (!explicitUserAction) return
        synchronized(stateLock) {
            if (!AppLockPolicy.allowsNativeBrowserInput(isLocked = _state.value.isLocked)) return
            val socket = activeSocket ?: return
            val isShortcut = (modifiers and 6) != 0
            val down = NativeBrowserRequestBuilder.encodeKeyFrame(
                event = NativeBrowserKeyEvent.KEY_DOWN,
                key = key.wireValue,
                code = key.wireValue,
                keyCode = key.keyCode,
                text = if (isShortcut) null else key.textOnKeyDown,
                modifiers = modifiers,
            )
            val up = NativeBrowserRequestBuilder.encodeKeyFrame(
                event = NativeBrowserKeyEvent.KEY_UP,
                key = key.wireValue,
                code = key.wireValue,
                keyCode = key.keyCode,
                modifiers = modifiers,
            )
            sendFramesOrderedLocked(listOfNotNull(down, up), socket)
        }
    }

    fun sendCopy(explicitUserAction: Boolean = true) {
        sendSimpleAction("copy", explicitUserAction)
    }

    fun navigate(rawInput: String, explicitUserAction: Boolean = true): String? {
        if (!explicitUserAction) return null
        return synchronized(stateLock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeBrowserInput(isLocked = cur.isLocked)) return null
            val socket = activeSocket ?: return null
            val targetUrl = NativeBrowserOmnibox.resolve(rawInput)
            val encoded = targetUrl?.let { NativeBrowserRequestBuilder.encodeNavigateFrame(it) }
            if (targetUrl == null || encoded == null) {
                _state.value = cur.copy(errorMessage = NativeBrowserError.InvalidUrl.userMessage)
                return null
            }
            _state.value = cur.copy(errorMessage = null)
            sendFramesOrderedLocked(listOf(encoded), socket)
            targetUrl
        }
    }

    fun goBack(explicitUserAction: Boolean = true) = sendSimpleAction("back", explicitUserAction)

    fun goForward(explicitUserAction: Boolean = true) = sendSimpleAction("forward", explicitUserAction)

    fun reload(explicitUserAction: Boolean = true) = sendSimpleAction("reload", explicitUserAction)

    fun selectTab(tabId: String, explicitUserAction: Boolean = true) {
        if (!explicitUserAction) return
        synchronized(stateLock) {
            if (!AppLockPolicy.allowsNativeBrowserInput(isLocked = _state.value.isLocked)) return
            val socket = activeSocket ?: return
            val encoded = NativeBrowserRequestBuilder.encodeTabSelectFrame(tabId) ?: return
            sendFramesOrderedLocked(listOf(encoded), socket)
        }
    }

    fun newTab(explicitUserAction: Boolean = true) = sendSimpleAction("tab-new", explicitUserAction)

    fun closeTab(tabId: String, explicitUserAction: Boolean = true) {
        if (!explicitUserAction) return
        synchronized(stateLock) {
            if (!AppLockPolicy.allowsNativeBrowserInput(isLocked = _state.value.isLocked)) return
            val socket = activeSocket ?: return
            val encoded = NativeBrowserRequestBuilder.encodeTabCloseFrame(tabId) ?: return
            sendFramesOrderedLocked(listOf(encoded), socket)
        }
    }

    fun answerDialog(
        accept: Boolean,
        promptText: String? = null,
        explicitUserAction: Boolean = true,
    ) {
        if (!explicitUserAction) return
        synchronized(stateLock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNativeBrowserInput(isLocked = cur.isLocked)) return
            val socket = activeSocket ?: return
            val dialog = cur.activeDialog ?: return
            _state.value = cur.copy(activeDialog = null)
            val encoded = if (accept) {
                val textArg = if (dialog.dialogType == NativeBrowserDialogType.PROMPT) promptText else null
                NativeBrowserRequestBuilder.encodeDialogAcceptFrame(textArg)
            } else {
                NativeBrowserRequestBuilder.encodeSimpleActionFrame("dialog-dismiss")
            }
            sendFramesOrderedLocked(listOf(encoded), socket)
        }
    }

    // ---- Human-Help Handoff Resolution ("Done — Hand Back to Agent") ----

    suspend fun resolveHelp(
        helpId: String,
        outcome: NativeBrowserHelpOutcome,
        explicitUserAction: Boolean,
    ): NativeBrowserHelpResolutionOutcome {
        if (!explicitUserAction) {
            return NativeBrowserHelpResolutionOutcome.RequiresExplicitUserAction
        }
        val (profile, request, startGen) = synchronized(stateLock) {
            val cur = _state.value
            if (cur.isLocked || !AppLockPolicy.allowsNativeBrowserHelpResolution(isLocked = cur.isLocked)) {
                return NativeBrowserHelpResolutionOutcome.DeniedWhileLocked
            }
            val p = activeProfile ?: return NativeBrowserHelpResolutionOutcome.NotConfigured
            val r = cur.activeRequest ?: return NativeBrowserHelpResolutionOutcome.NotConfigured
            if (cur.isResolvingHelp) {
                return NativeBrowserHelpResolutionOutcome.Failed("Already submitting handoff response.")
            }
            _state.value = cur.copy(isResolvingHelp = true)
            Triple(p, r, stateGeneration)
        }

        return try {
            val chatId = service.resolveHelp(
                profile = profile,
                hostId = request.hostId,
                browserId = request.browserId,
                helpId = helpId,
                outcome = outcome,
            )
            val callback = synchronized(stateLock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) {
                    return NativeBrowserHelpResolutionOutcome.DeniedWhileLocked
                }
                _state.value = cur.copy(
                    isResolvingHelp = false,
                    pendingHelp = cur.pendingHelp.filterNot { it.helpId == helpId },
                )
                onHelpResolved
            }
            callback?.invoke(helpId, outcome)
            NativeBrowserHelpResolutionOutcome.Resolved(chatId)
        } catch (ce: CancellationException) {
            synchronized(stateLock) {
                val cur = _state.value
                if (stateGeneration == startGen) {
                    _state.value = cur.copy(isResolvingHelp = false)
                }
            }
            throw ce
        } catch (_: NativeBrowserError.Unauthorized) {
            handleUnauthorizedRest(startGen)
            NativeBrowserHelpResolutionOutcome.Failed(NativeBrowserError.Unauthorized.userMessage)
        } catch (err: Exception) {
            val message = (err as? NativeBrowserError)?.userMessage
                ?: err.message?.ifBlank { null }
                ?: "Could not resolve browser help request."
            synchronized(stateLock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) {
                    return NativeBrowserHelpResolutionOutcome.DeniedWhileLocked
                }
                _state.value = cur.copy(isResolvingHelp = false, errorMessage = message)
            }
            NativeBrowserHelpResolutionOutcome.Failed(message)
        }
    }

    // ---- Internal Frame Helpers ----

    private fun sendSimpleAction(type: String, explicitUserAction: Boolean) {
        if (!explicitUserAction) return
        synchronized(stateLock) {
            if (!AppLockPolicy.allowsNativeBrowserInput(isLocked = _state.value.isLocked)) return
            val socket = activeSocket ?: return
            sendFramesOrderedLocked(listOf(NativeBrowserRequestBuilder.encodeSimpleActionFrame(type)), socket)
        }
    }

    private fun sendVisibleLocked(socket: NativeBrowserSocket, visible: Boolean) {
        sendFramesOrderedLocked(listOf(NativeBrowserRequestBuilder.encodeVisibleFrame(visible)), socket)
    }

    private fun sendResizeLocked(socket: NativeBrowserSocket) {
        val frame = NativeBrowserRequestBuilder.encodeResizeFrame(
            width = lastViewportSize.width.roundToInt(),
            height = lastViewportSize.height.roundToInt(),
            deviceScaleFactor = lastDeviceScaleFactor,
            mobile = lastIsMobile,
        )
        sendFramesOrderedLocked(listOf(frame), socket)
    }

    private fun markServerHandshakeEstablishedLocked() {
        val cur = _state.value
        if (!hasReceivedServerHandshake || cur.connectionState != NativeBrowserConnectionState.CONNECTED) {
            hasReceivedServerHandshake = true
            _state.value = cur.copy(
                connectionState = NativeBrowserConnectionState.CONNECTED,
                reconnectAttempt = 0,
                errorMessage = null,
            )
        }
    }

    private fun installActiveSocketLocked(socket: NativeBrowserSocket) {
        val prev = teardownActiveSocketAndOutboundQueueLocked()
        activeSocket = socket
        hasReceivedServerHandshake = false
        val channel = Channel<String>(Channel.UNLIMITED)
        outboundChannel = channel
        outboundDrainJob = scope.launch {
            for (frame in channel) {
                try {
                    socket.sendFrame(frame)
                } catch (ce: CancellationException) {
                    throw ce
                } catch (_: Exception) {
                }
            }
        }
        // Previous socket (if any) was already detached from openSocketLocked; close safely if present.
        if (prev.socket != null || prev.outboundDrainJob != null || prev.outboundChannel != null) {
            prev.outboundChannel?.close()
            prev.outboundDrainJob?.cancel()
            try {
                prev.socket?.close()
            } catch (_: Exception) {
            }
        }
    }

    private fun teardownActiveSocketAndOutboundQueueLocked(): TeardownResources {
        hasReceivedServerHandshake = false
        val res = TeardownResources(
            socket = activeSocket,
            outboundChannel = outboundChannel,
            outboundDrainJob = outboundDrainJob,
        )
        activeSocket = null
        outboundChannel = null
        outboundDrainJob = null
        return res
    }

    /**
     * Enqueues outbound frames synchronously onto the single per-connection FIFO
     * [Channel] so consecutive typed characters, drag events, and key pairs can
     * never race or reorder across separate coroutines.
     */
    private fun sendFramesOrderedLocked(frames: List<String>, socket: NativeBrowserSocket) {
        if (frames.isEmpty() || activeSocket !== socket) return
        val channel = outboundChannel ?: return
        for (frame in frames) {
            channel.trySend(frame)
        }
    }

    companion object {
        fun defaultReconnectDelayMs(attempt: Int): Long {
            val clamped = attempt.coerceIn(1, 6)
            val delayMs = (NativeBrowserProtocolConstants.DEFAULT_RECONNECT_BASE_DELAY_MS *
                2.0.pow((clamped - 1).toDouble())).toLong()
            return min(NativeBrowserProtocolConstants.DEFAULT_RECONNECT_MAX_DELAY_MS, delayMs)
        }
    }
}
