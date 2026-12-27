package com.shifamily.pocketagent.ui.onboarding

import android.Manifest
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
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.CameraAlt
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.EditNote
import androidx.compose.material.icons.rounded.QrCodeScanner
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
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
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.mlkit.vision.barcode.BarcodeScannerOptions
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.common.InputImage
import com.shifamily.pocketagent.core.ExpectedExternalActivityKind
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.QRPairingParseResult
import com.shifamily.pocketagent.core.QRPairingParser
import com.shifamily.pocketagent.core.QRPairingPayload
import com.shifamily.pocketagent.security.rememberAppLockAwareLauncherForActivityResult
import com.shifamily.pocketagent.ui.theme.PocketColors
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

private enum class QRScannerCameraState {
    CHECKING,
    READY,
    PERMISSION_DENIED,
    UNAVAILABLE,
}

/**
 * Zero-secret QR code scanner screen (PA-384, mirroring iOS PA-357 `QRPairingScannerView`).
 *
 * Uses CameraX (`PreviewView` + `ImageAnalysis`) paired with the bundled on-device ML Kit
 * Barcode scanner (`Barcode.FORMAT_QR_CODE`, zero network model downloads) plus an always-available
 * manual paste fallback for emulators or devices without cameras.
 *
 * Every candidate string — whether scanned by CameraX or pasted manually — is strictly validated
 * through [QRPairingParser.parse] before returning [QRPairingPayload] to `ServerOnboardingScreen`.
 * Zero secrets/tokens/cookies are ever accepted or logged.
 */
@Composable
fun QRPairingScannerScreen(
    onScanned: (QRPairingPayload) -> Unit,
    onCancel: () -> Unit,
    onHaptic: (NativeHapticStyle) -> Unit = {},
    startInManualMode: Boolean = false,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val hasCameraFeature = remember(context) {
        context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)
    }

    var cameraState by remember(hasCameraFeature) {
        mutableStateOf(
            when {
                !hasCameraFeature -> QRScannerCameraState.UNAVAILABLE
                ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
                    PackageManager.PERMISSION_GRANTED -> QRScannerCameraState.READY

                else -> QRScannerCameraState.CHECKING
            },
        )
    }
    var preferManualEntry by remember { mutableStateOf(startInManualMode) }
    var scanError by remember { mutableStateOf<String?>(null) }
    var manualPairUri by remember { mutableStateOf("") }
    val scannerPaused = remember { AtomicBoolean(false) }

    val cameraPermissionLauncher = rememberAppLockAwareLauncherForActivityResult(
        kind = ExpectedExternalActivityKind.PERMISSION_PROMPT,
        contract = ActivityResultContracts.RequestPermission(),
    ) { granted ->
        cameraState = if (granted) {
            QRScannerCameraState.READY
        } else {
            QRScannerCameraState.PERMISSION_DENIED
        }
    }

    LaunchedEffect(cameraState, preferManualEntry) {
        if (!preferManualEntry && cameraState == QRScannerCameraState.CHECKING) {
            cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
        }
    }

    BackHandler(enabled = true) {
        onCancel()
    }

    fun handleCandidatePayload(raw: String) {
        when (val result = QRPairingParser.parse(raw)) {
            is QRPairingParseResult.Success -> {
                scanError = null
                scannerPaused.set(true)
                onHaptic(NativeHapticStyle.SUCCESS)
                onScanned(result.payload)
            }

            is QRPairingParseResult.Failure -> {
                onHaptic(NativeHapticStyle.ERROR)
                scanError = result.error.userMessage
            }
        }
    }

    Surface(
        modifier = modifier
            .fillMaxSize()
            .testTag("qrScanner.view"),
        color = PocketColors.Elevated,
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .imePadding(),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(PocketColors.Background)
                    .padding(horizontal = 8.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                IconButton(
                    onClick = onCancel,
                    modifier = Modifier
                        .testTag("qrScanner.cancelButton")
                        .semantics { contentDescription = "Cancel QR scanner" },
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = "Cancel",
                        tint = PocketColors.Text,
                    )
                }

                Text(
                    text = "Scan Desktop QR",
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = PocketColors.Text,
                )

                if (cameraState == QRScannerCameraState.READY) {
                    TextButton(
                        onClick = {
                            scanError = null
                            preferManualEntry = !preferManualEntry
                        },
                        modifier = Modifier.testTag("qrScanner.toggleManualButton"),
                    ) {
                        Text(
                            text = if (preferManualEntry) "Camera" else "Paste URI",
                            fontWeight = FontWeight.SemiBold,
                            color = PocketColors.Accent,
                        )
                    }
                } else {
                    Spacer(modifier = Modifier.width(48.dp))
                }
            }
            HorizontalDivider(color = PocketColors.Border)

            when {
                preferManualEntry -> ManualPairingFallback(
                    icon = Icons.Rounded.EditNote,
                    title = "Paste Desktop Pairing Link",
                    message = "Copy the zero-secret pocketagent://pair link from Desktop Settings → Approve a device and paste it below.",
                    manualPairUri = manualPairUri,
                    onManualPairUriChange = {
                        manualPairUri = it
                        scanError = null
                    },
                    scanError = scanError,
                    showSettingsButton = false,
                    onSubmit = { handleCandidatePayload(manualPairUri) },
                    onOpenSettings = {},
                )

                cameraState == QRScannerCameraState.READY -> {
                    Box(modifier = Modifier.fillMaxSize()) {
                        CameraXBarcodePreview(
                            paused = scannerPaused,
                            onBarcodeRawValue = { raw -> handleCandidatePayload(raw) },
                            onCameraUnavailable = {
                                cameraState = QRScannerCameraState.UNAVAILABLE
                            },
                            modifier = Modifier.fillMaxSize(),
                        )

                        Column(
                            modifier = Modifier
                                .fillMaxSize()
                                .padding(20.dp),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.Center,
                        ) {
                            Spacer(modifier = Modifier.weight(1f))

                            Box(
                                modifier = Modifier
                                    .size(240.dp)
                                    .border(
                                        width = 2.5.dp,
                                        color = Color.White.copy(alpha = 0.92f),
                                        shape = RoundedCornerShape(20.dp),
                                    ),
                            )

                            Spacer(modifier = Modifier.height(18.dp))

                            Surface(
                                shape = RoundedCornerShape(14.dp),
                                color = Color.Black.copy(alpha = 0.72f),
                                modifier = Modifier.widthIn(max = 380.dp),
                            ) {
                                Column(
                                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                    verticalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    Text(
                                        text = "Point camera at the QR code in PocketAgent Desktop Settings",
                                        style = MaterialTheme.typography.bodyMedium,
                                        fontWeight = FontWeight.SemiBold,
                                        color = Color.White,
                                        textAlign = TextAlign.Center,
                                    )
                                    Text(
                                        text = "QR contains only the server URL — zero tokens or cookies.",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = Color.White.copy(alpha = 0.82f),
                                        textAlign = TextAlign.Center,
                                    )
                                }
                            }

                            scanError?.let { err ->
                                Spacer(modifier = Modifier.height(12.dp))
                                Surface(
                                    shape = RoundedCornerShape(12.dp),
                                    color = PocketColors.Danger.copy(alpha = 0.94f),
                                    modifier = Modifier
                                        .widthIn(max = 380.dp)
                                        .testTag("qrScanner.errorBanner"),
                                ) {
                                    Row(
                                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.WarningAmber,
                                            contentDescription = null,
                                            tint = Color.Yellow,
                                            modifier = Modifier.size(18.dp),
                                        )
                                        Text(
                                            text = err,
                                            style = MaterialTheme.typography.labelMedium,
                                            color = Color.White,
                                        )
                                    }
                                }
                            }

                            Spacer(modifier = Modifier.weight(1f))

                            OutlinedButton(
                                onClick = {
                                    scanError = null
                                    preferManualEntry = true
                                },
                                shape = RoundedCornerShape(12.dp),
                                border = BorderStroke(1.dp, Color.White.copy(alpha = 0.7f)),
                                modifier = Modifier.testTag("qrScanner.switchToManualButton"),
                            ) {
                                Text(
                                    text = "Paste pairing link instead",
                                    color = Color.White,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                        }
                    }
                }

                cameraState == QRScannerCameraState.PERMISSION_DENIED -> ManualPairingFallback(
                    icon = Icons.Rounded.CameraAlt,
                    title = "Camera access needed",
                    message = "Allow camera access in Android Settings to scan the desktop pairing QR code, or paste the pocketagent://pair link below.",
                    manualPairUri = manualPairUri,
                    onManualPairUriChange = {
                        manualPairUri = it
                        scanError = null
                    },
                    scanError = scanError,
                    showSettingsButton = true,
                    onSubmit = { handleCandidatePayload(manualPairUri) },
                    onOpenSettings = {
                        try {
                            (context.applicationContext as? com.shifamily.pocketagent.PocketAgentApplication)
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
                )

                else -> ManualPairingFallback(
                    icon = Icons.Rounded.QrCodeScanner,
                    title = "Camera unavailable",
                    message = "No active camera is available right now. Paste the zero-secret pocketagent://pair URI from Desktop Settings below to pair.",
                    manualPairUri = manualPairUri,
                    onManualPairUriChange = {
                        manualPairUri = it
                        scanError = null
                    },
                    scanError = scanError,
                    showSettingsButton = false,
                    onSubmit = { handleCandidatePayload(manualPairUri) },
                    onOpenSettings = {},
                )
            }
        }
    }
}

@Composable
private fun ManualPairingFallback(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    title: String,
    message: String,
    manualPairUri: String,
    onManualPairUriChange: (String) -> Unit,
    scanError: String?,
    showSettingsButton: Boolean,
    onSubmit: () -> Unit,
    onOpenSettings: () -> Unit,
) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(20.dp),
        contentAlignment = Alignment.TopCenter,
    ) {
        Column(
            modifier = Modifier
                .widthIn(max = 460.dp)
                .fillMaxWidth(),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Spacer(modifier = Modifier.height(12.dp))
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = PocketColors.Accent,
                modifier = Modifier.size(44.dp),
            )
            Text(
                text = title,
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.SemiBold,
                color = PocketColors.Text,
            )
            Text(
                text = message,
                style = MaterialTheme.typography.bodySmall,
                color = PocketColors.TextDim,
                textAlign = TextAlign.Center,
            )

            Surface(
                shape = RoundedCornerShape(16.dp),
                color = PocketColors.Background,
                border = BorderStroke(1.dp, PocketColors.Border),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(
                    modifier = Modifier.padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text(
                        text = "Pairing URI",
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = FontWeight.SemiBold,
                        color = PocketColors.Text,
                    )
                    OutlinedTextField(
                        value = manualPairUri,
                        onValueChange = onManualPairUriChange,
                        placeholder = {
                            Text(
                                "pocketagent://pair?url=https%3A%2F%2F...",
                                color = PocketColors.TextDim,
                            )
                        },
                        singleLine = true,
                        isError = scanError != null,
                        keyboardOptions = KeyboardOptions(
                            keyboardType = KeyboardType.Uri,
                            imeAction = ImeAction.Done,
                            autoCorrectEnabled = false,
                            capitalization = KeyboardCapitalization.None,
                        ),
                        keyboardActions = KeyboardActions(onDone = { onSubmit() }),
                        colors = OutlinedTextFieldDefaults.colors(
                            focusedBorderColor = PocketColors.Accent,
                            unfocusedBorderColor = PocketColors.BorderStrong,
                            errorBorderColor = PocketColors.Danger,
                        ),
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier
                            .fillMaxWidth()
                            .testTag("qrScanner.manualInput")
                            .semantics { contentDescription = "Pairing URI" },
                    )

                    scanError?.let { err ->
                        Text(
                            text = err,
                            style = MaterialTheme.typography.bodySmall,
                            color = PocketColors.Danger,
                            modifier = Modifier.testTag("qrScanner.errorBanner"),
                        )
                    }

                    Button(
                        onClick = onSubmit,
                        enabled = manualPairUri.isNotBlank(),
                        shape = RoundedCornerShape(12.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = PocketColors.Accent,
                            contentColor = PocketColors.OnAccent,
                        ),
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(48.dp)
                            .testTag("qrScanner.manualSubmit"),
                    ) {
                        Text(
                            text = "Validate Pairing Link",
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                }
            }

            if (showSettingsButton) {
                OutlinedButton(
                    onClick = onOpenSettings,
                    shape = RoundedCornerShape(12.dp),
                    border = BorderStroke(1.dp, PocketColors.BorderStrong),
                ) {
                    Text("Open Android Settings", color = PocketColors.Text)
                }
            }
        }
    }
}

@OptIn(ExperimentalGetImage::class)
@Composable
private fun CameraXBarcodePreview(
    paused: AtomicBoolean,
    onBarcodeRawValue: (String) -> Unit,
    onCameraUnavailable: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val mainExecutor = remember(context) { ContextCompat.getMainExecutor(context) }
    val analysisExecutor = remember { Executors.newSingleThreadExecutor() }
    val barcodeScanner = remember {
        val options = BarcodeScannerOptions.Builder()
            .setBarcodeFormats(Barcode.FORMAT_QR_CODE)
            .build()
        BarcodeScanning.getClient(options)
    }
    val lastRejectedRaw = remember { AtomicReference<String?>(null) }
    val lastRejectedAtMs = remember { AtomicLong(0L) }
    var boundProvider by remember { mutableStateOf<ProcessCameraProvider?>(null) }

    DisposableEffect(Unit) {
        onDispose {
            try {
                boundProvider?.unbindAll()
            } catch (_: Exception) {
            }
            try {
                barcodeScanner.close()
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
                            val mediaImage = imageProxy.image
                            if (mediaImage == null) {
                                imageProxy.close()
                                return@setAnalyzer
                            }
                            val inputImage = InputImage.fromMediaImage(
                                mediaImage,
                                imageProxy.imageInfo.rotationDegrees,
                            )
                            barcodeScanner.process(inputImage)
                                .addOnSuccessListener { barcodes ->
                                    if (paused.get()) return@addOnSuccessListener
                                    val raw = barcodes.firstNotNullOfOrNull { it.rawValue }
                                        ?: return@addOnSuccessListener
                                    val now = SystemClock.elapsedRealtime()
                                    if (lastRejectedRaw.get() == raw && (now - lastRejectedAtMs.get()) < 1_500L) {
                                        return@addOnSuccessListener
                                    }
                                    lastRejectedRaw.set(raw)
                                    lastRejectedAtMs.set(now)
                                    mainExecutor.execute {
                                        if (!paused.get()) {
                                            onBarcodeRawValue(raw)
                                        }
                                    }
                                }
                                .addOnCompleteListener {
                                    imageProxy.close()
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
