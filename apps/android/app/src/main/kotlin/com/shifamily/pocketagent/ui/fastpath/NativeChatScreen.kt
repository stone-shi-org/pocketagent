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
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.automirrored.rounded.ViewSidebar
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.Difference
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.MoreVert
import androidx.compose.material.icons.rounded.QrCode2
import androidx.compose.material.icons.rounded.Shield
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.fragment.app.FragmentActivity
import com.shifamily.pocketagent.BuildConfig
import com.shifamily.pocketagent.audio.AudioFocusManager
import com.shifamily.pocketagent.audio.OnDeviceSpeechRecognizer
import com.shifamily.pocketagent.core.DiffViewerOpenRequest
import com.shifamily.pocketagent.core.DiffViewerSessionTransport
import com.shifamily.pocketagent.core.DiffViewerTab
import com.shifamily.pocketagent.core.DocumentScanOutputFormat
import com.shifamily.pocketagent.core.DocumentScanRequest
import com.shifamily.pocketagent.core.DropPayloadItemKind
import com.shifamily.pocketagent.core.ExpectedExternalActivityKind
import com.shifamily.pocketagent.core.FastPathTargetSelection
import com.shifamily.pocketagent.core.FileBrowserOpenRequest
import com.shifamily.pocketagent.core.HostColorBadgeInfo
import com.shifamily.pocketagent.core.HostColorTagResolver
import com.shifamily.pocketagent.core.NativeBrowserOpenRequest
import com.shifamily.pocketagent.core.NativeChatComposerAttachment
import com.shifamily.pocketagent.core.NativeChatStore
import com.shifamily.pocketagent.core.NativeChatTranscriptExporter
import com.shifamily.pocketagent.core.NativeChatUiState
import com.shifamily.pocketagent.core.NativeDisclosureBuilder
import com.shifamily.pocketagent.core.NativeDisclosureItem
import com.shifamily.pocketagent.core.NativeDisclosurePillSummary
import com.shifamily.pocketagent.core.NativeDisclosureVariant
import com.shifamily.pocketagent.core.NativeFollowUpSuggestionResult
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeQueuedPromptItem
import com.shifamily.pocketagent.core.NativeSlashCommandEngine
import com.shifamily.pocketagent.core.NativeSlashCommandInterceptResult
import com.shifamily.pocketagent.core.NativeTurnChangedFileEntry
import com.shifamily.pocketagent.core.NativeUsageProviderSnapshot
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.OriginGuard
import androidx.compose.runtime.snapshotFlow
import com.shifamily.pocketagent.core.QuickLookRequest
import com.shifamily.pocketagent.core.TabletChatScrollMemory
import com.shifamily.pocketagent.core.TabletWideLayoutPolicy
import com.shifamily.pocketagent.core.QuickLookTempStaging
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.SharePayloadExtractor
import com.shifamily.pocketagent.core.StagedQuickLookFile
import com.shifamily.pocketagent.core.ValidatedDropBatch
import com.shifamily.pocketagent.drop.DropZoneOverlay
import com.shifamily.pocketagent.drop.NativeDropOverlayState
import com.shifamily.pocketagent.drop.pocketAgentDropTarget
import com.shifamily.pocketagent.scanner.rememberDocumentScannerLauncher
import com.shifamily.pocketagent.security.rememberAppLockAwareLauncherForActivityResult
import com.shifamily.pocketagent.ui.chrome.HostColorBadgePill
import com.shifamily.pocketagent.ui.code.FileBrowserToolbarButton
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.LocalPocketColors
import com.shifamily.pocketagent.viewer.NativeArtifactViewerScreen
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.UUID

/**
 * 120 Hz native Jetpack Compose streaming Chat surface for both Pocket Agent chats and
 * structured coding sessions / past conversations (`PA-387`, `PA-450`).
 *
 * Decomposed into focused modules to keep release DEX bytecode clean:
 * - [ChatTranscriptList]: centered readable transcript, 1–3 slot sticky pinned prompts,
 *   calm neutral user bubbles, grouped tool/thinking disclosures, changed files + Undo,
 *   plain-text `page_delta`, suggestions, and floating Latest jump pill.
 * - [ChatPendingApprovalsSection]: neutral approval cards (fail-closed Allow) and inline
 *   `AskUserQuestion` Compose form with zero timers.
 * - [ChatComposerBar]: priority status line, `/` slash & `@` file pickers, Approval Mode +
 *   Agent Mode, Model/Thinking/Effort picker, `Choose Files...`, and hardware/IME keyboard rules.
 * - [ChatImageLoader]: RAM-only same-origin image cache & inline image thumbnails.
 */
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
    onSessionResumed: ((FastPathTargetSelection.CodingSession) -> Unit)? = null,
    onSessionResumedWithPrompt: ((oldTargetId: String, newTarget: FastPathTargetSelection.CodingSession, prompt: String, attachmentIds: List<String>) -> Unit)? = null,
    cookieHeaderProvider: ((Origin) -> String?)? = null,
    quickLookTempStaging: QuickLookTempStaging? = null,
    usageProviders: List<NativeUsageProviderSnapshot> = emptyList(),
    isPhone: Boolean? = null,
    embeddedInWideShell: Boolean = false,
    isManagedByTabPool: Boolean = false,
    isTabBarVisible: Boolean = false,
    shouldKeepStreamOnDisappear: (() -> Boolean)? = null,
    onDraftDidBecomeNonEmpty: (() -> Unit)? = null,
    onOpenChangedFileInInspector: ((NativeTurnChangedFileEntry) -> Unit)? = null,
    onOpenArtifacts: (() -> Unit)? = null,
    scrollMemory: TabletChatScrollMemory? = null,
    copyTranscriptToken: Int = 0,
    exportTranscriptToken: Int = 0,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val density = LocalDensity.current
    val scope = rememberCoroutineScope()
    val configuration = LocalConfiguration.current
    val resolvedIsPhone = isPhone ?: (configuration.smallestScreenWidthDp < 600)
    val uiState by chatStore.state.collectAsState()
    val latestShouldKeepStreamOnDisappear by rememberUpdatedState(shouldKeepStreamOnDisappear)
    val latestOnDraftDidBecomeNonEmpty by rememberUpdatedState(onDraftDidBecomeNonEmpty)
    val initialScroll = remember(target.id, scrollMemory) { scrollMemory?.position(target.id) }
    val listState = rememberLazyListState(
        initialFirstVisibleItemIndex = initialScroll?.firstVisibleItemIndex ?: 0,
        initialFirstVisibleItemScrollOffset = initialScroll?.firstVisibleItemScrollOffset ?: 0,
    )
    LaunchedEffect(target.id, scrollMemory, isLocked) {
        if (scrollMemory == null || isLocked) return@LaunchedEffect
        snapshotFlow { listState.firstVisibleItemIndex to listState.firstVisibleItemScrollOffset }
            .collect { (idx, offset) ->
                if (!isLocked) {
                    scrollMemory.save(target.id, idx, offset)
                }
            }
    }
    // Smooth scroll-offset compensation when the 52 dp wide session tab strip appears/disappears (`PA-453`).
    var prevTabBarVisible by remember(target.id) { mutableStateOf(isTabBarVisible) }
    LaunchedEffect(isTabBarVisible, target.id) {
        if (isTabBarVisible != prevTabBarVisible) {
            val deltaPx = with(density) { TabletWideLayoutPolicy.TAB_BAR_HEIGHT_DP.dp.toPx() }
            if (listState.firstVisibleItemIndex > 0 || listState.firstVisibleItemScrollOffset > 0) {
                runCatching {
                    listState.scrollBy(if (isTabBarVisible) deltaPx else -deltaPx)
                }
            }
            prevTabBarVisible = isTabBarVisible
        }
    }
    // Pin preview tabs automatically as soon as the user types a non-empty draft.
    var prevDraftNonEmpty by remember(target.id) {
        mutableStateOf(chatStore.currentState.draftText.trim().isNotEmpty())
    }
    LaunchedEffect(uiState.draftText, target.id, isLocked) {
        val nowNonEmpty = uiState.draftText.trim().isNotEmpty()
        if (!isLocked && !prevDraftNonEmpty && nowNonEmpty) {
            latestOnDraftDidBecomeNonEmpty?.invoke()
        }
        prevDraftNonEmpty = nowNonEmpty
    }
    val dropOverlayState = remember { NativeDropOverlayState() }

    val originGuard = remember(profile.urlString) {
        OriginGuard.fromUrlString(profile.urlString)
    }
    val colorBadge = remember(profile, target.hostId) {
        HostColorTagResolver.resolveBadge(profile = profile, hostId = target.hostId)
    }
    val speechRecognizer = remember(context, audioFocusManager) {
        OnDeviceSpeechRecognizer(context = context, audioFocusManager = audioFocusManager)
    }

    var editingQueuedPrompt by remember { mutableStateOf<NativeQueuedPromptItem?>(null) }
    var editingQueuedPromptText by remember { mutableStateOf("") }
    var pendingCameraFile by remember { mutableStateOf<File?>(null) }
    var pendingCameraAfterPermission by remember { mutableStateOf(false) }
    var pendingDictationAfterPermission by remember { mutableStateOf(false) }
    var dictationBaseDraft by remember { mutableStateOf("") }
    var wasStreaming by remember(target.id) { mutableStateOf(false) }
    var pendingExportMarkdown by remember { mutableStateOf<String?>(null) }
    var pendingUndoConfirm by remember { mutableStateOf<Pair<String, List<NativeTurnChangedFileEntry>>?>(null) }
    var activeImagePreview by remember { mutableStateOf<ChatImagePreviewTarget?>(null) }
    var preStagedInlinePreview by remember { mutableStateOf<Pair<QuickLookRequest, StagedQuickLookFile>?>(null) }
    var modalRequestNonce by remember { mutableLongStateOf(0L) }
    var pendingModalRequest by remember { mutableStateOf<ComposerModalRequest?>(null) }

    fun cleanupInlinePreviewStaging() {
        val prev = preStagedInlinePreview
        preStagedInlinePreview = null
        if (prev != null && quickLookTempStaging != null) {
            scope.launch(Dispatchers.IO) { quickLookTempStaging.cleanup(prev.second.previewDir) }
        }
    }

    fun wipePendingCameraTemp() {
        val f = pendingCameraFile
        pendingCameraFile = null
        if (f != null) {
            runCatching { f.delete() }
        }
    }

    LaunchedEffect(uiState.isStreaming, isLocked, target.id) {
        if (!isLocked && wasStreaming && !uiState.isStreaming) {
            onTurnCompleted?.invoke()
        }
        wasStreaming = !isLocked && uiState.isStreaming
    }

    LaunchedEffect(speechRecognizer) {
        speechRecognizer.onTranscriptChanged = { transcript, isFinal ->
            chatStore.updateDraftText(mergeDictationText(dictationBaseDraft, transcript))
            if (isFinal) onHaptic(NativeHapticStyle.SUCCESS)
        }
    }

    LaunchedEffect(isLocked) {
        if (isLocked) {
            editingQueuedPrompt = null
            editingQueuedPromptText = ""
            pendingExportMarkdown = null
            pendingUndoConfirm = null
            activeImagePreview = null
            dropOverlayState.clear()
            cleanupInlinePreviewStaging()
            speechRecognizer.handleAppLock()
        }
    }

    // Wire in-place resume callback while this screen is mounted.
    DisposableEffect(chatStore, onSessionResumed, onSessionResumedWithPrompt) {
        val previous = chatStore.onSessionResumed
        if (onSessionResumedWithPrompt != null) {
            chatStore.onSessionResumed = { oldId, newTarget, pendingPrompt, pendingAttachmentIds ->
                val resumedSession = newTarget as? FastPathTargetSelection.CodingSession
                if (resumedSession != null) {
                    onSessionResumedWithPrompt(oldId, resumedSession, pendingPrompt, pendingAttachmentIds)
                }
            }
        } else if (onSessionResumed != null) {
            chatStore.onSessionResumed = { _, newTarget, pendingPrompt, pendingAttachmentIds ->
                val resumedSession = newTarget as? FastPathTargetSelection.CodingSession
                if (resumedSession != null) {
                    chatStore.queueInitialPromptForLaunch(
                        prompt = pendingPrompt,
                        profileId = profile.id,
                        targetId = resumedSession.id,
                        attachmentIds = pendingAttachmentIds,
                    )
                    onSessionResumed(resumedSession)
                }
            }
        }
        onDispose {
            if (onSessionResumedWithPrompt != null || onSessionResumed != null) {
                chatStore.onSessionResumed = previous
            }
        }
    }

    LaunchedEffect(chatStore, target.id, profile.id, isLocked, isManagedByTabPool) {
        if (!isLocked) {
            val reattachedWarm = isManagedByTabPool && chatStore.reattachViewIfWarm(target = target, profile = profile)
            if (!reattachedWarm) {
                chatStore.open(target = target, profile = profile)
            }
        }
    }

    DisposableEffect(chatStore, target.id) {
        onDispose {
            speechRecognizer.dispose()
            wipePendingCameraTemp()
            cleanupInlinePreviewStaging()
            if (latestShouldKeepStreamOnDisappear?.invoke() == true) {
                chatStore.detachViewKeepingStreamWarm(target.id)
            } else {
                chatStore.disconnectStreamsForDisappear(target.id)
            }
        }
    }

    // Stage inline or rendered diagram image bytes into isolated QuickLook temp dir only while the viewer modal is open.
    LaunchedEffect(activeImagePreview, isLocked) {
        val preview = activeImagePreview
        val bytesAndMeta: Triple<ByteArray, String, String>? = when {
            isLocked -> null
            preview is ChatImagePreviewTarget.InlineImage -> withContext(Dispatchers.IO) {
                preview.inlineData.decodedBytes()?.let { Triple(it, preview.filename, preview.inlineData.mediaType) }
            }
            preview is ChatImagePreviewTarget.RenderedImage ->
                Triple(preview.pngBytes, preview.filename, preview.mimeType)
            else -> null
        }
        if (bytesAndMeta == null) {
            cleanupInlinePreviewStaging()
            return@LaunchedEffect
        }
        val staging = quickLookTempStaging ?: return@LaunchedEffect
        val (bytes, filename, mimeType) = bytesAndMeta
        val staged = withContext(Dispatchers.IO) {
            runCatching {
                staging.stage(
                    bytes = bytes,
                    filename = filename,
                    mimeType = mimeType,
                )
            }.getOrNull()
        }
        if (staged != null && !isLocked && activeImagePreview === preview) {
            val req = QuickLookRequest(
                requestId = "inline-${UUID.randomUUID()}",
                url = "${profile.urlString.trimEnd('/')}/inline/$filename",
                filename = filename,
                mimeType = mimeType,
                allowMarkup = false,
            )
            preStagedInlinePreview = req to staged
        } else if (staged != null) {
            withContext(Dispatchers.IO) { staging.cleanup(staged.previewDir) }
        }
    }

    // ---- Activity Result Launchers (all App-Lock aware, zero temp-file leaks) ----
    val chooseFilesLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.SAF_OPEN_DOCUMENT,
        contract = ActivityResultContracts.OpenMultipleDocuments(),
    ) { uris ->
        if (uris.isNotEmpty() && !isLocked) {
            scope.launch(Dispatchers.IO) {
                var addedCount = 0
                var rejectedCount = 0
                for (uri in uris) {
                    val staged = readUriIntoAttachment(context, uri, fallbackMime = "application/octet-stream")
                    if (staged != null) {
                        withContext(Dispatchers.Main) { chatStore.addAttachment(staged) }
                        addedCount += 1
                    } else {
                        rejectedCount += 1
                    }
                }
                withContext(Dispatchers.Main) {
                    if (addedCount > 0) onHaptic(NativeHapticStyle.LIGHT)
                    if (rejectedCount > 0) {
                        chatStore.reportTransientError(
                            "$rejectedCount selected file(s) could not be attached or exceeded the size limit.",
                        )
                    }
                }
            }
        }
    }

    val exportMarkdownLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.SAF_SAVE_AS,
        contract = ActivityResultContracts.CreateDocument("text/markdown"),
    ) { uri ->
        val markdown = pendingExportMarkdown
        pendingExportMarkdown = null
        if (uri != null && !markdown.isNullOrEmpty() && !isLocked) {
            scope.launch(Dispatchers.IO) {
                val ok = runCatching {
                    context.contentResolver.openOutputStream(uri)?.use { out ->
                        out.write(markdown.toByteArray(Charsets.UTF_8))
                        out.flush()
                    }
                    true
                }.getOrDefault(false)
                withContext(Dispatchers.Main) {
                    if (ok) {
                        onHaptic(NativeHapticStyle.SUCCESS)
                    } else {
                        chatStore.reportTransientError("Could not save transcript file.")
                    }
                }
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
                    val bytes = runCatching { Base64.decode(b64, Base64.DEFAULT) }.getOrNull()
                    if (bytes != null && bytes.isNotEmpty()) {
                        withContext(Dispatchers.Main) {
                            chatStore.addAttachment(
                                NativeChatComposerAttachment(
                                    fileName = "scan-${System.currentTimeMillis()}.pdf",
                                    mimeType = payload.mimeType ?: "application/pdf",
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
                val staged = readUriIntoAttachment(context, uri, fallbackMime = "image/jpeg")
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
                    runCatching { file.delete() }
                }
                pendingCameraFile = null
                withContext(Dispatchers.Main) {
                    when {
                        bytes != null && bytes.isNotEmpty() && bytes.size <= SharePayloadExtractor.MAX_ATTACHMENT_BYTES -> {
                            chatStore.addAttachment(
                                NativeChatComposerAttachment(
                                    fileName = "photo-${System.currentTimeMillis()}.jpg",
                                    mimeType = "image/jpeg",
                                    bytes = bytes,
                                ),
                            )
                            onHaptic(NativeHapticStyle.SUCCESS)
                        }
                        bytes != null && bytes.size > SharePayloadExtractor.MAX_ATTACHMENT_BYTES ->
                            chatStore.reportTransientError("Captured photo exceeds the attachment upload limit.")
                        else ->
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
            val uri = FileProvider.getUriForFile(context, "${BuildConfig.APPLICATION_ID}.fileprovider", temp)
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
        if (granted && shouldLaunch && !isLocked) launchCameraNow()
    }

    fun startDictationNow(allowCloudFallback: Boolean) {
        if (isLocked) return
        dictationBaseDraft = uiState.draftText
        speechRecognizer.start(isLocked = isLocked, allowCloudFallback = allowCloudFallback)
    }

    val micPermissionLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.PERMISSION_PROMPT,
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        val shouldStart = pendingDictationAfterPermission
        pendingDictationAfterPermission = false
        if (granted && shouldStart && !isLocked) startDictationNow(allowCloudFallback = false)
    }

    fun triggerTranscriptExport(customFilenameArg: String? = null) {
        if (isLocked) return
        val md = chatStore.exportTranscriptMarkdown(titleOverride = target.displayTitle)
        if (md.isBlank()) {
            chatStore.reportTransientError("Nothing to export yet.")
            return
        }
        pendingExportMarkdown = md
        val suggested = NativeChatTranscriptExporter.suggestedFilename(target.displayTitle, customFilenameArg)
        exportMarkdownLauncher.launch(suggested)
    }

    fun handleSendOrSlash() {
        if (isLocked) return
        speechRecognizer.stop()
        val rawText = uiState.draftText
        val hasAttachments = uiState.stagedAttachments.isNotEmpty() || uiState.pendingUploadedAttachmentIds.isNotEmpty()

        val intercept = when (target) {
            is FastPathTargetSelection.PlannerChat -> NativeSlashCommandEngine.interceptPlannerChatSend(
                text = rawText,
                hasAttachments = hasAttachments,
                isBusy = uiState.isStreaming,
            )

            is FastPathTargetSelection.CodingSession,
            is FastPathTargetSelection.Conversation,
            -> NativeSlashCommandEngine.interceptCodingSessionSend(
                text = rawText,
                hasAttachments = hasAttachments,
                agentId = uiState.effectiveAgentId,
                sessionAlive = uiState.sessionIsLive && target is FastPathTargetSelection.CodingSession,
                bootResuming = uiState.isBootResuming,
                artifactsSupported = uiState.artifactsSupported,
                hasArtifacts = uiState.artifactsTotalCount > 0,
                effectiveCommands = uiState.effectiveSlashCommandsResolution.commands,
            )

            else -> NativeSlashCommandInterceptResult.PassThrough
        }

        when (intercept) {
            NativeSlashCommandInterceptResult.PassThrough -> {
                scope.launch { chatStore.sendDraft(profile) }
                onHaptic(NativeHapticStyle.LIGHT)
            }

            is NativeSlashCommandInterceptResult.NativeArtifact -> {
                chatStore.updateDraftText("")
                if (onOpenArtifacts != null && intercept.query.isBlank()) {
                    onOpenArtifacts()
                } else {
                    val req = target.diffViewerRequest?.copy(
                        initialTab = DiffViewerTab.ARTIFACTS,
                        initialPath = intercept.query.takeIf { it.isNotBlank() },
                    )
                    if (req != null) {
                        onOpenDiffViewer(req)
                    } else {
                        onOpenFullWebView(target.fullWebHashRoute)
                    }
                }
            }

            is NativeSlashCommandInterceptResult.NativeModelPicker -> {
                chatStore.updateDraftText("")
                val query = intercept.query.trim()
                val direct = if (query.isNotEmpty()) {
                    uiState.effectiveModels.firstOrNull {
                        it.value.equals(query, ignoreCase = true) ||
                            it.displayName.equals(query, ignoreCase = true)
                    }
                } else {
                    null
                }
                if (direct != null) {
                    scope.launch { chatStore.setModel(direct.value, profile) }
                } else {
                    pendingModalRequest = ComposerModalRequest.MODEL_PICKER
                    modalRequestNonce += 1L
                }
            }

            is NativeSlashCommandInterceptResult.NativeModePicker -> {
                chatStore.updateDraftText("")
                val query = intercept.query.trim()
                val direct = if (query.isNotEmpty()) {
                    uiState.availableModes.firstOrNull {
                        it.id.equals(query, ignoreCase = true) ||
                            it.name.equals(query, ignoreCase = true)
                    }
                } else {
                    null
                }
                if (direct != null) {
                    scope.launch { chatStore.setAgentMode(direct.id) }
                } else {
                    pendingModalRequest = ComposerModalRequest.MODE_PICKER
                    modalRequestNonce += 1L
                }
            }

            NativeSlashCommandInterceptResult.NativeCopyLastReply -> {
                chatStore.updateDraftText("")
                val lastReply = uiState.lastAssistantReplyText
                if (!lastReply.isNullOrBlank()) {
                    copyToClipboard(context, "Assistant Reply", lastReply)
                    onHaptic(NativeHapticStyle.SUCCESS)
                } else {
                    chatStore.reportTransientError("No assistant reply to copy yet.")
                }
            }

            is NativeSlashCommandInterceptResult.NativeExportMarkdown -> {
                chatStore.updateDraftText("")
                triggerTranscriptExport(customFilenameArg = intercept.filenameArg.takeIf { it.isNotBlank() })
            }

            is NativeSlashCommandInterceptResult.NativeNewSession -> {
                chatStore.updateDraftText("")
                chatStore.reportTransientError("Use New Session in Home or open Full View to start a new session.")
            }

            NativeSlashCommandInterceptResult.NativePlannerClear -> {
                chatStore.updateDraftText("")
                scope.launch { chatStore.executePlannerClear(profile) }
            }

            is NativeSlashCommandInterceptResult.NativePlannerCompact -> {
                chatStore.updateDraftText("")
                scope.launch { chatStore.executePlannerCompact(intercept.focus, profile) }
            }

            NativeSlashCommandInterceptResult.NativePlannerMcp -> {
                chatStore.updateDraftText("")
                scope.launch { chatStore.executePlannerMcp(profile) }
            }

            NativeSlashCommandInterceptResult.NativePlannerAttach -> {
                chatStore.updateDraftText("")
                chooseFilesLauncher.launch(arrayOf("*/*"))
            }

            is NativeSlashCommandInterceptResult.ServerLocalCommand -> {
                chatStore.updateDraftText("")
                scope.launch { chatStore.sendLocalCommand(intercept.name, intercept.args) }
            }

            is NativeSlashCommandInterceptResult.FullWebOnly -> {
                chatStore.reportTransientError(intercept.reason)
            }

            is NativeSlashCommandInterceptResult.TerminalOnly -> {
                chatStore.reportTransientError(intercept.reason)
            }

            is NativeSlashCommandInterceptResult.Blocked -> {
                chatStore.reportTransientError(intercept.reason)
            }
        }
    }

    fun handleValidatedDrop(batch: ValidatedDropBatch) {
        if (isLocked || !uiState.showsComposer) return
        var stagedAny = false
        for (item in batch.items) {
            when (item.kind) {
                DropPayloadItemKind.IMAGE, DropPayloadItemKind.PDF -> {
                    val b64 = item.dataBase64 ?: continue
                    val bytes = runCatching { Base64.decode(b64, Base64.DEFAULT) }.getOrNull() ?: continue
                    if (bytes.isNotEmpty() && bytes.size <= SharePayloadExtractor.MAX_ATTACHMENT_BYTES) {
                        val defaultName = if (item.kind == DropPayloadItemKind.PDF) "dropped.pdf" else "dropped-image.png"
                        chatStore.addAttachment(
                            NativeChatComposerAttachment(
                                fileName = item.filename?.takeIf { it.isNotBlank() } ?: defaultName,
                                mimeType = item.mimeType,
                                bytes = bytes,
                            ),
                        )
                        stagedAny = true
                    }
                }
                DropPayloadItemKind.TEXT -> {
                    item.text?.takeIf { it.isNotBlank() }?.let {
                        chatStore.appendCapturedText(it)
                        stagedAny = true
                    }
                }
                DropPayloadItemKind.URL -> {
                    item.url?.takeIf { it.isNotBlank() }?.let {
                        chatStore.appendCapturedText(it)
                        stagedAny = true
                    }
                }
            }
        }
        if (stagedAny) onHaptic(NativeHapticStyle.SUCCESS)
        batch.warningMessage?.let { chatStore.reportTransientError(it) }
    }

    val disclosures = remember(
        target,
        uiState.sessionMetadata,
        uiState.effectiveModeId,
        uiState.currentModeInfo,
        uiState.plannerMetadata,
        uiState.attachedDocWorkspace,
        uiState.skipApprovalsEnabled,
    ) {
        when (target) {
            is FastPathTargetSelection.CodingSession -> NativeDisclosureBuilder.buildCodingSessionDisclosures(
                session = uiState.sessionMetadata,
                currentModeId = uiState.effectiveModeId,
                currentModeLabel = uiState.currentModeInfo?.name,
                fallbackSkipPermissions = uiState.skipApprovalsEnabled || target.skipPermissionsEnabled,
                fallbackAgentDisplayName = target.agentDisplayName,
            )
            is FastPathTargetSelection.PlannerChat -> NativeDisclosureBuilder.buildPlannerChatDisclosures(
                chat = uiState.plannerMetadata,
                attachedDocWorkspace = uiState.attachedDocWorkspace,
                fallbackSkipToolApprovals = uiState.skipApprovalsEnabled || target.skipToolApprovalsEnabled,
            )
            else -> emptyList()
        }
    }
    val disclosureSummary = remember(disclosures) { NativeDisclosureBuilder.pillSummary(disclosures) }

    val transcriptCallbacks = remember(chatStore, target, profile, onOpenBrowser, onOpenFullWebView, onOpenDiffViewer) {
        ChatTranscriptCallbacks(
            onCopyText = { label, text ->
                copyToClipboard(context, label, text)
                onHaptic(NativeHapticStyle.LIGHT)
            },
            onOpenBrowserHelp = { openReq ->
                onHaptic(NativeHapticStyle.LIGHT)
                if (onOpenBrowser != null) onOpenBrowser(openReq) else onOpenFullWebView(openReq.fullWebHashRoute)
            },
            onOpenFullWebView = onOpenFullWebView,
            onOpenDiffForFile = { entry ->
                if (onOpenChangedFileInInspector != null) {
                    onHaptic(NativeHapticStyle.LIGHT)
                    onOpenChangedFileInInspector(entry)
                } else {
                    val baseReq = target.diffViewerRequest
                    if (baseReq != null) {
                        onHaptic(NativeHapticStyle.LIGHT)
                        onOpenDiffViewer(baseReq.copy(initialPath = entry.relPath))
                    } else {
                        onOpenFullWebView(target.fullWebHashRoute)
                    }
                }
            },
            onOpenImagePreview = { preview ->
                onHaptic(NativeHapticStyle.LIGHT)
                activeImagePreview = preview
            },
            onRequestUndoTurn = { turnId, files ->
                pendingUndoConfirm = turnId to files
            },
            onSelectSuggestion = { suggestion ->
                // Strictly fill the composer without destroying a non-empty draft or auto-sending
                // staged/uploaded attachments (matches Mac/iPad behavior).
                if (chatStore.applyFollowUpSuggestion(suggestion) != NativeFollowUpSuggestionResult.Ignored) {
                    onHaptic(NativeHapticStyle.LIGHT)
                }
            },
            onClearJumpHighlight = { chatStore.clearJumpHighlight() },
        )
    }

    val approvalCallbacks = remember(chatStore, profile, target, onOpenFullWebView) {
        ChatApprovalCallbacks(
            onDecide = { approvalId, choice ->
                scope.launch {
                    chatStore.resolveApproval(
                        approvalId = approvalId,
                        choice = choice,
                        explicitUserAction = true,
                        profile = profile,
                    )
                }
            },
            onSubmitQuestionAnswer = { approvalId, answer ->
                scope.launch {
                    chatStore.submitQuestionAnswer(
                        approvalId = approvalId,
                        answer = answer,
                        explicitUserAction = true,
                    )
                }
            },
            onDeclineQuestion = { approvalId, reason ->
                scope.launch {
                    chatStore.declineQuestion(
                        approvalId = approvalId,
                        reason = reason,
                        explicitUserAction = true,
                    )
                }
            },
            onOpenFullView = { onOpenFullWebView(target.fullWebHashRoute) },
            onCopyText = { label, text ->
                copyToClipboard(context, label, text)
                onHaptic(NativeHapticStyle.LIGHT)
            },
        )
    }

    val composerCallbacks = remember(
        chatStore,
        profile,
        target,
        speechRecognizer,
        onToggleInspector,
        onOpenFullWebView,
        onOpenVoiceMode,
        onRequestLiveTextOcr,
    ) {
        ChatComposerCallbacks(
            onUpdateDraft = { chatStore.updateDraftText(it) },
            onSendOrSubmit = { handleSendOrSlash() },
            onInterrupt = {
                scope.launch { chatStore.interrupt(profile) }
                onHaptic(NativeHapticStyle.WARNING)
            },
            onRemoveAttachment = { chatStore.removeAttachment(it) },
            onOpenChooseFiles = { chooseFilesLauncher.launch(arrayOf("*/*")) },
            onOpenPhotoPicker = {
                photoPickerLauncher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
            },
            onOpenCamera = {
                val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
                    PackageManager.PERMISSION_GRANTED
                if (granted) {
                    launchCameraNow()
                } else {
                    pendingCameraAfterPermission = true
                    cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
                }
            },
            onOpenDocScanner = {
                documentScannerLauncher.launch(
                    DocumentScanRequest(
                        requestId = "fastpath-${UUID.randomUUID()}",
                        outputFormat = DocumentScanOutputFormat.PDF,
                        maxPages = 10,
                    ),
                )
            },
            onOpenLiveTextOcr = onRequestLiveTextOcr,
            onOpenVoiceMode = onOpenVoiceMode,
            onToggleDictation = {
                if (speechRecognizer.isListening) {
                    speechRecognizer.stop()
                } else {
                    val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
                        PackageManager.PERMISSION_GRANTED
                    if (granted) {
                        startDictationNow(allowCloudFallback = false)
                    } else {
                        pendingDictationAfterPermission = true
                        micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                    }
                }
            },
            onStopDictation = { speechRecognizer.stop() },
            onSelectModel = { modelVal -> scope.launch { chatStore.setModel(modelVal, profile) } },
            onSelectEffort = { effort -> scope.launch { chatStore.setEffort(effort, profile) } },
            onToggleThinking = { scope.launch { chatStore.toggleThinking(profile) } },
            onSelectAgentMode = { modeId -> scope.launch { chatStore.setAgentMode(modeId) } },
            onScheduleContinueAfterLimit = { scope.launch { chatStore.scheduleContinueAfterLimit(profile) } },
            onStopSession = { scope.launch { chatStore.stopActiveCodingSession(profile) } },
            onOpenFullWebView = { onOpenFullWebView(target.fullWebHashRoute) },
            onOpenInspector = onToggleInspector,
            onClearError = { chatStore.clearErrorMessage() },
            onDismissDictationError = { speechRecognizer.cancel() },
            onDismissRecoveredDraft = { chatStore.dismissRecoveredDraftBanner() },
            onDiscardRecoveredDraft = {
                chatStore.discardCurrentDraft()
                onHaptic(NativeHapticStyle.LIGHT)
            },
            onEditQueuedPrompt = { item ->
                editingQueuedPrompt = item
                editingQueuedPromptText = item.text
            },
            onMoveQueuedPrompt = { item, dir ->
                chatStore.launchMoveQueuedPrompt(item.id, dir, profile)
                onHaptic(NativeHapticStyle.SELECTION)
            },
            onForceQueuedPrompt = { item ->
                chatStore.launchForceQueuedPrompt(item.id)
                onHaptic(NativeHapticStyle.LIGHT)
            },
            onCancelQueuedPrompt = { item ->
                chatStore.launchCancelQueuedPrompt(item.id, profile)
                onHaptic(NativeHapticStyle.LIGHT)
            },
            onEnsureMentionFilesLoaded = { chatStore.ensureMentionFilesLoaded(profile) },
            onReportTerminalOnlyCommand = { reason -> chatStore.reportTransientError(reason) },
        )
    }

    LaunchedEffect(copyTranscriptToken) {
        if (copyTranscriptToken > 0 && !isLocked) {
            val md = chatStore.exportTranscriptMarkdown(titleOverride = target.displayTitle)
            if (md.isNotBlank()) {
                copyToClipboard(context, "Transcript (Markdown)", md)
                onHaptic(NativeHapticStyle.SUCCESS)
            } else {
                chatStore.reportTransientError("Nothing to copy yet.")
            }
        }
    }
    LaunchedEffect(exportTranscriptToken) {
        if (exportTranscriptToken > 0 && !isLocked) {
            triggerTranscriptExport()
        }
    }

    val bannerDisclosures = remember(disclosures, embeddedInWideShell, uiState.showsComposer) {
        if (!embeddedInWideShell) {
            disclosures
        } else {
            // In wide shell, Desktop control & Provider notice stay always-visible in TabletWideToolbar,
            // and Auto-approve / Edits auto-approved stay always-visible in ChatComposerBar while shown.
            val coveredIds = buildSet {
                add("desktop-mcp")
                add("provider-disclosure")
                if (uiState.showsComposer) {
                    add("auto-approve")
                    add("approval-disclosure")
                    add("skip-tool-approvals")
                    add("workspace-auto-approve-edits")
                }
            }
            disclosures.filterNot { it.id in coveredIds }
        }
    }
    val bannerDisclosureSummary = remember(bannerDisclosures) {
        NativeDisclosureBuilder.pillSummary(bannerDisclosures)
    }

    Box(
        modifier = modifier
            .fillMaxSize()
            .background(LocalPocketColors.current.Background)
            .pocketAgentDropTarget(
                activity = activity,
                coroutineScope = scope,
                overlayState = dropOverlayState,
                isEligibleProvider = { !isLocked && uiState.showsComposer && activeImagePreview == null },
                onDropValidated = ::handleValidatedDrop,
            )
            .testTag("fastpath.chatScreen"),
    ) {
        Column(modifier = Modifier.fillMaxSize()) {
            if (!embeddedInWideShell) {
                ChatScreenHeader(
                    target = target,
                    uiState = uiState,
                    colorBadge = colorBadge,
                    disclosureSummary = disclosureSummary,
                    showBackButton = showBackButton,
                    isLocked = isLocked,
                    isInspectorOpen = isInspectorOpen,
                    onBack = onBack,
                    onOpenFileBrowser = onOpenFileBrowser,
                    onOpenDiffViewer = onOpenDiffViewer,
                    onToggleInspector = onToggleInspector,
                    onShareRouteQr = onShareRouteQr,
                    onOpenFullWebView = { onOpenFullWebView(target.fullWebHashRoute) },
                    onCopyTranscriptMarkdown = {
                        val md = chatStore.exportTranscriptMarkdown(titleOverride = target.displayTitle)
                        if (md.isNotBlank()) {
                            copyToClipboard(context, "Transcript (Markdown)", md)
                            onHaptic(NativeHapticStyle.SUCCESS)
                        } else {
                            chatStore.reportTransientError("Nothing to copy yet.")
                        }
                    },
                    onExportTranscriptMarkdown = { triggerTranscriptExport() },
                    onHaptic = onHaptic,
                )
                HorizontalDivider(color = LocalPocketColors.current.Border)
            }

            // Standing safety/policy disclosure bar (always visible when active).
            if (bannerDisclosureSummary != null && !isLocked) {
                ChatStandingDisclosureBanner(summary = bannerDisclosureSummary)
            }

            // 120 Hz Decomposed Streaming Transcript
            ChatTranscriptList(
                chatStore = chatStore,
                uiState = uiState,
                target = target,
                profile = profile,
                colorBadge = colorBadge,
                originGuard = originGuard,
                cookieHeaderProvider = cookieHeaderProvider,
                isPhone = resolvedIsPhone,
                isLocked = isLocked,
                listState = listState,
                callbacks = transcriptCallbacks,
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
            )

            // Explicit-Only Inline Approval Cards & AskUserQuestion Form (zero timers)
            ChatPendingApprovalsSection(
                approvals = uiState.pendingApprovals,
                colorBadge = colorBadge,
                isPlannerChat = target.isPlannerChat,
                inFlightIds = uiState.inFlightApprovalIds,
                isLocked = isLocked,
                callbacks = approvalCallbacks,
            )

            // Floating M3 Composer + Priority Status Line + Slash/Mention Pickers
            ChatComposerBar(
                chatStore = chatStore,
                uiState = uiState,
                target = target,
                profile = profile,
                isLocked = isLocked,
                isDictationListening = speechRecognizer.isListening,
                isDictationOnDevice = speechRecognizer.isOnDeviceActive,
                dictationErrorMessage = speechRecognizer.errorMessage,
                usageProviders = usageProviders,
                modalRequestNonce = modalRequestNonce,
                pendingModalRequest = pendingModalRequest,
                onConsumedModalRequest = { pendingModalRequest = null },
                callbacks = composerCallbacks,
            )
        }

        // Direct tablet/DeX drag-and-drop overlay
        DropZoneOverlay(
            visible = dropOverlayState.isHovering && !isLocked,
            itemCount = dropOverlayState.hoveringItemCount,
            reducedMotion = false,
            modifier = Modifier.fillMaxSize(),
        )

        // Native Artifact Viewer overlay for tapped server or inline chat images
        val preview = activeImagePreview
        if (preview != null && !isLocked && originGuard != null && quickLookTempStaging != null && cookieHeaderProvider != null) {
            val viewerReqAndStage: Pair<QuickLookRequest, StagedQuickLookFile?>? = when (preview) {
                is ChatImagePreviewTarget.ServerImage -> QuickLookRequest(
                    requestId = "chatimg-${UUID.randomUUID()}",
                    url = preview.url,
                    filename = preview.filename,
                    mimeType = preview.mimeType,
                    allowMarkup = false,
                ) to null
                is ChatImagePreviewTarget.InlineImage,
                is ChatImagePreviewTarget.RenderedImage,
                -> preStagedInlinePreview
            }
            if (viewerReqAndStage != null) {
                NativeArtifactViewerScreen(
                    request = viewerReqAndStage.first,
                    originGuard = originGuard,
                    staging = quickLookTempStaging,
                    cookieHeaderProvider = cookieHeaderProvider,
                    isLocked = isLocked,
                    preStagedFileOverride = viewerReqAndStage.second,
                    onResult = {
                        activeImagePreview = null
                        cleanupInlinePreviewStaging()
                    },
                    modifier = Modifier.fillMaxSize(),
                )
            }
        }
    }

    // ---- Modal Dialogs (Queued Prompt Edit, Undo Confirm & Conflict, Cloud Speech Disclosure) ----
    ChatScreenDialogs(
        chatStore = chatStore,
        profile = profile,
        isLocked = isLocked,
        editingQueuedPrompt = editingQueuedPrompt,
        editingQueuedPromptText = editingQueuedPromptText,
        onEditingQueuedPromptTextChange = { editingQueuedPromptText = it },
        onDismissEditQueuedPrompt = {
            editingQueuedPrompt = null
            editingQueuedPromptText = ""
        },
        pendingUndoConfirm = pendingUndoConfirm,
        onConfirmUndo = { turnId ->
            pendingUndoConfirm = null
            scope.launch { chatStore.undoPlannerTurn(turnId = turnId, confirm = false, profile = profile) }
        },
        onDismissUndoConfirm = { pendingUndoConfirm = null },
        pendingUndoConflict = uiState.pendingUndoConflict,
        onConfirmUndoOverwrite = { turnId ->
            scope.launch { chatStore.undoPlannerTurn(turnId = turnId, confirm = true, profile = profile) }
        },
        onDismissUndoConflict = { chatStore.dismissPendingUndoConflict() },
        cloudDisclosureMessage = speechRecognizer.cloudDisclosureMessage,
        onConfirmCloudSpeech = {
            speechRecognizer.dismissCloudDisclosure()
            startDictationNow(allowCloudFallback = true)
        },
        onDismissCloudSpeech = { speechRecognizer.dismissCloudDisclosure() },
        onHaptic = onHaptic,
    )
}

@Composable
private fun ChatScreenHeader(
    target: FastPathTargetSelection,
    uiState: NativeChatUiState,
    colorBadge: HostColorBadgeInfo?,
    disclosureSummary: NativeDisclosurePillSummary?,
    showBackButton: Boolean,
    isLocked: Boolean,
    isInspectorOpen: Boolean,
    onBack: () -> Unit,
    onOpenFileBrowser: ((FileBrowserOpenRequest) -> Unit)?,
    onOpenDiffViewer: (DiffViewerOpenRequest) -> Unit,
    onToggleInspector: (() -> Unit)?,
    onShareRouteQr: (() -> Unit)?,
    onOpenFullWebView: () -> Unit,
    onCopyTranscriptMarkdown: () -> Unit,
    onExportTranscriptMarkdown: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
) {
    var showOverflowMenu by remember { mutableStateOf(false) }

    Surface(color = LocalPocketColors.current.Background, tonalElevation = 0.dp) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 6.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            if (showBackButton) {
                IconButton(
                    onClick = onBack,
                    modifier = Modifier
                        .size(48.dp)
                        .testTag("fastpath.chat.backButton")
                        .semantics { contentDescription = "Back to Home" },
                ) {
                    Icon(
                        imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                        contentDescription = "Back",
                        tint = LocalPocketColors.current.Text,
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
                        color = LocalPocketColors.current.Text,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier
                            .weight(1f, fill = false)
                            .testTag("fastpath.chat.title"),
                    )
                    if (colorBadge != null) {
                        HostColorBadgePill(badge = colorBadge, isDarkSurface = false, compact = true)
                    }
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    val dotColor = when {
                        uiState.pendingApprovals.isNotEmpty() || uiState.pendingBrowserHelps.isNotEmpty() -> LocalPocketColors.current.Warn
                        uiState.isReconnecting -> LocalPocketColors.current.Warn
                        uiState.isConnectedStream -> LocalPocketColors.current.Ok
                        else -> LocalPocketColors.current.TextDim
                    }
                    Box(modifier = Modifier.size(7.dp).background(dotColor, CircleShape))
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
                        color = LocalPocketColors.current.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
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
                    FileBrowserOpenRequest.forWorkspace(cwd = cwd, hostId = target.hostId, name = target.displayTitle)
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
                        .size(48.dp)
                        .testTag("fastpath.chat.diffButton")
                        .semantics {
                            contentDescription = if (target.isPlannerChat) "View Artifacts" else "View Diff"
                        },
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Difference,
                        contentDescription = if (target.isPlannerChat) "Artifacts" else "Diff",
                        tint = LocalPocketColors.current.Text,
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
                        .size(48.dp)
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
                        tint = if (isInspectorOpen) LocalPocketColors.current.Accent else LocalPocketColors.current.Text,
                    )
                }
            }

            Box {
                IconButton(
                    onClick = { showOverflowMenu = true },
                    modifier = Modifier
                        .size(48.dp)
                        .testTag("fastpath.chat.overflowMenuButton"),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.MoreVert,
                        contentDescription = "Chat actions",
                        tint = LocalPocketColors.current.Text,
                    )
                }
                DropdownMenu(
                    expanded = showOverflowMenu,
                    onDismissRequest = { showOverflowMenu = false },
                ) {
                    DropdownMenuItem(
                        leadingIcon = { Icon(Icons.Rounded.ContentCopy, contentDescription = null) },
                        text = { Text("Copy Transcript as Markdown") },
                        onClick = {
                            showOverflowMenu = false
                            onCopyTranscriptMarkdown()
                        },
                        modifier = Modifier.testTag("fastpath.chat.menu.copyTranscript"),
                    )
                    DropdownMenuItem(
                        leadingIcon = { Icon(Icons.Rounded.Download, contentDescription = null) },
                        text = { Text("Export Transcript (.md)") },
                        onClick = {
                            showOverflowMenu = false
                            onExportTranscriptMarkdown()
                        },
                        modifier = Modifier.testTag("fastpath.chat.menu.exportTranscript"),
                    )
                    if (onShareRouteQr != null && !isLocked) {
                        DropdownMenuItem(
                            leadingIcon = { Icon(Icons.Rounded.QrCode2, contentDescription = null) },
                            text = { Text("Share View as QR") },
                            onClick = {
                                showOverflowMenu = false
                                onHaptic(NativeHapticStyle.LIGHT)
                                onShareRouteQr()
                            },
                            modifier = Modifier.testTag("fastpath.chat.shareQrButton"),
                        )
                    }
                    HorizontalDivider(color = LocalPocketColors.current.Border)
                    DropdownMenuItem(
                        leadingIcon = { Icon(Icons.AutoMirrored.Rounded.OpenInNew, contentDescription = null) },
                        text = { Text("Open Full View") },
                        onClick = {
                            showOverflowMenu = false
                            onOpenFullWebView()
                        },
                        modifier = Modifier.testTag("fastpath.chat.fullViewButton"),
                    )
                }
            }
        }
    }
}

@Composable
internal fun ChatStandingDisclosureBanner(summary: NativeDisclosurePillSummary) {
    var expanded by remember(summary) { mutableStateOf(false) }
    val primary = summary.primary
    val toneColor = when (primary.variant) {
        NativeDisclosureVariant.DANGER -> LocalPocketColors.current.Warn
        NativeDisclosureVariant.WARN -> LocalPocketColors.current.Warn
        NativeDisclosureVariant.INFO -> LocalPocketColors.current.TextDim
    }
    val hasSkipDisclosure = summary.sortedItems.any {
        it.id == "auto-approve" || it.id == "skip-tool-approvals"
    }

    Surface(
        color = toneColor.copy(alpha = 0.11f),
        modifier = Modifier
            .fillMaxWidth()
            .then(
                if (hasSkipDisclosure) {
                    Modifier.testTag("fastpath.chat.skipPermissionsBanner")
                } else {
                    Modifier.testTag("fastpath.chat.disclosureBanner")
                },
            ),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .clickable(role = Role.Button) { expanded = !expanded }
                    .padding(horizontal = 14.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = when (primary.variant) {
                        NativeDisclosureVariant.DANGER -> Icons.Rounded.Shield
                        NativeDisclosureVariant.WARN -> Icons.Rounded.WarningAmber
                        NativeDisclosureVariant.INFO -> Icons.Rounded.Info
                    },
                    contentDescription = null,
                    tint = toneColor,
                    modifier = Modifier.size(16.dp),
                )
                Text(
                    text = if (summary.totalCount == 1) "${primary.label} — ${primary.detail}" else summary.wideTitle,
                    style = MaterialTheme.typography.labelSmall,
                    color = toneColor,
                    fontWeight = FontWeight.Medium,
                    maxLines = if (expanded) Int.MAX_VALUE else 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
            }
            if (expanded && summary.totalCount > 1) {
                HorizontalDivider(color = toneColor.copy(alpha = 0.25f))
                Column(
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    summary.sortedItems.forEach { item: NativeDisclosureItem ->
                        Text(
                            text = "${item.label}: ${item.detail}",
                            style = MaterialTheme.typography.labelSmall,
                            color = LocalPocketColors.current.Text,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ChatScreenDialogs(
    chatStore: NativeChatStore,
    profile: ServerProfile,
    isLocked: Boolean,
    editingQueuedPrompt: NativeQueuedPromptItem?,
    editingQueuedPromptText: String,
    onEditingQueuedPromptTextChange: (String) -> Unit,
    onDismissEditQueuedPrompt: () -> Unit,
    pendingUndoConfirm: Pair<String, List<NativeTurnChangedFileEntry>>?,
    onConfirmUndo: (String) -> Unit,
    onDismissUndoConfirm: () -> Unit,
    pendingUndoConflict: com.shifamily.pocketagent.core.NativePendingTurnUndoConflict?,
    onConfirmUndoOverwrite: (String) -> Unit,
    onDismissUndoConflict: () -> Unit,
    cloudDisclosureMessage: String?,
    onConfirmCloudSpeech: () -> Unit,
    onDismissCloudSpeech: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit,
) {
    if (editingQueuedPrompt != null && !isLocked) {
        val slashRejection = remember(editingQueuedPromptText) {
            chatStore.queuedPromptEditRejectionReason(editingQueuedPromptText)
        }
        AlertDialog(
            onDismissRequest = onDismissEditQueuedPrompt,
            title = { Text("Edit Queued Prompt") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = editingQueuedPromptText,
                        onValueChange = onEditingQueuedPromptTextChange,
                        minLines = 2,
                        maxLines = 6,
                        isError = slashRejection != null,
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("fastpath.chat.editQueueField"),
                    )
                    if (slashRejection != null) {
                        Text(
                            text = slashRejection,
                            style = MaterialTheme.typography.labelSmall,
                            color = LocalPocketColors.current.Danger,
                            modifier = Modifier.testTag("fastpath.chat.editQueueError"),
                        )
                    }
                }
            },
            confirmButton = {
                TextButton(
                    enabled = editingQueuedPromptText.trim().isNotEmpty() && slashRejection == null,
                    onClick = {
                        val updated = editingQueuedPromptText
                        onDismissEditQueuedPrompt()
                        chatStore.launchEditQueuedPrompt(editingQueuedPrompt.id, updated, profile)
                        onHaptic(NativeHapticStyle.LIGHT)
                    },
                    modifier = Modifier.testTag("fastpath.chat.editQueueSaveButton"),
                ) {
                    Text("Save", fontWeight = FontWeight.SemiBold, color = LocalPocketColors.current.Accent)
                }
            },
            dismissButton = {
                TextButton(onClick = onDismissEditQueuedPrompt) { Text("Cancel") }
            },
        )
    }

    if (pendingUndoConfirm != null && !isLocked) {
        val (turnId, files) = pendingUndoConfirm
        AlertDialog(
            onDismissRequest = onDismissUndoConfirm,
            title = { Text("Undo this turn?") },
            text = {
                val preview = files.take(5).joinToString("\n") { "• ${it.relPath}" }
                val extra = if (files.size > 5) "\n… and ${files.size - 5} more" else ""
                Text(
                    text = "Restore ${files.size} workspace file(s) to their state before this turn?\n\n$preview$extra",
                    style = MaterialTheme.typography.bodyMedium,
                )
            },
            confirmButton = {
                TextButton(
                    onClick = { onConfirmUndo(turnId) },
                    modifier = Modifier.testTag("fastpath.chat.undoConfirmButton"),
                ) {
                    Text("Undo Turn", fontWeight = FontWeight.SemiBold, color = LocalPocketColors.current.Danger)
                }
            },
            dismissButton = {
                TextButton(onClick = onDismissUndoConfirm) { Text("Cancel") }
            },
        )
    }

    if (pendingUndoConflict != null && !isLocked) {
        AlertDialog(
            onDismissRequest = onDismissUndoConflict,
            title = { Text("Files Changed After This Turn") },
            text = {
                Text(
                    text = pendingUndoConflict.dialogMessage,
                    style = MaterialTheme.typography.bodyMedium,
                )
            },
            confirmButton = {
                TextButton(
                    onClick = { onConfirmUndoOverwrite(pendingUndoConflict.turnId) },
                    modifier = Modifier.testTag("fastpath.chat.undoOverwriteButton"),
                ) {
                    Text("Overwrite Anyway", fontWeight = FontWeight.SemiBold, color = LocalPocketColors.current.Danger)
                }
            },
            dismissButton = {
                TextButton(onClick = onDismissUndoConflict) { Text("Cancel") }
            },
        )
    }

    if (cloudDisclosureMessage != null) {
        AlertDialog(
            onDismissRequest = onDismissCloudSpeech,
            title = { Text("On-Device Dictation Unavailable") },
            text = { Text(cloudDisclosureMessage, style = MaterialTheme.typography.bodyMedium) },
            confirmButton = {
                TextButton(onClick = onConfirmCloudSpeech) { Text("Use Cloud Speech") }
            },
            dismissButton = {
                TextButton(onClick = onDismissCloudSpeech) { Text("Cancel") }
            },
        )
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

/**
 * Streams a `content://` URI directly into RAM (`ByteArray`) with zero temporary disk files,
 * capped at [SharePayloadExtractor.MAX_ATTACHMENT_BYTES].
 */
internal fun readUriIntoAttachment(
    context: Context,
    uri: Uri,
    fallbackMime: String,
): NativeChatComposerAttachment? {
    val resolver = context.contentResolver
    val mimeType = resolver.getType(uri) ?: fallbackMime
    var fileName = "attachment-${System.currentTimeMillis()}"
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
