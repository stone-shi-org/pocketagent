package com.shifamily.pocketagent.scanner

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.SystemClock
import android.provider.Settings
import androidx.activity.compose.BackHandler
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.OptIn
import androidx.camera.core.CameraSelector
import androidx.camera.core.ExperimentalGetImage
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.CameraAlt
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.DocumentScanner
import androidx.compose.material.icons.rounded.Pause
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.QrCode2
import androidx.compose.material.icons.rounded.TextFields
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.android.gms.tasks.Task
import com.google.android.gms.tasks.Tasks
import com.google.mlkit.vision.barcode.BarcodeScanner
import com.google.mlkit.vision.barcode.BarcodeScannerOptions
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.Text
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.TextRecognizer
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import com.shifamily.pocketagent.PocketAgentApplication
import com.shifamily.pocketagent.core.ExpectedExternalActivityKind
import com.shifamily.pocketagent.core.LiveTextCameraAuthStatus
import com.shifamily.pocketagent.core.LiveTextDetectedBlock
import com.shifamily.pocketagent.core.LiveTextPostAuthDecision
import com.shifamily.pocketagent.core.LiveTextRecognizedKind
import com.shifamily.pocketagent.core.LiveTextScanCancelReason
import com.shifamily.pocketagent.core.LiveTextScanLimits
import com.shifamily.pocketagent.core.LiveTextScanMode
import com.shifamily.pocketagent.core.LiveTextScanRequest
import com.shifamily.pocketagent.core.LiveTextScanResultPayload
import com.shifamily.pocketagent.core.LiveTextScannerPolicy
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.security.rememberAppLockAwareLauncherForActivityResult
import com.shifamily.pocketagent.ui.theme.PocketColors
import com.shifamily.pocketagent.ui.theme.pocketHoverAndFocusRing
import java.time.Instant
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

private enum class LiveTextCameraState {
    CHECKING_PERMISSION,
    READY,
    PERMISSION_DENIED,
    UNAVAILABLE,
}

/** Pure helper checking camera availability for advertising `capabilities.liveTextScanner`. */
object LiveTextScannerCapabilityHelper {
    fun hasCameraHardware(context: Context): Boolean = try {
        context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)
    } catch (_: Exception) {
        false
    }

    fun shouldAdvertise(context: Context): Boolean {
        val hasCamera = hasCameraHardware(context)
        val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED
        // On Android, before a runtime permission prompt has been refused, treat non-granted as
        // NOT_DETERMINED so fresh installs advertise `liveTextScanner = true` and prompt on open.
        val status = if (granted) {
            LiveTextCameraAuthStatus.GRANTED
        } else {
            LiveTextCameraAuthStatus.NOT_DETERMINED
        }
        return LiveTextScannerPolicy.shouldAdvertiseCapability(
            hasCameraHardware = hasCamera,
            authorizationStatus = status,
        )
    }
}

/**
 * Full-screen on-device ML Kit Live Text camera OCR viewfinder (`PA-385`, mirrors iOS `PA-358`).
 *
 * - Reuses CameraX (`PreviewView` + `ImageAnalysis`) paired with bundled on-device ML Kit
 *   Text Recognition v2 (`TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)`)
 *   and bundled ML Kit Barcode Scanning (when `request.mode` includes barcodes).
 * - Converts captured text **strictly in memory** via [LiveTextScannerPolicy.cleanExtractedText]
 *   and returns over `OriginGuard`-checked `pocketagent:native-live-text-result`.
 * - Zero disk persistence, zero logging of OCR text/barcodes, Cancel leaves UI untouched, and
 *   immediately wipes RAM and cancels with `LOCKED` if App Lock activates.
 */
@Composable
fun LiveTextScannerScreen(
    request: LiveTextScanRequest,
    isLocked: Boolean,
    onComplete: (LiveTextScanResultPayload) -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    initialDetectedBlocks: List<LiveTextDetectedBlock> = emptyList(),
    skipCameraBindingForTest: Boolean = false,
    cameraPermissionGrantedOverride: Boolean? = null,
    requestCameraPermissionOverride: (((Boolean) -> Unit) -> Boolean)? = null,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val hasCameraFeature = remember(context) { LiveTextScannerCapabilityHelper.hasCameraHardware(context) }

    var cameraState by remember(
        request.requestId,
        hasCameraFeature,
        skipCameraBindingForTest,
        cameraPermissionGrantedOverride,
    ) {
        val permissionGranted = cameraPermissionGrantedOverride
            ?: (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
                PackageManager.PERMISSION_GRANTED)
        mutableStateOf(
            when {
                skipCameraBindingForTest -> LiveTextCameraState.READY
                !hasCameraFeature -> LiveTextCameraState.UNAVAILABLE
                permissionGranted -> LiveTextCameraState.READY
                else -> LiveTextCameraState.CHECKING_PERMISSION
            },
        )
    }
    var detectedBlocks by remember(request.requestId) {
        mutableStateOf(LiveTextScannerPolicy.sortBlocksInReadingOrder(initialDetectedBlocks))
    }
    var isFrozen by remember(request.requestId) { mutableStateOf(false) }
    val pausedAtomic = remember(request.requestId) { AtomicBoolean(false) }
    val deliveredOnce = remember(request.requestId) { AtomicBoolean(false) }

    fun deliverOnce(payload: LiveTextScanResultPayload) {
        if (!deliveredOnce.compareAndSet(false, true)) return
        pausedAtomic.set(true)
        detectedBlocks = emptyList()
        onComplete(payload)
    }

    fun handleCameraPermissionResult(granted: Boolean) {
        when (
            val decision = LiveTextScannerPolicy.evaluatePostAuthorization(
                isTornDown = deliveredOnce.get(),
                activeRequestId = request.requestId,
                expectedRequestId = request.requestId,
                isLocked = isLocked,
                isBusyWithOtherModal = false,
                cameraAccessGranted = granted,
                isScannerAvailable = hasCameraFeature,
            )
        ) {
            LiveTextPostAuthDecision.Present -> {
                cameraState = LiveTextCameraState.READY
            }

            is LiveTextPostAuthDecision.Cancel -> {
                when (decision.reason) {
                    LiveTextScanCancelReason.DENIED -> {
                        cameraState = LiveTextCameraState.PERMISSION_DENIED
                    }

                    LiveTextScanCancelReason.UNAVAILABLE -> {
                        cameraState = LiveTextCameraState.UNAVAILABLE
                    }

                    else -> deliverOnce(
                        LiveTextScanResultPayload.cancelled(request.requestId, decision.reason),
                    )
                }
            }

            LiveTextPostAuthDecision.DropStale -> Unit
        }
    }

    val cameraPermissionLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.PERMISSION_PROMPT,
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        handleCameraPermissionResult(granted)
    }

    LaunchedEffect(isLocked) {
        if (isLocked) {
            deliverOnce(
                LiveTextScanResultPayload.cancelled(
                    requestId = request.requestId,
                    reason = LiveTextScanCancelReason.LOCKED,
                ),
            )
        }
    }

    LaunchedEffect(cameraState, isLocked, requestCameraPermissionOverride) {
        if (!isLocked && !skipCameraBindingForTest && cameraState == LiveTextCameraState.CHECKING_PERMISSION) {
            val launched = if (requestCameraPermissionOverride != null) {
                requestCameraPermissionOverride(::handleCameraPermissionResult)
            } else {
                cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
            }
            if (!launched && !isLocked) {
                cameraState = LiveTextCameraState.PERMISSION_DENIED
            }
        }
    }

    LaunchedEffect(isFrozen) {
        pausedAtomic.set(isFrozen || deliveredOnce.get())
    }

    BackHandler(enabled = true) {
        val reason = when (cameraState) {
            LiveTextCameraState.PERMISSION_DENIED -> LiveTextScanCancelReason.DENIED
            LiveTextCameraState.UNAVAILABLE -> LiveTextScanCancelReason.UNAVAILABLE
            else -> LiveTextScanCancelReason.USER
        }
        onHaptic(NativeHapticStyle.LIGHT)
        deliverOnce(LiveTextScanResultPayload.cancelled(request.requestId, reason))
    }

    fun captureBlocks(selectedBlocks: List<LiveTextDetectedBlock>) {
        if (isLocked || deliveredOnce.get()) return
        val ordered = LiveTextScannerPolicy.sortBlocksInReadingOrder(selectedBlocks)
        val cleaned = LiveTextScannerPolicy.cleanExtractedText(ordered.map { it.text })
        if (cleaned == null) {
            deliverOnce(LiveTextScanResultPayload.cancelled(request.requestId, LiveTextScanCancelReason.EMPTY))
            return
        }
        val kind = LiveTextScannerPolicy.aggregateKind(ordered)
        onHaptic(NativeHapticStyle.SUCCESS)
        deliverOnce(
            LiveTextScanResultPayload.done(
                requestId = request.requestId,
                mode = request.mode,
                kind = kind,
                text = cleaned.text,
                itemCount = cleaned.itemCount,
                truncated = cleaned.truncated,
                createdAt = Instant.now().toString(),
            ),
        )
    }

    Surface(
        modifier = modifier
            .fillMaxSize()
            .testTag("liveTextScanner.screen"),
        color = Color(0xFF0A0D12),
    ) {
        Box(modifier = Modifier.fillMaxSize()) {
            when (cameraState) {
                LiveTextCameraState.READY -> {
                    if (!skipCameraBindingForTest) {
                        CameraXLiveTextPreview(
                            mode = request.mode,
                            paused = pausedAtomic,
                            onBlocksDetected = { blocks ->
                                if (!isFrozen && !isLocked && !deliveredOnce.get()) {
                                    detectedBlocks = blocks
                                }
                            },
                            onCameraUnavailable = {
                                cameraState = LiveTextCameraState.UNAVAILABLE
                            },
                            modifier = Modifier.fillMaxSize(),
                        )
                    } else {
                        // Synthetic dark camera viewport backdrop for deterministic instrumented UI tests
                        Box(
                            modifier = Modifier
                                .fillMaxSize()
                                .background(Color(0xFF10151F))
                                .testTag("liveTextScanner.testViewport"),
                        )
                    }

                    // Viewfinder framing guide + chrome overlay
                    Column(
                        modifier = Modifier
                            .fillMaxSize()
                            .statusBarsPadding()
                            .navigationBarsPadding()
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        // Top translucent header pill
                        Surface(
                            shape = RoundedCornerShape(18.dp),
                            color = Color(0xCC0D1117),
                            border = BorderStroke(1.dp, Color.White.copy(alpha = 0.16f)),
                            modifier = Modifier
                                .widthIn(max = 560.dp)
                                .fillMaxWidth(),
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 10.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                IconButton(
                                    onClick = {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        deliverOnce(
                                            LiveTextScanResultPayload.cancelled(
                                                request.requestId,
                                                LiveTextScanCancelReason.USER,
                                            ),
                                        )
                                    },
                                    modifier = Modifier
                                        .pocketHoverAndFocusRing(shape = CircleShape, isDarkSurface = true)
                                        .testTag("liveTextScanner.cancelTopButton")
                                        .semantics { contentDescription = "Cancel Live Text scanner" },
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.Close,
                                        contentDescription = "Cancel",
                                        tint = Color.White,
                                    )
                                }

                                Column(
                                    modifier = Modifier.weight(1f),
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                    verticalArrangement = Arrangement.spacedBy(2.dp),
                                ) {
                                    Text(
                                        text = request.mode.headerTitle,
                                        style = MaterialTheme.typography.titleSmall,
                                        fontWeight = FontWeight.SemiBold,
                                        color = Color.White,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.testTag("liveTextScanner.title"),
                                    )
                                    Text(
                                        text = if (isFrozen) {
                                            "Paused · Tap a detected block or Capture All"
                                        } else {
                                            "On-device OCR · Zero disk persistence"
                                        },
                                        style = MaterialTheme.typography.labelSmall,
                                        color = Color.White.copy(alpha = 0.76f),
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }

                                IconButton(
                                    onClick = {
                                        onHaptic(NativeHapticStyle.SELECTION)
                                        isFrozen = !isFrozen
                                    },
                                    modifier = Modifier
                                        .pocketHoverAndFocusRing(shape = CircleShape, isDarkSurface = true)
                                        .testTag("liveTextScanner.freezeButton")
                                        .semantics {
                                            contentDescription = if (isFrozen) "Resume live scanning" else "Freeze frame"
                                        },
                                ) {
                                    Icon(
                                        imageVector = if (isFrozen) Icons.Rounded.PlayArrow else Icons.Rounded.Pause,
                                        contentDescription = if (isFrozen) "Resume" else "Freeze",
                                        tint = if (isFrozen) PocketColors.Ok else Color.White,
                                    )
                                }
                            }
                        }

                        Spacer(modifier = Modifier.weight(1f))

                        // Subtle framing guide in center of viewfinder
                        Box(
                            modifier = Modifier
                                .widthIn(max = 420.dp)
                                .fillMaxWidth(0.84f)
                                .height(132.dp)
                                .border(
                                    width = 1.5.dp,
                                    color = if (detectedBlocks.isNotEmpty()) {
                                        PocketColors.Accent.copy(alpha = 0.85f)
                                    } else {
                                        Color.White.copy(alpha = 0.48f)
                                    },
                                    shape = RoundedCornerShape(18.dp),
                                ),
                        )

                        Spacer(modifier = Modifier.weight(1f))

                        // Live detected text/barcode blocks tray (tap any block to insert immediately)
                        if (detectedBlocks.isNotEmpty()) {
                            Surface(
                                shape = RoundedCornerShape(18.dp),
                                color = Color(0xDE0D1117),
                                border = BorderStroke(1.dp, Color.White.copy(alpha = 0.16f)),
                                modifier = Modifier
                                    .widthIn(max = 560.dp)
                                    .fillMaxWidth()
                                    .padding(bottom = 10.dp)
                                    .testTag("liveTextScanner.detectedList"),
                            ) {
                                Column(modifier = Modifier.fillMaxWidth()) {
                                    Text(
                                        text = "Tap a block to insert (${detectedBlocks.size} detected)",
                                        style = MaterialTheme.typography.labelSmall,
                                        fontWeight = FontWeight.SemiBold,
                                        color = Color.White.copy(alpha = 0.72f),
                                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 8.dp),
                                    )
                                    LazyColumn(
                                        contentPadding = PaddingValues(start = 10.dp, end = 10.dp, bottom = 10.dp),
                                        verticalArrangement = Arrangement.spacedBy(6.dp),
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .heightIn(max = 168.dp),
                                    ) {
                                        itemsIndexed(
                                            items = detectedBlocks,
                                            key = { idx, item -> "${item.id}_$idx" },
                                        ) { index, block ->
                                            Surface(
                                                shape = RoundedCornerShape(12.dp),
                                                color = Color.White.copy(alpha = 0.10f),
                                                border = BorderStroke(1.dp, Color.White.copy(alpha = 0.14f)),
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .clip(RoundedCornerShape(12.dp))
                                                    .pocketHoverAndFocusRing(
                                                        shape = RoundedCornerShape(12.dp),
                                                        isDarkSurface = true,
                                                    )
                                                    .clickable(role = Role.Button) {
                                                        captureBlocks(listOf(block))
                                                    }
                                                    .testTag("liveTextScanner.block.$index"),
                                            ) {
                                                Row(
                                                    modifier = Modifier
                                                        .fillMaxWidth()
                                                        .padding(horizontal = 12.dp, vertical = 9.dp),
                                                    verticalAlignment = Alignment.CenterVertically,
                                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                                ) {
                                                    Icon(
                                                        imageVector = if (block.kind == LiveTextRecognizedKind.BARCODE) {
                                                            Icons.Rounded.QrCode2
                                                        } else {
                                                            Icons.Rounded.TextFields
                                                        },
                                                        contentDescription = null,
                                                        tint = PocketColors.Accent,
                                                        modifier = Modifier.size(16.dp),
                                                    )
                                                    Text(
                                                        text = block.text.replace('\n', ' '),
                                                        style = MaterialTheme.typography.bodySmall,
                                                        fontFamily = FontFamily.Monospace,
                                                        color = Color.White,
                                                        maxLines = 2,
                                                        overflow = TextOverflow.Ellipsis,
                                                        modifier = Modifier.weight(1f),
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        } else {
                            Surface(
                                shape = RoundedCornerShape(14.dp),
                                color = Color(0xBF0D1117),
                                modifier = Modifier
                                    .padding(bottom = 10.dp)
                                    .testTag("liveTextScanner.hintPill"),
                            ) {
                                Text(
                                    text = "Point camera at text, code, stack traces, or QR codes…",
                                    style = MaterialTheme.typography.labelMedium,
                                    color = Color.White.copy(alpha = 0.86f),
                                    textAlign = TextAlign.Center,
                                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 9.dp),
                                )
                            }
                        }

                        // Bottom translucent action pill: Cancel + Capture All (N)
                        Surface(
                            shape = RoundedCornerShape(22.dp),
                            color = Color(0xD90D1117),
                            border = BorderStroke(1.dp, Color.White.copy(alpha = 0.18f)),
                            modifier = Modifier.widthIn(max = 560.dp),
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                OutlinedButton(
                                    onClick = {
                                        onHaptic(NativeHapticStyle.LIGHT)
                                        deliverOnce(
                                            LiveTextScanResultPayload.cancelled(
                                                request.requestId,
                                                LiveTextScanCancelReason.USER,
                                            ),
                                        )
                                    },
                                    shape = CircleShape,
                                    border = BorderStroke(1.dp, Color.White.copy(alpha = 0.45f)),
                                    modifier = Modifier
                                        .pocketHoverAndFocusRing(shape = CircleShape, isDarkSurface = true)
                                        .testTag("liveTextScanner.cancelButton"),
                                ) {
                                    Text(
                                        text = "Cancel",
                                        color = Color.White,
                                        fontWeight = FontWeight.SemiBold,
                                    )
                                }

                                Button(
                                    onClick = { captureBlocks(detectedBlocks) },
                                    enabled = detectedBlocks.isNotEmpty() && !isLocked,
                                    shape = CircleShape,
                                    colors = ButtonDefaults.buttonColors(
                                        containerColor = PocketColors.Accent,
                                        contentColor = PocketColors.OnAccent,
                                        disabledContainerColor = PocketColors.Accent.copy(alpha = 0.35f),
                                        disabledContentColor = Color.White.copy(alpha = 0.55f),
                                    ),
                                    modifier = Modifier
                                        .pocketHoverAndFocusRing(
                                            shape = CircleShape,
                                            isDarkSurface = true,
                                            enabled = detectedBlocks.isNotEmpty() && !isLocked,
                                        )
                                        .testTag("liveTextScanner.captureAllButton"),
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.CheckCircle,
                                        contentDescription = null,
                                        modifier = Modifier.size(16.dp),
                                    )
                                    Spacer(modifier = Modifier.width(6.dp))
                                    Text(
                                        text = if (detectedBlocks.isNotEmpty()) {
                                            "Capture All (${detectedBlocks.size})"
                                        } else {
                                            "Capture All"
                                        },
                                        fontWeight = FontWeight.SemiBold,
                                    )
                                }
                            }
                        }
                    }
                }

                LiveTextCameraState.CHECKING_PERMISSION -> {
                    LiveTextStatusFallback(
                        icon = Icons.Rounded.CameraAlt,
                        title = "Requesting camera access…",
                        message = "Live Text OCR runs strictly on device and never saves frames or recognized text to disk.",
                        showSettingsButton = false,
                        onOpenSettings = {},
                        onCancel = {
                            deliverOnce(
                                LiveTextScanResultPayload.cancelled(
                                    request.requestId,
                                    LiveTextScanCancelReason.USER,
                                ),
                            )
                        },
                    )
                }

                LiveTextCameraState.PERMISSION_DENIED -> {
                    LiveTextStatusFallback(
                        icon = Icons.Rounded.CameraAlt,
                        title = "Camera access needed",
                        message = "Enable Camera access for PocketAgent in Android Settings to scan Live Text on device.",
                        showSettingsButton = true,
                        onOpenSettings = {
                            try {
                                (context.applicationContext as? PocketAgentApplication)
                                    ?.appLockManager
                                    ?.markOneShotExternalActivityLaunched()
                                val intent = Intent(
                                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                                    Uri.fromParts("package", context.packageName, null),
                                )
                                context.startActivity(intent)
                            } catch (_: Exception) {
                            }
                        },
                        onCancel = {
                            deliverOnce(
                                LiveTextScanResultPayload.cancelled(
                                    request.requestId,
                                    LiveTextScanCancelReason.DENIED,
                                ),
                            )
                        },
                    )
                }

                LiveTextCameraState.UNAVAILABLE -> {
                    LiveTextStatusFallback(
                        icon = Icons.Rounded.DocumentScanner,
                        title = "Camera unavailable",
                        message = "No active camera is available for Live Text OCR on this device right now.",
                        showSettingsButton = false,
                        onOpenSettings = {},
                        onCancel = {
                            deliverOnce(
                                LiveTextScanResultPayload.cancelled(
                                    request.requestId,
                                    LiveTextScanCancelReason.UNAVAILABLE,
                                ),
                            )
                        },
                    )
                }
            }
        }
    }
}

@Composable
private fun LiveTextStatusFallback(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    title: String,
    message: String,
    showSettingsButton: Boolean,
    onOpenSettings: () -> Unit,
    onCancel: () -> Unit,
) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .statusBarsPadding()
            .navigationBarsPadding()
            .padding(24.dp)
            .testTag("liveTextScanner.fallback"),
        contentAlignment = Alignment.Center,
    ) {
        Surface(
            shape = RoundedCornerShape(20.dp),
            color = Color(0xFF151A22),
            border = BorderStroke(1.dp, Color.White.copy(alpha = 0.16f)),
            modifier = Modifier
                .widthIn(max = 420.dp)
                .fillMaxWidth(),
        ) {
            Column(
                modifier = Modifier.padding(22.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    tint = PocketColors.Accent,
                    modifier = Modifier.size(40.dp),
                )
                Text(
                    text = title,
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = Color.White,
                    textAlign = TextAlign.Center,
                )
                Text(
                    text = message,
                    style = MaterialTheme.typography.bodySmall,
                    color = Color.White.copy(alpha = 0.78f),
                    textAlign = TextAlign.Center,
                )
                Row(
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    modifier = Modifier.padding(top = 6.dp),
                ) {
                    OutlinedButton(
                        onClick = onCancel,
                        shape = CircleShape,
                        border = BorderStroke(1.dp, Color.White.copy(alpha = 0.45f)),
                        modifier = Modifier
                            .pocketHoverAndFocusRing(shape = CircleShape, isDarkSurface = true)
                            .testTag("liveTextScanner.cancelButton"),
                    ) {
                        Text("Close", color = Color.White)
                    }
                    if (showSettingsButton) {
                        Button(
                            onClick = onOpenSettings,
                            shape = CircleShape,
                            colors = ButtonDefaults.buttonColors(
                                containerColor = PocketColors.Accent,
                                contentColor = PocketColors.OnAccent,
                            ),
                            modifier = Modifier
                                .pocketHoverAndFocusRing(shape = CircleShape, isDarkSurface = true)
                                .testTag("liveTextScanner.settingsButton"),
                        ) {
                            Text("Open Settings")
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalGetImage::class)
@Composable
private fun CameraXLiveTextPreview(
    mode: LiveTextScanMode,
    paused: AtomicBoolean,
    onBlocksDetected: (List<LiveTextDetectedBlock>) -> Unit,
    onCameraUnavailable: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val mainExecutor = remember(context) { ContextCompat.getMainExecutor(context) }
    val analysisExecutor = remember { Executors.newSingleThreadExecutor() }

    val textRecognizer: TextRecognizer? = remember(mode) {
        if (mode.includesText) {
            TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)
        } else {
            null
        }
    }
    val barcodeScanner: BarcodeScanner? = remember(mode) {
        if (mode.includesBarcode) {
            val options = BarcodeScannerOptions.Builder()
                .setBarcodeFormats(Barcode.FORMAT_ALL_FORMATS)
                .build()
            BarcodeScanning.getClient(options)
        } else {
            null
        }
    }

    val lastUiUpdateMs = remember { AtomicLong(0L) }
    var boundProvider by remember { mutableStateOf<ProcessCameraProvider?>(null) }

    DisposableEffect(textRecognizer, barcodeScanner) {
        onDispose {
            try {
                boundProvider?.unbindAll()
            } catch (_: Exception) {
            }
            try {
                textRecognizer?.close()
            } catch (_: Exception) {
            }
            try {
                barcodeScanner?.close()
            } catch (_: Exception) {
            }
            analysisExecutor.shutdown()
        }
    }

    AndroidView(
        modifier = modifier,
        factory = { viewContext ->
            val previewView = PreviewView(viewContext).apply {
                implementationMode = PreviewView.ImplementationMode.COMPATIBLE
                scaleType = PreviewView.ScaleType.FILL_CENTER
            }
            val providerFuture = ProcessCameraProvider.getInstance(viewContext)
            providerFuture.addListener(
                {
                    try {
                        val cameraProvider = providerFuture.get()
                        boundProvider = cameraProvider
                        val preview = Preview.Builder().build().also {
                            it.surfaceProvider = previewView.surfaceProvider
                        }
                        val analysis = ImageAnalysis.Builder()
                            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                            .build()
                        analysis.setAnalyzer(analysisExecutor) { imageProxy ->
                            if (paused.get()) {
                                imageProxy.close()
                                return@setAnalyzer
                            }
                            val now = SystemClock.elapsedRealtime()
                            if ((now - lastUiUpdateMs.get()) < 220L) {
                                imageProxy.close()
                                return@setAnalyzer
                            }
                            val mediaImage = imageProxy.image
                            if (mediaImage == null) {
                                imageProxy.close()
                                return@setAnalyzer
                            }
                            val inputImage = InputImage.fromMediaImage(
                                mediaImage,
                                imageProxy.imageInfo.rotationDegrees,
                            )

                            val textTask: Task<Text>? = textRecognizer?.process(inputImage)
                            val barcodeTask: Task<List<Barcode>>? = barcodeScanner?.process(inputImage)
                            val activeTasks = listOfNotNull<Task<*>>(textTask, barcodeTask)
                            if (activeTasks.isEmpty()) {
                                imageProxy.close()
                                return@setAnalyzer
                            }

                            Tasks.whenAllComplete(activeTasks)
                                .addOnCompleteListener {
                                    try {
                                        if (!paused.get()) {
                                            val blocks = extractDetectedBlocks(
                                                textResult = if (textTask?.isSuccessful == true) textTask.result else null,
                                                barcodeResults = if (barcodeTask?.isSuccessful == true) barcodeTask.result else null,
                                            )
                                            lastUiUpdateMs.set(SystemClock.elapsedRealtime())
                                            mainExecutor.execute {
                                                if (!paused.get()) {
                                                    onBlocksDetected(blocks)
                                                }
                                            }
                                        }
                                    } finally {
                                        imageProxy.close()
                                    }
                                }
                        }

                        cameraProvider.unbindAll()
                        val selector = when {
                            cameraProvider.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA) ->
                                CameraSelector.DEFAULT_BACK_CAMERA

                            cameraProvider.hasCamera(CameraSelector.DEFAULT_FRONT_CAMERA) ->
                                CameraSelector.DEFAULT_FRONT_CAMERA

                            else -> {
                                onCameraUnavailable()
                                return@addListener
                            }
                        }
                        cameraProvider.bindToLifecycle(lifecycleOwner, selector, preview, analysis)
                    } catch (_: Exception) {
                        onCameraUnavailable()
                    }
                },
                mainExecutor,
            )
            previewView
        },
    )
}

/** Converts ML Kit Text Recognition v2 + Barcode results into sorted, bounded in-memory blocks. */
internal fun extractDetectedBlocks(
    textResult: Text?,
    barcodeResults: List<Barcode>?,
): List<LiveTextDetectedBlock> {
    val collected = mutableListOf<LiveTextDetectedBlock>()

    if (textResult != null) {
        textResult.textBlocks.forEachIndexed { idx, block ->
            val cleaned = LiveTextScannerPolicy.cleanExtractedText(listOf(block.text))
            if (cleaned != null) {
                val rect = block.boundingBox
                collected.add(
                    LiveTextDetectedBlock(
                        id = "txt_$idx",
                        kind = LiveTextRecognizedKind.TEXT,
                        text = cleaned.text,
                        sortY = rect?.top?.toFloat() ?: (idx * 24f),
                        sortX = rect?.left?.toFloat() ?: 0f,
                    ),
                )
            }
        }
    }

    if (barcodeResults != null) {
        barcodeResults.forEachIndexed { idx, barcode ->
            val raw = barcode.rawValue ?: return@forEachIndexed
            val cleaned = LiveTextScannerPolicy.cleanExtractedText(listOf(raw)) ?: return@forEachIndexed
            val rect = barcode.boundingBox
            collected.add(
                LiveTextDetectedBlock(
                    id = "bc_$idx",
                    kind = LiveTextRecognizedKind.BARCODE,
                    text = cleaned.text,
                    sortY = rect?.top?.toFloat() ?: ((collected.size + idx) * 24f),
                    sortX = rect?.left?.toFloat() ?: 0f,
                ),
            )
        }
    }

    return LiveTextScannerPolicy.sortBlocksInReadingOrder(collected)
        .take(LiveTextScanLimits.MAX_ITEMS)
}
