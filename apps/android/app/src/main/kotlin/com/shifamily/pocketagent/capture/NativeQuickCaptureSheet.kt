package com.shifamily.pocketagent.capture

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import androidx.activity.compose.BackHandler
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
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
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AttachFile
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.CalendarToday
import androidx.compose.material.icons.rounded.CameraAlt
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.CloudOff
import androidx.compose.material.icons.rounded.DeleteOutline
import androidx.compose.material.icons.rounded.DocumentScanner
import androidx.compose.material.icons.rounded.GraphicEq
import androidx.compose.material.icons.rounded.Inbox
import androidx.compose.material.icons.rounded.Link
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.PhotoLibrary
import androidx.compose.material.icons.rounded.Stop
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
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
import com.shifamily.pocketagent.core.CaptureAttachmentPayload
import com.shifamily.pocketagent.core.OnDeviceSpeechPolicy
import com.shifamily.pocketagent.core.CaptureDestination
import com.shifamily.pocketagent.core.CaptureDestinationPolicy
import com.shifamily.pocketagent.core.CaptureHostOption
import com.shifamily.pocketagent.core.CaptureSubmissionBlocker
import com.shifamily.pocketagent.core.CaptureSubmissionInput
import com.shifamily.pocketagent.core.ExpectedExternalActivityKind
import com.shifamily.pocketagent.security.rememberAppLockAwareLauncherForActivityResult
import com.shifamily.pocketagent.core.CaptureSubmissionValidation
import com.shifamily.pocketagent.core.CaptureVaultOption
import com.shifamily.pocketagent.core.DocumentScanCancelReason
import com.shifamily.pocketagent.core.DocumentScanOutputFormat
import com.shifamily.pocketagent.core.DocumentScanRequest
import com.shifamily.pocketagent.core.DocumentScanResultPayload
import com.shifamily.pocketagent.core.FilenameSanitizer
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.OnDeviceSummaryConfig
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ShareAttachmentInput
import com.shifamily.pocketagent.core.SharePayloadExtractor
import com.shifamily.pocketagent.core.VoiceMemoLevelNormalizer
import com.shifamily.pocketagent.scanner.DocumentScannerLauncher
import com.shifamily.pocketagent.scanner.rememberDocumentScannerLauncher
import com.shifamily.pocketagent.ui.theme.PocketColors
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID

private data class QuickCaptureStagedAttachment(
    val id: String,
    val input: ShareAttachmentInput,
    val bytes: ByteArray,
    val icon: ImageVector,
) {
    fun toPayload(): CaptureAttachmentPayload = CaptureAttachmentPayload(
        fileName = input.fileName,
        mimeType = input.mimeType,
        bytes = bytes,
    )
}

/**
 * Zero-load native Material 3 Quick Capture & Voice Memo sheet (PA-378, mirroring iOS PA-351).
 *
 * Opens instantaneously without waiting for Chromium `WebView` to load or connect:
 * - Synchronously hydrates Hub hosts and Notes vaults from backup-excluded `CaptureTargetMetadataCache`
 *   and refreshes live metadata + memory-only Pocket Agent chats in the background.
 * - Supports text/URLs, Android Photo Picker (`PickVisualMedia`), Camera (`TakePicture` with
 *   immediate temp file wipe), ML Kit Document Scanner (`DocumentScannerLauncher`), and M4A/AAC
 *   voice memos (`VoiceMemoRecorder` + live elapsed timer & 24-bar level meter + `AudioFocus` lease).
 * - Targets **Notes Clip**, **Daily Note**, **Inbox**, or **Pocket Agent** with strict
 *   [CaptureDestinationPolicy] validation before upload/cleanup.
 * - Uploads directly via OkHttp (`SameOriginRedirect`, Keystore-mirrored cookies) when online or
 *   queues atomically into [OfflineCaptureQueueStore] + WorkManager when offline.
 * - Wipes staged voice memo & camera temp files immediately on confirmed upload, offline queue
 *   handoff, discard, dismiss, or App Lock.
 */
@Composable
fun NativeQuickCaptureSheet(
    activity: FragmentActivity?,
    profile: ServerProfile?,
    initialHostId: String? = null,
    autoOpenDocumentScanner: Boolean = false,
    isLocked: Boolean,
    isOfflineHintInitial: Boolean = false,
    captureQueueCoordinator: CaptureQueueCoordinator,
    audioFocusManager: AudioFocusManager,
    showSummarizeAction: Boolean = false,
    onSummarizeVoiceNote: ((text: String, sourceTitle: String) -> Unit)? = null,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    onDismiss: () -> Unit,
    onCompleted: (toastMessage: String) -> Unit,
    cameraPermissionGrantedProvider: (() -> Boolean)? = null,
    cameraPermissionRequesterOverride: (((Boolean) -> Unit) -> Boolean)? = null,
    cameraLaunchOverride: ((Uri) -> Boolean)? = null,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    val voiceRecorder = remember(context, audioFocusManager) {
        VoiceMemoRecorder(
            context = context,
            audioFocusManager = audioFocusManager,
            scope = scope,
        )
    }

    val speechRecognizer = remember(context, audioFocusManager) {
        OnDeviceSpeechRecognizer(
            context = context,
            audioFocusManager = audioFocusManager,
        )
    }
    var dictationBaseNoteText by remember { mutableStateOf("") }

    // Synchronous zero-load hydration from cached non-secret targets before frame 1.
    val initialCached = remember(profile?.id) {
        profile?.let { captureQueueCoordinator.metadataCache.get(it.id) }
            ?: CachedProfileCaptureTargets()
    }
    val initialResolvedHost = remember(profile?.id, initialHostId) {
        if (profile?.kind == ServerKind.HUB) {
            initialHostId?.takeIf { id -> initialCached.hosts.any { it.hostId == id } }
                ?: initialCached.lastHostId?.takeIf { id -> initialCached.hosts.any { it.hostId == id } }
                ?: initialCached.hosts.firstOrNull { it.online }?.hostId
                ?: initialCached.hosts.firstOrNull()?.hostId
                ?: initialHostId
        } else {
            null
        }
    }
    val initialVaults = remember(profile?.id, initialResolvedHost) {
        initialCached.vaultsByHostKey[initialResolvedHost.orEmpty()].orEmpty()
    }
    val initialResolvedVault = remember(profile?.id, initialResolvedHost) {
        initialCached.lastVaultIdByHostKey[initialResolvedHost.orEmpty()]
            ?.takeIf { id -> initialVaults.any { it.id == id } }
            ?: initialVaults.firstOrNull()?.id
    }

    var destination by remember { mutableStateOf(CaptureDestination.DAILY_NOTE) }
    var hosts by remember(profile?.id) { mutableStateOf(initialCached.hosts) }
    var selectedHostId by remember(profile?.id) { mutableStateOf(initialResolvedHost) }
    var vaults by remember(profile?.id) { mutableStateOf(initialVaults) }
    var selectedVaultId by remember(profile?.id) { mutableStateOf(initialResolvedVault) }
    var liveChats by remember(profile?.id) { mutableStateOf<List<NativeCaptureChatOption>>(emptyList()) }
    var selectedChatId by remember(profile?.id) { mutableStateOf("") }

    var urlText by remember { mutableStateOf("") }
    var titleText by remember { mutableStateOf("") }
    var noteText by remember { mutableStateOf("") }
    var attachments by remember { mutableStateOf<List<QuickCaptureStagedAttachment>>(emptyList()) }
    var isOfflineHint by remember { mutableStateOf(isOfflineHintInitial) }
    var isSubmitting by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }
    var pendingCameraTempFile by remember { mutableStateOf<File?>(null) }
    var pendingCameraAfterPermission by remember { mutableStateOf(false) }

    val hasVoiceMemo = voiceRecorder.recordedMemo != null || voiceRecorder.isRecording
    val remainingSlots = remember(attachments.size, hasVoiceMemo, destination) {
        CaptureDestinationPolicy.remainingAttachmentSlots(
            stagedFileCount = attachments.size,
            hasVoiceMemo = hasVoiceMemo,
            destination = destination,
        )
    }

    fun wipePendingCameraTemp() {
        val file = pendingCameraTempFile
        pendingCameraTempFile = null
        if (file != null) {
            try {
                file.delete()
            } catch (_: Exception) {
            }
        }
    }

    fun discardAndClose() {
        pendingCameraAfterPermission = false
        wipePendingCameraTemp()
        speechRecognizer.cancel()
        voiceRecorder.discardRecording()
        attachments = emptyList()
        urlText = ""
        titleText = ""
        noteText = ""
        dictationBaseNoteText = ""
        errorMessage = null
        onDismiss()
    }

    // Immediate cleanup on App Lock or sheet disposal.
    LaunchedEffect(isLocked) {
        if (isLocked) {
            speechRecognizer.handleAppLock()
            discardAndClose()
        }
    }

    DisposableEffect(voiceRecorder, speechRecognizer) {
        speechRecognizer.onTranscriptChanged = { recognized, _ ->
            if (!isLocked) {
                noteText = OnDeviceSpeechPolicy.mergeDictatedText(
                    base = dictationBaseNoteText,
                    dictated = recognized,
                )
            }
        }
        onDispose {
            wipePendingCameraTemp()
            speechRecognizer.dispose()
            voiceRecorder.discardRecording()
        }
    }

    BackHandler(enabled = !isSubmitting) {
        discardAndClose()
    }

    // Background live metadata refresh (never blocks initial render or offline submission).
    LaunchedEffect(profile?.id, isLocked) {
        if (profile == null || isLocked) return@LaunchedEffect
        val origin = profile.origin
        val hasCookie = origin != null && captureQueueCoordinator.sessionCookieHeaderFor(origin) != null
        if (!hasCookie) {
            isOfflineHint = true
            return@LaunchedEffect
        }
        if (profile.kind == ServerKind.HUB) {
            val (loadedHosts, hostsLive) = captureQueueCoordinator.loadHubHostsWithStatus(profile)
            if (loadedHosts.isNotEmpty()) {
                hosts = loadedHosts
                val currentValid = selectedHostId?.takeIf { id -> loadedHosts.any { it.hostId == id } }
                val nextHost = currentValid
                    ?: loadedHosts.firstOrNull { it.online }?.hostId
                    ?: loadedHosts.firstOrNull()?.hostId
                selectedHostId = nextHost
                if (nextHost != null) {
                    val (loadedVaults, vaultsLive) = captureQueueCoordinator.loadVaultsWithStatus(profile, nextHost)
                    vaults = loadedVaults
                    if (selectedVaultId == null || loadedVaults.none { it.id == selectedVaultId }) {
                        selectedVaultId = captureQueueCoordinator.metadataCache.get(profile.id)
                            .lastVaultIdByHostKey[nextHost]
                            ?.takeIf { id -> loadedVaults.any { it.id == id } }
                            ?: loadedVaults.firstOrNull()?.id
                    }
                    liveChats = captureQueueCoordinator.loadLivePlannerChats(profile, nextHost)
                    isOfflineHint = !(hostsLive && vaultsLive)
                } else {
                    isOfflineHint = !hostsLive
                }
            } else {
                isOfflineHint = !hostsLive
            }
        } else {
            val (loadedVaults, vaultsLive) = captureQueueCoordinator.loadVaultsWithStatus(profile, hostId = null)
            if (loadedVaults.isNotEmpty()) {
                vaults = loadedVaults
                if (selectedVaultId == null || loadedVaults.none { it.id == selectedVaultId }) {
                    selectedVaultId = captureQueueCoordinator.metadataCache.get(profile.id)
                        .lastVaultIdByHostKey[""]
                        ?.takeIf { id -> loadedVaults.any { it.id == id } }
                        ?: loadedVaults.firstOrNull()?.id
                }
            }
            isOfflineHint = !vaultsLive
            liveChats = captureQueueCoordinator.loadLivePlannerChats(profile, hostId = null)
        }
    }

    // Reload vaults & live chats when Hub host selection changes.
    LaunchedEffect(profile?.id, selectedHostId, isLocked) {
        if (profile == null || profile.kind != ServerKind.HUB || isLocked) return@LaunchedEffect
        val hostId = selectedHostId ?: return@LaunchedEffect
        val cached = captureQueueCoordinator.metadataCache.get(profile.id)
        val cachedVaults = cached.vaultsByHostKey[hostId].orEmpty()
        if (cachedVaults.isNotEmpty()) {
            vaults = cachedVaults
            selectedVaultId = cached.lastVaultIdByHostKey[hostId]
                ?.takeIf { id -> cachedVaults.any { it.id == id } }
                ?: cachedVaults.firstOrNull()?.id
        }
        selectedChatId = ""
        val loadedVaults = captureQueueCoordinator.loadVaults(profile, hostId)
        if (loadedVaults.isNotEmpty()) {
            vaults = loadedVaults
            selectedVaultId = cached.lastVaultIdByHostKey[hostId]
                ?.takeIf { id -> loadedVaults.any { it.id == id } }
                ?: loadedVaults.firstOrNull()?.id
        }
        liveChats = captureQueueCoordinator.loadLivePlannerChats(profile, hostId)
    }

    // ---- Activity Result Launchers: Audio Permission, Photo Picker, Camera, ML Kit Scanner ----

    val micPermissionLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.PERMISSION_PROMPT,
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted && !isLocked) {
            voiceRecorder.startRecording(isLocked = false)
        } else {
            voiceRecorder.setPermissionDeniedError()
        }
    }

    val dictationPermissionLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.PERMISSION_PROMPT,
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted && !isLocked) {
            dictationBaseNoteText = noteText
            speechRecognizer.start(isLocked = false, allowCloudFallback = false)
        } else {
            speechRecognizer.setPermissionDeniedError()
        }
    }

    val photoPickerLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.QUICK_CAPTURE_PHOTO_PICKER,
        contract = ActivityResultContracts.PickMultipleVisualMedia(maxItems = SharePayloadExtractor.MAX_ATTACHMENTS),
    ) { uris ->
        if (uris.isEmpty() || isLocked) return@rememberAppLockAwareLauncherForActivityResult
        scope.launch {
            val slots = CaptureDestinationPolicy.remainingAttachmentSlots(
                stagedFileCount = attachments.size,
                hasVoiceMemo = voiceRecorder.recordedMemo != null || voiceRecorder.isRecording,
                destination = destination,
            )
            if (slots <= 0) {
                errorMessage = "At most ${SharePayloadExtractor.MAX_ATTACHMENTS} attachments can be added."
                return@launch
            }
            val imported = ArrayList<QuickCaptureStagedAttachment>()
            var firstWarning: String? = null
            for ((index, uri) in uris.take(slots).withIndex()) {
                when (val read = readVisualMediaUriBounded(context, uri, index)) {
                    is ReadMediaResult.Loaded -> imported.add(read.attachment)
                    is ReadMediaResult.Error -> if (firstWarning == null) firstWarning = read.message
                }
            }
            if (imported.isNotEmpty()) {
                attachments = (attachments + imported).take(SharePayloadExtractor.MAX_ATTACHMENTS)
            }
            if (firstWarning != null) {
                errorMessage = firstWarning
            }
        }
    }

    val takePictureLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.QUICK_CAPTURE_CAMERA,
        contract = ActivityResultContracts.TakePicture(),
    ) { captured ->
        val tempFile = pendingCameraTempFile
        pendingCameraTempFile = null
        if (tempFile == null) return@rememberAppLockAwareLauncherForActivityResult
        scope.launch {
            val result = withContext(Dispatchers.IO) {
                try {
                    if (!captured || isLocked || !tempFile.exists()) {
                        null
                    } else {
                        val len = tempFile.length()
                        if (len <= 0L) {
                            null
                        } else if (len > SharePayloadExtractor.MAX_ATTACHMENT_BYTES) {
                            ReadMediaResult.Error("Captured photo exceeds the 20 MB upload limit.")
                        } else {
                            val bytes = tempFile.readBytes()
                            val name = "camera-${utcTimestamp()}.jpg"
                            ReadMediaResult.Loaded(
                                QuickCaptureStagedAttachment(
                                    id = "cam-${UUID.randomUUID()}",
                                    input = ShareAttachmentInput(name, "image/jpeg", bytes.size),
                                    bytes = bytes,
                                    icon = Icons.Rounded.CameraAlt,
                                ),
                            )
                        }
                    }
                } catch (_: Exception) {
                    ReadMediaResult.Error("Could not read captured photo.")
                } finally {
                    // Always wipe transient camera temp file immediately after reading into RAM.
                    try {
                        tempFile.delete()
                    } catch (_: Exception) {
                    }
                }
            }
            when (result) {
                is ReadMediaResult.Loaded -> {
                    val slots = CaptureDestinationPolicy.remainingAttachmentSlots(
                        stagedFileCount = attachments.size,
                        hasVoiceMemo = voiceRecorder.recordedMemo != null || voiceRecorder.isRecording,
                        destination = destination,
                    )
                    if (slots > 0) {
                        attachments = attachments + result.attachment
                        errorMessage = null
                    } else {
                        errorMessage = "At most ${SharePayloadExtractor.MAX_ATTACHMENTS} attachments can be added."
                    }
                }

                is ReadMediaResult.Error -> errorMessage = result.message
                null -> Unit
            }
        }
    }

    fun launchCameraIntentNow() {
        if (isLocked || isSubmitting || remainingSlots <= 0) return
        val dir = File(context.cacheDir, CAMERA_TEMP_DIR_NAME)
        if (!dir.exists()) dir.mkdirs()
        val tempFile = File(dir, "capture-${UUID.randomUUID().toString().lowercase(Locale.US)}.jpg")
        try {
            val contentUri = FileProvider.getUriForFile(
                context,
                "${BuildConfig.APPLICATION_ID}.fileprovider",
                tempFile,
            )
            wipePendingCameraTemp()
            pendingCameraTempFile = tempFile
            val launched = cameraLaunchOverride?.invoke(contentUri) ?: takePictureLauncher.launch(contentUri)
            if (!launched) {
                pendingCameraTempFile = null
                try {
                    tempFile.delete()
                } catch (_: Exception) {
                }
                errorMessage = "Could not launch the camera on this device."
            }
        } catch (_: SecurityException) {
            pendingCameraTempFile = null
            try {
                tempFile.delete()
            } catch (_: Exception) {
            }
            errorMessage = CAMERA_PERMISSION_DENIED_MESSAGE
        } catch (_: Exception) {
            pendingCameraTempFile = null
            try {
                tempFile.delete()
            } catch (_: Exception) {
            }
            errorMessage = "Could not launch the camera on this device."
        }
    }

    fun handleCameraPermissionResult(granted: Boolean) {
        val shouldProceed = pendingCameraAfterPermission
        pendingCameraAfterPermission = false
        if (granted && shouldProceed && !isLocked && !isSubmitting && remainingSlots > 0) {
            errorMessage = null
            launchCameraIntentNow()
        } else if (!granted) {
            errorMessage = CAMERA_PERMISSION_DENIED_MESSAGE
        }
    }

    val cameraPermissionLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.PERMISSION_PROMPT,
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        handleCameraPermissionResult(granted)
    }

    fun startCameraCapture() {
        if (isLocked || isSubmitting || remainingSlots <= 0) return
        val hasCameraPermission = cameraPermissionGrantedProvider?.invoke()
            ?: (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED)
        if (hasCameraPermission) {
            launchCameraIntentNow()
        } else {
            pendingCameraAfterPermission = true
            val requested = cameraPermissionRequesterOverride?.invoke { granted ->
                handleCameraPermissionResult(granted)
            } ?: cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
            if (!requested) {
                pendingCameraAfterPermission = false
                errorMessage = CAMERA_PERMISSION_DENIED_MESSAGE
            }
        }
    }

    val documentScannerLauncher = if (activity != null) {
        rememberDocumentScannerLauncher(
            activity = activity,
            isLockedProvider = { isLocked },
            onResult = { scanResult ->
                handleScanResultForQuickCapture(
                    result = scanResult,
                    currentCount = attachments.size,
                    hasVoiceMemo = voiceRecorder.recordedMemo != null || voiceRecorder.isRecording,
                    destination = destination,
                    onAttach = { added ->
                        attachments = (attachments + added).take(SharePayloadExtractor.MAX_ATTACHMENTS)
                        errorMessage = null
                    },
                    onError = { msg -> errorMessage = msg },
                )
            },
        )
    } else {
        null
    }

    val hasCameraFeature = remember(context) {
        context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)
    }
    val hasScannerPlayServices = remember(context) {
        DocumentScannerLauncher.isPlayServicesAvailable(context)
    }

    var didAutoLaunchScanner by remember(autoOpenDocumentScanner) { mutableStateOf(false) }
    LaunchedEffect(autoOpenDocumentScanner, isLocked, documentScannerLauncher) {
        if (!autoOpenDocumentScanner || didAutoLaunchScanner || isLocked) return@LaunchedEffect
        didAutoLaunchScanner = true
        val launcher = documentScannerLauncher
        if (launcher == null || !hasScannerPlayServices) {
            errorMessage = "ML Kit Document Scanner requires Google Play Services on this device. You can still attach a photo or note below."
            return@LaunchedEffect
        }
        launcher.launch(
            DocumentScanRequest(
                requestId = "qc-shortcut-scan-${UUID.randomUUID()}",
                outputFormat = DocumentScanOutputFormat.PDF,
                maxPages = 10,
            ),
        )
    }

    // ---- Validation via CaptureDestinationPolicy ----

    val combinedAttachmentInputs = remember(attachments, voiceRecorder.recordedMemo) {
        buildList {
            attachments.forEach { add(it.input) }
            voiceRecorder.recordedMemo?.let { memo ->
                add(
                    ShareAttachmentInput(
                        rawFileName = memo.sanitizedFileName,
                        rawMimeType = memo.mimeType,
                        byteCount = memo.safeByteCount,
                    ),
                )
            }
        }
    }

    val validation = remember(
        destination,
        isLocked,
        profile,
        selectedVaultId,
        vaults,
        urlText,
        noteText,
        titleText,
        combinedAttachmentInputs,
        selectedChatId,
        voiceRecorder.isRecording,
    ) {
        CaptureDestinationPolicy.validate(
            CaptureSubmissionInput(
                destination = destination,
                isLocked = isLocked,
                hasServerProfile = profile != null,
                hasVault = selectedVaultId != null && vaults.isNotEmpty(),
                urlText = urlText,
                noteText = noteText,
                titleText = titleText,
                attachments = combinedAttachmentInputs,
                isExistingChat = destination == CaptureDestination.POCKET_AGENT && selectedChatId.isNotEmpty(),
                isRecordingVoiceMemo = voiceRecorder.isRecording,
            ),
        )
    }

    val inlineDestinationHint = remember(validation) {
        val blocker = (validation as? CaptureSubmissionValidation.Blocked)?.blocker
        when (blocker) {
            is CaptureSubmissionBlocker.AttachmentsUnsupportedByDestination,
            is CaptureSubmissionBlocker.TooManyAttachments,
            is CaptureSubmissionBlocker.AttachmentTooLarge,
            CaptureSubmissionBlocker.InvalidUrlField,
            -> blocker.userMessage

            else -> null
        }
    }

    fun submitCapture() {
        if (isLocked || isSubmitting) return
        if (speechRecognizer.isListening) {
            speechRecognizer.stop()
        }
        val activeProfile = profile ?: run {
            errorMessage = CaptureSubmissionBlocker.NoServerConfigured.userMessage
            return
        }

        // Only stop an in-progress voice recording if the chosen destination can carry it;
        // otherwise keep recording intact and show the destination compatibility blocker.
        if (voiceRecorder.isRecording && CaptureDestinationPolicy.supportsAttachments(destination)) {
            voiceRecorder.stopRecording()
            if (voiceRecorder.recordedMemo == null && voiceRecorder.errorMessage != null) {
                errorMessage = voiceRecorder.errorMessage
                return
            }
        }

        val currentMemo = voiceRecorder.recordedMemo
        val finalInputs = buildList {
            attachments.forEach { add(it.input) }
            currentMemo?.let { memo ->
                add(ShareAttachmentInput(memo.sanitizedFileName, memo.mimeType, memo.safeByteCount))
            }
        }
        val finalValidation = CaptureDestinationPolicy.validate(
            CaptureSubmissionInput(
                destination = destination,
                isLocked = isLocked,
                hasServerProfile = true,
                hasVault = selectedVaultId != null && vaults.isNotEmpty(),
                urlText = urlText,
                noteText = noteText,
                titleText = titleText,
                attachments = finalInputs,
                isExistingChat = destination == CaptureDestination.POCKET_AGENT && selectedChatId.isNotEmpty(),
                isRecordingVoiceMemo = voiceRecorder.isRecording,
            ),
        )
        val plan = when (finalValidation) {
            is CaptureSubmissionValidation.Ready -> finalValidation.plan
            is CaptureSubmissionValidation.Blocked -> {
                errorMessage = finalValidation.blocker.userMessage
                return
            }
        }

        val committedMemoId = if (plan.destination.supportsAttachments) currentMemo?.id else null
        val payloadsToSend = ArrayList<CaptureAttachmentPayload>()
        if (plan.destination.supportsAttachments) {
            attachments.forEach { payloadsToSend.add(it.toPayload()) }
            if (currentMemo != null) {
                try {
                    val memoPayload = voiceRecorder.loadAttachmentPayload()
                        ?: run {
                            errorMessage = "Recorded voice memo could not be read."
                            return
                        }
                    payloadsToSend.add(memoPayload)
                } catch (err: Exception) {
                    errorMessage = err.message ?: "Recorded voice memo could not be read."
                    return
                }
            }
        }

        isSubmitting = true
        errorMessage = null
        scope.launch {
            val outcome = captureQueueCoordinator.submitDirectlyOrQueue(
                profile = activeProfile,
                hostId = if (activeProfile.kind == ServerKind.HUB) selectedHostId else null,
                vaultId = if (plan.destination.requiresVault) selectedVaultId else null,
                plannerChatId = if (plan.destination == CaptureDestination.POCKET_AGENT && selectedChatId.isNotEmpty()) {
                    selectedChatId
                } else {
                    null
                },
                destination = plan.destination,
                urlString = plan.urlString,
                text = plan.bodyText,
                title = plan.title,
                attachments = payloadsToSend,
            )
            isSubmitting = false
            when (outcome) {
                is DirectCaptureSubmitOutcome.Sent -> {
                    if (committedMemoId != null) {
                        voiceRecorder.cleanupCommittedMemo(committedMemoId)
                    }
                    attachments = emptyList()
                    onHaptic(NativeHapticStyle.SUCCESS)
                    onCompleted(outcome.toastMessage)
                }

                is DirectCaptureSubmitOutcome.QueuedOffline -> {
                    if (committedMemoId != null) {
                        voiceRecorder.cleanupCommittedMemo(committedMemoId)
                    }
                    attachments = emptyList()
                    onHaptic(NativeHapticStyle.SUCCESS)
                    onCompleted(outcome.toastMessage)
                }

                is DirectCaptureSubmitOutcome.Failed -> {
                    onHaptic(NativeHapticStyle.ERROR)
                    errorMessage = outcome.errorMessage
                }
            }
        }
    }

    Box(
        modifier = modifier
            .fillMaxSize()
            .statusBarsPadding()
            .navigationBarsPadding()
            .imePadding(),
        contentAlignment = Alignment.BottomCenter,
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(Color.Black.copy(alpha = 0.44f))
                .clickable(enabled = !isSubmitting) { discardAndClose() },
        )
        Surface(
            shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
            color = PocketColors.Background,
            contentColor = PocketColors.Text,
            tonalElevation = 4.dp,
            shadowElevation = 12.dp,
            modifier = Modifier
                .widthIn(max = 600.dp)
                .fillMaxWidth()
                .testTag("quickCapture.sheet"),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 18.dp, vertical = 14.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                // Drag indicator
                Box(
                    modifier = Modifier
                        .align(Alignment.CenterHorizontally)
                        .width(36.dp)
                        .height(4.dp)
                        .clip(CircleShape)
                        .background(PocketColors.BorderStrong),
                )

                // Header row: Cancel | Quick Capture + Server badge + Offline badge | Save/Send
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    IconButton(
                        onClick = { discardAndClose() },
                        enabled = !isSubmitting,
                        modifier = Modifier
                            .testTag("quickCapture.cancelButton")
                            .semantics { contentDescription = "Cancel Quick Capture" },
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = "Cancel",
                            tint = PocketColors.TextDim,
                        )
                    }

                    Column(
                        modifier = Modifier
                            .weight(1f)
                            .padding(horizontal = 6.dp),
                    ) {
                        Text(
                            text = "Quick Capture",
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (profile != null) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = profile.name,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = PocketColors.TextDim,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier
                                        .weight(1f, fill = false)
                                        .testTag("quickCapture.serverName"),
                                )
                                if (isOfflineHint) {
                                    Surface(
                                        shape = CircleShape,
                                        color = PocketColors.Warn.copy(alpha = 0.14f),
                                        modifier = Modifier.testTag("quickCapture.offlineBadge"),
                                    ) {
                                        Row(
                                            modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(3.dp),
                                        ) {
                                            Icon(
                                                imageVector = Icons.Rounded.CloudOff,
                                                contentDescription = null,
                                                tint = PocketColors.Warn,
                                                modifier = Modifier.size(11.dp),
                                            )
                                            Text(
                                                text = "Offline",
                                                style = MaterialTheme.typography.labelSmall,
                                                fontWeight = FontWeight.SemiBold,
                                                color = PocketColors.Warn,
                                                maxLines = 1,
                                                softWrap = false,
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }

                    Button(
                        onClick = { submitCapture() },
                        enabled = validation.isReady && !isSubmitting,
                        shape = RoundedCornerShape(10.dp),
                        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = PocketColors.Accent,
                            contentColor = PocketColors.OnAccent,
                        ),
                        modifier = Modifier
                            .height(38.dp)
                            .testTag("quickCapture.submitButton"),
                    ) {
                        if (isSubmitting) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(16.dp),
                                strokeWidth = 2.dp,
                                color = PocketColors.OnAccent,
                            )
                        } else {
                            Text(
                                text = if (destination == CaptureDestination.POCKET_AGENT) "Send" else "Save",
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                    }
                }

                HorizontalDivider(color = PocketColors.Border)

                if (profile == null) {
                    Text(
                        text = "Connect a PocketAgent server first to use Quick Capture.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = PocketColors.TextDim,
                    )
                } else {
                    // Destination chips
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        for (dest in CaptureDestination.entries) {
                            val selected = destination == dest
                            val icon = when (dest) {
                                CaptureDestination.NOTES_CLIP -> Icons.Rounded.Link
                                CaptureDestination.DAILY_NOTE -> Icons.Rounded.CalendarToday
                                CaptureDestination.INBOX_NOTE -> Icons.Rounded.Inbox
                                CaptureDestination.POCKET_AGENT -> Icons.Rounded.AutoAwesome
                            }
                            FilterChip(
                                selected = selected,
                                onClick = {
                                    onHaptic(NativeHapticStyle.SELECTION)
                                    destination = dest
                                    errorMessage = null
                                },
                                label = {
                                    Text(
                                        text = dest.displayName,
                                        style = MaterialTheme.typography.labelMedium,
                                    )
                                },
                                leadingIcon = {
                                    Icon(
                                        imageVector = icon,
                                        contentDescription = null,
                                        modifier = Modifier.size(16.dp),
                                    )
                                },
                                colors = FilterChipDefaults.filterChipColors(
                                    selectedContainerColor = PocketColors.Accent.copy(alpha = 0.14f),
                                    selectedLabelColor = PocketColors.Accent,
                                    selectedLeadingIconColor = PocketColors.Accent,
                                ),
                                modifier = Modifier.testTag("quickCapture.dest.${dest.wireValue}"),
                            )
                        }
                    }

                    // Target pickers (Hub host + Vault OR Pocket Agent chat)
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (profile.kind == ServerKind.HUB && hosts.isNotEmpty()) {
                            val currentHost = hosts.firstOrNull { it.hostId == selectedHostId }
                            QuickCaptureDropdownChip(
                                label = currentHost?.let {
                                    if (it.online) it.label else "${it.label} (offline)"
                                } ?: "Host",
                                options = hosts.map {
                                    it.hostId to if (it.online) it.label else "${it.label} (offline)"
                                },
                                onSelect = { selectedHostId = it },
                                testTag = "quickCapture.hostPicker",
                            )
                        }

                        if (destination.requiresVault) {
                            if (vaults.isNotEmpty()) {
                                val currentVault = vaults.firstOrNull { it.id == selectedVaultId }
                                QuickCaptureDropdownChip(
                                    label = currentVault?.name ?: "Vault",
                                    options = vaults.map { it.id to it.name },
                                    onSelect = { selectedVaultId = it },
                                    testTag = "quickCapture.vaultPicker",
                                )
                            } else {
                                Text(
                                    text = "No cached Notes vaults — connect online once or choose Pocket Agent.",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = PocketColors.TextDim,
                                    modifier = Modifier.testTag("quickCapture.noVaultsMessage"),
                                )
                            }
                        } else {
                            val currentChatLabel = liveChats.firstOrNull { it.id == selectedChatId }?.label
                                ?: "New Pocket Agent chat"
                            QuickCaptureDropdownChip(
                                label = currentChatLabel,
                                options = listOf("" to "New Pocket Agent chat") + liveChats.map { it.id to it.label },
                                onSelect = { selectedChatId = it },
                                testTag = "quickCapture.chatPicker",
                            )
                        }
                    }

                    // Destination compatibility hint (e.g. staged voice memo/attachments on Notes Clip)
                    if (inlineDestinationHint != null) {
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = PocketColors.Warn.copy(alpha = 0.10f),
                            border = BorderStroke(1.dp, PocketColors.Warn.copy(alpha = 0.35f)),
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("quickCapture.destinationHint"),
                        ) {
                            Row(
                                modifier = Modifier.padding(10.dp),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.WarningAmber,
                                    contentDescription = null,
                                    tint = PocketColors.Warn,
                                    modifier = Modifier.size(18.dp),
                                )
                                Text(
                                    text = inlineDestinationHint,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = PocketColors.Text,
                                )
                            }
                        }
                    }

                    // URL input
                    if (destination == CaptureDestination.NOTES_CLIP || urlText.isNotBlank()) {
                        OutlinedTextField(
                            value = urlText,
                            onValueChange = {
                                urlText = it
                                errorMessage = null
                            },
                            label = { Text("URL") },
                            placeholder = { Text("https://example.com/article") },
                            singleLine = true,
                            enabled = !isSubmitting,
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("quickCapture.urlField"),
                        )
                    }

                    // Optional dedicated title
                    if (CaptureDestinationPolicy.supportsDedicatedTitle(
                            destination = destination,
                            isExistingChat = destination == CaptureDestination.POCKET_AGENT && selectedChatId.isNotEmpty(),
                        ) || titleText.isNotBlank()
                    ) {
                        OutlinedTextField(
                            value = titleText,
                            onValueChange = {
                                titleText = it
                                errorMessage = null
                            },
                            label = {
                                Text(
                                    if (destination == CaptureDestination.INBOX_NOTE) {
                                        "Title (optional)"
                                    } else {
                                        "Chat title (optional)"
                                    },
                                )
                            },
                            singleLine = true,
                            enabled = !isSubmitting,
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("quickCapture.titleField"),
                        )
                    }

                    // Body / prompt input
                    OutlinedTextField(
                        value = noteText,
                        onValueChange = {
                            noteText = it
                            errorMessage = null
                        },
                        label = {
                            Text(
                                when (destination) {
                                    CaptureDestination.NOTES_CLIP -> "Clip note (optional)"
                                    CaptureDestination.POCKET_AGENT -> "Ask Pocket Agent or paste a URL…"
                                    else -> "Capture a thought, note, or URL…"
                                },
                            )
                        },
                        minLines = 3,
                        maxLines = 7,
                        enabled = !isSubmitting,
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("quickCapture.bodyField"),
                    )

                    if (showSummarizeAction &&
                        onSummarizeVoiceNote != null &&
                        noteText.trim().length >= OnDeviceSummaryConfig.MIN_INPUT_CHARS &&
                        !isLocked &&
                        !isSubmitting
                    ) {
                        OutlinedButton(
                            onClick = {
                                onHaptic(NativeHapticStyle.LIGHT)
                                onSummarizeVoiceNote(
                                    noteText,
                                    titleText.trim().ifEmpty { "Captured Note" },
                                )
                            },
                            shape = RoundedCornerShape(10.dp),
                            border = BorderStroke(1.dp, PocketColors.Accent.copy(alpha = 0.55f)),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                            modifier = Modifier.testTag("quickCapture.summarizeButton"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.AutoAwesome,
                                contentDescription = null,
                                tint = PocketColors.Accent,
                                modifier = Modifier.size(16.dp),
                            )
                            Spacer(modifier = Modifier.width(6.dp))
                            Text(
                                text = "Summarize on Device",
                                style = MaterialTheme.typography.labelMedium,
                                color = PocketColors.Accent,
                            )
                        }
                    }

                    // Live on-device offline dictation banner or explicit cloud fallback disclosure
                    if (speechRecognizer.isListening) {
                        Surface(
                            shape = RoundedCornerShape(14.dp),
                            color = PocketColors.Elevated,
                            border = BorderStroke(1.dp, PocketColors.Accent.copy(alpha = 0.45f)),
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("quickCapture.dictationBanner"),
                        ) {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(9.dp)
                                            .background(PocketColors.Danger, CircleShape),
                                    )
                                    Text(
                                        text = if (speechRecognizer.isOnDeviceActive) {
                                            "Dictating on device…"
                                        } else {
                                            "Dictating via cloud speech…"
                                        },
                                        style = MaterialTheme.typography.labelLarge,
                                        fontWeight = FontWeight.SemiBold,
                                        color = PocketColors.Text,
                                        modifier = Modifier.weight(1f),
                                    )
                                    OutlinedButton(
                                        onClick = {
                                            onHaptic(NativeHapticStyle.LIGHT)
                                            speechRecognizer.cancel()
                                            noteText = dictationBaseNoteText
                                        },
                                        shape = CircleShape,
                                        contentPadding = PaddingValues(horizontal = 10.dp, vertical = 2.dp),
                                        modifier = Modifier
                                            .height(30.dp)
                                            .testTag("quickCapture.dictationCancelButton"),
                                    ) {
                                        Text("Cancel", style = MaterialTheme.typography.labelSmall, color = PocketColors.TextDim)
                                    }
                                    Button(
                                        onClick = {
                                            onHaptic(NativeHapticStyle.MEDIUM)
                                            speechRecognizer.stop()
                                        },
                                        shape = CircleShape,
                                        colors = ButtonDefaults.buttonColors(
                                            containerColor = PocketColors.Danger,
                                            contentColor = Color.White,
                                        ),
                                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 2.dp),
                                        modifier = Modifier
                                            .height(30.dp)
                                            .testTag("quickCapture.dictationStopButton"),
                                    ) {
                                        Text("Stop", style = MaterialTheme.typography.labelSmall)
                                    }
                                }
                                speechRecognizer.activeDisclosureBanner?.let { disclosure ->
                                    Text(
                                        text = disclosure,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = PocketColors.Warn,
                                    )
                                }
                            }
                        }
                    } else if (speechRecognizer.cloudDisclosureMessage != null) {
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = PocketColors.Warn.copy(alpha = 0.10f),
                            border = BorderStroke(1.dp, PocketColors.Warn.copy(alpha = 0.40f)),
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("quickCapture.cloudDisclosureBanner"),
                        ) {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(12.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = speechRecognizer.cloudDisclosureMessage.orEmpty(),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = PocketColors.Text,
                                )
                                Row(
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    OutlinedButton(
                                        onClick = { speechRecognizer.dismissCloudDisclosure() },
                                        shape = RoundedCornerShape(8.dp),
                                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                                        modifier = Modifier.testTag("quickCapture.cloudCancelButton"),
                                    ) {
                                        Text("Cancel", style = MaterialTheme.typography.labelMedium, color = PocketColors.Text)
                                    }
                                    Button(
                                        onClick = {
                                            dictationBaseNoteText = noteText
                                            speechRecognizer.start(isLocked = isLocked, allowCloudFallback = true)
                                        },
                                        shape = RoundedCornerShape(8.dp),
                                        colors = ButtonDefaults.buttonColors(
                                            containerColor = PocketColors.Accent,
                                            contentColor = PocketColors.OnAccent,
                                        ),
                                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                                        modifier = Modifier.testTag("quickCapture.cloudConfirmButton"),
                                    ) {
                                        Text("Use Cloud Speech", style = MaterialTheme.typography.labelMedium)
                                    }
                                }
                            }
                        }
                    }

                    // Live Voice Memo recording bar OR staged voice memo chip
                    if (voiceRecorder.isRecording) {
                        Surface(
                            shape = RoundedCornerShape(14.dp),
                            color = PocketColors.Elevated,
                            border = BorderStroke(1.dp, PocketColors.Danger.copy(alpha = 0.35f)),
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("quickCapture.voiceRecordingBar"),
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(10.dp)
                                        .background(PocketColors.Danger, CircleShape),
                                )
                                Text(
                                    text = voiceRecorder.formattedElapsed,
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    color = PocketColors.Text,
                                    modifier = Modifier.testTag("quickCapture.voiceElapsed"),
                                )
                                Row(
                                    modifier = Modifier
                                        .weight(1f)
                                        .height(26.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                                ) {
                                    voiceRecorder.meterSamples.forEach { level ->
                                        val barHeight = (level.coerceIn(0.08, 1.0) * 24.0).toFloat().dp
                                        Box(
                                            modifier = Modifier
                                                .width(3.dp)
                                                .height(barHeight)
                                                .clip(CircleShape)
                                                .background(PocketColors.Danger.copy(alpha = 0.85f)),
                                        )
                                    }
                                }
                                IconButton(
                                    onClick = {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        voiceRecorder.discardRecording()
                                    },
                                    modifier = Modifier
                                        .size(34.dp)
                                        .testTag("quickCapture.voiceDiscardButton"),
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.DeleteOutline,
                                        contentDescription = "Discard voice memo",
                                        tint = PocketColors.TextDim,
                                    )
                                }
                                Surface(
                                    shape = CircleShape,
                                    color = PocketColors.Danger,
                                    modifier = Modifier
                                        .size(34.dp)
                                        .clip(CircleShape)
                                        .clickable {
                                            onHaptic(NativeHapticStyle.MEDIUM)
                                            voiceRecorder.stopRecording()
                                        }
                                        .testTag("quickCapture.voiceStopButton"),
                                ) {
                                    Box(contentAlignment = Alignment.Center) {
                                        Icon(
                                            imageVector = Icons.Rounded.Stop,
                                            contentDescription = "Stop voice memo",
                                            tint = Color.White,
                                            modifier = Modifier.size(18.dp),
                                        )
                                    }
                                }
                            }
                        }
                    } else if (voiceRecorder.recordedMemo != null) {
                        val memo = voiceRecorder.recordedMemo!!
                        Surface(
                            shape = RoundedCornerShape(14.dp),
                            color = PocketColors.Elevated,
                            border = BorderStroke(1.dp, PocketColors.Border),
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("quickCapture.voiceMemoChip"),
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.GraphicEq,
                                    contentDescription = null,
                                    tint = PocketColors.Accent,
                                    modifier = Modifier.size(22.dp),
                                )
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = memo.sanitizedFileName,
                                        style = MaterialTheme.typography.labelLarge,
                                        color = PocketColors.Text,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        text = "${VoiceMemoLevelNormalizer.formatDuration(memo.safeDurationSeconds)} · ${formatQuickCaptureBytes(memo.safeByteCount)}",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = PocketColors.TextDim,
                                    )
                                }
                                IconButton(
                                    onClick = {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        voiceRecorder.discardRecording()
                                    },
                                    enabled = !isSubmitting,
                                    modifier = Modifier
                                        .size(30.dp)
                                        .testTag("quickCapture.voiceRemoveButton"),
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.Close,
                                        contentDescription = "Remove voice memo",
                                        tint = PocketColors.TextDim,
                                        modifier = Modifier.size(18.dp),
                                    )
                                }
                            }
                        }
                    }

                    // Attachment & dictation action toolbar: Dictate | Voice | Photo | Camera | Scan
                    val mediaEnabled = CaptureDestinationPolicy.supportsAttachments(destination) &&
                        !isSubmitting &&
                        !isLocked
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        OutlinedButton(
                            onClick = {
                                onHaptic(NativeHapticStyle.LIGHT)
                                if (speechRecognizer.isListening) {
                                    speechRecognizer.stop()
                                } else {
                                    if (speechRecognizer.hasRecordAudioPermission()) {
                                        dictationBaseNoteText = noteText
                                        speechRecognizer.start(isLocked = isLocked, allowCloudFallback = false)
                                    } else {
                                        dictationPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                                    }
                                }
                            },
                            enabled = !isSubmitting && !isLocked && !voiceRecorder.isRecording,
                            shape = CircleShape,
                            border = BorderStroke(
                                1.dp,
                                if (speechRecognizer.isListening) PocketColors.Danger else PocketColors.Accent.copy(alpha = 0.55f),
                            ),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                            modifier = Modifier.testTag("quickCapture.dictateButton"),
                        ) {
                            Icon(
                                imageVector = if (speechRecognizer.isListening) Icons.Rounded.Stop else Icons.Rounded.GraphicEq,
                                contentDescription = null,
                                tint = if (speechRecognizer.isListening) PocketColors.Danger else PocketColors.Accent,
                                modifier = Modifier.size(16.dp),
                            )
                            Spacer(modifier = Modifier.width(5.dp))
                            Text(
                                text = if (speechRecognizer.isListening) "Stop" else "Dictate",
                                style = MaterialTheme.typography.labelMedium,
                                color = if (speechRecognizer.isListening) PocketColors.Danger else PocketColors.Accent,
                            )
                        }

                        OutlinedButton(
                            onClick = {
                                onHaptic(NativeHapticStyle.MEDIUM)
                                if (voiceRecorder.isRecording) {
                                    voiceRecorder.stopRecording()
                                } else {
                                    val granted = ContextCompat.checkSelfPermission(
                                        context,
                                        Manifest.permission.RECORD_AUDIO,
                                    ) == PackageManager.PERMISSION_GRANTED
                                    if (granted) {
                                        voiceRecorder.startRecording(isLocked = isLocked)
                                    } else {
                                        micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                                    }
                                }
                            },
                            enabled = mediaEnabled && !speechRecognizer.isListening && (voiceRecorder.isRecording || voiceRecorder.recordedMemo != null || remainingSlots > 0),
                            shape = CircleShape,
                            border = BorderStroke(
                                1.dp,
                                if (voiceRecorder.isRecording) PocketColors.Danger else PocketColors.BorderStrong,
                            ),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                            modifier = Modifier.testTag("quickCapture.voiceButton"),
                        ) {
                            Icon(
                                imageVector = if (voiceRecorder.isRecording) Icons.Rounded.Stop else Icons.Rounded.Mic,
                                contentDescription = null,
                                tint = if (voiceRecorder.isRecording) PocketColors.Danger else PocketColors.Accent,
                                modifier = Modifier.size(16.dp),
                            )
                            Spacer(modifier = Modifier.width(5.dp))
                            Text(
                                text = if (voiceRecorder.isRecording) "Stop" else "Voice",
                                style = MaterialTheme.typography.labelMedium,
                                color = if (voiceRecorder.isRecording) PocketColors.Danger else PocketColors.Text,
                            )
                        }

                        OutlinedButton(
                            onClick = {
                                onHaptic(NativeHapticStyle.LIGHT)
                                photoPickerLauncher.launch(
                                    PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly),
                                )
                            },
                            enabled = mediaEnabled && remainingSlots > 0,
                            shape = CircleShape,
                            border = BorderStroke(1.dp, PocketColors.BorderStrong),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                            modifier = Modifier.testTag("quickCapture.photoButton"),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.PhotoLibrary,
                                contentDescription = null,
                                tint = PocketColors.Text,
                                modifier = Modifier.size(16.dp),
                            )
                            Spacer(modifier = Modifier.width(5.dp))
                            Text(
                                text = "Photo",
                                style = MaterialTheme.typography.labelMedium,
                                color = PocketColors.Text,
                            )
                        }

                        if (hasCameraFeature) {
                            OutlinedButton(
                                onClick = {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    startCameraCapture()
                                },
                                enabled = mediaEnabled && remainingSlots > 0,
                                shape = CircleShape,
                                border = BorderStroke(1.dp, PocketColors.BorderStrong),
                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                modifier = Modifier.testTag("quickCapture.cameraButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.CameraAlt,
                                    contentDescription = null,
                                    tint = PocketColors.Text,
                                    modifier = Modifier.size(16.dp),
                                )
                                Spacer(modifier = Modifier.width(5.dp))
                                Text(
                                    text = "Camera",
                                    style = MaterialTheme.typography.labelMedium,
                                    color = PocketColors.Text,
                                )
                            }
                        }

                        if (hasScannerPlayServices && documentScannerLauncher != null) {
                            OutlinedButton(
                                onClick = {
                                    onHaptic(NativeHapticStyle.LIGHT)
                                    documentScannerLauncher.launch(
                                        DocumentScanRequest(
                                            requestId = "qc_${UUID.randomUUID().toString().take(8)}",
                                            outputFormat = DocumentScanOutputFormat.PDF,
                                            maxPages = 12,
                                        ),
                                    )
                                },
                                enabled = mediaEnabled && remainingSlots > 0 && !documentScannerLauncher.isActive,
                                shape = CircleShape,
                                border = BorderStroke(1.dp, PocketColors.BorderStrong),
                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                modifier = Modifier.testTag("quickCapture.scanButton"),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.DocumentScanner,
                                    contentDescription = null,
                                    tint = PocketColors.Text,
                                    modifier = Modifier.size(16.dp),
                                )
                                Spacer(modifier = Modifier.width(5.dp))
                                Text(
                                    text = "Scan",
                                    style = MaterialTheme.typography.labelMedium,
                                    color = PocketColors.Text,
                                )
                            }
                        }
                    }

                    // Staged attachment chips
                    if (attachments.isNotEmpty()) {
                        Column(
                            modifier = Modifier.fillMaxWidth(),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            attachments.forEach { att ->
                                Surface(
                                    shape = RoundedCornerShape(10.dp),
                                    color = PocketColors.Elevated,
                                    border = BorderStroke(1.dp, PocketColors.Border),
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .testTag("quickCapture.attachment.${att.input.fileName}"),
                                ) {
                                    Row(
                                        modifier = Modifier.padding(start = 10.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Icon(
                                            imageVector = att.icon,
                                            contentDescription = null,
                                            tint = PocketColors.Accent,
                                            modifier = Modifier.size(18.dp),
                                        )
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(
                                                text = att.input.fileName,
                                                style = MaterialTheme.typography.labelMedium,
                                                color = PocketColors.Text,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                            Text(
                                                text = formatQuickCaptureBytes(att.input.safeByteCount),
                                                style = MaterialTheme.typography.labelSmall,
                                                color = PocketColors.TextDim,
                                            )
                                        }
                                        IconButton(
                                            onClick = {
                                                attachments = attachments.filterNot { it.id == att.id }
                                            },
                                            enabled = !isSubmitting,
                                            modifier = Modifier.size(28.dp),
                                        ) {
                                            Icon(
                                                imageVector = Icons.Rounded.Close,
                                                contentDescription = "Remove ${att.input.fileName}",
                                                tint = PocketColors.TextDim,
                                                modifier = Modifier.size(16.dp),
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }

                    // Error banner
                    val visibleError = errorMessage ?: speechRecognizer.errorMessage ?: voiceRecorder.errorMessage
                    if (visibleError != null) {
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = PocketColors.Danger.copy(alpha = 0.08f),
                            border = BorderStroke(1.dp, PocketColors.Danger.copy(alpha = 0.35f)),
                            modifier = Modifier
                                .fillMaxWidth()
                                .testTag("quickCapture.errorBanner"),
                        ) {
                            Row(
                                modifier = Modifier.padding(10.dp),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.WarningAmber,
                                    contentDescription = null,
                                    tint = PocketColors.Danger,
                                    modifier = Modifier.size(18.dp),
                                )
                                Text(
                                    text = visibleError,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = PocketColors.Danger,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun QuickCaptureDropdownChip(
    label: String,
    options: List<Pair<String, String>>,
    onSelect: (String) -> Unit,
    testTag: String,
) {
    var expanded by remember { mutableStateOf(false) }
    Box {
        Surface(
            shape = CircleShape,
            color = PocketColors.Elevated,
            border = BorderStroke(1.dp, PocketColors.Border),
            modifier = Modifier
                .clip(CircleShape)
                .clickable { expanded = true }
                .testTag(testTag),
        ) {
            Text(
                text = label,
                style = MaterialTheme.typography.labelMedium,
                color = PocketColors.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
            )
        }
        DropdownMenu(
            expanded = expanded,
            onDismissRequest = { expanded = false },
        ) {
            options.forEach { (id, text) ->
                DropdownMenuItem(
                    text = { Text(text, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                    onClick = {
                        expanded = false
                        onSelect(id)
                    },
                )
            }
        }
    }
}

private sealed class ReadMediaResult {
    data class Loaded(val attachment: QuickCaptureStagedAttachment) : ReadMediaResult()
    data class Error(val message: String) : ReadMediaResult()
}

private suspend fun readVisualMediaUriBounded(
    context: Context,
    uri: Uri,
    index: Int,
): ReadMediaResult = withContext(Dispatchers.IO) {
    if (!uri.scheme.equals("content", ignoreCase = true)) {
        return@withContext ReadMediaResult.Error("Only Android content media can be attached.")
    }
    val resolver = context.contentResolver
    val mime = FilenameSanitizer.normalizeMimeType(resolver.getType(uri) ?: "image/jpeg")
    var displayName: String? = null
    var declaredSize = -1L
    try {
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
            if (c.moveToFirst()) {
                val nIdx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (nIdx >= 0 && !c.isNull(nIdx)) displayName = c.getString(nIdx)
                val sIdx = c.getColumnIndex(OpenableColumns.SIZE)
                if (sIdx >= 0 && !c.isNull(sIdx)) declaredSize = c.getLong(sIdx)
            }
        }
    } catch (_: Exception) {
    }
    val fallbackExt = when (mime) {
        "image/png" -> "png"
        "image/webp" -> "webp"
        "image/gif" -> "gif"
        "image/heic" -> "heic"
        else -> "jpg"
    }
    val safeName = FilenameSanitizer.sanitize(displayName, fallback = "photo-${index + 1}.$fallbackExt")
    if (declaredSize > SharePayloadExtractor.MAX_ATTACHMENT_BYTES) {
        return@withContext ReadMediaResult.Error("\"$safeName\" exceeds the 20 MB upload limit.")
    }
    val bytes = try {
        resolver.openInputStream(uri)?.use { input ->
            val out = ByteArrayOutputStream()
            val buf = ByteArray(16 * 1024)
            var total = 0
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                total += n
                if (total > SharePayloadExtractor.MAX_ATTACHMENT_BYTES) {
                    return@withContext ReadMediaResult.Error("\"$safeName\" exceeds the 20 MB upload limit.")
                }
                out.write(buf, 0, n)
            }
            out.toByteArray()
        } ?: return@withContext ReadMediaResult.Error("Could not open selected photo.")
    } catch (_: Exception) {
        return@withContext ReadMediaResult.Error("Could not read selected photo.")
    }
    if (bytes.isEmpty()) {
        return@withContext ReadMediaResult.Error("Selected photo was empty.")
    }
    ReadMediaResult.Loaded(
        QuickCaptureStagedAttachment(
            id = "photo-${UUID.randomUUID()}",
            input = ShareAttachmentInput(safeName, mime, bytes.size),
            bytes = bytes,
            icon = Icons.Rounded.PhotoLibrary,
        ),
    )
}

private fun handleScanResultForQuickCapture(
    result: DocumentScanResultPayload,
    currentCount: Int,
    hasVoiceMemo: Boolean,
    destination: CaptureDestination,
    onAttach: (List<QuickCaptureStagedAttachment>) -> Unit,
    onError: (String) -> Unit,
) {
    if (result.status != "done") {
        when (result.reason) {
            DocumentScanCancelReason.TOO_LARGE -> onError("Scanned document exceeded the 12 MB limit.")
            DocumentScanCancelReason.UNAVAILABLE -> onError("Document scanner requires Google Play Services.")
            DocumentScanCancelReason.FAILED -> onError("Document scan failed.")
            else -> Unit
        }
        return
    }
    val slots = CaptureDestinationPolicy.remainingAttachmentSlots(currentCount, hasVoiceMemo, destination)
    if (slots <= 0) {
        onError("At most ${SharePayloadExtractor.MAX_ATTACHMENTS} attachments can be added.")
        return
    }
    val stamp = utcTimestamp()
    val out = ArrayList<QuickCaptureStagedAttachment>()
    val jpegPages = result.pages
    if (result.outputFormat == DocumentScanOutputFormat.PDF && !result.pdfBase64.isNullOrEmpty()) {
        val bytes = try {
            Base64.decode(result.pdfBase64, Base64.DEFAULT)
        } catch (_: Exception) {
            null
        }
        if (bytes != null && bytes.isNotEmpty()) {
            val name = "scan-$stamp.pdf"
            out.add(
                QuickCaptureStagedAttachment(
                    id = "scan-${UUID.randomUUID()}",
                    input = ShareAttachmentInput(name, "application/pdf", bytes.size),
                    bytes = bytes,
                    icon = Icons.Rounded.DocumentScanner,
                ),
            )
        }
    } else if (result.outputFormat == DocumentScanOutputFormat.JPEG && !jpegPages.isNullOrEmpty()) {
        jpegPages.take(slots).forEachIndexed { idx, page ->
            val bytes = try {
                Base64.decode(page.jpegBase64, Base64.DEFAULT)
            } catch (_: Exception) {
                null
            }
            if (bytes != null && bytes.isNotEmpty()) {
                val suffix = if (jpegPages.size > 1) "-p${idx + 1}" else ""
                val name = "scan-$stamp$suffix.jpg"
                out.add(
                    QuickCaptureStagedAttachment(
                        id = "scan-${UUID.randomUUID()}",
                        input = ShareAttachmentInput(name, "image/jpeg", bytes.size),
                        bytes = bytes,
                        icon = Icons.Rounded.DocumentScanner,
                    ),
                )
            }
        }
    }
    if (out.isNotEmpty()) {
        onAttach(out)
    }
}

private fun utcTimestamp(): String {
    val formatter = SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).apply {
        timeZone = TimeZone.getTimeZone("UTC")
    }
    return formatter.format(Date())
}

private fun formatQuickCaptureBytes(bytes: Int): String = when {
    bytes >= 1024 * 1024 -> String.format(Locale.US, "%.1f MB", bytes / (1024.0 * 1024.0))
    bytes >= 1024 -> "${bytes / 1024} KB"
    else -> "$bytes B"
}

private const val CAMERA_TEMP_DIR_NAME = "quick-capture-camera"
internal const val CAMERA_PERMISSION_DENIED_MESSAGE =
    "Camera permission is required to take a photo. Allow camera access in Settings or choose an existing photo."
