package com.shifamily.pocketagent.ui.fastpath

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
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
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.automirrored.rounded.Send
import androidx.compose.material.icons.automirrored.rounded.ViewSidebar
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.ArrowDownward
import androidx.compose.material.icons.rounded.ArrowUpward
import androidx.compose.material.icons.rounded.AttachFile
import androidx.compose.material.icons.rounded.Build
import androidx.compose.material.icons.rounded.CameraAlt
import androidx.compose.material.icons.rounded.Cancel
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.CheckBox
import androidx.compose.material.icons.rounded.CheckBoxOutlineBlank
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.Difference
import androidx.compose.material.icons.rounded.DocumentScanner
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.GraphicEq
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.PhotoLibrary
import androidx.compose.material.icons.rounded.Psychology
import androidx.compose.material.icons.rounded.QrCode2
import androidx.compose.material.icons.rounded.Restore
import androidx.compose.material.icons.rounded.Stop
import androidx.compose.material.icons.rounded.TextFields
import androidx.compose.material.icons.rounded.WarningAmber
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
import androidx.compose.material3.OutlinedTextFieldDefaults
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.fragment.app.FragmentActivity
import com.shifamily.pocketagent.BuildConfig
import com.shifamily.pocketagent.audio.AudioFocusManager
import com.shifamily.pocketagent.audio.OnDeviceSpeechRecognizer
import com.shifamily.pocketagent.core.DiffViewerOpenRequest
import com.shifamily.pocketagent.core.DiffViewerSessionTransport
import com.shifamily.pocketagent.core.DocumentScanOutputFormat
import com.shifamily.pocketagent.core.DocumentScanRequest
import com.shifamily.pocketagent.core.ExpectedExternalActivityKind
import com.shifamily.pocketagent.core.FastPathTargetSelection
import com.shifamily.pocketagent.core.FileBrowserOpenRequest
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.NativeChatApprovalChoice
import com.shifamily.pocketagent.core.NativeBrowserOpenRequest
import com.shifamily.pocketagent.core.NativeChatApprovalRequest
import com.shifamily.pocketagent.core.NativeChatComposerAttachment
import com.shifamily.pocketagent.core.NativeChatEntryRole
import com.shifamily.pocketagent.core.NativeChatStore
import com.shifamily.pocketagent.core.NativeChatTimelineItem
import com.shifamily.pocketagent.core.NativeChatToolCallItem
import com.shifamily.pocketagent.core.NativeChatToolStatus
import com.shifamily.pocketagent.core.NativeChatTurnGrouper
import com.shifamily.pocketagent.core.NativeCodeHighlighter
import com.shifamily.pocketagent.core.NativeCodeTokenKind
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeMarkdownInlineSegment
import com.shifamily.pocketagent.core.NativeMarkdownTableAlignment
import com.shifamily.pocketagent.core.NativeNoteMarkdownBlock
import com.shifamily.pocketagent.core.NativeNoteMarkdownParser
import com.shifamily.pocketagent.core.NativePromptQueueMoveDirection
import com.shifamily.pocketagent.core.NativeQueuedPromptItem
import com.shifamily.pocketagent.core.NativeQueuedPromptOrigin
import com.shifamily.pocketagent.core.OnDeviceSpeechPolicy
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.SharePayloadExtractor
import com.shifamily.pocketagent.scanner.rememberDocumentScannerLauncher
import com.shifamily.pocketagent.security.rememberAppLockAwareLauncherForActivityResult
import com.shifamily.pocketagent.ui.browser.NativeBrowserHelpInlineCard
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.code.FileBrowserToolbarButton
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.UUID

/**
 * 120 Hz native Jetpack Compose streaming Chat surface for both Pocket Agent chats
 * (SSE `/events` + `POST /messages` / `/queue` / `/approvals/:id`) and live structured
 * coding sessions (WS `/api/ws?v=21` + `POST /permissions/:requestId`) (`PA-387`).
 *
 * Invariants:
 * - Strictly memory-only transcripts & drafts wiped on App Lock, logout, server switch/delete.
 * - Inline Approval Cards require explicit human tap (never auto-approves, zero timers;
 *   truncated or multi-question prompts disable inline Allow and route to Full View).
 * - Dictation, Live Text OCR, and Diff Viewer "Ask Agent" only pre-fill the composer
 *   (NEVER auto-sending).
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun NativeChatScreen(
    activity: FragmentActivity,
    chatStore: NativeChatStore,
    target: FastPathTargetSelection,
    profile: ServerProfile,
    isLocked: Boolean,
    showBackButton: Boolean,
    audioFocusManager: AudioFocusManager,
    onBack: () -> Unit,
    onOpenFullWebView: (hashRoute: String) -> Unit,
    onOpenDiffViewer: (DiffViewerOpenRequest) -> Unit,
    onOpenFileBrowser: ((FileBrowserOpenRequest) -> Unit)? = null,
    onOpenBrowser: ((NativeBrowserOpenRequest) -> Unit)? = null,
    onOpenVoiceMode: () -> Unit,
    onRequestLiveTextOcr: () -> Unit,
    onShareRouteQr: (() -> Unit)? = null,
    isInspectorOpen: Boolean = false,
    onToggleInspector: (() -> Unit)? = null,
    onTurnCompleted: (() -> Unit)? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val uiState by chatStore.state.collectAsState()
    val listState = rememberLazyListState()

    var showAttachMenu by remember { mutableStateOf(false) }
    var editingQueuedPrompt by remember { mutableStateOf<NativeQueuedPromptItem?>(null) }
    var editingQueuedPromptText by remember { mutableStateOf("") }
    var pendingCameraFile by remember { mutableStateOf<File?>(null) }
    var pendingCameraAfterPermission by remember { mutableStateOf(false) }
    var pendingDictationAfterPermission by remember { mutableStateOf(false) }
    var dictationBaseDraft by remember { mutableStateOf("") }
    var wasStreaming by remember(target.id) { mutableStateOf(false) }
    var expandedPromptIds by remember(target.id) { mutableStateOf(emptySet<String>()) }

    LaunchedEffect(uiState.isStreaming, isLocked, target.id) {
        if (!isLocked && wasStreaming && !uiState.isStreaming) {
            onTurnCompleted?.invoke()
        }
        wasStreaming = !isLocked && uiState.isStreaming
    }

    val colorBadge = remember(profile, target.hostId) {
        HostColorTagResolver.resolveBadge(profile = profile, hostId = target.hostId)
    }

    val speechRecognizer = remember(context, audioFocusManager) {
        OnDeviceSpeechRecognizer(context = context, audioFocusManager = audioFocusManager)
    }

    LaunchedEffect(speechRecognizer) {
        speechRecognizer.onTranscriptChanged = { transcript, isFinal ->
            val merged = mergeDictationText(dictationBaseDraft, transcript)
            chatStore.updateDraftText(merged)
            if (isFinal) {
                onHaptic(NativeHapticStyle.SUCCESS)
            }
        }
    }

    LaunchedEffect(isLocked) {
        if (isLocked) {
            editingQueuedPrompt = null
            editingQueuedPromptText = ""
            expandedPromptIds = emptySet()
            speechRecognizer.handleAppLock()
        }
    }

    fun wipePendingCameraTemp() {
        val f = pendingCameraFile
        pendingCameraFile = null
        if (f != null) {
            try {
                f.delete()
            } catch (_: Exception) {
            }
        }
    }

    val documentScannerLauncher = rememberDocumentScannerLauncher(
        activity = activity,
        isLockedProvider = { isLocked },
        onResult = { payload ->
            val b64 = payload.pdfBase64
            if (!isLocked && payload.status == "ok" && !b64.isNullOrEmpty()) {
                scope.launch(Dispatchers.IO) {
                    val bytes: ByteArray? = try {
                        Base64.decode(b64, Base64.DEFAULT)
                    } catch (_: Exception) {
                        null
                    }
                    if (bytes != null && bytes.isNotEmpty()) {
                        val fileName = "scan-${System.currentTimeMillis()}.pdf"
                        val mimeType = payload.mimeType ?: "application/pdf"
                        withContext(Dispatchers.Main) {
                            chatStore.addAttachment(
                                NativeChatComposerAttachment(
                                    fileName = fileName,
                                    mimeType = mimeType,
                                    bytes = bytes,
                                ),
                            )
                            onHaptic(NativeHapticStyle.SUCCESS)
                        }
                    }
                }
            }
        },
    )

    val photoPickerLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.QUICK_CAPTURE_PHOTO_PICKER,
        contract = ActivityResultContracts.PickVisualMedia(),
    ) { uri ->
        if (uri != null && !isLocked) {
            scope.launch(Dispatchers.IO) {
                val staged = readUriIntoAttachment(context, uri)
                if (staged != null) {
                    withContext(Dispatchers.Main) {
                        chatStore.addAttachment(staged)
                        onHaptic(NativeHapticStyle.LIGHT)
                    }
                }
            }
        }
    }

    val cameraCaptureLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.QUICK_CAPTURE_CAMERA,
        contract = ActivityResultContracts.TakePicture(),
    ) { saved ->
        val file = pendingCameraFile
        if (saved && file != null && file.isFile && !isLocked) {
            scope.launch(Dispatchers.IO) {
                val bytes = try {
                    file.readBytes()
                } catch (_: Exception) {
                    null
                } finally {
                    try {
                        file.delete()
                    } catch (_: Exception) {
                    }
                }
                pendingCameraFile = null
                if (bytes != null && bytes.isNotEmpty() && bytes.size <= SharePayloadExtractor.MAX_ATTACHMENT_BYTES) {
                    withContext(Dispatchers.Main) {
                        chatStore.addAttachment(
                            NativeChatComposerAttachment(
                                fileName = "photo-${System.currentTimeMillis()}.jpg",
                                mimeType = "image/jpeg",
                                bytes = bytes,
                            ),
                        )
                        onHaptic(NativeHapticStyle.SUCCESS)
                    }
                } else if (bytes != null && bytes.size > SharePayloadExtractor.MAX_ATTACHMENT_BYTES) {
                    withContext(Dispatchers.Main) {
                        chatStore.reportTransientError("Captured photo exceeds the attachment upload limit.")
                    }
                } else {
                    withContext(Dispatchers.Main) {
                        chatStore.reportTransientError("Could not read captured photo.")
                    }
                }
            }
        } else {
            wipePendingCameraTemp()
        }
    }

    fun launchCameraNow() {
        if (isLocked) return
        wipePendingCameraTemp()
        try {
            val dir = File(context.cacheDir, "fastpath-camera").apply { mkdirs() }
            val temp = File(dir, "capture-${UUID.randomUUID()}.jpg")
            pendingCameraFile = temp
            val uri = FileProvider.getUriForFile(
                context,
                "${BuildConfig.APPLICATION_ID}.fileprovider",
                temp,
            )
            cameraCaptureLauncher.launch(uri)
        } catch (_: Exception) {
            wipePendingCameraTemp()
            chatStore.reportTransientError("Could not launch camera. Try Photo Library instead.")
        }
    }

    val cameraPermissionLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.PERMISSION_PROMPT,
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        val shouldLaunch = pendingCameraAfterPermission
        pendingCameraAfterPermission = false
        if (granted && shouldLaunch && !isLocked) {
            launchCameraNow()
        }
    }

    fun startDictationNow(allowCloudFallback: Boolean) {
        if (isLocked) return
        dictationBaseDraft = uiState.draftText
        speechRecognizer.start(
            isLocked = isLocked,
            allowCloudFallback = allowCloudFallback,
        )
    }

    val micPermissionLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.PERMISSION_PROMPT,
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        val shouldStart = pendingDictationAfterPermission
        pendingDictationAfterPermission = false
        if (granted && shouldStart && !isLocked) {
            startDictationNow(allowCloudFallback = false)
        }
    }

    // Open target on mount / change.
    LaunchedEffect(target.id, profile.id, isLocked) {
        if (!isLocked) {
            chatStore.open(target = target, profile = profile)
        }
    }

    // Disconnect live streams cleanly when navigating away from this chat.
    DisposableEffect(target.id) {
        onDispose {
            speechRecognizer.dispose()
            wipePendingCameraTemp()
            chatStore.disconnectStreamsForDisappear(target.id)
        }
    }

    // Clear jump-to-turn highlight as soon as the user manually scrolls the timeline so
    // near-bottom auto-scroll resumes naturally.
    LaunchedEffect(listState.interactionSource) {
        listState.interactionSource.interactions.collect { interaction ->
            if (interaction is DragInteraction.Start) {
                chatStore.clearJumpHighlight()
            }
        }
    }

    // Auto-scroll smoothly to latest streaming message when near bottom (unless a search jump is active).
    LaunchedEffect(uiState.streamTick, uiState.timeline.size, uiState.highlightedTimelineItemId) {
        if (uiState.highlightedTimelineItemId != null) return@LaunchedEffect
        val total = uiState.timeline.size
        if (total > 0) {
            val lastVisible = listState.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: 0
            val nearBottom = lastVisible >= total - 3 || total <= 3
            if (nearBottom) {
                listState.scrollToItem(total - 1)
            }
        }
    }

    // Scroll straight to a matched turn jumped to from Global Search (PA-411).
    LaunchedEffect(uiState.jumpScrollTick, uiState.highlightedTimelineItemId, uiState.timeline.size) {
        val jumpId = uiState.highlightedTimelineItemId ?: return@LaunchedEffect
        val idx = uiState.timeline.indexOfFirst { it.stableId == jumpId }
        if (idx >= 0) {
            listState.animateScrollToItem(idx)
        }
    }

    val skipApprovalsDisclosed = if (uiState.target?.id == target.id) {
        uiState.skipApprovalsEnabled
    } else {
        when (target) {
            is FastPathTargetSelection.CodingSession -> target.skipPermissionsEnabled
            is FastPathTargetSelection.PlannerChat -> target.skipToolApprovalsEnabled
            else -> false
        }
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(PocketColors.Background)
            .testTag("fastpath.chatScreen"),
    ) {
        // ---- Top Chat Header ----
        Surface(
            color = PocketColors.Background,
            tonalElevation = 0.dp,
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 8.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                if (showBackButton) {
                    IconButton(
                        onClick = onBack,
                        modifier = Modifier
                            .testTag("fastpath.chat.backButton")
                            .semantics { contentDescription = "Back to Home" },
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                            contentDescription = "Back",
                            tint = PocketColors.Text,
                        )
                    }
                } else {
                    Spacer(Modifier.width(8.dp))
                }

                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(1.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = target.displayTitle,
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier
                                .weight(1f, fill = false)
                                .testTag("fastpath.chat.title"),
                        )
                        if (colorBadge != null) {
                            HostColorBadgePill(
                                badge = colorBadge,
                                isDarkSurface = false,
                                compact = true,
                            )
                        }
                    }
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        val dotColor = when {
                            uiState.pendingApprovals.isNotEmpty() || uiState.pendingBrowserHelps.isNotEmpty() -> PocketColors.Warn
                            uiState.isReconnecting -> PocketColors.Warn
                            uiState.isConnectedStream -> PocketColors.Ok
                            !uiState.sessionIsLive -> PocketColors.TextDim
                            else -> PocketColors.TextDim
                        }
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .background(dotColor, CircleShape),
                        )
                        val statusSuffix = when {
                            uiState.pendingBrowserHelps.isNotEmpty() -> " · Browser help needed"
                            uiState.pendingApprovals.isNotEmpty() -> " · Approval needed"
                            uiState.isReconnecting -> " · Reconnecting…"
                            uiState.isStreaming -> " · Streaming…"
                            else -> ""
                        }
                        Text(
                            text = target.subtitle + statusSuffix,
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.TextDim,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }

                if (onShareRouteQr != null && !isLocked) {
                    IconButton(
                        onClick = {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onShareRouteQr()
                        },
                        modifier = Modifier
                            .testTag("fastpath.chat.shareQrButton")
                            .semantics { contentDescription = "Share chat view as QR" },
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.QrCode2,
                            contentDescription = "Share View as QR",
                            tint = PocketColors.Text,
                        )
                    }
                }

                val fileBrowserReq = when (target) {
                    is FastPathTargetSelection.CodingSession -> FileBrowserOpenRequest.forSession(
                        sessionId = target.sessionId,
                        hostId = target.hostId,
                        title = target.displayTitle,
                        cwd = target.cwd,
                        transport = DiffViewerSessionTransport.STRUCTURED,
                    )

                    is FastPathTargetSelection.Conversation -> target.cwd?.takeIf { it.isNotBlank() }?.let { cwd ->
                        FileBrowserOpenRequest.forWorkspace(
                            cwd = cwd,
                            hostId = target.hostId,
                            name = target.displayTitle,
                        )
                    }

                    else -> null
                }
                if (onOpenFileBrowser != null && fileBrowserReq != null && !isLocked) {
                    FileBrowserToolbarButton(
                        isLocked = isLocked,
                        onClick = {
                            onHaptic(NativeHapticStyle.LIGHT)
                            onOpenFileBrowser(fileBrowserReq)
                        },
                        modifier = Modifier.testTag("fastpath.chat.filesButton"),
                    )
                }

                val diffReq = target.diffViewerRequest
                if (diffReq != null) {
                    IconButton(
                        onClick = { onOpenDiffViewer(diffReq) },
                        modifier = Modifier
                            .testTag("fastpath.chat.diffButton")
                            .semantics {
                                contentDescription = if (target.isPlannerChat) "View Artifacts" else "View Diff"
                            },
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Difference,
                            contentDescription = if (target.isPlannerChat) "Artifacts" else "Diff",
                            tint = PocketColors.Text,
                        )
                    }
                }

                if (onToggleInspector != null && !isLocked) {
                    IconButton(
                        onClick = {
                            onHaptic(NativeHapticStyle.SELECTION)
                            onToggleInspector()
                        },
                        modifier = Modifier
                            .testTag("fastpath.chat.inspectorButton")
                            .semantics {
                                contentDescription = if (isInspectorOpen) {
                                    "Close Workspace Inspector"
                                } else {
                                    "Open Workspace Inspector"
                                }
                            },
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.ViewSidebar,
                            contentDescription = "Inspector",
                            tint = if (isInspectorOpen) PocketColors.Accent else PocketColors.Text,
                        )
                    }
                }

                OutlinedButton(
                    onClick = { onOpenFullWebView(target.fullWebHashRoute) },
                    shape = RoundedCornerShape(10.dp),
                    border = BorderStroke(1.dp, PocketColors.BorderStrong),
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 4.dp),
                    modifier = Modifier
                        .height(34.dp)
                        .testTag("fastpath.chat.fullViewButton"),
                ) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
                        contentDescription = null,
                        tint = PocketColors.Text,
                        modifier = Modifier.size(14.dp),
                    )
                    Spacer(Modifier.width(4.dp))
                    Text(
                        text = "Full View",
                        style = MaterialTheme.typography.labelMedium,
                        color = PocketColors.Text,
                    )
                }
            }
        }
        HorizontalDivider(color = PocketColors.Border)

        // Mandatory disclosure when skip-permissions is enabled on this session/chat.
        if (skipApprovalsDisclosed) {
            Surface(
                color = PocketColors.Warn.copy(alpha = 0.12f),
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("fastpath.chat.skipPermissionsBanner"),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.WarningAmber,
                        contentDescription = null,
                        tint = PocketColors.Warn,
                        modifier = Modifier.size(16.dp),
                    )
                    Text(
                        text = "Tool approval prompts are skipped for this session.",
                        style = MaterialTheme.typography.labelSmall,
                        color = PocketColors.Warn,
                        fontWeight = FontWeight.Medium,
                    )
                }
            }
        }

        // Error banner if any
        val errorMsg = uiState.errorMessage
        if (!errorMsg.isNullOrBlank()) {
            Surface(
                color = PocketColors.Danger.copy(alpha = 0.10f),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.ErrorOutline,
                        contentDescription = null,
                        tint = PocketColors.Danger,
                        modifier = Modifier.size(16.dp),
                    )
                    Text(
                        text = errorMsg,
                        style = MaterialTheme.typography.bodySmall,
                        color = PocketColors.Danger,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }

        // ---- 120 Hz Streaming Transcript ----
        Box(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
        ) {
            if (uiState.isLoadingHistory && uiState.timeline.isEmpty()) {
                Box(
                    modifier = Modifier.fillMaxSize(),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator(color = PocketColors.Accent, strokeWidth = 2.5.dp)
                }
            } else if (uiState.timeline.isEmpty()) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(24.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = "No messages yet. Type a prompt below or tap Full View.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = PocketColors.TextDim,
                    )
                }
            } else {
                val turnGroups = remember(uiState.timeline) { NativeChatTurnGrouper.group(uiState.timeline) }
                LazyColumn(
                    state = listState,
                    modifier = Modifier
                        .fillMaxSize()
                        .testTag("fastpath.chat.timeline"),
                    contentPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    turnGroups.forEach { group ->
                        val prompt = group.promptItem
                        if (prompt is NativeChatTimelineItem.Message) {
                            stickyHeader(key = prompt.stableId) {
                                val isJumpHighlighted = uiState.highlightedTimelineItemId == prompt.stableId
                                val isExpandable = prompt.text.length > 160 || prompt.text.count { it == '\n' } >= 3
                                val isExpanded = prompt.id in expandedPromptIds
                                val headerModifier = Modifier
                                    .fillMaxWidth()
                                    .background(PocketColors.Background.copy(alpha = 0.96f))
                                    .padding(vertical = 3.dp)
                                    .then(
                                        if (isJumpHighlighted) {
                                            Modifier
                                                .clip(RoundedCornerShape(12.dp))
                                                .border(1.5.dp, PocketColors.Accent.copy(alpha = 0.65f), RoundedCornerShape(12.dp))
                                                .padding(4.dp)
                                                .testTag("fastpath.chat.highlightedItem")
                                        } else {
                                            Modifier
                                        },
                                    )
                                Box(modifier = headerModifier) {
                                    ChatMessageRow(
                                        item = prompt,
                                        onCopyCode = {},
                                        userMaxLines = if (isExpandable && !isExpanded) 3 else Int.MAX_VALUE,
                                        userToggleHint = if (isExpandable) {
                                            if (isExpanded) "Show less" else "Show more"
                                        } else {
                                            null
                                        },
                                        onToggleUserExpand = if (isExpandable) {
                                            {
                                                expandedPromptIds = if (isExpanded) {
                                                    expandedPromptIds - prompt.id
                                                } else {
                                                    expandedPromptIds + prompt.id
                                                }
                                            }
                                        } else {
                                            null
                                        },
                                    )
                                }
                            }
                        }
                        items(
                            items = group.bodyItems,
                            key = { it.stableId },
                        ) { item ->
                            val isJumpHighlighted = uiState.highlightedTimelineItemId == item.stableId
                            val rowModifier = if (isJumpHighlighted) {
                                Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(PocketColors.Accent.copy(alpha = 0.11f))
                                    .border(
                                        width = 1.5.dp,
                                        color = PocketColors.Accent.copy(alpha = 0.65f),
                                        shape = RoundedCornerShape(12.dp),
                                    )
                                    .padding(6.dp)
                                    .testTag("fastpath.chat.highlightedItem")
                            } else {
                                Modifier.fillMaxWidth()
                            }
                            Box(modifier = rowModifier) {
                                when (item) {
                                    is NativeChatTimelineItem.Message -> ChatMessageRow(
                                        item = item,
                                        onCopyCode = { code ->
                                            copyToClipboard(context, "Code", code)
                                            onHaptic(NativeHapticStyle.LIGHT)
                                        },
                                    )

                                    is NativeChatTimelineItem.Thinking -> CollapsibleThinkingPill(item = item)

                                    is NativeChatTimelineItem.ToolCall -> CollapsibleToolCallPill(tool = item.tool)

                                    is NativeChatTimelineItem.BrowserHelp -> {
                                        val helpReq = item.request
                                        val openReq = NativeBrowserOpenRequest(
                                            browserId = helpReq.browserId,
                                            hostId = target.hostId,
                                            label = target.displayTitle,
                                            initialHelpId = helpReq.id,
                                            initialHelpReason = helpReq.reason,
                                            initialChatId = (target as? FastPathTargetSelection.PlannerChat)?.chatId,
                                            initialChatTitle = target.displayTitle,
                                        )
                                        NativeBrowserHelpInlineCard(
                                            title = "Browser help needed",
                                            reason = helpReq.reason,
                                            hostBadge = colorBadge,
                                            resolvedOutcome = helpReq.resolvedOutcome,
                                            onOpenBrowser = {
                                                onHaptic(NativeHapticStyle.LIGHT)
                                                if (onOpenBrowser != null) {
                                                    onOpenBrowser(openReq)
                                                } else {
                                                    onOpenFullWebView(openReq.fullWebHashRoute)
                                                }
                                            },
                                            onOpenFullWeb = {
                                                onHaptic(NativeHapticStyle.LIGHT)
                                                onOpenFullWebView(openReq.fullWebHashRoute)
                                            },
                                            testTagPrefix = "nativeChat.browserHelp.${helpReq.id}",
                                        )
                                    }

                                    is NativeChatTimelineItem.Notice -> NoticePillRow(item = item)

                                    is NativeChatTimelineItem.TurnFooter -> TurnFooterRow(item = item)
                                }
                            }
                        }
                    }
                }
            }
        }

        // ---- Inline Explicit-Only Approval Cards (Zero Timers, Never Auto-Approves) ----
        if (uiState.pendingApprovals.isNotEmpty() && !isLocked) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(PocketColors.Elevated)
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                uiState.pendingApprovals.forEach { approval ->
                    InlineApprovalCard(
                        approval = approval,
                        colorBadge = colorBadge,
                        isPlannerChat = target.isPlannerChat,
                        isBusy = approval.id in uiState.inFlightApprovalIds,
                        onDecide = { choice ->
                            scope.launch {
                                chatStore.resolveApproval(
                                    approvalId = approval.id,
                                    choice = choice,
                                    explicitUserAction = true,
                                    profile = profile,
                                )
                            }
                        },
                        onOpenFullView = { onOpenFullWebView(target.fullWebHashRoute) },
                    )
                }
            }
        }

        // ---- Floating Material 3 Composer ----
        val canCompose = target is FastPathTargetSelection.PlannerChat ||
            (target is FastPathTargetSelection.CodingSession && uiState.sessionIsLive)

        if (canCompose) {
            Surface(
                color = PocketColors.Background,
                shadowElevation = 4.dp,
                border = BorderStroke(1.dp, PocketColors.Border),
                shape = RoundedCornerShape(topStart = 18.dp, topEnd = 18.dp),
                modifier = Modifier
                    .fillMaxWidth()
                    .testTag("fastpath.chat.composer"),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 10.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (uiState.draftRecoveredBanner && !isLocked) {
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = PocketColors.Accent.copy(alpha = 0.10f),
                            border = BorderStroke(1.dp, PocketColors.Accent.copy(alpha = 0.30f)),
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("fastpath.chat.draftRecoveredBanner"),
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Restore,
                                    contentDescription = null,
                                    tint = PocketColors.Accent,
                                    modifier = Modifier.size(16.dp),
                                )
                                Text(
                                    text = "Recovered unsent draft",
                                    style = MaterialTheme.typography.labelSmall,
                                    fontWeight = FontWeight.Medium,
                                    color = PocketColors.Text,
                                    modifier = Modifier.weight(1f),
                                )
                                TextButton(
                                    onClick = { chatStore.dismissRecoveredDraftBanner() },
                                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                                    modifier = Modifier.testTag("fastpath.chat.draftKeepButton"),
                                ) {
                                    Text("Keep", style = MaterialTheme.typography.labelSmall, color = PocketColors.Accent)
                                }
                                TextButton(
                                    onClick = {
                                        chatStore.discardCurrentDraft()
                                        onHaptic(NativeHapticStyle.LIGHT)
                                    },
                                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                                    modifier = Modifier.testTag("fastpath.chat.draftDiscardButton"),
                                ) {
                                    Text("Discard", style = MaterialTheme.typography.labelSmall, color = PocketColors.Danger)
                                }
                            }
                        }
                    }

                    if (uiState.queuedPrompts.isNotEmpty() && !isLocked) {
                        PromptQueueTray(
                            items = uiState.queuedPrompts,
                            isMutating = uiState.isMutatingQueue,
                            canMoveUp = { item ->
                                chatStore.canMoveQueuedPrompt(item.id, NativePromptQueueMoveDirection.UP)
                            },
                            canMoveDown = { item ->
                                chatStore.canMoveQueuedPrompt(item.id, NativePromptQueueMoveDirection.DOWN)
                            },
                            onMoveUp = { item ->
                                chatStore.launchMoveQueuedPrompt(item.id, NativePromptQueueMoveDirection.UP, profile)
                                onHaptic(NativeHapticStyle.SELECTION)
                            },
                            onMoveDown = { item ->
                                chatStore.launchMoveQueuedPrompt(item.id, NativePromptQueueMoveDirection.DOWN, profile)
                                onHaptic(NativeHapticStyle.SELECTION)
                            },
                            onEdit = { item ->
                                editingQueuedPrompt = item
                                editingQueuedPromptText = item.text
                            },
                            onForceSend = { item ->
                                chatStore.launchForceQueuedPrompt(item.id)
                                onHaptic(NativeHapticStyle.LIGHT)
                            },
                            onCancel = { item ->
                                chatStore.launchCancelQueuedPrompt(item.id, profile)
                                onHaptic(NativeHapticStyle.LIGHT)
                            },
                        )
                    } else if (uiState.queuedPromptCount > 0) {
                        Text(
                            text = "${uiState.queuedPromptCount} prompt${if (uiState.queuedPromptCount == 1) "" else "s"} queued",
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.Accent,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier.padding(horizontal = 6.dp),
                        )
                    }

                    if (uiState.stagedAttachments.isNotEmpty()) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            uiState.stagedAttachments.forEach { att ->
                                Surface(
                                    shape = RoundedCornerShape(10.dp),
                                    color = PocketColors.Elevated,
                                    border = BorderStroke(1.dp, PocketColors.Border),
                                ) {
                                    Row(
                                        modifier = Modifier.padding(start = 8.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.AttachFile,
                                            contentDescription = null,
                                            tint = PocketColors.Accent,
                                            modifier = Modifier.size(14.dp),
                                        )
                                        Text(
                                            text = att.safeFileName,
                                            style = MaterialTheme.typography.labelSmall,
                                            color = PocketColors.Text,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.widthIn(max = 140.dp),
                                        )
                                        IconButton(
                                            onClick = { chatStore.removeAttachment(att.id) },
                                            modifier = Modifier.size(20.dp),
                                        ) {
                                            Icon(
                                                imageVector = Icons.Rounded.Close,
                                                contentDescription = "Remove attachment",
                                                tint = PocketColors.TextDim,
                                                modifier = Modifier.size(14.dp),
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if (speechRecognizer.isListening) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(8.dp))
                                .background(PocketColors.Accent.copy(alpha = 0.08f))
                                .padding(horizontal = 10.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = if (speechRecognizer.isOnDeviceActive) {
                                    "Listening (On-Device)…"
                                } else {
                                    "Listening (Cloud Speech)…"
                                },
                                style = MaterialTheme.typography.labelSmall,
                                color = PocketColors.Accent,
                                fontWeight = FontWeight.Medium,
                            )
                            TextButton(
                                onClick = { speechRecognizer.stop() },
                                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                            ) {
                                Text("Done", style = MaterialTheme.typography.labelSmall)
                            }
                        }
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.Bottom,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Box {
                            IconButton(
                                onClick = { showAttachMenu = true },
                                modifier = Modifier
                                    .size(40.dp)
                                    .testTag("fastpath.chat.attachButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Add,
                                    contentDescription = "Attach or scan",
                                    tint = PocketColors.Text,
                                )
                            }
                            DropdownMenu(
                                expanded = showAttachMenu,
                                onDismissRequest = { showAttachMenu = false },
                            ) {
                                DropdownMenuItem(
                                    leadingIcon = { Icon(Icons.Rounded.PhotoLibrary, contentDescription = null) },
                                    text = { Text("Photo Library") },
                                    onClick = {
                                        showAttachMenu = false
                                        photoPickerLauncher.launch(
                                            PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly),
                                        )
                                    },
                                )
                                DropdownMenuItem(
                                    leadingIcon = { Icon(Icons.Rounded.CameraAlt, contentDescription = null) },
                                    text = { Text("Camera Photo") },
                                    onClick = {
                                        showAttachMenu = false
                                        val granted = ContextCompat.checkSelfPermission(
                                            context,
                                            Manifest.permission.CAMERA,
                                        ) == PackageManager.PERMISSION_GRANTED
                                        if (granted) {
                                            launchCameraNow()
                                        } else {
                                            pendingCameraAfterPermission = true
                                            cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                                        }
                                    },
                                )
                                DropdownMenuItem(
                                    leadingIcon = { Icon(Icons.Rounded.DocumentScanner, contentDescription = null) },
                                    text = { Text("Scan Document (ML Kit)") },
                                    onClick = {
                                        showAttachMenu = false
                                        documentScannerLauncher.launch(
                                            DocumentScanRequest(
                                                requestId = "fastpath-${UUID.randomUUID()}",
                                                outputFormat = DocumentScanOutputFormat.PDF,
                                                maxPages = 10,
                                            ),
                                        )
                                    },
                                )
                                DropdownMenuItem(
                                    leadingIcon = { Icon(Icons.Rounded.TextFields, contentDescription = null) },
                                    text = { Text("Live Text OCR") },
                                    onClick = {
                                        showAttachMenu = false
                                        onRequestLiveTextOcr()
                                    },
                                )
                                DropdownMenuItem(
                                    leadingIcon = { Icon(Icons.Rounded.GraphicEq, contentDescription = null) },
                                    text = { Text("Voice Mode") },
                                    onClick = {
                                        showAttachMenu = false
                                        onOpenVoiceMode()
                                    },
                                )
                            }
                        }

                        OutlinedTextField(
                            value = uiState.draftText,
                            onValueChange = { chatStore.updateDraftText(it) },
                            placeholder = {
                                Text(
                                    text = if (uiState.isStreaming) {
                                        "Queue follow-up prompt…"
                                    } else {
                                        "Message ${target.displayTitle}…"
                                    },
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            },
                            maxLines = 5,
                            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                            shape = RoundedCornerShape(14.dp),
                            colors = OutlinedTextFieldDefaults.colors(
                                focusedBorderColor = PocketColors.Accent,
                                unfocusedBorderColor = PocketColors.BorderStrong,
                                focusedContainerColor = PocketColors.Elevated.copy(alpha = 0.45f),
                                unfocusedContainerColor = PocketColors.Elevated.copy(alpha = 0.45f),
                            ),
                            modifier = Modifier
                                .weight(1f)
                                .testTag("fastpath.chat.composerInput"),
                        )

                        IconButton(
                            onClick = {
                                if (speechRecognizer.isListening) {
                                    speechRecognizer.stop()
                                } else {
                                    val granted = ContextCompat.checkSelfPermission(
                                        context,
                                        Manifest.permission.RECORD_AUDIO,
                                    ) == PackageManager.PERMISSION_GRANTED
                                    if (granted) {
                                        startDictationNow(allowCloudFallback = false)
                                    } else {
                                        pendingDictationAfterPermission = true
                                        micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                                    }
                                }
                            },
                            modifier = Modifier
                                .size(40.dp)
                                .testTag("fastpath.chat.dictateButton"),
                        ) {
                            Icon(
                                imageVector = if (speechRecognizer.isListening) Icons.Rounded.Stop else Icons.Rounded.Mic,
                                contentDescription = if (speechRecognizer.isListening) "Stop dictation" else "Dictate",
                                tint = if (speechRecognizer.isListening) PocketColors.Danger else PocketColors.TextDim,
                            )
                        }

                        if (uiState.isStreaming && !uiState.canSendCurrentDraft) {
                            IconButton(
                                onClick = {
                                    scope.launch { chatStore.interrupt(profile) }
                                    onHaptic(NativeHapticStyle.WARNING)
                                },
                                modifier = Modifier
                                    .size(40.dp)
                                    .clip(CircleShape)
                                    .background(PocketColors.Danger)
                                    .testTag("fastpath.chat.stopButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Stop,
                                    contentDescription = "Interrupt turn",
                                    tint = Color.White,
                                    modifier = Modifier.size(20.dp),
                                )
                            }
                        } else {
                            IconButton(
                                enabled = uiState.canSendCurrentDraft,
                                onClick = {
                                    speechRecognizer.stop()
                                    scope.launch { chatStore.sendDraft(profile) }
                                    onHaptic(NativeHapticStyle.LIGHT)
                                },
                                modifier = Modifier
                                    .size(40.dp)
                                    .clip(CircleShape)
                                    .background(
                                        if (uiState.canSendCurrentDraft) {
                                            PocketColors.Accent
                                        } else {
                                            PocketColors.Border
                                        },
                                    )
                                    .testTag("fastpath.chat.sendButton"),
                            ) {
                                if (uiState.isSending) {
                                    CircularProgressIndicator(
                                        color = Color.White,
                                        strokeWidth = 2.dp,
                                        modifier = Modifier.size(18.dp),
                                    )
                                } else {
                                    Icon(
                                        imageVector = Icons.AutoMirrored.Rounded.Send,
                                        contentDescription = "Send message",
                                        tint = if (uiState.canSendCurrentDraft) Color.White else PocketColors.TextDim,
                                        modifier = Modifier.size(18.dp),
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    val editTarget = editingQueuedPrompt
    if (editTarget != null && !isLocked) {
        AlertDialog(
            onDismissRequest = {
                editingQueuedPrompt = null
                editingQueuedPromptText = ""
            },
            title = { Text("Edit Queued Prompt") },
            text = {
                OutlinedTextField(
                    value = editingQueuedPromptText,
                    onValueChange = { editingQueuedPromptText = it },
                    minLines = 2,
                    maxLines = 6,
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("fastpath.chat.editQueueField"),
                )
            },
            confirmButton = {
                TextButton(
                    enabled = editingQueuedPromptText.trim().isNotEmpty(),
                    onClick = {
                        val updated = editingQueuedPromptText
                        editingQueuedPrompt = null
                        editingQueuedPromptText = ""
                        chatStore.launchEditQueuedPrompt(editTarget.id, updated, profile)
                        onHaptic(NativeHapticStyle.LIGHT)
                    },
                    modifier = Modifier.testTag("fastpath.chat.editQueueSaveButton"),
                ) {
                    Text("Save", fontWeight = FontWeight.SemiBold, color = PocketColors.Accent)
                }
            },
            dismissButton = {
                TextButton(
                    onClick = {
                        editingQueuedPrompt = null
                        editingQueuedPromptText = ""
                    },
                ) {
                    Text("Cancel")
                }
            },
        )
    }

    val cloudDisclosure = speechRecognizer.cloudDisclosureMessage
    if (cloudDisclosure != null) {
        AlertDialog(
            onDismissRequest = { speechRecognizer.dismissCloudDisclosure() },
            title = { Text("On-Device Dictation Unavailable") },
            text = {
                Text(
                    cloudDisclosure,
                    style = MaterialTheme.typography.bodyMedium,
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        speechRecognizer.dismissCloudDisclosure()
                        startDictationNow(allowCloudFallback = true)
                    },
                ) {
                    Text("Use Cloud Speech")
                }
            },
            dismissButton = {
                TextButton(onClick = { speechRecognizer.dismissCloudDisclosure() }) {
                    Text("Cancel")
                }
            },
        )
    }
}

@Composable
private fun ChatMessageRow(
    item: NativeChatTimelineItem.Message,
    onCopyCode: (String) -> Unit,
    userMaxLines: Int = Int.MAX_VALUE,
    userToggleHint: String? = null,
    onToggleUserExpand: (() -> Unit)? = null,
) {
    val isUser = item.role == NativeChatEntryRole.USER
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = if (isUser) Arrangement.End else Arrangement.Start,
    ) {
        if (isUser) {
            Surface(
                shape = RoundedCornerShape(16.dp, 16.dp, 4.dp, 16.dp),
                color = PocketColors.Accent,
                modifier = Modifier
                    .widthIn(max = 520.dp)
                    .then(if (onToggleUserExpand != null) Modifier.clickable(onClick = onToggleUserExpand) else Modifier)
                    .testTag("fastpath.chat.userMessage"),
            ) {
                SelectionContainer {
                    Column(
                        modifier = Modifier.padding(horizontal = 13.dp, vertical = 9.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        if (item.text.isNotEmpty()) {
                            Text(
                                text = item.text,
                                style = MaterialTheme.typography.bodyMedium.copy(fontSize = 14.5.sp, lineHeight = 21.sp),
                                color = Color.White,
                                maxLines = userMaxLines,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        if (userToggleHint != null) {
                            Text(
                                text = userToggleHint,
                                style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
                                color = Color.White.copy(alpha = 0.84f),
                                modifier = Modifier.align(Alignment.End),
                            )
                        }
                        if (item.attachmentNames.isNotEmpty()) {
                            Text(
                                text = item.attachmentNames.joinToString(" · ") { "📎 $it" },
                                style = MaterialTheme.typography.labelSmall,
                                color = Color.White.copy(alpha = 0.86f),
                            )
                        }
                    }
                }
            }
        } else {
            val blocks = remember(item.text) {
                NativeNoteMarkdownParser.parse(
                    item.text,
                    parseFrontmatter = false,
                    parseObsidianInline = false,
                ).blocks
            }
            val baseColor = if (item.isInterim) PocketColors.TextDim else PocketColors.Text
            val baseFontSize = if (item.isInterim) 13.5.sp else 14.5.sp
            val baseLineHeight = if (item.isInterim) 20.sp else 22.sp
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .widthIn(max = 720.dp)
                    .testTag("fastpath.chat.assistantMessage"),
            ) {
                blocks.forEachIndexed { idx, block ->
                    val prev = if (idx > 0) blocks[idx - 1] else null
                    val topGap = chatMarkdownTopGapDp(block, prev)
                    if (topGap > 0) {
                        Spacer(modifier = Modifier.height(topGap.dp))
                    }
                    ChatMarkdownBlock(
                        block = block,
                        baseColor = baseColor,
                        baseFontSize = baseFontSize,
                        baseLineHeight = baseLineHeight,
                        onCopyCode = onCopyCode,
                    )
                }
                if (item.isStreaming) {
                    Row(
                        modifier = Modifier.padding(top = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        CircularProgressIndicator(
                            color = PocketColors.Accent,
                            strokeWidth = 1.8.dp,
                            modifier = Modifier.size(12.dp),
                        )
                        Text(
                            text = "Streaming…",
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.TextDim,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun SyntaxTintedCodeCard(
    language: String?,
    code: String,
    onCopy: () -> Unit,
) {
    var copied by remember(code) { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val highlighted = remember(code) { buildHighlightedCodeString(code) }

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = PocketColors.Console,
        border = BorderStroke(1.dp, Color.White.copy(alpha = 0.10f)),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.chat.codeCard"),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(Color.White.copy(alpha = 0.05f))
                    .padding(horizontal = 12.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = language?.lowercase() ?: "code",
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = PocketColors.ConsoleText.copy(alpha = 0.7f),
                )
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .clickable {
                            onCopy()
                            copied = true
                            scope.launch {
                                delay(1_500L)
                                copied = false
                            }
                        }
                        .padding(horizontal = 6.dp, vertical = 2.dp)
                        .testTag("fastpath.chat.copyCodeButton"),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(
                        imageVector = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                        contentDescription = "Copy code",
                        tint = if (copied) PocketColors.Ok else PocketColors.ConsoleText.copy(alpha = 0.8f),
                        modifier = Modifier.size(14.dp),
                    )
                    Text(
                        text = if (copied) "Copied" else "Copy",
                        style = MaterialTheme.typography.labelSmall,
                        color = if (copied) PocketColors.Ok else PocketColors.ConsoleText.copy(alpha = 0.8f),
                    )
                }
            }
            SelectionContainer {
                Text(
                    text = highlighted,
                    fontFamily = FontFamily.Monospace,
                    fontSize = 12.5.sp,
                    lineHeight = 18.sp,
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(12.dp),
                )
            }
        }
    }
}

@Composable
private fun CollapsibleThinkingPill(item: NativeChatTimelineItem.Thinking) {
    var expanded by remember(item.id) { mutableStateOf(false) }
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = PocketColors.Elevated,
        border = BorderStroke(1.dp, PocketColors.Border),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.chat.thinkingPill"),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { expanded = !expanded }
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Psychology,
                    contentDescription = null,
                    tint = PocketColors.TextDim,
                    modifier = Modifier.size(16.dp),
                )
                Text(
                    text = if (item.isStreaming) "Thinking…" else "Thinking",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.Medium,
                    color = PocketColors.TextDim,
                    modifier = Modifier.weight(1f),
                )
                Icon(
                    imageVector = if (expanded) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                    contentDescription = if (expanded) "Collapse" else "Expand",
                    tint = PocketColors.TextDim,
                    modifier = Modifier.size(18.dp),
                )
            }
            AnimatedVisibility(visible = expanded) {
                SelectionContainer {
                    Text(
                        text = item.text,
                        style = MaterialTheme.typography.bodySmall,
                        color = PocketColors.TextDim,
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = 12.dp, end = 12.dp, bottom = 10.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun CollapsibleToolCallPill(tool: NativeChatToolCallItem) {
    var expanded by remember(tool.id) { mutableStateOf(false) }
    val statusColor = when (tool.status) {
        NativeChatToolStatus.RUNNING -> PocketColors.Accent
        NativeChatToolStatus.OK -> PocketColors.Ok
        NativeChatToolStatus.ERROR -> PocketColors.Danger
        NativeChatToolStatus.DENIED -> PocketColors.Warn
    }
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = PocketColors.Elevated,
        border = BorderStroke(1.dp, PocketColors.Border),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.chat.toolPill"),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { expanded = !expanded }
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                when (tool.status) {
                    NativeChatToolStatus.RUNNING -> CircularProgressIndicator(
                        color = statusColor,
                        strokeWidth = 2.dp,
                        modifier = Modifier.size(14.dp),
                    )
                    NativeChatToolStatus.OK -> Icon(
                        Icons.Rounded.CheckCircle,
                        contentDescription = "OK",
                        tint = statusColor,
                        modifier = Modifier.size(16.dp),
                    )
                    NativeChatToolStatus.ERROR -> Icon(
                        Icons.Rounded.ErrorOutline,
                        contentDescription = "Error",
                        tint = statusColor,
                        modifier = Modifier.size(16.dp),
                    )
                    NativeChatToolStatus.DENIED -> Icon(
                        Icons.Rounded.Cancel,
                        contentDescription = "Denied",
                        tint = statusColor,
                        modifier = Modifier.size(16.dp),
                    )
                }
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = tool.summary,
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.Medium,
                        color = PocketColors.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    val toolFilePath = tool.filePath
                    if (!toolFilePath.isNullOrBlank()) {
                        Text(
                            text = toolFilePath,
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            color = PocketColors.TextDim,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                Icon(
                    imageVector = if (expanded) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                    contentDescription = if (expanded) "Collapse" else "Expand",
                    tint = PocketColors.TextDim,
                    modifier = Modifier.size(18.dp),
                )
            }
            AnimatedVisibility(visible = expanded) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 12.dp, end = 12.dp, bottom = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    val inputPrev = tool.inputPreview
                    if (!inputPrev.isNullOrBlank()) {
                        Text(
                            text = "Input",
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.TextDim,
                            fontWeight = FontWeight.SemiBold,
                        )
                        SelectionContainer {
                            Text(
                                text = inputPrev,
                                fontFamily = FontFamily.Monospace,
                                fontSize = 11.5.sp,
                                color = PocketColors.Text,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(PocketColors.Background)
                                    .padding(8.dp),
                            )
                        }
                    }
                    val outputPrev = tool.outputPreview
                    if (!outputPrev.isNullOrBlank()) {
                        Text(
                            text = if (tool.truncated) "Output (truncated)" else "Output",
                            style = MaterialTheme.typography.labelSmall,
                            color = PocketColors.TextDim,
                            fontWeight = FontWeight.SemiBold,
                        )
                        SelectionContainer {
                            Text(
                                text = outputPrev,
                                fontFamily = FontFamily.Monospace,
                                fontSize = 11.5.sp,
                                color = PocketColors.Text,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(PocketColors.Background)
                                    .padding(8.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun NoticePillRow(item: NativeChatTimelineItem.Notice) {
    val isWarn = item.level == "warn" || item.level == "error"
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = if (isWarn) PocketColors.Warn.copy(alpha = 0.10f) else PocketColors.Elevated,
        border = BorderStroke(1.dp, if (isWarn) PocketColors.Warn.copy(alpha = 0.35f) else PocketColors.Border),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Text(
            text = item.text,
            style = MaterialTheme.typography.bodySmall,
            color = if (isWarn) PocketColors.Warn else PocketColors.TextDim,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
        )
    }
}

@Composable
private fun TurnFooterRow(item: NativeChatTimelineItem.TurnFooter) {
    val label = item.stats.compactLabel ?: if (item.stats.isError) "Turn ended with error" else return
    Text(
        text = label,
        style = MaterialTheme.typography.labelSmall,
        color = if (item.stats.isError) PocketColors.Danger else PocketColors.TextDim,
        modifier = Modifier.padding(horizontal = 4.dp),
    )
}

/**
 * Inline explicit-only Approval Card (`PA-387`).
 * Strictly never auto-approves, has zero expiration timers, and disables Allow buttons
 * whenever tool input is truncated or interactive questions are present.
 */
@Composable
private fun PromptQueueTray(
    items: List<NativeQueuedPromptItem>,
    isMutating: Boolean,
    canMoveUp: (NativeQueuedPromptItem) -> Boolean,
    canMoveDown: (NativeQueuedPromptItem) -> Boolean,
    onMoveUp: (NativeQueuedPromptItem) -> Unit,
    onMoveDown: (NativeQueuedPromptItem) -> Unit,
    onEdit: (NativeQueuedPromptItem) -> Unit,
    onForceSend: (NativeQueuedPromptItem) -> Unit,
    onCancel: (NativeQueuedPromptItem) -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = PocketColors.Elevated,
        border = BorderStroke(1.dp, PocketColors.Border),
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.chat.promptQueueTray"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 10.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = "Queued Prompts (${items.size})",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.Accent,
                )
                if (isMutating) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(12.dp),
                        strokeWidth = 1.6.dp,
                        color = PocketColors.Accent,
                    )
                }
            }
            items.forEach { item ->
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = PocketColors.Background,
                    border = BorderStroke(0.75.dp, PocketColors.Border),
                    modifier = Modifier
                        .fillMaxWidth()
                        .testTag("fastpath.chat.queuedItem.${item.id}"),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = 8.dp, end = 4.dp, top = 5.dp, bottom = 5.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = "#${item.position}",
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.Bold,
                            color = PocketColors.Accent,
                        )
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(1.dp),
                        ) {
                            val displayText = item.text.ifBlank {
                                val origin = item.origin
                                if (origin is NativeQueuedPromptOrigin.SessionServer && origin.waitingForResume) {
                                    "Waiting for session resume"
                                } else {
                                    "Queued prompt"
                                }
                            }
                            Text(
                                text = displayText,
                                style = MaterialTheme.typography.bodySmall,
                                color = if (item.text.isBlank()) PocketColors.TextDim else PocketColors.Text,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                            val badgeLabel = when (item.origin) {
                                NativeQueuedPromptOrigin.PlannerServer -> "Queued on server"
                                is NativeQueuedPromptOrigin.SessionServer -> "Queued in session"
                                NativeQueuedPromptOrigin.SessionLocalFollowUp -> "Queued follow-up"
                            }
                            Text(
                                text = badgeLabel,
                                style = MaterialTheme.typography.labelSmall,
                                fontSize = 10.sp,
                                color = PocketColors.TextDim,
                            )
                        }
                        if (canMoveUp(item)) {
                            IconButton(
                                onClick = { onMoveUp(item) },
                                enabled = !isMutating,
                                modifier = Modifier
                                    .size(28.dp)
                                    .testTag("fastpath.chat.queueUp.${item.id}"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.ArrowUpward,
                                    contentDescription = "Move queued prompt up",
                                    tint = PocketColors.TextDim,
                                    modifier = Modifier.size(15.dp),
                                )
                            }
                        }
                        if (canMoveDown(item)) {
                            IconButton(
                                onClick = { onMoveDown(item) },
                                enabled = !isMutating,
                                modifier = Modifier
                                    .size(28.dp)
                                    .testTag("fastpath.chat.queueDown.${item.id}"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.ArrowDownward,
                                    contentDescription = "Move queued prompt down",
                                    tint = PocketColors.TextDim,
                                    modifier = Modifier.size(15.dp),
                                )
                            }
                        }
                        if (item.canEdit) {
                            IconButton(
                                onClick = { onEdit(item) },
                                enabled = !isMutating,
                                modifier = Modifier
                                    .size(28.dp)
                                    .testTag("fastpath.chat.queueEdit.${item.id}"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Edit,
                                    contentDescription = "Edit queued prompt",
                                    tint = PocketColors.TextDim,
                                    modifier = Modifier.size(15.dp),
                                )
                            }
                        }
                        if (item.canForceSend) {
                            IconButton(
                                onClick = { onForceSend(item) },
                                enabled = !isMutating,
                                modifier = Modifier
                                    .size(28.dp)
                                    .testTag("fastpath.chat.queueForce.${item.id}"),
                            ) {
                                Icon(
                                    imageVector = Icons.AutoMirrored.Rounded.Send,
                                    contentDescription = "Send queued prompt now",
                                    tint = PocketColors.Accent,
                                    modifier = Modifier.size(15.dp),
                                )
                            }
                        }
                        IconButton(
                            onClick = { onCancel(item) },
                            enabled = !isMutating,
                            modifier = Modifier
                                .size(28.dp)
                                .testTag("fastpath.chat.queueCancel.${item.id}"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Close,
                                contentDescription = "Cancel queued prompt",
                                tint = PocketColors.Danger,
                                modifier = Modifier.size(15.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun InlineApprovalCard(
    approval: NativeChatApprovalRequest,
    colorBadge: HostColorBadgeInfo? = null,
    isPlannerChat: Boolean,
    isBusy: Boolean,
    onDecide: (NativeChatApprovalChoice) -> Unit,
    onOpenFullView: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = PocketColors.Background,
        border = BorderStroke(1.5.dp, PocketColors.Warn),
        shadowElevation = 2.dp,
        modifier = Modifier
            .fillMaxWidth()
            .testTag("fastpath.chat.approvalCard.${approval.id}"),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(12.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Build,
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
                            text = approval.displayName ?: approval.toolName,
                            style = MaterialTheme.typography.labelLarge,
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
                    Text(
                        text = approval.title,
                        style = MaterialTheme.typography.bodySmall,
                        color = PocketColors.TextDim,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            val approvalFilePath = approval.filePath
            if (!approvalFilePath.isNullOrBlank()) {
                Text(
                    text = approvalFilePath,
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = PocketColors.TextDim,
                )
            }
            val approvalReason = approval.reason
            if (!approvalReason.isNullOrBlank()) {
                Text(
                    text = approvalReason,
                    style = MaterialTheme.typography.bodySmall,
                    color = PocketColors.Text,
                )
            }
            val approvalSummary = approval.inputSummary
            if (!approvalSummary.isNullOrBlank()) {
                SelectionContainer {
                    Text(
                        text = approvalSummary,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 12.sp,
                        lineHeight = 16.sp,
                        color = PocketColors.ConsoleText,
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = 140.dp)
                            .clip(RoundedCornerShape(8.dp))
                            .background(PocketColors.Console)
                            .verticalScroll(rememberScrollState())
                            .padding(8.dp),
                    )
                }
            }

            if (approval.hasQuestions) {
                Text(
                    text = "This prompt contains interactive questions. Open Full View to answer.",
                    style = MaterialTheme.typography.labelSmall,
                    color = PocketColors.Warn,
                )
            } else if (approval.isInputTruncated) {
                Text(
                    text = "Command input was truncated (${approval.inputTotalChars ?: 0} chars). Open Full View to inspect before allowing.",
                    style = MaterialTheme.typography.labelSmall,
                    color = PocketColors.Warn,
                )
            }

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (!approval.hasQuestions) {
                    OutlinedButton(
                        enabled = !isBusy,
                        onClick = { onDecide(NativeChatApprovalChoice.DENY) },
                        shape = RoundedCornerShape(10.dp),
                        border = BorderStroke(1.dp, PocketColors.Danger),
                        modifier = Modifier.testTag("fastpath.chat.approval.deny.${approval.id}"),
                    ) {
                        Text("Deny", color = PocketColors.Danger, fontWeight = FontWeight.SemiBold)
                    }
                }

                if (approval.allowsInlineApproval) {
                    Button(
                        enabled = !isBusy,
                        onClick = { onDecide(NativeChatApprovalChoice.ALLOW_ONCE) },
                        shape = RoundedCornerShape(10.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Ok),
                        modifier = Modifier.testTag("fastpath.chat.approval.allow.${approval.id}"),
                    ) {
                        Text("Allow", color = Color.White, fontWeight = FontWeight.SemiBold)
                    }

                    if (!isPlannerChat && approval.canAllowForSession) {
                        OutlinedButton(
                            enabled = !isBusy,
                            onClick = { onDecide(NativeChatApprovalChoice.ALLOW_SESSION) },
                            shape = RoundedCornerShape(10.dp),
                            border = BorderStroke(1.dp, PocketColors.Ok),
                        ) {
                            Text("Allow Session", color = PocketColors.Ok)
                        }
                    }

                    if (isPlannerChat && "workspace" in approval.rememberScopes) {
                        OutlinedButton(
                            enabled = !isBusy,
                            onClick = { onDecide(NativeChatApprovalChoice.ALLOW_WORKSPACE) },
                            shape = RoundedCornerShape(10.dp),
                            border = BorderStroke(1.dp, PocketColors.Ok),
                        ) {
                            Text("Allow Workspace", color = PocketColors.Ok)
                        }
                    }
                } else {
                    Button(
                        onClick = onOpenFullView,
                        shape = RoundedCornerShape(10.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = PocketColors.Accent),
                        modifier = Modifier.testTag("fastpath.chat.approval.fullView.${approval.id}"),
                    ) {
                        Text("Open Full View", color = Color.White, fontWeight = FontWeight.SemiBold)
                    }
                }
            }
        }
    }
}

private fun buildHighlightedCodeString(code: String): AnnotatedString = buildAnnotatedString {
    val lines = code.split('\n')
    lines.forEachIndexed { lineIdx, line ->
        if (lineIdx > 0) append('\n')
        val tokens = NativeCodeHighlighter.tokenizeLine(line)
        for (tok in tokens) {
            val color = when (tok.kind) {
                NativeCodeTokenKind.PLAIN -> PocketColors.ConsoleText
                NativeCodeTokenKind.KEYWORD -> Color(0xFFFF7B72)
                NativeCodeTokenKind.STRING -> Color(0xFFA5D6FF)
                NativeCodeTokenKind.COMMENT -> Color(0xFF8B949E)
                NativeCodeTokenKind.NUMBER -> Color(0xFF79C0FF)
                NativeCodeTokenKind.TYPE_NAME -> Color(0xFFD2A8FF)
            }
            withStyle(SpanStyle(color = color)) {
                append(tok.text)
            }
        }
    }
}

private fun isChatListBlock(block: NativeNoteMarkdownBlock): Boolean =
    block is NativeNoteMarkdownBlock.BulletItem ||
        block is NativeNoteMarkdownBlock.NumberedItem ||
        block is NativeNoteMarkdownBlock.ChecklistItem

private fun chatMarkdownTopGapDp(block: NativeNoteMarkdownBlock, prev: NativeNoteMarkdownBlock?): Int {
    if (prev == null) return 0
    return when (block) {
        is NativeNoteMarkdownBlock.Heading -> if (block.level <= 2) 14 else 11
        is NativeNoteMarkdownBlock.CodeBlock,
        is NativeNoteMarkdownBlock.Table,
        is NativeNoteMarkdownBlock.Callout,
        is NativeNoteMarkdownBlock.Blockquote,
        is NativeNoteMarkdownBlock.Divider,
        -> 8

        is NativeNoteMarkdownBlock.BulletItem,
        is NativeNoteMarkdownBlock.NumberedItem,
        is NativeNoteMarkdownBlock.ChecklistItem,
        -> if (isChatListBlock(prev)) 4 else 6

        is NativeNoteMarkdownBlock.Paragraph -> if (prev is NativeNoteMarkdownBlock.Heading) 4 else 8
    }
}

private fun plainMarkdownText(segments: List<NativeMarkdownInlineSegment>): String =
    segments.filterIsInstance<NativeMarkdownInlineSegment.Text>().joinToString("") { it.value }

@Composable
private fun ChatMarkdownBlock(
    block: NativeNoteMarkdownBlock,
    baseColor: Color,
    baseFontSize: androidx.compose.ui.unit.TextUnit,
    baseLineHeight: androidx.compose.ui.unit.TextUnit,
    onCopyCode: (String) -> Unit,
) {
    when (block) {
        is NativeNoteMarkdownBlock.Heading -> {
            val size = when (block.level) {
                1 -> 19.sp
                2 -> 17.sp
                3 -> 15.5.sp
                else -> 14.5.sp
            }
            val weight = if (block.level <= 2) FontWeight.Bold else FontWeight.SemiBold
            SelectionContainer {
                Text(
                    text = remember(block.text) { buildInlineMarkdown(block.text) },
                    style = MaterialTheme.typography.titleMedium.copy(fontSize = size, fontWeight = weight, lineHeight = (size.value + 6).sp),
                    color = PocketColors.Text,
                )
            }
        }

        is NativeNoteMarkdownBlock.Paragraph -> {
            val raw = remember(block.segments) { plainMarkdownText(block.segments) }
            SelectionContainer {
                Text(
                    text = remember(raw) { buildInlineMarkdown(raw) },
                    style = MaterialTheme.typography.bodyMedium.copy(fontSize = baseFontSize, lineHeight = baseLineHeight),
                    color = baseColor,
                )
            }
        }

        is NativeNoteMarkdownBlock.BulletItem -> {
            val raw = remember(block.segments) { plainMarkdownText(block.segments) }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = (4 + block.indentLevel * 16).dp),
                verticalAlignment = Alignment.Top,
            ) {
                Text(
                    text = if (block.indentLevel == 0) "•" else "◦",
                    style = MaterialTheme.typography.bodyMedium.copy(fontSize = baseFontSize, fontWeight = FontWeight.SemiBold, lineHeight = baseLineHeight),
                    color = PocketColors.TextDim,
                    modifier = Modifier.width(14.dp),
                )
                SelectionContainer(modifier = Modifier.weight(1f)) {
                    Text(
                        text = remember(raw) { buildInlineMarkdown(raw) },
                        style = MaterialTheme.typography.bodyMedium.copy(fontSize = baseFontSize, lineHeight = baseLineHeight),
                        color = baseColor,
                    )
                }
            }
        }

        is NativeNoteMarkdownBlock.NumberedItem -> {
            val raw = remember(block.segments) { plainMarkdownText(block.segments) }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = (2 + block.indentLevel * 16).dp),
                verticalAlignment = Alignment.Top,
            ) {
                Text(
                    text = "${block.number}.",
                    style = MaterialTheme.typography.bodyMedium.copy(fontSize = baseFontSize, fontWeight = FontWeight.Medium, lineHeight = baseLineHeight),
                    color = PocketColors.TextDim,
                    textAlign = TextAlign.End,
                    modifier = Modifier
                        .widthIn(min = 20.dp)
                        .padding(end = 6.dp),
                )
                SelectionContainer(modifier = Modifier.weight(1f)) {
                    Text(
                        text = remember(raw) { buildInlineMarkdown(raw) },
                        style = MaterialTheme.typography.bodyMedium.copy(fontSize = baseFontSize, lineHeight = baseLineHeight),
                        color = baseColor,
                    )
                }
            }
        }

        is NativeNoteMarkdownBlock.ChecklistItem -> {
            val raw = remember(block.segments) { plainMarkdownText(block.segments) }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = (2 + block.indentLevel * 16).dp),
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                Icon(
                    imageVector = if (block.checked) Icons.Rounded.CheckBox else Icons.Rounded.CheckBoxOutlineBlank,
                    contentDescription = null,
                    tint = if (block.checked) PocketColors.Ok else PocketColors.TextDim,
                    modifier = Modifier
                        .padding(top = 2.dp)
                        .size(16.dp),
                )
                SelectionContainer(modifier = Modifier.weight(1f)) {
                    Text(
                        text = remember(raw) { buildInlineMarkdown(raw) },
                        style = MaterialTheme.typography.bodyMedium.copy(
                            fontSize = baseFontSize,
                            lineHeight = baseLineHeight,
                            textDecoration = if (block.checked) TextDecoration.LineThrough else TextDecoration.None,
                        ),
                        color = if (block.checked) PocketColors.TextDim else baseColor,
                    )
                }
            }
        }

        is NativeNoteMarkdownBlock.Blockquote -> {
            val raw = remember(block.segments) { plainMarkdownText(block.segments) }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(IntrinsicSize.Min)
                    .padding(vertical = 2.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    modifier = Modifier
                        .width(3.dp)
                        .fillMaxHeight()
                        .background(PocketColors.BorderStrong, RoundedCornerShape(2.dp)),
                )
                SelectionContainer(modifier = Modifier.weight(1f)) {
                    Text(
                        text = remember(raw) { buildInlineMarkdown(raw) },
                        style = MaterialTheme.typography.bodyMedium.copy(
                            fontSize = baseFontSize,
                            lineHeight = baseLineHeight,
                            fontStyle = FontStyle.Italic,
                        ),
                        color = PocketColors.TextDim,
                    )
                }
            }
        }

        is NativeNoteMarkdownBlock.Callout -> {
            val label = block.title.trim().ifEmpty { block.kind.replaceFirstChar { it.uppercaseChar() } }
            val body = remember(block.bodyLines) { block.bodyLines.joinToString("\n").trim() }
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = PocketColors.Elevated,
                border = BorderStroke(1.dp, PocketColors.Border),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = label,
                        style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold),
                        color = PocketColors.Accent,
                    )
                    if (body.isNotEmpty()) {
                        SelectionContainer {
                            Text(
                                text = remember(body) { buildInlineMarkdown(body) },
                                style = MaterialTheme.typography.bodySmall.copy(fontSize = 13.5.sp, lineHeight = 20.sp),
                                color = baseColor,
                            )
                        }
                    }
                }
            }
        }

        is NativeNoteMarkdownBlock.Table -> {
            val colCount = maxOf(block.headers.size, block.alignments.size)
            val widths = remember(block) {
                (0 until colCount).map { col ->
                    var maxLen = if (col < block.headers.size) plainMarkdownText(block.headers[col]).length else 0
                    for (row in block.rows) {
                        if (col < row.size) maxLen = maxOf(maxLen, plainMarkdownText(row[col]).length)
                    }
                    (maxLen * 7.6f + 24f).coerceIn(88f, 220f).dp
                }
            }
            fun textAlign(col: Int): TextAlign = when (block.alignments.getOrNull(col)) {
                NativeMarkdownTableAlignment.CENTER -> TextAlign.Center
                NativeMarkdownTableAlignment.TRAILING -> TextAlign.End
                else -> TextAlign.Start
            }
            Box(modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = PocketColors.Background,
                    border = BorderStroke(1.dp, PocketColors.Border),
                ) {
                    Column {
                        Row(modifier = Modifier.background(PocketColors.Elevated)) {
                            for (col in 0 until colCount) {
                                val cell = if (col < block.headers.size) plainMarkdownText(block.headers[col]) else ""
                                Text(
                                    text = remember(cell) { buildInlineMarkdown(cell) },
                                    style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.SemiBold, lineHeight = 18.sp),
                                    color = PocketColors.Text,
                                    textAlign = textAlign(col),
                                    modifier = Modifier.width(widths[col]).padding(horizontal = 9.dp, vertical = 7.dp),
                                )
                            }
                        }
                        HorizontalDivider(color = PocketColors.Border)
                        block.rows.forEachIndexed { rIdx, row ->
                            val rowBg = if (rIdx % 2 == 0) PocketColors.Background else PocketColors.Elevated.copy(alpha = 0.45f)
                            Row(modifier = Modifier.background(rowBg)) {
                                for (col in 0 until colCount) {
                                    val cell = if (col < row.size) plainMarkdownText(row[col]) else ""
                                    Text(
                                        text = remember(cell) { buildInlineMarkdown(cell) },
                                        style = MaterialTheme.typography.bodySmall.copy(fontSize = 13.sp, lineHeight = 18.sp),
                                        color = PocketColors.Text,
                                        textAlign = textAlign(col),
                                        modifier = Modifier.width(widths[col]).padding(horizontal = 9.dp, vertical = 7.dp),
                                    )
                                }
                            }
                            if (rIdx + 1 < block.rows.size) HorizontalDivider(color = PocketColors.Border)
                        }
                    }
                }
            }
        }

        is NativeNoteMarkdownBlock.Divider -> {
            HorizontalDivider(color = PocketColors.Border, modifier = Modifier.padding(vertical = 4.dp))
        }

        is NativeNoteMarkdownBlock.CodeBlock -> {
            SyntaxTintedCodeCard(
                language = block.language,
                code = block.code,
                onCopy = { onCopyCode(block.code) },
            )
        }
    }
}

private fun buildInlineMarkdown(raw: String): AnnotatedString = buildAnnotatedString {
    appendInlineMarkdown(raw)
}

private fun AnnotatedString.Builder.appendInlineMarkdown(text: String) {
    var i = 0
    while (i < text.length) {
        if (text[i] == '`') {
            val end = text.indexOf('`', i + 1)
            if (end > i + 1) {
                withStyle(
                    SpanStyle(
                        fontFamily = FontFamily.Monospace,
                        fontSize = 12.5.sp,
                        background = PocketColors.Elevated,
                        color = PocketColors.Ink,
                    ),
                ) {
                    append("\u00A0${text.substring(i + 1, end)}\u00A0")
                }
                i = end + 1
                continue
            }
        }
        if (text[i] == '[') {
            val closeBracket = text.indexOf(']', i + 1)
            if (closeBracket > i + 1 && closeBracket + 1 < text.length && text[closeBracket + 1] == '(') {
                val closeParen = text.indexOf(')', closeBracket + 2)
                if (closeParen > closeBracket + 2) {
                    val label = text.substring(i + 1, closeBracket)
                    val url = text.substring(closeBracket + 2, closeParen).trim()
                    val linkStyle = SpanStyle(color = PocketColors.Accent, textDecoration = TextDecoration.Underline)
                    if (url.startsWith("https://", ignoreCase = true) || url.startsWith("http://", ignoreCase = true)) {
                        val start = length
                        appendInlineMarkdown(label)
                        addLink(LinkAnnotation.Url(url = url, styles = TextLinkStyles(style = linkStyle)), start, length)
                    } else {
                        // Non-HTTP(S) links (e.g. file://) render as accented text without firing unsafe Android intents.
                        withStyle(SpanStyle(color = PocketColors.Accent)) {
                            appendInlineMarkdown(label)
                        }
                    }
                    i = closeParen + 1
                    continue
                }
            }
        }
        if (text.startsWith("**", i)) {
            val end = text.indexOf("**", i + 2)
            if (end > i + 2) {
                withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) {
                    appendInlineMarkdown(text.substring(i + 2, end))
                }
                i = end + 2
                continue
            }
        }
        if (text.startsWith("~~", i)) {
            val end = text.indexOf("~~", i + 2)
            if (end > i + 2) {
                withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) {
                    appendInlineMarkdown(text.substring(i + 2, end))
                }
                i = end + 2
                continue
            }
        }
        if (text[i] == '*' && i + 1 < text.length && text[i + 1] != '*') {
            val end = text.indexOf('*', i + 1)
            if (end > i + 1) {
                withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                    appendInlineMarkdown(text.substring(i + 1, end))
                }
                i = end + 1
                continue
            }
        }
        append(text[i])
        i += 1
    }
}

private fun mergeDictationText(base: String, dictated: String): String {
    val clean = dictated.trim()
    if (clean.isEmpty()) return base
    return if (base.trim().isEmpty()) clean else "${base.trimEnd()} $clean"
}

private fun copyToClipboard(context: Context, label: String, text: String) {
    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
    cm.setPrimaryClip(ClipData.newPlainText(label, text))
}

private fun readUriIntoAttachment(context: Context, uri: Uri): NativeChatComposerAttachment? {
    val resolver = context.contentResolver
    val mimeType = resolver.getType(uri) ?: "image/jpeg"
    var fileName = "photo-${System.currentTimeMillis()}.jpg"
    try {
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) {
                val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (idx >= 0) {
                    cursor.getString(idx)?.takeIf { it.isNotBlank() }?.let { fileName = it }
                }
            }
        }
    } catch (_: Exception) {
    }
    val bytes = try {
        resolver.openInputStream(uri)?.use { input ->
            val out = ByteArrayOutputStream()
            val buf = ByteArray(8192)
            var total = 0
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                total += n
                if (total > SharePayloadExtractor.MAX_ATTACHMENT_BYTES) return null
                out.write(buf, 0, n)
            }
            out.toByteArray()
        }
    } catch (_: Exception) {
        null
    } ?: return null
    if (bytes.isEmpty()) return null
    return NativeChatComposerAttachment(
        fileName = fileName,
        mimeType = mimeType,
        bytes = bytes,
    )
}
