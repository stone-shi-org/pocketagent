package com.shifamily.pocketagent.ui.terminal

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.ViewSidebar
import androidx.compose.material.icons.rounded.ArrowDownward
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Difference
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Keyboard
import androidx.compose.material.icons.rounded.Public
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.QrCode2
import androidx.compose.material.icons.rounded.SelectAll
import androidx.compose.material.icons.rounded.Splitscreen
import androidx.compose.material.icons.rounded.StopCircle
import androidx.compose.material.icons.rounded.TouchApp
import androidx.compose.material.icons.rounded.ViewStream
import androidx.compose.material.icons.rounded.Warning
import androidx.compose.material.icons.rounded.WbSunny
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.isTraversalGroup
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.DeviceLayoutProfile
import com.shifamily.pocketagent.core.DiffViewerOpenRequest
import com.shifamily.pocketagent.core.DiffViewerSessionTransport
import com.shifamily.pocketagent.core.DiffViewerTab
import com.shifamily.pocketagent.core.DiffViewerTargetKind
import com.shifamily.pocketagent.core.FastPathRouteBuilder
import com.shifamily.pocketagent.core.FileBrowserOpenRequest
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.NativeChromeValidator
import com.shifamily.pocketagent.core.NativeDockStateMachine
import com.shifamily.pocketagent.core.NativeDockTab
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeKeyEventPayload
import com.shifamily.pocketagent.core.NativeTerminalConnectionState
import com.shifamily.pocketagent.core.NativeTerminalStore
import com.shifamily.pocketagent.core.NativeTerminalUiState
import com.shifamily.pocketagent.core.NativeToastKind
import com.shifamily.pocketagent.core.NativeToastPayload
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.TerminalKeyEncoder
import com.shifamily.pocketagent.core.TerminalMacro
import com.shifamily.pocketagent.core.TerminalMacroStore
import com.shifamily.pocketagent.core.TerminalTrackpadScrollMode
import com.shifamily.pocketagent.core.TerminalTrackpadStep
import com.shifamily.pocketagent.display.KeepAwakeManager
import com.shifamily.pocketagent.fastpath.SharedPreferencesTerminalFontPreferenceStore
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.chrome.TabletopControlDeck
import com.shifamily.pocketagent.ui.code.TerminalFilesEntryChip
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.launch
import java.util.UUID

/**
 * Shell navigation hooks supplied to [TabletopControlDeck] when [NativeTerminalScreen]
 * renders in Foldable Half-Open Tabletop posture (PA-407).
 */
@Stable
data class NativeTerminalTabletopNav(
    val dockState: NativeDockStateMachine,
    val isVoiceActive: Boolean,
    val onSelectTab: (NativeDockTab) -> Unit,
    val onOpenInbox: () -> Unit,
    val onTriggerVoice: () -> Unit,
    val onOpenCommandPalette: () -> Unit,
    val onOpenServerSwitcher: () -> Unit,
    val onQuickCapture: () -> Unit,
    val onOpenAdjacentWindow: () -> Unit,
)

/**
 * 120 Hz native Compose/Canvas PTY terminal screen speaking directly to
 * `WS [/h/<hostId>]/api/ws?v=21` with zero `WebView` / `xterm.js` overhead (PA-407,
 * mirroring iOS PA-394).
 *
 * - Full `#0b0e13` dark terminal chrome.
 * - Dynamic `9..28 pt` pinch-to-zoom (`TerminalPinchQuantizer`) with live `cols x rows` resize.
 * - Hardware keyboard pass-through (`Esc`, `Ctrl+C/D/Z/L/R`, `Alt+arrows`, `Tab`, `Ctrl+K`
 *   mode-preserving clear) + compact latchable soft key bar.
 * - Unified bottom [TerminalMacroBar] + 1-finger [TerminalTouchTrackpadOverlay].
 * - Foldable Tabletop posture (`HALF_OPENED`): live terminal in the top hinge pane and
 *   [TabletopControlDeck] (Macro Strip + Quick Keys + 1-finger Touch Trackpad) in the bottom pane.
 * - Native Touch Selection Mode (long-press or **Select**): freezes scrollback into a selectable
 *   Android `TextView` with native drag handles + 1-tap URL / commit-hash copy chips.
 * - Cross-ticket integrations: `HostColorBadgePill` + Share View as QR + on-device Summarize
 *   (PA-410), and `TerminalFilesEntryChip` workspace file browser entry (PA-408).
 * - Strictly memory-only buffer wiped immediately on dismiss, App Lock, logout, server switch,
 *   or server delete.
 */
@Composable
fun NativeTerminalScreen(
    terminalStore: NativeTerminalStore,
    macroStore: TerminalMacroStore,
    keepAwakeManager: KeepAwakeManager,
    profile: ServerProfile,
    sessionId: String,
    hostId: String?,
    initialTitle: String,
    agentDisplayName: String = "Shell",
    cwd: String? = null,
    isLive: Boolean = true,
    adopted: Boolean = false,
    adoptTargetId: String? = null,
    adoptSessionName: String? = null,
    skipPermissionsEnabled: Boolean = false,
    layoutProfile: DeviceLayoutProfile,
    isLocked: Boolean,
    showBackButton: Boolean = true,
    showSummarizeAction: Boolean = false,
    tabletopNav: NativeTerminalTabletopNav? = null,
    onBack: (() -> Unit)? = null,
    onOpenWebFallback: (String) -> Unit,
    onOpenDiffViewer: (DiffViewerOpenRequest) -> Unit,
    onOpenFileBrowser: ((FileBrowserOpenRequest) -> Unit)? = null,
    onOpenMacroEditor: () -> Unit,
    onShareRouteQr: ((String) -> Unit)? = null,
    onSummarizeTerminalLog: ((String) -> Unit)? = null,
    onShowToast: (NativeToastPayload) -> Unit,
    onSessionStopped: () -> Unit = {},
    onSessionReattached: ((com.shifamily.pocketagent.core.NativeTerminalSessionInfo) -> Unit)? = null,
    isEmbeddedInInspector: Boolean = false,
    embeddedInWideShell: Boolean = false,
    toggleSelectToken: Int = 0,
    toggleTrackpadToken: Int = 0,
    summarizeToken: Int = 0,
    onTrackpadEnabledChanged: ((Boolean) -> Unit)? = null,
    onSelectionModeChanged: ((Boolean) -> Unit)? = null,
    isInspectorOpen: Boolean = false,
    onToggleInspector: (() -> Unit)? = null,
    requestFocusToken: Int = 0,
    onTerminalFocusChanged: ((Boolean) -> Unit)? = null,
    shouldKeepConnectionOnDisappear: (() -> Boolean)? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val uiState by terminalStore.state.collectAsState()
    val mainHandler = remember { Handler(Looper.getMainLooper()) }
    val fontPrefStore = remember(context) { SharedPreferencesTerminalFontPreferenceStore(context) }

    var fontSizePt by remember { mutableIntStateOf(fontPrefStore.loadFontSize(isTablet = layoutProfile.isTabletOrExpanded)) }
    var isTrackpadEnabled by remember { mutableStateOf(false) }
    var trackpadMode by remember { mutableStateOf(TerminalTrackpadScrollMode.ARROWS) }
    var isCtrlLatched by remember { mutableStateOf(false) }
    var isAltLatched by remember { mutableStateOf(false) }
    var isWakeLeaseActive by remember { mutableStateOf(false) }
    val wakeLeaseOwnerId = remember { "native-terminal-${UUID.randomUUID()}" }
    var isScrolledUp by remember { mutableStateOf(false) }
    var confirmingStop by remember { mutableStateOf(false) }
    var showMoreKeys by remember { mutableStateOf(false) }
    var tabletopExpandedFullScreen by remember { mutableStateOf(false) }
    var canvasViewRef by remember { mutableStateOf<NativeTerminalCanvasView?>(null) }
    val latestSelectionMode by rememberUpdatedState(uiState.isSelectionModeActive)
    val latestIsLocked by rememberUpdatedState(isLocked)
    val latestOnTerminalFocusChanged by rememberUpdatedState(onTerminalFocusChanged)
    val latestShouldKeepConnectionOnDisappear by rememberUpdatedState(shouldKeepConnectionOnDisappear)

    val sessionHashRoute = remember(sessionId, hostId) {
        FastPathRouteBuilder.sessionHash(sessionId = sessionId, hostId = hostId)
    }
    val colorBadge = remember(profile, hostId) {
        HostColorTagResolver.resolveBadge(profile = profile, hostId = hostId)
    }
    val diffViewerRequest = remember(sessionId, hostId) {
        if (!NativeChromeValidator.isValidOpaqueId(sessionId)) {
            null
        } else {
            DiffViewerOpenRequest(
                sessionId = sessionId,
                hostId = hostId?.takeIf { NativeChromeValidator.isValidOpaqueId(it) },
                kind = DiffViewerTargetKind.SESSION,
                initialTab = DiffViewerTab.DIFF,
                transport = DiffViewerSessionTransport.TERMINAL,
            )
        }
    }
    val fileBrowserRequest = remember(sessionId, hostId, uiState.title, uiState.cwd, cwd) {
        if (!NativeChromeValidator.isValidOpaqueId(sessionId)) {
            null
        } else {
            FileBrowserOpenRequest.forSession(
                sessionId = sessionId,
                hostId = hostId?.takeIf { NativeChromeValidator.isValidOpaqueId(it) },
                title = uiState.title.ifBlank { initialTitle },
                cwd = uiState.cwd.ifBlank { cwd },
                transport = DiffViewerSessionTransport.TERMINAL,
            )
        }
    }

    val isTabletopTerminalActive = !isEmbeddedInInspector &&
        layoutProfile.isTabletopPosture &&
        !tabletopExpandedFullScreen &&
        !isLocked &&
        tabletopNav != null

    val copyToClipboardSilently: (String, String) -> Unit = { text, toastMessage ->
        if (AppLockPolicy.allowsNativeTerminalClipboardWrite(isLocked = isLocked)) {
            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            cm?.setPrimaryClip(ClipData.newPlainText("PocketAgent Terminal", text))
            onHaptic(NativeHapticStyle.LIGHT)
            onShowToast(NativeToastPayload(kind = NativeToastKind.CLIPBOARD, message = toastMessage))
        }
    }

    val sendTerminalSequence: (String) -> Unit = { rawSeq ->
        if (AppLockPolicy.allowsNativeTerminalInput(isLocked = isLocked) && rawSeq.isNotEmpty()) {
            var effective = TerminalKeyEncoder.applyApplicationCursorMode(
                sequence = rawSeq,
                applicationCursorMode = terminalStore.currentState.applicationCursorMode,
            )
            if (isCtrlLatched && effective.length == 1) {
                TerminalKeyEncoder.ctrlSequence(effective)?.let { effective = it }
                isCtrlLatched = false
            } else if (isAltLatched) {
                effective = TerminalKeyEncoder.metaSequence(effective)
                isAltLatched = false
            }
            terminalStore.sendInput(effective)
        }
    }

    val triggerMacro: (TerminalMacro) -> Unit = { macro ->
        if (AppLockPolicy.allowsTerminalMacroDispatch(isLocked = isLocked) &&
            AppLockPolicy.allowsNativeTerminalInput(isLocked = isLocked)
        ) {
            terminalStore.sendInput(macro.effectiveSequence)
        }
    }

    val sendTrackpadStep: (TerminalTrackpadStep) -> Unit = { step ->
        if (AppLockPolicy.allowsTerminalTrackpad(isLocked = isLocked) &&
            AppLockPolicy.allowsNativeTerminalInput(isLocked = isLocked)
        ) {
            val mapped = TerminalKeyEncoder.applyApplicationCursorMode(
                sequence = step.sequence,
                applicationCursorMode = terminalStore.currentState.applicationCursorMode,
            )
            terminalStore.sendInput(mapped)
        }
    }

    val sendQuickKeyPayload: (NativeKeyEventPayload) -> Unit = { payload ->
        val seq = payload.sequence
        if (!seq.isNullOrEmpty()) {
            sendTerminalSequence(seq)
        }
    }

    val pasteFromClipboard: () -> Unit = {
        if (AppLockPolicy.allowsNativeTerminalInput(isLocked = isLocked)) {
            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            val clipText = cm?.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(context)?.toString()
            if (!clipText.isNullOrEmpty()) {
                onHaptic(NativeHapticStyle.LIGHT)
                terminalStore.sendPaste(clipText)
            }
        }
    }

    val enterSelectionMode: () -> Unit = {
        if (!isLocked) {
            onHaptic(NativeHapticStyle.MEDIUM)
            isTrackpadEnabled = false
            canvasViewRef?.hideSoftKeyboard()
            terminalStore.enterSelectionMode()
        }
    }

    val triggerSummarize: () -> Unit = {
        if (AppLockPolicy.allowsOnDeviceSummary(isLocked = isLocked) && onSummarizeTerminalLog != null) {
            val recent = terminalStore.exportRecentPlainTextForSummary(maxLines = 500, maxChars = 64 * 1024)
            onSummarizeTerminalLog(recent)
        }
    }

    // Reset full-screen tabletop override when leaving tabletop posture.
    LaunchedEffect(layoutProfile.isTabletopPosture) {
        if (!layoutProfile.isTabletopPosture) {
            tabletopExpandedFullScreen = false
        }
    }

    // Attach / detach & wire OSC 52 zero-logging clipboard callback.
    LaunchedEffect(terminalStore, profile.id, sessionId, hostId, isLocked) {
        if (isLocked || !AppLockPolicy.allowsNativeTerminalPresentation(isLocked = isLocked)) {
            confirmingStop = false
            isTrackpadEnabled = false
            isCtrlLatched = false
            isAltLatched = false
            if (isWakeLeaseActive) {
                isWakeLeaseActive = false
                keepAwakeManager.setNativeLease(false, wakeLeaseOwnerId)
            }
            terminalStore.disconnectAndWipe()
        } else {
            terminalStore.onOsc52ClipboardWrite = { copiedText ->
                mainHandler.post {
                    copyToClipboardSilently(copiedText, "Copied from terminal")
                }
            }
            terminalStore.attach(
                profile = profile,
                sessionId = sessionId,
                hostId = hostId,
                title = initialTitle,
                agentDisplayName = agentDisplayName,
                cwd = cwd,
                isLive = isLive,
                adopted = adopted,
                adoptTargetId = adoptTargetId,
                adoptSessionName = adoptSessionName,
                skipPermissionsEnabled = skipPermissionsEnabled,
            )
        }
    }

    LaunchedEffect(uiState.isSelectionModeActive, isLocked) {
        val focused = !isLocked && !uiState.isSelectionModeActive && (canvasViewRef?.hasFocus() == true)
        latestOnTerminalFocusChanged?.invoke(focused)
    }

    LaunchedEffect(toggleSelectToken) {
        if (toggleSelectToken > 0 && !isLocked) {
            if (uiState.isSelectionModeActive) {
                onHaptic(NativeHapticStyle.SELECTION)
                terminalStore.exitSelectionMode()
            } else {
                enterSelectionMode()
            }
        }
    }

    LaunchedEffect(toggleTrackpadToken) {
        if (toggleTrackpadToken > 0 && AppLockPolicy.allowsTerminalTrackpad(isLocked = isLocked)) {
            onHaptic(NativeHapticStyle.SELECTION)
            isTrackpadEnabled = !isTrackpadEnabled
        }
    }

    LaunchedEffect(summarizeToken) {
        if (summarizeToken > 0 && !isLocked) {
            triggerSummarize()
        }
    }

    LaunchedEffect(isTrackpadEnabled) {
        onTrackpadEnabledChanged?.invoke(isTrackpadEnabled)
    }

    LaunchedEffect(uiState.isSelectionModeActive) {
        onSelectionModeChanged?.invoke(uiState.isSelectionModeActive)
    }

    LaunchedEffect(requestFocusToken, canvasViewRef, isLocked) {
        if (requestFocusToken > 0 && !isLocked && !uiState.isSelectionModeActive) {
            canvasViewRef?.requestFocus()
        }
    }

    // Strictly memory-only wipe on dismiss (guarded by session identity so switching A -> B keeps B alive).
    DisposableEffect(terminalStore, profile.id, sessionId, hostId) {
        onDispose {
            latestOnTerminalFocusChanged?.invoke(false)
            keepAwakeManager.setNativeLease(false, wakeLeaseOwnerId)
            if (terminalStore.currentState.activeProfileId == profile.id &&
                terminalStore.currentState.activeSessionId == sessionId &&
                terminalStore.currentState.activeHostId == hostId
            ) {
                terminalStore.onOsc52ClipboardWrite = null
            }
            if (latestShouldKeepConnectionOnDisappear?.invoke() != true) {
                terminalStore.disconnectAndWipeIfMatching(
                    profileId = profile.id,
                    sessionId = sessionId,
                    hostId = hostId,
                )
            }
        }
    }

    val foldingFeature = layoutProfile.foldingFeature
    val topWeight = if (isTabletopTerminalActive) {
        if (foldingFeature != null &&
            foldingFeature.hasValidHorizontalHingeBounds &&
            layoutProfile.windowHeightDp > 0
        ) {
            (foldingFeature.hingeTopDp.toFloat() / layoutProfile.windowHeightDp.toFloat()).coerceIn(0.38f, 0.62f)
        } else {
            0.52f
        }
    } else {
        1f
    }
    val bottomWeight = (1f - topWeight).coerceIn(0.38f, 0.62f)
    val hingeGapDp = if (isTabletopTerminalActive &&
        foldingFeature != null &&
        foldingFeature.hasValidHorizontalHingeBounds
    ) {
        (foldingFeature.hingeBottomDp - foldingFeature.hingeTopDp).coerceAtLeast(0).dp
    } else {
        0.dp
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(NativeTerminalTheme.Background)
            .semantics { isTraversalGroup = true }
            .testTag("nativeTerminal.root"),
    ) {
        // ---- Top Pane (full height in standard mode; upper hinge pane in foldable tabletop mode) ----
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .weight(topWeight)
                .then(
                if (isTabletopTerminalActive) {
                    Modifier
                        .semantics { isTraversalGroup = true }
                        .testTag("shell.tabletopSplitTopPane")
                } else {
                    Modifier
                },
                ),
        ) {
            if (!embeddedInWideShell) {
                NativeTerminalTopToolbar(
                    uiState = uiState,
                    fontSizePt = fontSizePt,
                    colorBadge = colorBadge,
                    showBackButton = !isEmbeddedInInspector && showBackButton && onBack != null,
                    isLocked = isLocked,
                    isTrackpadEnabled = isTrackpadEnabled,
                    isWakeLeaseActive = isWakeLeaseActive,
                    canRestoreTabletop = !isEmbeddedInInspector && layoutProfile.isTabletopPosture && tabletopExpandedFullScreen && tabletopNav != null,
                    hasDiff = !isEmbeddedInInspector && diffViewerRequest != null,
                    hasFiles = !isEmbeddedInInspector && onOpenFileBrowser != null && fileBrowserRequest != null,
                    hasShareQr = !isEmbeddedInInspector && onShareRouteQr != null,
                    hasSummarize = !isEmbeddedInInspector && showSummarizeAction && onSummarizeTerminalLog != null,
                    isEmbeddedInInspector = isEmbeddedInInspector,
                    hasInspectorToggle = !isEmbeddedInInspector && onToggleInspector != null,
                    isInspectorOpen = isInspectorOpen,
                    onBack = {
                        onHaptic(NativeHapticStyle.LIGHT)
                        canvasViewRef?.hideSoftKeyboard()
                        onBack?.invoke()
                    },
                    onToggleSelect = {
                        if (uiState.isSelectionModeActive) {
                            onHaptic(NativeHapticStyle.SELECTION)
                            terminalStore.exitSelectionMode()
                        } else {
                            enterSelectionMode()
                        }
                    },
                    onTogglePad = {
                        if (AppLockPolicy.allowsTerminalTrackpad(isLocked = isLocked)) {
                            onHaptic(NativeHapticStyle.SELECTION)
                            isTrackpadEnabled = !isTrackpadEnabled
                        }
                    },
                    onOpenFiles = {
                        val req = fileBrowserRequest ?: return@NativeTerminalTopToolbar
                        if (AppLockPolicy.allowsFileBrowserPresentation(isLocked = isLocked)) {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onOpenFileBrowser?.invoke(req)
                        }
                    },
                    onOpenDiff = {
                        val req = diffViewerRequest ?: return@NativeTerminalTopToolbar
                        if (AppLockPolicy.allowsDiffViewerPresentation(isLocked = isLocked)) {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onOpenDiffViewer(req)
                        }
                    },
                    onToggleWake = {
                        if (!isLocked) {
                            onHaptic(NativeHapticStyle.SELECTION)
                            isWakeLeaseActive = !isWakeLeaseActive
                            keepAwakeManager.setNativeLease(isWakeLeaseActive, wakeLeaseOwnerId)
                            onShowToast(
                                NativeToastPayload(
                                    kind = NativeToastKind.INFO,
                                    message = if (isWakeLeaseActive) "Screen will stay awake" else "Keep Awake off",
                                ),
                            )
                        }
                    },
                    onRestoreTabletop = {
                        onHaptic(NativeHapticStyle.SELECTION)
                        tabletopExpandedFullScreen = false
                    },
                    onOpenWebFallback = {
                        if (!isLocked) {
                            onHaptic(NativeHapticStyle.LIGHT)
                            canvasViewRef?.hideSoftKeyboard()
                            onOpenWebFallback(sessionHashRoute)
                        }
                    },
                    onRequestStop = {
                        if (!isLocked) {
                            onHaptic(NativeHapticStyle.WARNING)
                            confirmingStop = true
                        }
                    },
                    onRequestReattach = {
                        if (!isLocked && AppLockPolicy.allowsNativeTerminalNetworkActivity(isLocked = isLocked)) {
                            onHaptic(NativeHapticStyle.SELECTION)
                            scope.launch {
                                val created = terminalStore.reattachAdoptedSession()
                                if (created != null) {
                                    onSessionReattached?.invoke(created)
                                }
                            }
                        }
                    },
                    onShareQr = {
                        if (AppLockPolicy.allowsRouteHandoffQR(isLocked = isLocked)) {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onShareRouteQr?.invoke(sessionHashRoute)
                        }
                    },
                    onSummarize = triggerSummarize,
                    onToggleInspector = {
                        if (!isLocked) {
                            onHaptic(NativeHapticStyle.SELECTION)
                            onToggleInspector?.invoke()
                        }
                    },
                )
            }

            if (uiState.skipPermissionsEnabled && !isLocked) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(NativeTerminalTheme.StatusAmberBannerBg)
                        .padding(horizontal = 12.dp, vertical = 5.dp)
                        .testTag("nativeTerminal.skipPermissionsBanner"),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Warning,
                        contentDescription = null,
                        tint = NativeTerminalTheme.StatusBrightAmber,
                        modifier = Modifier.size(13.dp),
                    )
                    Text(
                        text = "Approvals are bypassed for this session.",
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Medium,
                        color = NativeTerminalTheme.StatusBrightAmber,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            if (uiState.adopted && !uiState.takeOverAdoptedSize && !isLocked) {
                Column(modifier = Modifier.fillMaxWidth()) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(NativeTerminalTheme.SurfaceElevated)
                            .padding(horizontal = 12.dp, vertical = 5.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.ViewStream,
                            contentDescription = null,
                            tint = NativeTerminalTheme.TextDim,
                            modifier = Modifier.size(13.dp),
                        )
                        Text(
                            text = "Mirrored tmux pane (${uiState.cols}×${uiState.rows})",
                            fontSize = 11.sp,
                            color = NativeTerminalTheme.TextDim,
                            modifier = Modifier.weight(1f),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = "Fit Screen",
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = NativeTerminalTheme.CursorBlue,
                            modifier = Modifier
                                .clip(CircleShape)
                                .clickable {
                                    onHaptic(NativeHapticStyle.SELECTION)
                                    terminalStore.enableAdoptedSizeTakeOver()
                                }
                                .padding(horizontal = 8.dp, vertical = 2.dp)
                                .testTag("nativeTerminal.fitAdoptedButton"),
                        )
                    }
                    HorizontalDivider(color = NativeTerminalTheme.Border)
                }
            }

            val noticeText = resolveStatusNoticeText(uiState)
            if (noticeText != null && !isLocked) {
                Column(modifier = Modifier.fillMaxWidth()) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(NativeTerminalTheme.SurfaceElevated)
                            .padding(horizontal = 12.dp, vertical = 6.dp)
                            .testTag("nativeTerminal.noticeBar"),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = if (uiState.fatalMessage != null) Icons.Rounded.Warning else Icons.Rounded.Info,
                            contentDescription = null,
                            tint = if (uiState.fatalMessage != null) NativeTerminalTheme.StatusRed else NativeTerminalTheme.StatusAmber,
                            modifier = Modifier.size(13.dp),
                        )
                        Text(
                            text = noticeText,
                            fontSize = 11.sp,
                            color = NativeTerminalTheme.Foreground.copy(alpha = 0.90f),
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        if (uiState.connectionState != NativeTerminalConnectionState.CONNECTED &&
                            uiState.isSessionAlive &&
                            uiState.fatalMessage == null
                        ) {
                            Text(
                                text = "Reconnect",
                                fontSize = 11.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = NativeTerminalTheme.CursorBlue,
                                modifier = Modifier
                                    .clip(CircleShape)
                                    .clickable { terminalStore.reconnectNow() }
                                    .padding(horizontal = 8.dp, vertical = 2.dp)
                                    .testTag("nativeTerminal.reconnectButton"),
                            )
                        }
                        if (!uiState.isSessionAlive && !uiState.adoptTargetId.isNullOrBlank()) {
                            Text(
                                text = if (uiState.isReattaching) "Re-attaching…" else "Re-attach",
                                fontSize = 11.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = NativeTerminalTheme.CursorBlue,
                                modifier = Modifier
                                    .clip(CircleShape)
                                    .clickable(enabled = !isLocked && !uiState.isReattaching) {
                                        onHaptic(NativeHapticStyle.SELECTION)
                                        scope.launch {
                                            val created = terminalStore.reattachAdoptedSession()
                                            if (created != null) {
                                                onSessionReattached?.invoke(created)
                                            }
                                        }
                                    }
                                    .padding(horizontal = 8.dp, vertical = 2.dp)
                                    .testTag("nativeTerminal.noticeReattachButton"),
                            )
                        }
                        if (uiState.fatalMessage != null) {
                            Text(
                                text = "Web Terminal",
                                fontSize = 11.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = NativeTerminalTheme.CursorBlue,
                                modifier = Modifier
                                    .clip(CircleShape)
                                    .clickable { onOpenWebFallback(sessionHashRoute) }
                                    .padding(horizontal = 8.dp, vertical = 2.dp)
                                    .testTag("nativeTerminal.noticeWebFallbackButton"),
                            )
                        }
                    }
                    HorizontalDivider(color = NativeTerminalTheme.Border)
                }
            }

            // ---- Live 120 Hz Canvas + Trackpad / Jump-to-Bottom / Frozen Selection Overlay ----
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .clipToBounds()
                    .background(NativeTerminalTheme.Background)
                    .semantics {
                        isTraversalGroup = true
                        contentDescription = "Terminal viewport"
                    }
                    .testTag("nativeTerminal.viewport"),
            ) {
                AndroidView(
                    factory = { ctx ->
                        NativeTerminalCanvasView(ctx).also { view ->
                            canvasViewRef = view
                            view.terminalStore = terminalStore
                            view.isLocked = isLocked
                            view.setFontSizePt(fontSizePt)
                            view.onSendText = { text -> terminalStore.sendInput(text) }
                            view.onClearModifiers = {
                                isCtrlLatched = false
                                isAltLatched = false
                            }
                            view.onClearScrollbackAndScreen = {
                                terminalStore.clearScrollbackAndVisibleScreen()
                            }
                            view.onPasteRequested = pasteFromClipboard
                            view.onEnterSelectionMode = enterSelectionMode
                            view.onFontSizeChanged = { newPt ->
                                fontSizePt = newPt
                                fontPrefStore.saveFontSize(newPt)
                            }
                            view.onViewportGridSizeChanged = { size ->
                                terminalStore.updateViewportGridSize(size)
                            }
                            view.onScrolledUpChanged = { scrolledUp ->
                                isScrolledUp = scrolledUp
                            }
                            view.onFocusStateChanged = { focused ->
                                latestOnTerminalFocusChanged?.invoke(focused && !latestSelectionMode && !latestIsLocked)
                            }
                            view.onHaptic = onHaptic
                        }
                    },
                    update = { view ->
                        canvasViewRef = view
                        view.terminalStore = terminalStore
                        view.isLocked = isLocked
                        view.isCtrlLatched = isCtrlLatched
                        view.isAltLatched = isAltLatched
                        view.setFontSizePt(fontSizePt)
                        view.onSendText = { text -> terminalStore.sendInput(text) }
                        view.onPasteRequested = pasteFromClipboard
                        view.onEnterSelectionMode = enterSelectionMode
                        view.onFocusStateChanged = { focused ->
                            latestOnTerminalFocusChanged?.invoke(focused && !latestSelectionMode && !latestIsLocked)
                        }
                        view.visibility = if (uiState.isSelectionModeActive || isLocked) {
                            android.view.View.INVISIBLE
                        } else {
                            android.view.View.VISIBLE
                        }
                        view.notifyBufferUpdated(
                            revision = uiState.bufferRevision,
                            totalLineCount = uiState.totalLineCount,
                            isAlternate = uiState.isAlternateScreenActive,
                        )
                    },
                    modifier = Modifier
                        .fillMaxSize()
                        .clipToBounds()
                        .alpha(if (uiState.isSelectionModeActive || isLocked) 0f else 1f)
                        .testTag("nativeTerminal.canvas"),
                )

                if (isTrackpadEnabled && !isTabletopTerminalActive && !uiState.isSelectionModeActive && !isLocked) {
                    TerminalTouchTrackpadOverlay(
                        mode = trackpadMode,
                        isLocked = isLocked,
                        onEmitStep = sendTrackpadStep,
                        onToggleMode = {
                            trackpadMode = if (trackpadMode == TerminalTrackpadScrollMode.ARROWS) {
                                TerminalTrackpadScrollMode.TMUX_SCROLL
                            } else {
                                TerminalTrackpadScrollMode.ARROWS
                            }
                        },
                        onDisable = { isTrackpadEnabled = false },
                        onHaptic = onHaptic,
                        modifier = Modifier.fillMaxSize(),
                    )
                }

                if (isScrolledUp && !uiState.isSelectionModeActive && !isLocked) {
                    Surface(
                        shape = CircleShape,
                        color = PocketColors.Accent.copy(alpha = 0.92f),
                        shadowElevation = 6.dp,
                        modifier = Modifier
                            .align(Alignment.BottomEnd)
                            .padding(end = 12.dp, bottom = 10.dp)
                            .clip(CircleShape)
                            .clickable {
                                onHaptic(NativeHapticStyle.LIGHT)
                                canvasViewRef?.scrollToBottom()
                            }
                            .testTag("nativeTerminal.jumpToBottomButton")
                            .semantics { contentDescription = "Jump to latest terminal output" },
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 11.dp, vertical = 7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.ArrowDownward,
                                contentDescription = null,
                                tint = Color.White,
                                modifier = Modifier.size(13.dp),
                            )
                            Text(
                                text = "Latest",
                                fontSize = 11.sp,
                                fontWeight = FontWeight.SemiBold,
                                color = Color.White,
                                maxLines = 1,
                            )
                        }
                    }
                }

                val selectionSnapshot = uiState.frozenSelectionSnapshot
                if (uiState.isSelectionModeActive && selectionSnapshot != null && !isLocked) {
                    NativeTerminalSelectionOverlay(
                        snapshot = selectionSnapshot,
                        fontSizePt = fontSizePt,
                        isLocked = isLocked,
                        onCopyText = copyToClipboardSilently,
                        onDone = {
                            onHaptic(NativeHapticStyle.SELECTION)
                            terminalStore.exitSelectionMode()
                        },
                        modifier = Modifier.fillMaxSize(),
                    )
                }
            }
        }

        // ---- Bottom Controls: Foldable Tabletop Deck OR Unified Macro Bar + Quick Key Bar ----
        if (isTabletopTerminalActive) {
            if (hingeGapDp > 0.dp) {
                Spacer(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(hingeGapDp)
                        .background(NativeTerminalTheme.Background),
                )
            }
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(bottomWeight),
            ) {
                TabletopControlDeck(
                    serverName = uiState.title.ifBlank { profile.name },
                    dockState = tabletopNav.dockState,
                    isDarkSurface = true,
                    isVoiceActive = tabletopNav.isVoiceActive,
                    isLocked = isLocked,
                    isTerminalActive = true,
                    canOpenDiff = diffViewerRequest != null,
                    colorBadge = colorBadge,
                    canReturnToNativeHome = onBack != null,
                    onReturnToNativeHome = onBack,
                    onOpenFileBrowser = if (onOpenFileBrowser != null && fileBrowserRequest != null) {
                        {
                            if (AppLockPolicy.allowsFileBrowserPresentation(isLocked = isLocked)) {
                                onOpenFileBrowser(fileBrowserRequest)
                            }
                        }
                    } else {
                        null
                    },
                    onShareRouteQr = onShareRouteQr?.let { cb ->
                        {
                            if (AppLockPolicy.allowsRouteHandoffQR(isLocked = isLocked)) {
                                cb(sessionHashRoute)
                            }
                        }
                    },
                    showSummarizeTerminalLog = showSummarizeAction && onSummarizeTerminalLog != null,
                    onSummarizeTerminalLog = triggerSummarize,
                    macroStore = macroStore,
                    trackpadMode = trackpadMode,
                    onToggleTrackpadMode = {
                        trackpadMode = if (trackpadMode == TerminalTrackpadScrollMode.ARROWS) {
                            TerminalTrackpadScrollMode.TMUX_SCROLL
                        } else {
                            TerminalTrackpadScrollMode.ARROWS
                        }
                    },
                    onEmitTrackpadStep = sendTrackpadStep,
                    onTriggerMacro = triggerMacro,
                    onSendQuickKey = sendQuickKeyPayload,
                    onOpenMacroEditor = onOpenMacroEditor,
                    onOpenDiff = {
                        val req = diffViewerRequest ?: return@TabletopControlDeck
                        if (AppLockPolicy.allowsDiffViewerPresentation(isLocked = isLocked)) {
                            onOpenDiffViewer(req)
                        }
                    },
                    onSelectTab = tabletopNav.onSelectTab,
                    onOpenInbox = tabletopNav.onOpenInbox,
                    onTriggerVoice = tabletopNav.onTriggerVoice,
                    onOpenCommandPalette = tabletopNav.onOpenCommandPalette,
                    onOpenServerSwitcher = tabletopNav.onOpenServerSwitcher,
                    onQuickCapture = tabletopNav.onQuickCapture,
                    onOpenAdjacentWindow = tabletopNav.onOpenAdjacentWindow,
                    onExpandFullScreen = { tabletopExpandedFullScreen = true },
                    onHaptic = onHaptic,
                )
            }
        } else if (!uiState.isSelectionModeActive && !isLocked) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(NativeTerminalTheme.Background)
                    .testTag("nativeTerminal.dockedAccessoryBar"),
            ) {
                TerminalMacroBar(
                    macroStore = macroStore,
                    isTrackpadEnabled = isTrackpadEnabled,
                    trackpadMode = trackpadMode,
                    isLocked = isLocked,
                    colorBadge = colorBadge,
                    onOpenFileBrowser = if (onOpenFileBrowser != null && fileBrowserRequest != null) {
                        {
                            if (AppLockPolicy.allowsFileBrowserPresentation(isLocked = isLocked)) {
                                onOpenFileBrowser(fileBrowserRequest)
                            }
                        }
                    } else {
                        null
                    },
                    onShareRouteQr = onShareRouteQr?.let { cb ->
                        {
                            if (AppLockPolicy.allowsRouteHandoffQR(isLocked = isLocked)) {
                                cb(sessionHashRoute)
                            }
                        }
                    },
                    showSummarizeAction = showSummarizeAction && onSummarizeTerminalLog != null,
                    onSummarizeTerminalLog = triggerSummarize,
                    onToggleTrackpad = { isTrackpadEnabled = !isTrackpadEnabled },
                    onToggleTrackpadMode = {
                        trackpadMode = if (trackpadMode == TerminalTrackpadScrollMode.ARROWS) {
                            TerminalTrackpadScrollMode.TMUX_SCROLL
                        } else {
                            TerminalTrackpadScrollMode.ARROWS
                        }
                    },
                    onTriggerMacro = triggerMacro,
                    onOpenEditor = onOpenMacroEditor,
                    onHaptic = onHaptic,
                )

                NativeTerminalKeyBar(
                    isCtrlLatched = isCtrlLatched,
                    isAltLatched = isAltLatched,
                    showMore = showMoreKeys,
                    isDisabled = isLocked || !uiState.canSendInput,
                    isLocked = isLocked,
                    onSendSequence = sendTerminalSequence,
                    onToggleCtrl = { isCtrlLatched = !isCtrlLatched },
                    onToggleAlt = { isAltLatched = !isAltLatched },
                    onToggleMore = { showMoreKeys = !showMoreKeys },
                    onPaste = pasteFromClipboard,
                    onShowKeyboard = { canvasViewRef?.showSoftKeyboard() },
                    onHaptic = onHaptic,
                )
            }
        }
    }

    if (confirmingStop && !isLocked) {
        AlertDialog(
            onDismissRequest = { confirmingStop = false },
            title = {
                Text(
                    if (uiState.adopted) {
                        "Detach from tmux session \"${uiState.title}\"?"
                    } else {
                        "Stop terminal \"${uiState.title}\"?"
                    },
                )
            },
            text = {
                Text(
                    if (uiState.adopted) {
                        "The underlying tmux pane will stay alive on the host so you can re-attach later."
                    } else {
                        "The running shell process will be terminated. Conversation history stays saved."
                    },
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmingStop = false
                        onHaptic(NativeHapticStyle.WARNING)
                        scope.launch {
                            val stopped = terminalStore.stopActiveSession()
                            if (stopped) {
                                onSessionStopped()
                            }
                        }
                    },
                    modifier = Modifier.testTag("nativeTerminal.confirmStopButton"),
                ) {
                    Text(
                        if (uiState.adopted) "Detach" else "Stop Session",
                        color = PocketColors.Danger,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmingStop = false }) {
                    Text("Cancel")
                }
            },
        )
    }

    val recreatePrompt = uiState.recreatePrompt
    if (recreatePrompt != null && !isLocked) {
        AlertDialog(
            onDismissRequest = { terminalStore.dismissRecreatePrompt() },
            title = { Text("Recreate tmux session") },
            text = {
                Text(
                    "The tmux session \"${recreatePrompt.sessionName}\" is no longer running on this host. Recreate it in ${recreatePrompt.displayLocation} and attach?",
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        onHaptic(NativeHapticStyle.SELECTION)
                        scope.launch {
                            val created = terminalStore.recreateAndAttachAdoptedSession()
                            if (created != null) {
                                onSessionReattached?.invoke(created)
                            }
                        }
                    },
                    modifier = Modifier.testTag("nativeTerminal.confirmRecreateButton"),
                ) {
                    Text("Recreate & Attach", fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { terminalStore.dismissRecreatePrompt() }) {
                    Text("Cancel")
                }
            },
        )
    }
}

@Composable
private fun NativeTerminalTopToolbar(
    uiState: NativeTerminalUiState,
    fontSizePt: Int,
    colorBadge: com.shifamily.pocketagent.core.HostColorBadgeInfo?,
    showBackButton: Boolean,
    isLocked: Boolean,
    isTrackpadEnabled: Boolean,
    isWakeLeaseActive: Boolean,
    canRestoreTabletop: Boolean,
    hasDiff: Boolean,
    hasFiles: Boolean,
    hasShareQr: Boolean,
    hasSummarize: Boolean,
    isEmbeddedInInspector: Boolean = false,
    hasInspectorToggle: Boolean = false,
    isInspectorOpen: Boolean = false,
    onBack: () -> Unit,
    onToggleSelect: () -> Unit,
    onTogglePad: () -> Unit,
    onOpenFiles: () -> Unit,
    onOpenDiff: () -> Unit,
    onToggleWake: () -> Unit,
    onRestoreTabletop: () -> Unit,
    onOpenWebFallback: () -> Unit,
    onRequestStop: () -> Unit,
    onRequestReattach: () -> Unit = {},
    onShareQr: () -> Unit,
    onSummarize: () -> Unit,
    onToggleInspector: () -> Unit = {},
) {
    val statusColor = when {
        !uiState.isSessionAlive -> Color(0xFF808080)
        uiState.connectionState == NativeTerminalConnectionState.CONNECTED -> NativeTerminalTheme.StatusGreen
        uiState.connectionState == NativeTerminalConnectionState.CONNECTING ||
            uiState.connectionState == NativeTerminalConnectionState.RECONNECTING -> NativeTerminalTheme.StatusAmber

        else -> NativeTerminalTheme.StatusRed
    }

    BoxWithConstraints(
        modifier = Modifier
            .fillMaxWidth()
            .background(NativeTerminalTheme.Background)
            .testTag("nativeTerminal.toolbar"),
    ) {
        val useTwoRow = maxWidth < 680.dp
        Column(modifier = Modifier.fillMaxWidth()) {
            if (useTwoRow) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(38.dp)
                        .padding(horizontal = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (showBackButton) {
                        Surface(
                            shape = CircleShape,
                            color = Color.White.copy(alpha = 0.09f),
                            modifier = Modifier
                                .clip(CircleShape)
                                .clickable(enabled = !isLocked, onClick = onBack)
                                .testTag("nativeTerminal.backButton")
                                .semantics { contentDescription = "Back to Native Home" },
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 5.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(3.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                                    contentDescription = null,
                                    tint = NativeTerminalTheme.AccentBlue,
                                    modifier = Modifier.size(13.dp),
                                )
                                Text(
                                    text = "Home",
                                    fontSize = 11.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    color = NativeTerminalTheme.AccentBlue,
                                    maxLines = 1,
                                )
                            }
                        }
                    }

                    Box(
                        modifier = Modifier
                            .size(8.dp)
                            .background(statusColor, CircleShape)
                            .semantics { contentDescription = uiState.connectionState.displayLabel },
                    )
                    Text(
                        text = uiState.title,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = NativeTerminalTheme.Foreground,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    if (colorBadge != null) {
                        HostColorBadgePill(
                            badge = colorBadge,
                            isDarkSurface = true,
                            compact = true,
                            modifier = Modifier.testTag("nativeTerminal.hostColorBadge"),
                        )
                    }
                    Spacer(modifier = Modifier.weight(1f))
                    Text(
                        text = "${uiState.cols}×${uiState.rows} · ${fontSizePt}pt",
                        fontSize = 10.sp,
                        fontFamily = FontFamily.Monospace,
                        fontWeight = FontWeight.Medium,
                        color = NativeTerminalTheme.TextDim,
                        maxLines = 1,
                        modifier = Modifier.testTag("nativeTerminal.gridSizeBadge"),
                    )
                    if (hasShareQr && !isLocked) {
                        Surface(
                            shape = CircleShape,
                            color = Color.White.copy(alpha = 0.09f),
                            modifier = Modifier
                                .size(26.dp)
                                .clip(CircleShape)
                                .clickable(onClick = onShareQr)
                                .testTag("nativeTerminal.shareQRButton")
                                .semantics { contentDescription = "Share View as QR" },
                        ) {
                            Box(contentAlignment = Alignment.Center) {
                                Icon(
                                    imageVector = Icons.Rounded.QrCode2,
                                    contentDescription = "Share View as QR",
                                    tint = Color.White.copy(alpha = 0.85f),
                                    modifier = Modifier.size(14.dp),
                                )
                            }
                        }
                    }
                }

                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(36.dp)
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    ToolbarActionPills(
                        isLocked = isLocked,
                        isSelectionActive = uiState.isSelectionModeActive,
                        isTrackpadEnabled = isTrackpadEnabled,
                        isWakeLeaseActive = isWakeLeaseActive,
                        isSessionAlive = uiState.isSessionAlive,
                        isAdopted = uiState.adopted,
                        adoptTargetId = uiState.adoptTargetId,
                        isReattaching = uiState.isReattaching,
                        isStopping = uiState.isStopping,
                        canRestoreTabletop = canRestoreTabletop,
                        hasFiles = hasFiles,
                        hasDiff = hasDiff,
                        hasSummarize = hasSummarize,
                        showWebFallback = !isEmbeddedInInspector,
                        hasInspectorToggle = hasInspectorToggle,
                        isInspectorOpen = isInspectorOpen,
                        onToggleSelect = onToggleSelect,
                        onTogglePad = onTogglePad,
                        onOpenFiles = onOpenFiles,
                        onOpenDiff = onOpenDiff,
                        onToggleWake = onToggleWake,
                        onRestoreTabletop = onRestoreTabletop,
                        onSummarize = onSummarize,
                        onOpenWebFallback = onOpenWebFallback,
                        onRequestStop = onRequestStop,
                        onRequestReattach = onRequestReattach,
                        onToggleInspector = onToggleInspector,
                    )
                }
            } else {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(44.dp)
                        .padding(horizontal = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(8.dp)
                            .background(statusColor, CircleShape)
                            .semantics { contentDescription = uiState.connectionState.displayLabel },
                    )
                    Text(
                        text = uiState.title,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = NativeTerminalTheme.Foreground,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    if (colorBadge != null) {
                        HostColorBadgePill(
                            badge = colorBadge,
                            isDarkSurface = true,
                            compact = true,
                            modifier = Modifier.testTag("nativeTerminal.hostColorBadge"),
                        )
                    }
                    Surface(
                        shape = CircleShape,
                        color = Color.White.copy(alpha = 0.07f),
                    ) {
                        Text(
                            text = "${uiState.cols}×${uiState.rows} · ${fontSizePt}pt",
                            fontSize = 11.sp,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.Medium,
                            color = NativeTerminalTheme.TextDim,
                            maxLines = 1,
                            modifier = Modifier
                                .padding(horizontal = 7.dp, vertical = 3.dp)
                                .testTag("nativeTerminal.gridSizeBadge"),
                        )
                    }
                    Spacer(modifier = Modifier.weight(1f))
                    Row(
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        ToolbarActionPills(
                            isLocked = isLocked,
                            isSelectionActive = uiState.isSelectionModeActive,
                            isTrackpadEnabled = isTrackpadEnabled,
                            isWakeLeaseActive = isWakeLeaseActive,
                            isSessionAlive = uiState.isSessionAlive,
                            isAdopted = uiState.adopted,
                            adoptTargetId = uiState.adoptTargetId,
                            isReattaching = uiState.isReattaching,
                            isStopping = uiState.isStopping,
                            canRestoreTabletop = canRestoreTabletop,
                            hasFiles = hasFiles,
                            hasDiff = hasDiff,
                            hasSummarize = hasSummarize,
                            showWebFallback = !isEmbeddedInInspector,
                            hasInspectorToggle = hasInspectorToggle,
                            isInspectorOpen = isInspectorOpen,
                            onToggleSelect = onToggleSelect,
                            onTogglePad = onTogglePad,
                            onOpenFiles = onOpenFiles,
                            onOpenDiff = onOpenDiff,
                            onToggleWake = onToggleWake,
                            onRestoreTabletop = onRestoreTabletop,
                            onSummarize = onSummarize,
                            onOpenWebFallback = onOpenWebFallback,
                            onRequestStop = onRequestStop,
                            onRequestReattach = onRequestReattach,
                            onToggleInspector = onToggleInspector,
                        )
                        if (hasShareQr && !isLocked) {
                            Surface(
                                shape = CircleShape,
                                color = Color.White.copy(alpha = 0.09f),
                                modifier = Modifier
                                    .size(28.dp)
                                    .clip(CircleShape)
                                    .clickable(onClick = onShareQr)
                                    .testTag("nativeTerminal.shareQRButton")
                                    .semantics { contentDescription = "Share View as QR" },
                            ) {
                                Box(contentAlignment = Alignment.Center) {
                                    Icon(
                                        imageVector = Icons.Rounded.QrCode2,
                                        contentDescription = "Share View as QR",
                                        tint = Color.White.copy(alpha = 0.85f),
                                        modifier = Modifier.size(14.dp),
                                    )
                                }
                            }
                        }
                    }
                }
            }
            HorizontalDivider(color = NativeTerminalTheme.Border)
        }
    }
}

@Composable
private fun ToolbarActionPills(
    isLocked: Boolean,
    isSelectionActive: Boolean,
    isTrackpadEnabled: Boolean,
    isWakeLeaseActive: Boolean,
    isSessionAlive: Boolean,
    isAdopted: Boolean = false,
    adoptTargetId: String? = null,
    isReattaching: Boolean = false,
    isStopping: Boolean,
    canRestoreTabletop: Boolean,
    hasFiles: Boolean,
    hasDiff: Boolean,
    hasSummarize: Boolean,
    showWebFallback: Boolean = true,
    hasInspectorToggle: Boolean = false,
    isInspectorOpen: Boolean = false,
    onToggleSelect: () -> Unit,
    onTogglePad: () -> Unit,
    onOpenFiles: () -> Unit,
    onOpenDiff: () -> Unit,
    onToggleWake: () -> Unit,
    onRestoreTabletop: () -> Unit,
    onSummarize: () -> Unit,
    onOpenWebFallback: () -> Unit,
    onRequestStop: () -> Unit,
    onRequestReattach: () -> Unit = {},
    onToggleInspector: () -> Unit = {},
) {
    TerminalToolbarPill(
        label = if (isSelectionActive) "Done" else "Select",
        icon = if (isSelectionActive) Icons.Rounded.CheckCircle else Icons.Rounded.SelectAll,
        isActive = isSelectionActive,
        tint = NativeTerminalTheme.CursorBlue,
        enabled = !isLocked,
        tag = "nativeTerminal.selectButton",
        onClick = onToggleSelect,
    )
    TerminalToolbarPill(
        label = "Pad",
        icon = Icons.Rounded.TouchApp,
        isActive = isTrackpadEnabled,
        tint = PocketColors.Accent,
        enabled = !isLocked,
        tag = "nativeTerminal.padButton",
        onClick = onTogglePad,
    )
    if (hasFiles) {
        TerminalFilesEntryChip(
            isLocked = isLocked,
            onClick = onOpenFiles,
            testTagValue = "nativeTerminal.filesButton",
        )
    }
    if (hasDiff) {
        TerminalToolbarPill(
            label = "Diff",
            icon = Icons.Rounded.Difference,
            isActive = false,
            tint = Color.White,
            enabled = !isLocked,
            tag = "nativeTerminal.diffButton",
            onClick = onOpenDiff,
        )
    }
    TerminalToolbarPill(
        label = "Wake",
        icon = Icons.Rounded.WbSunny,
        isActive = isWakeLeaseActive,
        tint = NativeTerminalTheme.StatusBrightAmber,
        enabled = !isLocked,
        tag = "nativeTerminal.wakeButton",
        onClick = onToggleWake,
    )
    if (canRestoreTabletop) {
        TerminalToolbarPill(
            label = "Split",
            icon = Icons.Rounded.Splitscreen,
            isActive = false,
            tint = NativeTerminalTheme.AccentBlue,
            enabled = !isLocked,
            tag = "nativeTerminal.restoreTabletopButton",
            onClick = onRestoreTabletop,
        )
    }
    if (hasSummarize && !isLocked) {
        TerminalToolbarPill(
            label = "Summarize",
            icon = Icons.Rounded.AutoAwesome,
            isActive = false,
            tint = NativeTerminalTheme.AccentBlue,
            enabled = true,
            tag = "nativeTerminal.summarizeButton",
            onClick = onSummarize,
        )
    }
    if (hasInspectorToggle) {
        TerminalToolbarPill(
            label = "Inspector",
            icon = Icons.AutoMirrored.Rounded.ViewSidebar,
            isActive = isInspectorOpen,
            tint = PocketColors.Accent,
            enabled = !isLocked,
            tag = "nativeTerminal.inspectorButton",
            onClick = onToggleInspector,
        )
    }
    if (showWebFallback) {
        TerminalToolbarPill(
            label = "Web",
            icon = Icons.Rounded.Public,
            isActive = false,
            tint = Color.White,
            enabled = !isLocked,
            tag = "nativeTerminal.webFallbackButton",
            onClick = onOpenWebFallback,
        )
    }
    if (isSessionAlive) {
        Surface(
            shape = CircleShape,
            color = NativeTerminalTheme.StatusRed.copy(alpha = 0.16f),
            border = BorderStroke(0.5.dp, NativeTerminalTheme.StatusRed.copy(alpha = 0.35f)),
            modifier = Modifier
                .clip(CircleShape)
                .clickable(enabled = !isLocked && !isStopping, onClick = onRequestStop)
                .testTag("nativeTerminal.stopButton")
                .semantics {
                    contentDescription = if (isAdopted) "Detach from tmux session" else "Stop terminal session"
                },
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 8.dp, vertical = 5.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.StopCircle,
                    contentDescription = null,
                    tint = NativeTerminalTheme.StatusRed,
                    modifier = Modifier.size(12.dp),
                )
                Text(
                    text = if (isAdopted) "Detach" else "Stop",
                    fontSize = 11.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = NativeTerminalTheme.StatusRed,
                    maxLines = 1,
                )
            }
        }
    } else if (!adoptTargetId.isNullOrBlank()) {
        Surface(
            shape = CircleShape,
            color = NativeTerminalTheme.CursorBlue.copy(alpha = 0.18f),
            border = BorderStroke(0.5.dp, NativeTerminalTheme.CursorBlue.copy(alpha = 0.45f)),
            modifier = Modifier
                .clip(CircleShape)
                .clickable(enabled = !isLocked && !isReattaching, onClick = onRequestReattach)
                .testTag("nativeTerminal.reattachButton")
                .semantics { contentDescription = "Re-attach to tmux session" },
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 8.dp, vertical = 5.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Refresh,
                    contentDescription = null,
                    tint = NativeTerminalTheme.CursorBlue,
                    modifier = Modifier.size(12.dp),
                )
                Text(
                    text = if (isReattaching) "Re-attaching…" else "Re-attach",
                    fontSize = 11.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = NativeTerminalTheme.CursorBlue,
                    maxLines = 1,
                )
            }
        }
    }
}

@Composable
private fun TerminalToolbarPill(
    label: String,
    icon: ImageVector,
    isActive: Boolean,
    tint: Color,
    enabled: Boolean,
    tag: String,
    onClick: () -> Unit,
) {
    Surface(
        shape = CircleShape,
        color = if (isActive) tint.copy(alpha = 0.85f) else Color.White.copy(alpha = 0.10f),
        border = BorderStroke(0.5.dp, if (isActive) tint else Color.White.copy(alpha = 0.14f)),
        modifier = Modifier
            .clip(CircleShape)
            .clickable(enabled = enabled, onClick = onClick)
            .testTag(tag)
            .semantics { contentDescription = label },
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = if (isActive) Color.White else Color.White.copy(alpha = 0.88f),
                modifier = Modifier.size(12.dp),
            )
            Text(
                text = label,
                fontSize = 11.sp,
                fontWeight = FontWeight.SemiBold,
                color = if (isActive) Color.White else Color.White.copy(alpha = 0.88f),
                maxLines = 1,
            )
        }
    }
}

@Composable
private fun NativeTerminalKeyBar(
    isCtrlLatched: Boolean,
    isAltLatched: Boolean,
    showMore: Boolean,
    isDisabled: Boolean,
    isLocked: Boolean,
    onSendSequence: (String) -> Unit,
    onToggleCtrl: () -> Unit,
    onToggleAlt: () -> Unit,
    onToggleMore: () -> Unit,
    onPaste: () -> Unit,
    onShowKeyboard: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(NativeTerminalTheme.Background)
            .testTag("nativeTerminal.keyBar"),
    ) {
        HorizontalDivider(color = NativeTerminalTheme.Border)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(38.dp)
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 8.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            TerminalSoftKey("Esc", "esc", isDisabled, onHaptic) { onSendSequence("\u001B") }
            TerminalLatchKey("Ctrl", "ctrl", isCtrlLatched, isDisabled, onHaptic, onToggleCtrl)
            TerminalSoftKey("^C", "ctrlC", isDisabled, onHaptic) { onSendSequence("\u0003") }
            TerminalSoftKey("Tab", "tab", isDisabled, onHaptic) { onSendSequence("\t") }
            TerminalSoftKey("↑", "up", isDisabled, onHaptic) { onSendSequence("\u001B[A") }
            TerminalSoftKey("↓", "down", isDisabled, onHaptic) { onSendSequence("\u001B[B") }
            TerminalSoftKey("←", "left", isDisabled, onHaptic) { onSendSequence("\u001B[D") }
            TerminalSoftKey("→", "right", isDisabled, onHaptic) { onSendSequence("\u001B[C") }
            TerminalSoftKey("⏎", "enter", isDisabled, onHaptic) { onSendSequence("\r") }
            TerminalLatchKey("Alt", "alt", isAltLatched, isDisabled, onHaptic, onToggleAlt)

            TerminalSoftKey(if (showMore) "«" else "»", "more", isLocked, onHaptic, onToggleMore)

            if (showMore) {
                TerminalSoftKey("⌫", "backspace", isDisabled, onHaptic) { onSendSequence("\u007F") }
                TerminalSoftKey("⇧Tab", "shiftTab", isDisabled, onHaptic) { onSendSequence("\u001B[Z") }
                TerminalSoftKey("^D", "ctrlD", isDisabled, onHaptic) { onSendSequence("\u0004") }
                TerminalSoftKey("^Z", "ctrlZ", isDisabled, onHaptic) { onSendSequence("\u001A") }
                TerminalSoftKey("^L", "ctrlL", isDisabled, onHaptic) { onSendSequence("\u000C") }
                TerminalSoftKey("^R", "ctrlR", isDisabled, onHaptic) { onSendSequence("\u0012") }
                TerminalSoftKey("Paste", "paste", isDisabled, onHaptic, onPaste)
            }

            Surface(
                shape = RoundedCornerShape(6.dp),
                color = Color.White.copy(alpha = 0.12f),
                modifier = Modifier
                    .height(28.dp)
                    .widthIn(min = 34.dp)
                    .clip(RoundedCornerShape(6.dp))
                    .clickable(enabled = !isLocked) {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onShowKeyboard()
                    }
                    .testTag("nativeTerminal.key.keyboardToggle")
                    .semantics { contentDescription = "Show keyboard" },
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = Icons.Rounded.Keyboard,
                        contentDescription = "Show keyboard",
                        tint = Color.White.copy(alpha = 0.90f),
                        modifier = Modifier.size(15.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun TerminalSoftKey(
    label: String,
    id: String,
    isDisabled: Boolean,
    onHaptic: (NativeHapticStyle) -> Unit,
    onClick: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(6.dp),
        color = Color.White.copy(alpha = 0.12f),
        border = BorderStroke(0.5.dp, Color.White.copy(alpha = 0.14f)),
        modifier = Modifier
            .height(28.dp)
            .widthIn(min = 30.dp)
            .clip(RoundedCornerShape(6.dp))
            .clickable(enabled = !isDisabled) {
                onHaptic(NativeHapticStyle.LIGHT)
                onClick()
            }
            .testTag("nativeTerminal.key.$id"),
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier.padding(horizontal = 8.dp),
        ) {
            Text(
                text = label,
                fontSize = 12.sp,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.SemiBold,
                color = Color.White.copy(alpha = if (isDisabled) 0.38f else 0.95f),
                maxLines = 1,
            )
        }
    }
}

@Composable
private fun TerminalLatchKey(
    label: String,
    id: String,
    isActive: Boolean,
    isDisabled: Boolean,
    onHaptic: (NativeHapticStyle) -> Unit,
    onClick: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(6.dp),
        color = if (isActive) PocketColors.Accent else Color.White.copy(alpha = 0.12f),
        border = BorderStroke(0.5.dp, if (isActive) PocketColors.Accent else Color.White.copy(alpha = 0.14f)),
        modifier = Modifier
            .height(28.dp)
            .widthIn(min = 34.dp)
            .clip(RoundedCornerShape(6.dp))
            .clickable(enabled = !isDisabled) {
                onHaptic(NativeHapticStyle.SELECTION)
                onClick()
            }
            .testTag("nativeTerminal.key.$id"),
    ) {
        Box(
            contentAlignment = Alignment.Center,
            modifier = Modifier.padding(horizontal = 9.dp),
        ) {
            Text(
                text = label,
                fontSize = 12.sp,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.SemiBold,
                color = if (isActive) Color.White else Color.White.copy(alpha = if (isDisabled) 0.38f else 0.92f),
                maxLines = 1,
            )
        }
    }
}

private fun resolveStatusNoticeText(uiState: NativeTerminalUiState): String? {
    uiState.fatalMessage?.let { return it }
    uiState.errorMessage?.let { return it }
    if (!uiState.isSessionAlive) {
        uiState.exitSignal?.let { return "Process terminated by signal $it." }
        uiState.exitCode?.let { return "Process exited with code $it." }
        return "Terminal session is not running."
    }
    if (uiState.connectionState == NativeTerminalConnectionState.RECONNECTING) {
        return "Reconnecting to terminal…"
    }
    return uiState.truncationNotice
}
