package com.shifamily.pocketagent.ui.browser

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import android.text.InputType
import android.view.GestureDetector
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.ArrowForward
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.ContentPaste
import androidx.compose.material.icons.rounded.Gesture
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.Keyboard
import androidx.compose.material.icons.rounded.KeyboardHide
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.rounded.MoreVert
import androidx.compose.material.icons.rounded.PanTool
import androidx.compose.material.icons.rounded.Public
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.StopCircle
import androidx.compose.material.icons.rounded.VerifiedUser
import androidx.compose.material.icons.rounded.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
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
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.NativeBrowserConnectionState
import com.shifamily.pocketagent.core.NativeBrowserCoordinateTransform
import com.shifamily.pocketagent.core.NativeBrowserDialogType
import com.shifamily.pocketagent.core.NativeBrowserHelpOutcome
import com.shifamily.pocketagent.core.NativeBrowserHelpPending
import com.shifamily.pocketagent.core.NativeBrowserHelpResolutionOutcome
import com.shifamily.pocketagent.core.NativeBrowserMouseEvent
import com.shifamily.pocketagent.core.NativeBrowserNavigationKey
import com.shifamily.pocketagent.core.NativeBrowserOpenRequest
import com.shifamily.pocketagent.core.NativeBrowserPoint
import com.shifamily.pocketagent.core.NativeBrowserProtocolConstants
import com.shifamily.pocketagent.core.NativeBrowserSize
import com.shifamily.pocketagent.core.NativeBrowserStore
import com.shifamily.pocketagent.core.NativeBrowserTab
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.math.abs
import kotlin.math.roundToInt

private val ViewportBackdropColor = Color(0xFF101318)
private const val VIEWPORT_BACKDROP_ARGB: Int = 0xFF101318.toInt()

/**
 * Reusable inline `browser_help_request` card shared across `NativeChatScreen`,
 * `AttentionInboxScreen`, `NativeMissionControlScreen`, `NativeHomeScreen`, and
 * `BubbleActivity` (`PA-412`). Explicit human tap only — never auto-opens or auto-resolves.
 */
@Composable
fun NativeBrowserHelpInlineCard(
    title: String,
    reason: String,
    subtitle: String? = null,
    hostBadge: com.shifamily.pocketagent.core.HostColorBadgeInfo? = null,
    pendingCount: Int = 1,
    resolvedOutcome: String? = null,
    onOpenBrowser: () -> Unit,
    onOpenFullWeb: (() -> Unit)? = null,
    testTagPrefix: String = "browserHelpCard",
    modifier: Modifier = Modifier,
) {
    val isResolved = resolvedOutcome != null
    val accent = if (isResolved) PocketColors.Ok else PocketColors.Warn
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = if (isResolved) PocketColors.Ok.copy(alpha = 0.08f) else PocketColors.Warn.copy(alpha = 0.10f),
        border = BorderStroke(1.dp, accent.copy(alpha = 0.42f)),
        modifier = modifier
            .fillMaxWidth()
            .testTag(testTagPrefix),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = if (isResolved) Icons.Rounded.CheckCircle else Icons.Rounded.Public,
                    contentDescription = null,
                    tint = accent,
                    modifier = Modifier.size(18.dp).padding(top = 1.dp),
                )
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = if (isResolved) {
                                if (resolvedOutcome == "cancel") "$title · Cancelled" else "$title · Handed back"
                            } else if (pendingCount > 1) {
                                "$title ($pendingCount)"
                            } else {
                                title
                            },
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        if (hostBadge != null) {
                            HostColorBadgePill(badge = hostBadge, compact = true)
                        }
                    }
                    if (!subtitle.isNullOrBlank()) {
                        Text(
                            text = subtitle,
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.TextDim,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Text(
                        text = reason.ifBlank { "An agent needs you to complete an action in the shared browser." },
                        style = MaterialTheme.typography.bodySmall,
                        color = PocketColors.Text,
                    )
                }
            }
            if (!isResolved) {
                BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
                    val primaryLabel = if (maxWidth < 260.dp) "Open Browser" else "Open Shared Browser"
                    val secondaryLabel = if (maxWidth < 220.dp) "Web" else "Full Web"
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Button(
                            onClick = onOpenBrowser,
                            colors = ButtonDefaults.buttonColors(
                                containerColor = PocketColors.Accent,
                                contentColor = PocketColors.OnAccent,
                            ),
                            shape = CircleShape,
                            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                            modifier = Modifier
                                .weight(1f)
                                .testTag("$testTagPrefix.openNative"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Public,
                                contentDescription = null,
                                modifier = Modifier.size(15.dp),
                            )
                            Spacer(modifier = Modifier.width(5.dp))
                            Text(
                                text = primaryLabel,
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        if (onOpenFullWeb != null) {
                            OutlinedButton(
                                onClick = onOpenFullWeb,
                                shape = CircleShape,
                                border = BorderStroke(0.75.dp, PocketColors.BorderStrong),
                                contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp),
                                modifier = Modifier.testTag("$testTagPrefix.openWeb"),
                            ) {
                                Text(
                                    text = secondaryLabel,
                                    style = MaterialTheme.typography.labelMedium,
                                    color = PocketColors.Text,
                                    maxLines = 1,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

/**
 * Native 60 fps Jetpack Compose Shared Browser Live Viewer & Human-Help Handoff (`PA-412`,
 * mirroring iOS `PA-400`).
 *
 * Renders live JPEG screencast frames from the server's shared headless Chromium strictly
 * in memory (zero disk caching, zero logging), with smooth pinch-to-zoom, pan, touch-to-click
 * coordinate mapping, pointer drag / scroll, soft IME & hardware keyboard forwarding,
 * [HostColorBadgePill], a 1-tap **"Done — Hand Back to Agent"** resolution bar for active
 * `browser_help_request` handoffs, and a 1-tap **Full Web View** fallback.
 *
 * Security & anti-bypass invariants:
 * - **Memory-only**: decoded [Bitmap] lives strictly in RAM (`inMutable = true`) and is
 *   zeroed (`eraseColor(0)`) and recycled immediately on replacement, detach, dismiss,
 *   backgrounding while locked, App Lock, logout, or server switch.
 * - **Manual interactions only**: forwards explicit human taps, drags, scrolls, typing,
 *   navigation, and dialog responses. Never automates CAPTCHAs, logins, or clicks.
 */
@Composable
fun NativeBrowserScreen(
    browserStore: NativeBrowserStore,
    profile: ServerProfile,
    request: NativeBrowserOpenRequest,
    isLocked: Boolean,
    isAppLockEnabled: Boolean = false,
    applySystemBarPadding: Boolean = true,
    onOpenFullWebView: (String) -> Unit,
    onHelpResolved: ((helpId: String, outcome: NativeBrowserHelpOutcome) -> Unit)? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val density = LocalDensity.current
    val focusManager = LocalFocusManager.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val coroutineScope = rememberCoroutineScope()

    val uiState by browserStore.state.collectAsState()
    val effectiveLocked = isLocked || uiState.isLocked

    var urlDraft by remember(request.id) { mutableStateOf(uiState.currentUrl) }
    var isEditingUrl by remember(request.id) { mutableStateOf(false) }
    var isKeyboardActive by remember(request.id) { mutableStateOf(false) }
    var isDragMode by remember(request.id) { mutableStateOf(false) }
    var showingOverflowMenu by remember { mutableStateOf(false) }
    var showingStopConfirm by remember { mutableStateOf(false) }
    var dialogPromptDraft by remember { mutableStateOf("") }
    var handoffBannerMessage by remember(request.id) { mutableStateOf<String?>(null) }
    var lastViewportDp by remember { mutableStateOf(NativeBrowserSize(390.0, 560.0)) }

    val surfaceView = remember(context) { NativeBrowserSurfaceView(context) }

    val resolvedColorBadge = remember(profile, request.hostId, request.hostLabel) {
        HostColorTagResolver.resolveBadge(
            profile = profile,
            hostId = request.hostId,
            hostLabel = request.hostLabel,
        )
    }

    fun closeAndWipe() {
        isKeyboardActive = false
        surfaceView.hideSoftKeyboard()
        surfaceView.clearAndWipeBitmap()
        focusManager.clearFocus(force = true)
        browserStore.disconnectAndWipe()
        onDismiss()
    }

    BackHandler(enabled = !effectiveLocked) {
        if (isKeyboardActive) {
            isKeyboardActive = false
            surfaceView.hideSoftKeyboard()
        } else {
            onHaptic(NativeHapticStyle.LIGHT)
            closeAndWipe()
        }
    }

    // Connect on launch / request change and wipe immediately on dispose.
    DisposableEffect(request.id, profile.id) {
        if (!AppLockPolicy.allowsNativeBrowserPresentation(isLocked = isLocked)) {
            surfaceView.clearAndWipeBitmap()
            browserStore.setLocked(true)
            onDismiss()
        } else {
            browserStore.onHelpResolved = { helpId, outcome ->
                onHelpResolved?.invoke(helpId, outcome)
            }
            val isMobile = context.resources.configuration.smallestScreenWidthDp < 600
            browserStore.connect(
                profile = profile,
                request = request,
                viewportSize = lastViewportDp,
                deviceScaleFactor = density.density.toDouble(),
                isMobile = isMobile,
            )
        }
        onDispose {
            surfaceView.hideSoftKeyboard()
            surfaceView.clearAndWipeBitmap()
            browserStore.disconnectAndWipe()
        }
    }

    // Immediately wipe bitmap & dismiss whenever App Lock activates.
    LaunchedEffect(effectiveLocked) {
        if (effectiveLocked) {
            isKeyboardActive = false
            surfaceView.isLocked = true
            surfaceView.hideSoftKeyboard()
            surfaceView.clearAndWipeBitmap()
            focusManager.clearFocus(force = true)
            browserStore.setLocked(true)
            onDismiss()
        } else {
            surfaceView.isLocked = false
        }
    }

    // Pause screencast streaming on background; wipe & dismiss if App Lock locks on background.
    DisposableEffect(lifecycleOwner, isAppLockEnabled, isLocked) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_STOP -> {
                    isKeyboardActive = false
                    surfaceView.hideSoftKeyboard()
                    val willLock = isLocked ||
                        browserStore.currentState.isLocked ||
                        AppLockPolicy.shouldLockOnBackground(isEnabled = isAppLockEnabled)
                    if (willLock) {
                        surfaceView.clearAndWipeBitmap()
                    }
                    browserStore.handleSceneBackgrounded(isLockedNow = willLock)
                    if (willLock) {
                        onDismiss()
                    }
                }

                Lifecycle.Event.ON_RESUME -> {
                    if (!isLocked && !browserStore.currentState.isLocked) {
                        browserStore.setVisible(true)
                    }
                }

                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
        }
    }

    // Latest-wins off-main-thread JPEG decoding strictly in RAM (never hits disk or logs).
    LaunchedEffect(browserStore, request.id) {
        browserStore.state
            .map { it.frameSequence to it.isLocked }
            .distinctUntilChanged()
            .conflate()
            .collect { (seq, locked) ->
                if (locked || seq <= 0L) {
                    withContext(Dispatchers.Main.immediate) {
                        surfaceView.clearAndWipeBitmap()
                    }
                    return@collect
                }
                val decoded = withContext(Dispatchers.Default) {
                    browserStore.withCurrentFrame { _, bytes, _ ->
                        val opts = BitmapFactory.Options().apply {
                            inMutable = true
                            inPreferredConfig = Bitmap.Config.ARGB_8888
                        }
                        try {
                            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
                        } catch (_: Throwable) {
                            null
                        }
                    }
                }
                withContext(Dispatchers.Main.immediate) {
                    if (browserStore.currentState.isLocked || !AppLockPolicy.allowsNativeBrowserPresentation(isLocked = isLocked)) {
                        wipeBitmapSafely(decoded)
                        surfaceView.clearAndWipeBitmap()
                    } else if (decoded != null) {
                        surfaceView.updateBitmap(decoded, seq)
                    }
                }
            }
    }

    // Sync soft keyboard visibility with the native surface view.
    LaunchedEffect(isKeyboardActive, effectiveLocked) {
        if (effectiveLocked || !isKeyboardActive) {
            surfaceView.hideSoftKeyboard()
        } else {
            surfaceView.showSoftKeyboard()
        }
    }

    LaunchedEffect(uiState.currentUrl, isEditingUrl) {
        if (!isEditingUrl) {
            urlDraft = uiState.currentUrl
        }
    }

    LaunchedEffect(uiState.activeDialog) {
        dialogPromptDraft = uiState.activeDialog?.defaultPrompt.orEmpty()
    }

    LaunchedEffect(uiState.requiresWebLogin) {
        if (uiState.requiresWebLogin && !effectiveLocked) {
            surfaceView.clearAndWipeBitmap()
            onOpenFullWebView(request.fullWebHashRoute)
        }
    }

    Surface(
        color = PocketColors.Background,
        contentColor = PocketColors.Text,
        modifier = modifier
            .fillMaxSize()
            .then(if (applySystemBarPadding) Modifier.statusBarsPadding().navigationBarsPadding() else Modifier)
            .imePadding()
            .testTag("nativeBrowser.root"),
    ) {
        if (effectiveLocked) {
            NativeBrowserLockedPlaceholder()
        } else {
            BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
                val isWide = maxWidth >= 600.dp

                Column(modifier = Modifier.fillMaxSize()) {
                    // 1. Compact Top Header Bar
                    NativeBrowserHeaderBar(
                        title = uiState.displayLabel,
                        hostBadge = resolvedColorBadge,
                        connectionState = uiState.connectionState,
                        zoomScale = uiState.zoomScale,
                        isDragMode = isDragMode,
                        isWide = isWide,
                        hasActiveHelp = uiState.hasActiveHelpRequest,
                        isStoppingBrowser = uiState.isStoppingBrowser,
                        showingOverflowMenu = showingOverflowMenu,
                        onClose = {
                            onHaptic(NativeHapticStyle.LIGHT)
                            closeAndWipe()
                        },
                        onResetZoom = {
                            onHaptic(NativeHapticStyle.SELECTION)
                            browserStore.resetZoomAndPan()
                        },
                        onToggleDragMode = {
                            onHaptic(NativeHapticStyle.SELECTION)
                            isDragMode = !isDragMode
                        },
                        onOpenFullWeb = {
                            onHaptic(NativeHapticStyle.LIGHT)
                            isKeyboardActive = false
                            surfaceView.clearAndWipeBitmap()
                            browserStore.disconnectAndWipe()
                            onOpenFullWebView(request.fullWebHashRoute)
                        },
                        onToggleOverflow = { showingOverflowMenu = it },
                        onNewTab = {
                            showingOverflowMenu = false
                            onHaptic(NativeHapticStyle.LIGHT)
                            browserStore.newTab(explicitUserAction = true)
                        },
                        onCopySelection = {
                            showingOverflowMenu = false
                            onHaptic(NativeHapticStyle.LIGHT)
                            browserStore.sendCopy(explicitUserAction = true)
                        },
                        onPasteClipboard = {
                            showingOverflowMenu = false
                            onHaptic(NativeHapticStyle.LIGHT)
                            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                            val clip = cm?.primaryClip
                            val text = if (clip != null && clip.itemCount > 0) {
                                clip.getItemAt(0).coerceToText(context)?.toString()
                            } else {
                                null
                            }
                            if (!text.isNullOrEmpty()) {
                                browserStore.sendInsertText(text, explicitUserAction = true)
                            }
                        },
                        onForward = {
                            showingOverflowMenu = false
                            onHaptic(NativeHapticStyle.LIGHT)
                            browserStore.goForward(explicitUserAction = true)
                        },
                        onRequestStopBrowser = {
                            showingOverflowMenu = false
                            showingStopConfirm = true
                        },
                    )

                    // 2. Prominent Human-Help Handoff Banner ("Done — Hand Back to Agent")
                    val primaryHelp = uiState.primaryHelpRequest
                    if (primaryHelp != null) {
                        NativeBrowserHelpHandoffBar(
                            help = primaryHelp,
                            isResolving = uiState.isResolvingHelp,
                            isWide = isWide,
                            isLocked = effectiveLocked,
                            onDone = {
                                onHaptic(NativeHapticStyle.SUCCESS)
                                isKeyboardActive = false
                                surfaceView.hideSoftKeyboard()
                                coroutineScope.launch {
                                    val outcome = browserStore.resolveHelp(
                                        helpId = primaryHelp.helpId,
                                        outcome = NativeBrowserHelpOutcome.DONE,
                                        explicitUserAction = true,
                                    )
                                    if (outcome is NativeBrowserHelpResolutionOutcome.Resolved) {
                                        handoffBannerMessage =
                                            "Handed back to ${primaryHelp.chatTitle}. You can close the viewer now."
                                    }
                                }
                            },
                            onCancel = {
                                onHaptic(NativeHapticStyle.WARNING)
                                isKeyboardActive = false
                                surfaceView.hideSoftKeyboard()
                                coroutineScope.launch {
                                    val outcome = browserStore.resolveHelp(
                                        helpId = primaryHelp.helpId,
                                        outcome = NativeBrowserHelpOutcome.CANCEL,
                                        explicitUserAction = true,
                                    )
                                    if (outcome is NativeBrowserHelpResolutionOutcome.Resolved) {
                                        handoffBannerMessage = "Cancelled browser handoff."
                                    }
                                }
                            },
                        )
                    } else if (handoffBannerMessage != null) {
                        NativeBrowserHandoffCompletedBanner(
                            message = handoffBannerMessage.orEmpty(),
                            onClose = {
                                onHaptic(NativeHapticStyle.LIGHT)
                                closeAndWipe()
                            },
                        )
                    }

                    // 3. Compact Navigation & URL Toolbar
                    NativeBrowserNavigationToolbar(
                        urlDraft = urlDraft,
                        currentUrl = uiState.currentUrl,
                        isEditingUrl = isEditingUrl,
                        isConnected = uiState.connectionState == NativeBrowserConnectionState.CONNECTED,
                        isKeyboardActive = isKeyboardActive,
                        isWide = isWide,
                        onUrlDraftChange = { urlDraft = it },
                        onUrlFocusChange = { focused ->
                            isEditingUrl = focused
                            if (focused) {
                                isKeyboardActive = false
                            }
                        },
                        onClearUrl = { urlDraft = "" },
                        onSubmitUrl = {
                            isEditingUrl = false
                            focusManager.clearFocus(force = true)
                            onHaptic(NativeHapticStyle.LIGHT)
                            browserStore.navigate(rawInput = urlDraft, explicitUserAction = true)
                        },
                        onBack = {
                            onHaptic(NativeHapticStyle.LIGHT)
                            browserStore.goBack(explicitUserAction = true)
                        },
                        onForward = {
                            onHaptic(NativeHapticStyle.LIGHT)
                            browserStore.goForward(explicitUserAction = true)
                        },
                        onReload = {
                            onHaptic(NativeHapticStyle.LIGHT)
                            browserStore.reload(explicitUserAction = true)
                        },
                        onToggleKeyboard = {
                            onHaptic(NativeHapticStyle.SELECTION)
                            if (!isKeyboardActive) {
                                isEditingUrl = false
                                focusManager.clearFocus(force = true)
                            }
                            isKeyboardActive = !isKeyboardActive
                        },
                    )

                    // 4. Optional Multi-Tab Strip
                    if (uiState.tabs.size > 1) {
                        NativeBrowserTabStrip(
                            tabs = uiState.tabs,
                            onSelectTab = { tabId ->
                                onHaptic(NativeHapticStyle.SELECTION)
                                browserStore.selectTab(tabId, explicitUserAction = true)
                            },
                            onCloseTab = { tabId ->
                                onHaptic(NativeHapticStyle.LIGHT)
                                browserStore.closeTab(tabId, explicitUserAction = true)
                            },
                            onNewTab = {
                                onHaptic(NativeHapticStyle.LIGHT)
                                browserStore.newTab(explicitUserAction = true)
                            },
                        )
                    }

                    // 5. Status Notices Strip
                    NativeBrowserNoticesStrip(
                        sandboxAvailable = uiState.sandboxAvailable,
                        agentControlActive = uiState.agentControlActive,
                        agentControlTool = uiState.agentControlTool,
                        agentActivityNotice = uiState.agentActivityNotice,
                        lastClipboardText = uiState.lastClipboardText,
                        lastClipboardTruncated = uiState.lastClipboardTruncated,
                        errorMessage = uiState.errorMessage,
                        hasFatalError = uiState.fatalError != null,
                        onCopyClipboardBanner = { text ->
                            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                            cm?.setPrimaryClip(ClipData.newPlainText("Selection", text))
                            onHaptic(NativeHapticStyle.SUCCESS)
                            browserStore.clearClipboardFeedback()
                        },
                        onDismissClipboardBanner = { browserStore.clearClipboardFeedback() },
                        onRetry = { browserStore.reconnectNow() },
                        onOpenFullWeb = {
                            surfaceView.clearAndWipeBitmap()
                            browserStore.disconnectAndWipe()
                            onOpenFullWebView(request.fullWebHashRoute)
                        },
                        onDismissError = { browserStore.dismissErrorBanner() },
                    )

                    // 6. Live 60 fps Viewport Canvas
                    BoxWithConstraints(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxWidth()
                            .background(ViewportBackdropColor)
                            .clipToBounds(),
                    ) {
                        val measuredW = maxWidth.value.toDouble()
                        val measuredH = maxHeight.value.toDouble()
                        val isMobileViewport = maxWidth < 600.dp

                        LaunchedEffect(measuredW, measuredH, density.density, isMobileViewport) {
                            if (measuredW >= NativeBrowserProtocolConstants.MIN_VIEWPORT_DIMENSION &&
                                measuredH >= NativeBrowserProtocolConstants.MIN_VIEWPORT_DIMENSION
                            ) {
                                val next = NativeBrowserSize(measuredW, measuredH)
                                lastViewportDp = next
                                browserStore.updateViewport(
                                    size = next,
                                    deviceScaleFactor = density.density.toDouble(),
                                    isMobile = isMobileViewport,
                                )
                            }
                        }

                        AndroidView(
                            factory = { surfaceView },
                            update = { view ->
                                view.isLocked = effectiveLocked
                                view.zoomScale = uiState.zoomScale
                                view.panOffset = uiState.panOffset
                                view.isDragMode = isDragMode
                                view.metadata = uiState.currentFrameMetadata
                                if (effectiveLocked) {
                                    view.clearAndWipeBitmap()
                                }
                                view.onTap = { pt, vpSize, contentSize ->
                                    isEditingUrl = false
                                    focusManager.clearFocus(force = true)
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    browserStore.sendTap(
                                        viewportPoint = pt,
                                        viewportSize = vpSize,
                                        contentSize = contentSize,
                                        explicitUserAction = true,
                                    )
                                }
                                view.onDragPointer = { ev, pt, vpSize, contentSize ->
                                    browserStore.sendPointerDragEvent(
                                        event = ev,
                                        viewportPoint = pt,
                                        viewportSize = vpSize,
                                        contentSize = contentSize,
                                        explicitUserAction = true,
                                    )
                                }
                                view.onScroll = { pt, dx, dy, vpSize, contentSize ->
                                    browserStore.sendScroll(
                                        viewportPoint = pt,
                                        deltaX = dx,
                                        deltaY = dy,
                                        viewportSize = vpSize,
                                        contentSize = contentSize,
                                        explicitUserAction = true,
                                    )
                                }
                                view.onZoomPanChanged = { scale, pan, vpSize, contentSize ->
                                    browserStore.applyZoomAndPan(
                                        scale = scale,
                                        pan = pan,
                                        viewportSize = vpSize,
                                        contentSize = contentSize,
                                    )
                                }
                                view.onInsertText = { text ->
                                    browserStore.sendInsertText(text, explicitUserAction = true)
                                }
                                view.onNavigationKey = { key, modifiers ->
                                    browserStore.sendNavigationKey(key, modifiers = modifiers, explicitUserAction = true)
                                }
                                view.onCopyShortcut = {
                                    browserStore.sendCopy(explicitUserAction = true)
                                }
                                view.postInvalidateOnAnimation()
                            },
                            modifier = Modifier
                                .fillMaxSize()
                                .testTag("nativeBrowser.viewportCanvas")
                                .semantics {
                                    contentDescription = "Shared Chromium live browser viewport"
                                },
                        )

                        if (!uiState.hasFrame) {
                            Column(
                                modifier = Modifier
                                    .align(Alignment.Center)
                                    .padding(24.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                if (uiState.connectionState == NativeBrowserConnectionState.CLOSED) {
                                    Icon(
                                        imageVector = Icons.Rounded.Warning,
                                        contentDescription = null,
                                        tint = PocketColors.Warn,
                                        modifier = Modifier.size(30.dp),
                                    )
                                    Text(
                                        text = uiState.fatalError?.userMessage ?: "Shared browser unavailable.",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = Color.White.copy(alpha = 0.88f),
                                        textAlign = TextAlign.Center,
                                    )
                                    Button(
                                        onClick = {
                                            surfaceView.clearAndWipeBitmap()
                                            browserStore.disconnectAndWipe()
                                            onOpenFullWebView(request.fullWebHashRoute)
                                        },
                                        colors = ButtonDefaults.buttonColors(
                                            containerColor = PocketColors.Accent,
                                            contentColor = PocketColors.OnAccent,
                                        ),
                                        modifier = Modifier.testTag("nativeBrowser.fallbackWebButton"),
                                    ) {
                                        Text("Open Full Web View")
                                    }
                                } else {
                                    CircularProgressIndicator(
                                        color = Color.White,
                                        strokeWidth = 2.5.dp,
                                        modifier = Modifier.size(28.dp),
                                    )
                                    Text(
                                        text = if (uiState.connectionState == NativeBrowserConnectionState.RECONNECTING) {
                                            "Reconnecting to shared Chromium…"
                                        } else {
                                            "Connecting to shared Chromium…"
                                        },
                                        style = MaterialTheme.typography.bodySmall,
                                        fontWeight = FontWeight.Medium,
                                        color = Color.White.copy(alpha = 0.85f),
                                    )
                                }
                            }
                        }

                        // Floating "Type" quick-raise pill when the remote page focuses an input field.
                        if (uiState.isRemoteEditable && !isKeyboardActive && uiState.hasFrame) {
                            Surface(
                                shape = CircleShape,
                                color = PocketColors.Accent,
                                shadowElevation = 4.dp,
                                modifier = Modifier
                                    .align(Alignment.BottomEnd)
                                    .padding(12.dp)
                                    .clip(CircleShape)
                                    .clickable(role = Role.Button) {
                                        onHaptic(NativeHapticStyle.SELECTION)
                                        isEditingUrl = false
                                        focusManager.clearFocus(force = true)
                                        isKeyboardActive = true
                                    }
                                    .testTag("nativeBrowser.floatingTypeButton"),
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.Keyboard,
                                        contentDescription = null,
                                        tint = Color.White,
                                        modifier = Modifier.size(16.dp),
                                    )
                                    Text(
                                        text = "Type",
                                        style = MaterialTheme.typography.labelMedium,
                                        fontWeight = FontWeight.SemiBold,
                                        color = Color.White,
                                    )
                                }
                            }
                        }
                    }

                    // 7. Compact Quick-Keys Strip while soft IME keyboard is active
                    if (isKeyboardActive) {
                        NativeBrowserQuickKeysBar(
                            onKey = { key ->
                                onHaptic(NativeHapticStyle.LIGHT)
                                browserStore.sendNavigationKey(key, explicitUserAction = true)
                            },
                            onHideKeyboard = {
                                onHaptic(NativeHapticStyle.SELECTION)
                                isKeyboardActive = false
                                surfaceView.hideSoftKeyboard()
                            },
                        )
                    }
                }
            }
        }
    }

    // Explicit Stop Browser confirmation dialog
    if (showingStopConfirm && !effectiveLocked) {
        AlertDialog(
            onDismissRequest = { showingStopConfirm = false },
            title = { Text("Stop Shared Browser?") },
            text = {
                Text(
                    "Stops the shared headless Chromium instance. Saved cookies and logins remain in its profile.",
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        showingStopConfirm = false
                        onHaptic(NativeHapticStyle.WARNING)
                        coroutineScope.launch {
                            val stopped = browserStore.stopActiveBrowser(explicitUserAction = true)
                            if (stopped) {
                                surfaceView.clearAndWipeBitmap()
                                onDismiss()
                            }
                        }
                    },
                    colors = ButtonDefaults.buttonColors(
                        containerColor = PocketColors.Danger,
                        contentColor = Color.White,
                    ),
                ) {
                    Text("Stop Browser")
                }
            },
            dismissButton = {
                TextButton(onClick = { showingStopConfirm = false }) {
                    Text("Cancel")
                }
            },
        )
    }

    // Explicit JS dialog (alert / confirm / prompt / beforeunload).
    // Do NOT send `dialog-dismiss` inside `onDismissRequest` when OK is tapped; only explicit
    // Cancel / OK buttons answer the dialog (mirroring PA-400 Round 1 fix).
    val dialog = uiState.activeDialog
    if (dialog != null && !effectiveLocked) {
        AlertDialog(
            onDismissRequest = {
                // Keep modal until the person explicitly answers Cancel or OK.
            },
            title = { Text("The page says") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    if (dialog.message.isNotEmpty()) {
                        Text(text = dialog.message, style = MaterialTheme.typography.bodyMedium)
                    }
                    if (dialog.dialogType == NativeBrowserDialogType.PROMPT) {
                        OutlinedTextField(
                            value = dialogPromptDraft,
                            onValueChange = { dialogPromptDraft = it },
                            label = { Text("Response") },
                            singleLine = true,
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("nativeBrowser.dialogPromptInput"),
                        )
                    }
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        browserStore.answerDialog(
                            accept = true,
                            promptText = dialogPromptDraft,
                            explicitUserAction = true,
                        )
                    },
                    modifier = Modifier.testTag("nativeBrowser.dialogAcceptButton"),
                ) {
                    Text("OK")
                }
            },
            dismissButton = if (dialog.dialogType != NativeBrowserDialogType.ALERT) {
                {
                    TextButton(
                        onClick = {
                            browserStore.answerDialog(accept = false, explicitUserAction = true)
                        },
                        modifier = Modifier.testTag("nativeBrowser.dialogDismissButton"),
                    ) {
                        Text("Cancel")
                    }
                }
            } else {
                null
            },
        )
    }
}

@Composable
private fun NativeBrowserLockedPlaceholder() {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(24.dp)
            .testTag("nativeBrowser.lockedPlaceholder"),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Icon(
            imageVector = Icons.Rounded.Lock,
            contentDescription = "Locked",
            tint = PocketColors.Accent,
            modifier = Modifier.size(36.dp),
        )
        Spacer(modifier = Modifier.height(10.dp))
        Text(
            text = "PocketAgent is locked",
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold,
        )
        Spacer(modifier = Modifier.height(4.dp))
        Text(
            text = "Shared browser frames were cleared from memory.",
            style = MaterialTheme.typography.bodySmall,
            color = PocketColors.TextDim,
            textAlign = TextAlign.Center,
        )
    }
}

@Composable
private fun NativeBrowserHeaderBar(
    title: String,
    hostBadge: com.shifamily.pocketagent.core.HostColorBadgeInfo?,
    connectionState: NativeBrowserConnectionState,
    zoomScale: Double,
    isDragMode: Boolean,
    isWide: Boolean,
    hasActiveHelp: Boolean,
    isStoppingBrowser: Boolean,
    showingOverflowMenu: Boolean,
    onClose: () -> Unit,
    onResetZoom: () -> Unit,
    onToggleDragMode: () -> Unit,
    onOpenFullWeb: () -> Unit,
    onToggleOverflow: (Boolean) -> Unit,
    onNewTab: () -> Unit,
    onCopySelection: () -> Unit,
    onPasteClipboard: () -> Unit,
    onForward: () -> Unit,
    onRequestStopBrowser: () -> Unit,
) {
    val dotColor = when (connectionState) {
        NativeBrowserConnectionState.CONNECTED -> PocketColors.Ok
        NativeBrowserConnectionState.CONNECTING,
        NativeBrowserConnectionState.RECONNECTING,
        -> PocketColors.Warn

        NativeBrowserConnectionState.DISCONNECTED,
        NativeBrowserConnectionState.CLOSED,
        -> PocketColors.Danger
    }

    Column(modifier = Modifier.fillMaxWidth().background(PocketColors.Background)) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 10.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Surface(
                shape = CircleShape,
                color = PocketColors.Elevated,
                modifier = Modifier
                    .size(32.dp)
                    .clip(CircleShape)
                    .clickable(role = Role.Button, onClick = onClose)
                    .testTag("nativeBrowser.closeButton")
                    .semantics { contentDescription = "Close Shared Browser" },
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = null,
                        tint = PocketColors.Text,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }

            Column(modifier = Modifier.weight(1f)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = title,
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    if (hostBadge != null) {
                        HostColorBadgePill(
                            badge = hostBadge,
                            compact = true,
                            modifier = Modifier.testTag("nativeBrowser.hostColorBadge"),
                        )
                    }
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(6.dp)
                            .background(dotColor, CircleShape),
                    )
                    Text(
                        text = connectionState.displayLabel,
                        style = MaterialTheme.typography.labelSmall,
                        color = PocketColors.TextDim,
                    )
                    if (zoomScale > 1.02) {
                        Text(
                            text = "· ${(zoomScale * 100.0).roundToInt()}%",
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            color = PocketColors.Accent,
                        )
                    }
                }
            }

            if (zoomScale > 1.02) {
                Surface(
                    shape = CircleShape,
                    color = PocketColors.Accent.copy(alpha = 0.12f),
                    modifier = Modifier
                        .clip(CircleShape)
                        .clickable(role = Role.Button, onClick = onResetZoom)
                        .testTag("nativeBrowser.resetZoomButton")
                        .semantics { contentDescription = "Reset Zoom" },
                ) {
                    Text(
                        text = "1x",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.Bold,
                        fontFamily = FontFamily.Monospace,
                        color = PocketColors.Accent,
                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 5.dp),
                    )
                }
            }

            Surface(
                shape = CircleShape,
                color = if (isDragMode) PocketColors.Accent else PocketColors.Elevated,
                modifier = Modifier
                    .clip(CircleShape)
                    .clickable(role = Role.Button, onClick = onToggleDragMode)
                    .testTag("nativeBrowser.dragModeToggle")
                    .semantics {
                        contentDescription = if (isDragMode) {
                            "Pointer Drag Mode Active"
                        } else {
                            "Touch Scroll Mode Active"
                        }
                    },
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(
                        imageVector = if (isDragMode) Icons.Rounded.Gesture else Icons.Rounded.PanTool,
                        contentDescription = null,
                        tint = if (isDragMode) Color.White else PocketColors.Text,
                        modifier = Modifier.size(13.dp),
                    )
                    Text(
                        text = if (isDragMode) "Drag" else "Scroll",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = if (isDragMode) Color.White else PocketColors.Text,
                    )
                }
            }

            if (isWide) {
                OutlinedButton(
                    onClick = onOpenFullWeb,
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                    border = BorderStroke(1.dp, PocketColors.BorderStrong),
                    modifier = Modifier
                        .height(30.dp)
                        .testTag("nativeBrowser.fullWebHeaderButton"),
                ) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                        contentDescription = null,
                        tint = PocketColors.Accent,
                        modifier = Modifier.size(13.dp),
                    )
                    Spacer(modifier = Modifier.width(4.dp))
                    Text(
                        text = "Full Web View",
                        style = MaterialTheme.typography.labelSmall,
                        color = PocketColors.Accent,
                    )
                }
            }

            Box {
                IconButton(
                    onClick = { onToggleOverflow(true) },
                    modifier = Modifier
                        .size(32.dp)
                        .testTag("nativeBrowser.moreMenu")
                        .semantics { contentDescription = "Browser Options" },
                ) {
                    Icon(
                        imageVector = Icons.Rounded.MoreVert,
                        contentDescription = "Options",
                        tint = PocketColors.Accent,
                        modifier = Modifier.size(20.dp),
                    )
                }
                DropdownMenu(
                    expanded = showingOverflowMenu,
                    onDismissRequest = { onToggleOverflow(false) },
                ) {
                    if (!isWide) {
                        DropdownMenuItem(
                            text = { Text("Forward") },
                            leadingIcon = { Icon(Icons.AutoMirrored.Rounded.ArrowForward, contentDescription = null) },
                            onClick = onForward,
                        )
                    }
                    DropdownMenuItem(
                        text = { Text("New Tab") },
                        leadingIcon = { Icon(Icons.Rounded.Add, contentDescription = null) },
                        onClick = onNewTab,
                    )
                    DropdownMenuItem(
                        text = { Text("Copy Selected Text") },
                        leadingIcon = { Icon(Icons.Rounded.ContentCopy, contentDescription = null) },
                        onClick = onCopySelection,
                    )
                    DropdownMenuItem(
                        text = { Text("Paste from Clipboard") },
                        leadingIcon = { Icon(Icons.Rounded.ContentPaste, contentDescription = null) },
                        onClick = onPasteClipboard,
                    )
                    HorizontalDivider()
                    DropdownMenuItem(
                        text = { Text("Full Web View") },
                        leadingIcon = { Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null) },
                        onClick = {
                            onToggleOverflow(false)
                            onOpenFullWeb()
                        },
                        modifier = Modifier.testTag("nativeBrowser.menuFullWeb"),
                    )
                    DropdownMenuItem(
                        text = {
                            Text(
                                "Stop Browser…",
                                color = if (!hasActiveHelp && !isStoppingBrowser) {
                                    PocketColors.Danger
                                } else {
                                    PocketColors.TextDim
                                },
                            )
                        },
                        leadingIcon = {
                            Icon(
                                Icons.Rounded.StopCircle,
                                contentDescription = null,
                                tint = if (!hasActiveHelp && !isStoppingBrowser) {
                                    PocketColors.Danger
                                } else {
                                    PocketColors.TextDim
                                },
                            )
                        },
                        enabled = !hasActiveHelp && !isStoppingBrowser,
                        onClick = onRequestStopBrowser,
                    )
                }
            }
        }
        HorizontalDivider(color = PocketColors.Border, thickness = 0.5.dp)
    }
}

@Composable
private fun NativeBrowserHelpHandoffBar(
    help: NativeBrowserHelpPending,
    isResolving: Boolean,
    isWide: Boolean,
    isLocked: Boolean,
    onDone: () -> Unit,
    onCancel: () -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .background(PocketColors.Warn.copy(alpha = 0.12f))
            .testTag("nativeBrowser.helpBanner"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 9.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.VerifiedUser,
                    contentDescription = null,
                    tint = PocketColors.Warn,
                    modifier = Modifier.size(18.dp).padding(top = 1.dp),
                )
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        text = "${help.chatTitle} needs you here",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.Bold,
                        color = PocketColors.Text,
                    )
                    Text(
                        text = help.reason,
                        style = MaterialTheme.typography.bodySmall,
                        color = PocketColors.TextDim,
                    )
                }
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Button(
                    onClick = onDone,
                    enabled = !isResolving && !isLocked,
                    colors = ButtonDefaults.buttonColors(
                        containerColor = PocketColors.Ok,
                        contentColor = Color.White,
                    ),
                    shape = CircleShape,
                    contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
                    modifier = (if (isWide) Modifier else Modifier.weight(1f))
                        .testTag("nativeBrowser.handBackButton"),
                ) {
                    if (isResolving) {
                        CircularProgressIndicator(
                            color = Color.White,
                            strokeWidth = 2.dp,
                            modifier = Modifier.size(14.dp),
                        )
                    } else {
                        Icon(
                            imageVector = Icons.Rounded.CheckCircle,
                            contentDescription = null,
                            modifier = Modifier.size(15.dp),
                        )
                    }
                    Spacer(modifier = Modifier.width(6.dp))
                    Text(
                        text = "Done — Hand Back to Agent",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                OutlinedButton(
                    onClick = onCancel,
                    enabled = !isResolving && !isLocked,
                    shape = CircleShape,
                    border = BorderStroke(0.75.dp, PocketColors.BorderStrong),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
                    modifier = Modifier.testTag("nativeBrowser.cancelHelpButton"),
                ) {
                    Text(
                        text = "Cancel",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Text,
                    )
                }
            }
        }
        HorizontalDivider(color = PocketColors.Warn.copy(alpha = 0.35f), thickness = 0.75.dp)
    }
}

@Composable
private fun NativeBrowserHandoffCompletedBanner(
    message: String,
    onClose: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(PocketColors.Ok.copy(alpha = 0.12f))
            .padding(horizontal = 12.dp, vertical = 7.dp)
            .testTag("nativeBrowser.handoffDoneBanner"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(
            imageVector = Icons.Rounded.CheckCircle,
            contentDescription = null,
            tint = PocketColors.Ok,
            modifier = Modifier.size(16.dp),
        )
        Text(
            text = message,
            style = MaterialTheme.typography.labelMedium,
            color = PocketColors.Text,
            modifier = Modifier.weight(1f),
        )
        TextButton(
            onClick = onClose,
            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
        ) {
            Text("Close", fontWeight = FontWeight.SemiBold, color = PocketColors.Accent)
        }
    }
}

@Composable
private fun NativeBrowserNavigationToolbar(
    urlDraft: String,
    currentUrl: String,
    isEditingUrl: Boolean,
    isConnected: Boolean,
    isKeyboardActive: Boolean,
    isWide: Boolean,
    onUrlDraftChange: (String) -> Unit,
    onUrlFocusChange: (Boolean) -> Unit,
    onClearUrl: () -> Unit,
    onSubmitUrl: () -> Unit,
    onBack: () -> Unit,
    onForward: () -> Unit,
    onReload: () -> Unit,
    onToggleKeyboard: () -> Unit,
) {
    Column(modifier = Modifier.fillMaxWidth().background(PocketColors.Background)) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            IconButton(
                onClick = onBack,
                enabled = isConnected,
                modifier = Modifier
                    .size(30.dp)
                    .testTag("nativeBrowser.backButton"),
            ) {
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                    contentDescription = "Back",
                    tint = if (isConnected) PocketColors.Text else PocketColors.TextDim.copy(alpha = 0.45f),
                    modifier = Modifier.size(18.dp),
                )
            }
            if (isWide) {
                IconButton(
                    onClick = onForward,
                    enabled = isConnected,
                    modifier = Modifier
                        .size(30.dp)
                        .testTag("nativeBrowser.forwardButton"),
                ) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.ArrowForward,
                        contentDescription = "Forward",
                        tint = if (isConnected) PocketColors.Text else PocketColors.TextDim.copy(alpha = 0.45f),
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
            IconButton(
                onClick = onReload,
                enabled = isConnected,
                modifier = Modifier
                    .size(30.dp)
                    .testTag("nativeBrowser.reloadButton"),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Refresh,
                    contentDescription = "Reload",
                    tint = if (isConnected) PocketColors.Text else PocketColors.TextDim.copy(alpha = 0.45f),
                    modifier = Modifier.size(18.dp),
                )
            }

            Surface(
                shape = CircleShape,
                color = PocketColors.Elevated,
                border = BorderStroke(
                    width = 0.75.dp,
                    color = if (isEditingUrl) PocketColors.Accent else PocketColors.Border,
                ),
                modifier = Modifier.weight(1f),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(
                        imageVector = if (currentUrl.startsWith("https://")) Icons.Rounded.Lock else Icons.Rounded.Public,
                        contentDescription = null,
                        tint = if (currentUrl.startsWith("https://")) PocketColors.Ok else PocketColors.TextDim,
                        modifier = Modifier.size(13.dp),
                    )
                    Box(modifier = Modifier.weight(1f)) {
                        if (urlDraft.isEmpty()) {
                            Text(
                                text = "Search or enter https:// URL",
                                style = MaterialTheme.typography.labelSmall,
                                fontFamily = FontFamily.Monospace,
                                color = PocketColors.TextDim,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        BasicTextField(
                            value = urlDraft,
                            onValueChange = onUrlDraftChange,
                            singleLine = true,
                            textStyle = TextStyle(
                                fontSize = 12.sp,
                                fontFamily = FontFamily.Monospace,
                                color = PocketColors.Text,
                            ),
                            cursorBrush = SolidColor(PocketColors.Accent),
                            keyboardOptions = KeyboardOptions(
                                keyboardType = KeyboardType.Uri,
                                imeAction = ImeAction.Go,
                                autoCorrectEnabled = false,
                            ),
                            keyboardActions = KeyboardActions(onGo = { onSubmitUrl() }),
                            modifier = Modifier
                                .fillMaxWidth()
                                .onFocusChanged { onUrlFocusChange(it.isFocused) }
                                .testTag("nativeBrowser.urlField"),
                        )
                    }
                    if (isEditingUrl && urlDraft.isNotEmpty()) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = "Clear URL",
                            tint = PocketColors.TextDim,
                            modifier = Modifier
                                .size(14.dp)
                                .clickable(onClick = onClearUrl),
                        )
                    }
                }
            }

            Surface(
                shape = CircleShape,
                color = if (isKeyboardActive) PocketColors.Accent else PocketColors.Accent.copy(alpha = 0.12f),
                modifier = Modifier
                    .size(width = 36.dp, height = 30.dp)
                    .clip(CircleShape)
                    .clickable(enabled = isConnected, role = Role.Button, onClick = onToggleKeyboard)
                    .testTag("nativeBrowser.keyboardButton")
                    .semantics {
                        contentDescription = if (isKeyboardActive) {
                            "Hide Remote Keyboard"
                        } else {
                            "Show Remote Keyboard"
                        }
                    },
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = if (isKeyboardActive) Icons.Rounded.KeyboardHide else Icons.Rounded.Keyboard,
                        contentDescription = null,
                        tint = if (!isConnected) {
                            PocketColors.TextDim.copy(alpha = 0.45f)
                        } else if (isKeyboardActive) {
                            Color.White
                        } else {
                            PocketColors.Accent
                        },
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
        }
        HorizontalDivider(color = PocketColors.Border, thickness = 0.5.dp)
    }
}

@Composable
private fun NativeBrowserTabStrip(
    tabs: List<NativeBrowserTab>,
    onSelectTab: (String) -> Unit,
    onCloseTab: (String) -> Unit,
    onNewTab: () -> Unit,
) {
    Column(modifier = Modifier.fillMaxWidth().background(PocketColors.Background)) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 10.dp, vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            for (tab in tabs) {
                val label = tab.title.ifEmpty { tab.url.ifEmpty { "New Tab" } }
                Surface(
                    shape = CircleShape,
                    color = if (tab.selected) PocketColors.Accent else PocketColors.Elevated,
                    modifier = Modifier.clip(CircleShape),
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 9.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Text(
                            text = label,
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = if (tab.selected) FontWeight.SemiBold else FontWeight.Normal,
                            color = if (tab.selected) Color.White else PocketColors.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier
                                .widthIn(max = 140.dp)
                                .clickable { onSelectTab(tab.id) },
                        )
                        if (tabs.size > 1) {
                            Icon(
                                imageVector = Icons.Rounded.Close,
                                contentDescription = "Close tab",
                                tint = if (tab.selected) Color.White.copy(alpha = 0.85f) else PocketColors.TextDim,
                                modifier = Modifier
                                    .size(12.dp)
                                    .clickable { onCloseTab(tab.id) },
                            )
                        }
                    }
                }
            }
            Surface(
                shape = CircleShape,
                color = PocketColors.Elevated,
                modifier = Modifier
                    .size(24.dp)
                    .clip(CircleShape)
                    .clickable(role = Role.Button, onClick = onNewTab)
                    .semantics { contentDescription = "New Browser Tab" },
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = Icons.Rounded.Add,
                        contentDescription = null,
                        tint = PocketColors.Accent,
                        modifier = Modifier.size(15.dp),
                    )
                }
            }
        }
        HorizontalDivider(color = PocketColors.Border, thickness = 0.5.dp)
    }
}

@Composable
private fun NativeBrowserNoticesStrip(
    sandboxAvailable: Boolean?,
    agentControlActive: Boolean,
    agentControlTool: String?,
    agentActivityNotice: Boolean,
    lastClipboardText: String?,
    lastClipboardTruncated: Boolean,
    errorMessage: String?,
    hasFatalError: Boolean,
    onCopyClipboardBanner: (String) -> Unit,
    onDismissClipboardBanner: () -> Unit,
    onRetry: () -> Unit,
    onOpenFullWeb: () -> Unit,
    onDismissError: () -> Unit,
) {
    if (sandboxAvailable == false) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(PocketColors.Elevated)
                .padding(horizontal = 12.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Icon(Icons.Rounded.Info, contentDescription = null, tint = PocketColors.TextDim, modifier = Modifier.size(13.dp))
            Text(
                text = "Renderer sandbox is off on this host (as with playwright-cli).",
                style = MaterialTheme.typography.labelSmall,
                color = PocketColors.TextDim,
            )
        }
    }

    if (agentControlActive || agentActivityNotice) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(PocketColors.Accent.copy(alpha = 0.08f))
                .padding(horizontal = 12.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            CircularProgressIndicator(strokeWidth = 1.5.dp, modifier = Modifier.size(12.dp), color = PocketColors.Accent)
            Text(
                text = if (agentControlActive) {
                    val toolSuffix = agentControlTool?.takeIf { it.isNotEmpty() }?.let { " ($it)" }.orEmpty()
                    "The agent is controlling this browser$toolSuffix."
                } else {
                    "The agent is also controlling this browser."
                },
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.Medium,
                color = PocketColors.Accent,
            )
        }
    }

    if (lastClipboardText != null) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(PocketColors.Elevated)
                .padding(horizontal = 12.dp, vertical = 5.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(
                imageVector = if (lastClipboardText.isEmpty()) Icons.Rounded.ContentCopy else Icons.Rounded.CheckCircle,
                contentDescription = null,
                tint = if (lastClipboardText.isEmpty()) PocketColors.TextDim else PocketColors.Ok,
                modifier = Modifier.size(14.dp),
            )
            Text(
                text = when {
                    lastClipboardText.isEmpty() -> "Nothing selected to copy."
                    lastClipboardTruncated -> "Selection ready to copy (100 KB limit)."
                    else -> "Selection ready to copy."
                },
                style = MaterialTheme.typography.labelSmall,
                color = PocketColors.Text,
                modifier = Modifier.weight(1f),
            )
            if (lastClipboardText.isNotEmpty()) {
                Text(
                    text = "Copy",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.Bold,
                    color = PocketColors.Accent,
                    modifier = Modifier.clickable { onCopyClipboardBanner(lastClipboardText) },
                )
            }
            Icon(
                imageVector = Icons.Rounded.Close,
                contentDescription = "Dismiss",
                tint = PocketColors.TextDim,
                modifier = Modifier.size(14.dp).clickable(onClick = onDismissClipboardBanner),
            )
        }
    }

    if (errorMessage != null) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(PocketColors.Danger.copy(alpha = 0.10f))
                .padding(horizontal = 12.dp, vertical = 6.dp)
                .testTag("nativeBrowser.errorBanner"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(Icons.Rounded.Warning, contentDescription = null, tint = PocketColors.Danger, modifier = Modifier.size(15.dp))
            Text(
                text = errorMessage,
                style = MaterialTheme.typography.labelSmall,
                color = PocketColors.Text,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (!hasFatalError) {
                Text(
                    text = "Retry",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.Accent,
                    modifier = Modifier.clickable(onClick = onRetry),
                )
            }
            Text(
                text = "Full Web",
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.SemiBold,
                color = PocketColors.Accent,
                modifier = Modifier.clickable(onClick = onOpenFullWeb),
            )
            Icon(
                imageVector = Icons.Rounded.Close,
                contentDescription = "Dismiss error",
                tint = PocketColors.TextDim,
                modifier = Modifier.size(14.dp).clickable(onClick = onDismissError),
            )
        }
    }
}

@Composable
private fun NativeBrowserQuickKeysBar(
    onKey: (NativeBrowserNavigationKey) -> Unit,
    onHideKeyboard: () -> Unit,
) {
    val keys = remember {
        listOf(
            NativeBrowserNavigationKey.ESCAPE,
            NativeBrowserNavigationKey.TAB,
            NativeBrowserNavigationKey.ARROW_LEFT,
            NativeBrowserNavigationKey.ARROW_UP,
            NativeBrowserNavigationKey.ARROW_DOWN,
            NativeBrowserNavigationKey.ARROW_RIGHT,
            NativeBrowserNavigationKey.HOME,
            NativeBrowserNavigationKey.END,
            NativeBrowserNavigationKey.BACKSPACE,
            NativeBrowserNavigationKey.ENTER,
        )
    }
    Column(modifier = Modifier.fillMaxWidth().background(PocketColors.Elevated)) {
        HorizontalDivider(color = PocketColors.Border, thickness = 0.5.dp)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 8.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            for (key in keys) {
                Surface(
                    shape = RoundedCornerShape(8.dp),
                    color = PocketColors.Background,
                    border = BorderStroke(0.75.dp, PocketColors.BorderStrong),
                    modifier = Modifier
                        .clip(RoundedCornerShape(8.dp))
                        .clickable(role = Role.Button) { onKey(key) }
                        .testTag("nativeBrowser.key.${key.wireValue}"),
                ) {
                    Text(
                        text = key.shortLabel,
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.Medium,
                        color = PocketColors.Text,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                    )
                }
            }
            Surface(
                shape = RoundedCornerShape(8.dp),
                color = PocketColors.Accent.copy(alpha = 0.12f),
                modifier = Modifier
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(role = Role.Button, onClick = onHideKeyboard)
                    .testTag("nativeBrowser.hideKeyboardKey"),
            ) {
                Icon(
                    imageVector = Icons.Rounded.KeyboardHide,
                    contentDescription = "Hide Keyboard",
                    tint = PocketColors.Accent,
                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp).size(18.dp),
                )
            }
        }
    }
}

private fun wipeBitmapSafely(bitmap: Bitmap?) {
    if (bitmap == null || bitmap.isRecycled) return
    try {
        if (bitmap.isMutable) {
            bitmap.eraseColor(android.graphics.Color.TRANSPARENT)
        }
    } catch (_: Throwable) {
    }
    try {
        bitmap.recycle()
    } catch (_: Throwable) {
    }
}

/**
 * Hardware-accelerated Android [View] rendering the single in-memory Chromium JPEG
 * [Bitmap] at 60 fps (`postInvalidateOnAnimation`) with anchored pinch-to-zoom, pan,
 * tap-to-click, scroll/drag toggle, privacy-hardened soft IME [InputConnection]
 * (`IME_FLAG_NO_PERSONALIZED_LEARNING`), and hardware keyboard forwarding.
 */
internal class NativeBrowserSurfaceView(context: Context) : View(context) {
    private val bitmapPaint = Paint(Paint.FILTER_BITMAP_FLAG or Paint.DITHER_FLAG)
    private val destRect = RectF()

    private var currentBitmap: Bitmap? = null
    private var currentSequence: Long = 0L
    private var isPinching: Boolean = false
    private var isPointerDragging: Boolean = false
    private var composingText: String = ""

    var isLocked: Boolean = false
        set(value) {
            if (field != value) {
                field = value
                if (value) {
                    composingText = ""
                    clearAndWipeBitmap()
                    hideSoftKeyboard()
                    clearFocus()
                }
            }
        }

    var zoomScale: Double = NativeBrowserProtocolConstants.MIN_ZOOM_SCALE
    var panOffset: NativeBrowserPoint = NativeBrowserPoint.ZERO
    var isDragMode: Boolean = false
    var metadata: com.shifamily.pocketagent.core.NativeBrowserScreencastMetadata? = null

    var onTap: ((NativeBrowserPoint, NativeBrowserSize, NativeBrowserSize) -> Unit)? = null
    var onDragPointer: ((NativeBrowserMouseEvent, NativeBrowserPoint, NativeBrowserSize, NativeBrowserSize) -> Unit)? = null
    var onScroll: ((NativeBrowserPoint, Double, Double, NativeBrowserSize, NativeBrowserSize) -> Unit)? = null
    var onZoomPanChanged: ((Double, NativeBrowserPoint, NativeBrowserSize, NativeBrowserSize) -> Unit)? = null
    var onInsertText: ((String) -> Unit)? = null
    var onNavigationKey: ((NativeBrowserNavigationKey, Int) -> Unit)? = null
    var onCopyShortcut: (() -> Unit)? = null

    init {
        isFocusable = true
        isFocusableInTouchMode = true
        isClickable = true
        setBackgroundColor(VIEWPORT_BACKDROP_ARGB)
    }

    fun updateBitmap(bitmap: Bitmap, sequence: Long) {
        if (isLocked || sequence < currentSequence) {
            wipeBitmapSafely(bitmap)
            return
        }
        val prev = currentBitmap
        currentBitmap = bitmap
        currentSequence = sequence
        wipeBitmapSafely(prev)
        postInvalidateOnAnimation()
    }

    fun clearAndWipeBitmap() {
        val prev = currentBitmap
        currentBitmap = null
        currentSequence = 0L
        wipeBitmapSafely(prev)
        invalidate()
    }

    fun showSoftKeyboard() {
        if (isLocked) return
        post {
            if (!isAttachedToWindow || isLocked) return@post
            requestFocus()
            val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
            imm?.showSoftInput(this, 0)
        }
    }

    fun hideSoftKeyboard() {
        val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
        imm?.hideSoftInputFromWindow(windowToken, 0)
    }

    private fun currentViewportSize(): NativeBrowserSize =
        NativeBrowserSize(width.toDouble(), height.toDouble())

    private fun currentContentSize(): NativeBrowserSize {
        val meta = metadata
        if (meta != null && meta.deviceWidth > 0.0 && meta.deviceHeight > 0.0) {
            return NativeBrowserSize(meta.deviceWidth, meta.deviceHeight)
        }
        val bmp = currentBitmap
        if (bmp != null && !bmp.isRecycled && bmp.width > 0 && bmp.height > 0) {
            return NativeBrowserSize(bmp.width.toDouble(), bmp.height.toDouble())
        }
        return currentViewportSize()
    }

    private val scaleDetector = ScaleGestureDetector(
        context,
        object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
            override fun onScaleBegin(detector: ScaleGestureDetector): Boolean {
                if (isLocked || width <= 0 || height <= 0) return false
                isPinching = true
                if (isPointerDragging) {
                    isPointerDragging = false
                    onDragPointer?.invoke(
                        NativeBrowserMouseEvent.MOUSE_RELEASED,
                        NativeBrowserPoint(detector.focusX.toDouble(), detector.focusY.toDouble()),
                        currentViewportSize(),
                        currentContentSize(),
                    )
                }
                return true
            }

            override fun onScale(detector: ScaleGestureDetector): Boolean {
                if (isLocked || width <= 0 || height <= 0) return false
                val vp = currentViewportSize()
                val content = currentContentSize()
                val (nextZoom, nextPan) = NativeBrowserCoordinateTransform.zoomAroundFocus(
                    currentZoom = zoomScale,
                    currentPan = panOffset,
                    newZoom = zoomScale * detector.scaleFactor.toDouble(),
                    focusPoint = NativeBrowserPoint(detector.focusX.toDouble(), detector.focusY.toDouble()),
                    viewportSize = vp,
                    contentSize = content,
                )
                zoomScale = nextZoom
                panOffset = nextPan
                onZoomPanChanged?.invoke(nextZoom, nextPan, vp, content)
                postInvalidateOnAnimation()
                return true
            }

            override fun onScaleEnd(detector: ScaleGestureDetector) {
                isPinching = false
            }
        },
    ).apply {
        isQuickScaleEnabled = false
    }

    private val gestureDetector = GestureDetector(
        context,
        object : GestureDetector.SimpleOnGestureListener() {
            override fun onDown(e: MotionEvent): Boolean = !isLocked

            override fun onSingleTapUp(e: MotionEvent): Boolean {
                if (isLocked || isPinching || isDragMode || width <= 0 || height <= 0) return false
                onTap?.invoke(
                    NativeBrowserPoint(e.x.toDouble(), e.y.toDouble()),
                    currentViewportSize(),
                    currentContentSize(),
                )
                return true
            }

            override fun onScroll(
                e1: MotionEvent?,
                e2: MotionEvent,
                distanceX: Float,
                distanceY: Float,
            ): Boolean {
                if (isLocked || isPinching || isDragMode || width <= 0 || height <= 0) return false
                val vp = currentViewportSize()
                val content = currentContentSize()
                val deltaX = -distanceX.toDouble()
                val deltaY = -distanceY.toDouble()
                if (zoomScale > 1.02) {
                    val fitted = NativeBrowserCoordinateTransform.aspectFitSize(content, vp)
                    val desired = NativeBrowserPoint(panOffset.x + deltaX, panOffset.y + deltaY)
                    val clamped = NativeBrowserCoordinateTransform.clampedPanOffset(desired, zoomScale, vp, fitted)
                    val consumedX = clamped.x - panOffset.x
                    val consumedY = clamped.y - panOffset.y
                    if (abs(consumedX) > 0.01 || abs(consumedY) > 0.01) {
                        panOffset = clamped
                        onZoomPanChanged?.invoke(zoomScale, clamped, vp, content)
                        postInvalidateOnAnimation()
                    }
                    // Forward residual drag past the zoomed edge as remote page scroll.
                    val residualX = deltaX - consumedX
                    val residualY = deltaY - consumedY
                    if (abs(residualX) > 0.5 || abs(residualY) > 0.5) {
                        onScroll?.invoke(
                            NativeBrowserPoint(e2.x.toDouble(), e2.y.toDouble()),
                            residualX,
                            residualY,
                            vp,
                            content,
                        )
                    }
                    return true
                }
                onScroll?.invoke(
                    NativeBrowserPoint(e2.x.toDouble(), e2.y.toDouble()),
                    deltaX,
                    deltaY,
                    vp,
                    content,
                )
                return true
            }
        },
    ).apply {
        setIsLongpressEnabled(false)
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (isLocked) return false
        if (event.actionMasked == MotionEvent.ACTION_DOWN) {
            parent?.requestDisallowInterceptTouchEvent(true)
        }
        scaleDetector.onTouchEvent(event)
        if (isDragMode && !isPinching && event.pointerCount == 1 && width > 0 && height > 0) {
            val pt = NativeBrowserPoint(event.x.toDouble(), event.y.toDouble())
            val vp = currentViewportSize()
            val content = currentContentSize()
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    isPointerDragging = true
                    onDragPointer?.invoke(NativeBrowserMouseEvent.MOUSE_PRESSED, pt, vp, content)
                    return true
                }

                MotionEvent.ACTION_MOVE -> {
                    if (isPointerDragging) {
                        onDragPointer?.invoke(NativeBrowserMouseEvent.MOUSE_MOVED, pt, vp, content)
                    }
                    return true
                }

                MotionEvent.ACTION_UP,
                MotionEvent.ACTION_CANCEL,
                -> {
                    if (isPointerDragging) {
                        isPointerDragging = false
                        onDragPointer?.invoke(NativeBrowserMouseEvent.MOUSE_RELEASED, pt, vp, content)
                    }
                    return true
                }
            }
        }
        if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) {
            if (isPointerDragging) {
                isPointerDragging = false
                onDragPointer?.invoke(
                    NativeBrowserMouseEvent.MOUSE_RELEASED,
                    NativeBrowserPoint(event.x.toDouble(), event.y.toDouble()),
                    currentViewportSize(),
                    currentContentSize(),
                )
            }
            isPinching = false
        }
        if (!isPinching) {
            gestureDetector.onTouchEvent(event)
        }
        return true
    }

    override fun onDraw(canvas: Canvas) {
        canvas.drawColor(VIEWPORT_BACKDROP_ARGB)
        if (isLocked) return
        val bmp = currentBitmap ?: return
        if (bmp.isRecycled || width <= 0 || height <= 0) return
        val rect = NativeBrowserCoordinateTransform.renderedFrameRect(
            viewportSize = currentViewportSize(),
            contentSize = currentContentSize(),
            zoomScale = zoomScale,
            panOffset = panOffset,
        )
        if (rect.width <= 0.0 || rect.height <= 0.0) return
        destRect.set(
            rect.left.toFloat(),
            rect.top.toFloat(),
            (rect.left + rect.width).toFloat(),
            (rect.top + rect.height).toFloat(),
        )
        canvas.drawBitmap(bmp, null, destRect, bitmapPaint)
    }

    override fun onCheckIsTextEditor(): Boolean = !isLocked

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection? {
        if (isLocked) return null
        outAttrs.inputType = InputType.TYPE_CLASS_TEXT or
            InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS or
            InputType.TYPE_TEXT_VARIATION_WEB_EDIT_TEXT
        outAttrs.imeOptions = EditorInfo.IME_FLAG_NO_EXTRACT_UI or
            EditorInfo.IME_FLAG_NO_FULLSCREEN or
            EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING or
            EditorInfo.IME_ACTION_GO
        return object : BaseInputConnection(this, false) {
            override fun setComposingText(text: CharSequence?, newCursorPosition: Int): Boolean {
                if (isLocked) return false
                composingText = text?.toString().orEmpty()
                return true
            }

            override fun finishComposingText(): Boolean {
                if (isLocked) return false
                val pending = composingText
                composingText = ""
                if (pending.isNotEmpty()) emitCommittedText(pending)
                return true
            }

            override fun commitText(text: CharSequence?, newCursorPosition: Int): Boolean {
                if (isLocked) return false
                composingText = ""
                val str = text?.toString().orEmpty()
                if (str.isNotEmpty()) emitCommittedText(str)
                return true
            }

            override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
                if (isLocked) return false
                if (composingText.isNotEmpty()) {
                    val drop = beforeLength.coerceAtLeast(0)
                    composingText = if (drop >= composingText.length) {
                        ""
                    } else {
                        composingText.dropLast(drop)
                    }
                    return true
                }
                repeat(beforeLength.coerceIn(0, 64)) {
                    onNavigationKey?.invoke(NativeBrowserNavigationKey.BACKSPACE, 0)
                }
                repeat(afterLength.coerceIn(0, 64)) {
                    onNavigationKey?.invoke(NativeBrowserNavigationKey.DELETE, 0)
                }
                return true
            }

            override fun performEditorAction(actionCode: Int): Boolean {
                if (isLocked) return false
                finishComposingText()
                onNavigationKey?.invoke(NativeBrowserNavigationKey.ENTER, 0)
                return true
            }

            override fun sendKeyEvent(event: KeyEvent): Boolean {
                if (isLocked) return false
                return handleHardwareKey(event)
            }
        }
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        if (isLocked) return false
        return if (handleHardwareKey(event)) true else super.onKeyDown(keyCode, event)
    }

    private fun emitCommittedText(text: String) {
        val parts = text.replace("\r\n", "\n").replace('\r', '\n').split('\n')
        for ((idx, part) in parts.withIndex()) {
            if (part.isNotEmpty()) {
                onInsertText?.invoke(part)
            }
            if (idx < parts.lastIndex) {
                onNavigationKey?.invoke(NativeBrowserNavigationKey.ENTER, 0)
            }
        }
    }

    private fun handleHardwareKey(event: KeyEvent): Boolean {
        if (event.action != KeyEvent.ACTION_DOWN) return false
        val modifiers = (if (event.isAltPressed) 1 else 0) or
            (if (event.isCtrlPressed) 2 else 0) or
            (if (event.isMetaPressed) 4 else 0) or
            (if (event.isShiftPressed) 8 else 0)

        if ((event.isCtrlPressed || event.isMetaPressed) && event.keyCode == KeyEvent.KEYCODE_C) {
            onCopyShortcut?.invoke()
            return true
        }

        val navKey = when (event.keyCode) {
            KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> NativeBrowserNavigationKey.ENTER
            KeyEvent.KEYCODE_DEL -> NativeBrowserNavigationKey.BACKSPACE
            KeyEvent.KEYCODE_FORWARD_DEL -> NativeBrowserNavigationKey.DELETE
            KeyEvent.KEYCODE_TAB -> NativeBrowserNavigationKey.TAB
            KeyEvent.KEYCODE_ESCAPE -> NativeBrowserNavigationKey.ESCAPE
            KeyEvent.KEYCODE_DPAD_LEFT -> NativeBrowserNavigationKey.ARROW_LEFT
            KeyEvent.KEYCODE_DPAD_UP -> NativeBrowserNavigationKey.ARROW_UP
            KeyEvent.KEYCODE_DPAD_RIGHT -> NativeBrowserNavigationKey.ARROW_RIGHT
            KeyEvent.KEYCODE_DPAD_DOWN -> NativeBrowserNavigationKey.ARROW_DOWN
            KeyEvent.KEYCODE_MOVE_HOME -> NativeBrowserNavigationKey.HOME
            KeyEvent.KEYCODE_MOVE_END -> NativeBrowserNavigationKey.END
            KeyEvent.KEYCODE_PAGE_UP -> NativeBrowserNavigationKey.PAGE_UP
            KeyEvent.KEYCODE_PAGE_DOWN -> NativeBrowserNavigationKey.PAGE_DOWN
            else -> null
        }
        if (navKey != null) {
            if (composingText.isNotEmpty()) {
                val pending = composingText
                composingText = ""
                if (navKey == NativeBrowserNavigationKey.BACKSPACE) {
                    composingText = pending.dropLast(1)
                    return true
                }
                emitCommittedText(pending)
            }
            onNavigationKey?.invoke(navKey, modifiers)
            return true
        }

        if (!event.isCtrlPressed && !event.isMetaPressed && !event.isAltPressed) {
            val unicode = event.unicodeChar
            if (unicode != 0 && unicode >= 0x20) {
                emitCommittedText(String(Character.toChars(unicode)))
                return true
            }
        }
        return false
    }

    override fun onDetachedFromWindow() {
        composingText = ""
        clearAndWipeBitmap()
        super.onDetachedFromWindow()
    }
}
