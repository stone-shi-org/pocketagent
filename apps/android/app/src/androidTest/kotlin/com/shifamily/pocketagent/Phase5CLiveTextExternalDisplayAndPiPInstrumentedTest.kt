package com.shifamily.pocketagent

import android.Manifest
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.google.android.gms.tasks.Tasks
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import com.shifamily.pocketagent.core.DeviceLayoutKind
import com.shifamily.pocketagent.core.ExternalDisplayBoundsInput
import com.shifamily.pocketagent.core.ExternalDisplayLayout
import com.shifamily.pocketagent.core.LiveTextDetectedBlock
import com.shifamily.pocketagent.core.LiveTextRecognizedKind
import com.shifamily.pocketagent.core.LiveTextScanCancelReason
import com.shifamily.pocketagent.core.LiveTextScanMode
import com.shifamily.pocketagent.core.LiveTextScanRequest
import com.shifamily.pocketagent.core.LiveTextScanResultPayload
import com.shifamily.pocketagent.core.LiveTextScannerPolicy
import com.shifamily.pocketagent.core.NativeApprovalAgentKind
import com.shifamily.pocketagent.core.PiPRemoteActionKind
import com.shifamily.pocketagent.core.PiPStatusPhase
import com.shifamily.pocketagent.core.PiPStatusSourceKind
import com.shifamily.pocketagent.core.PiPStatusSyncPayload
import com.shifamily.pocketagent.pip.PiPStatusCoordinator
import com.shifamily.pocketagent.pip.PiPStatusScreen
import com.shifamily.pocketagent.scanner.LiveTextScannerScreen
import com.shifamily.pocketagent.scanner.extractDetectedBlocks
import com.shifamily.pocketagent.ui.layout.ExternalDisplayScaleWrapper
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

@RunWith(AndroidJUnit4::class)
class Phase5CLiveTextExternalDisplayAndPiPInstrumentedTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun mlKitTextRecognitionV2ExtractsInMemoryTextWithZeroDiskWrites() {
        val context = ApplicationProvider.getApplicationContext<android.content.Context>()
        val cacheBefore = context.cacheDir.listFiles()?.map { it.name }?.toSet().orEmpty()

        val bitmap = Bitmap.createBitmap(960, 280, Bitmap.Config.ARGB_8888)
        try {
            val canvas = Canvas(bitmap)
            canvas.drawColor(Color.WHITE)
            val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.BLACK
                textSize = 56f
                typeface = Typeface.MONOSPACE
            }
            canvas.drawText("POCKETAGENT 8787", 60f, 115f, paint)
            canvas.drawText("LIVE TEXT OCR OK", 60f, 205f, paint)

            val recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)
            try {
                val inputImage = InputImage.fromBitmap(bitmap, 0)
                val result = Tasks.await(recognizer.process(inputImage), 15L, TimeUnit.SECONDS)
                val blocks = extractDetectedBlocks(textResult = result, barcodeResults = null)
                assertTrue("Expected ML Kit v2 to detect at least 1 text block", blocks.isNotEmpty())
                val cleaned = LiveTextScannerPolicy.cleanExtractedText(blocks.map { it.text })
                assertNotNull(cleaned)
                val upper = cleaned!!.text.uppercase()
                assertTrue("Expected extracted OCR text to contain POCKETAGENT or 8787, got: $upper", upper.contains("POCKETAGENT") || upper.contains("8787"))
                assertTrue("Expected extracted OCR text to contain OCR or LIVE, got: $upper", upper.contains("OCR") || upper.contains("LIVE"))
            } finally {
                recognizer.close()
            }
        } finally {
            bitmap.recycle()
        }

        val cacheAfter = context.cacheDir.listFiles()?.map { it.name }?.toSet().orEmpty()
        assertEquals("Live Text OCR must not create cache files on disk", cacheBefore, cacheAfter)
    }

    @Test
    fun liveTextScannerScreenCapturesBlockCapturesAllCancelsAndLocksCleanly() {
        val sampleBlocks = listOf(
            LiveTextDetectedBlock("b2", LiveTextRecognizedKind.TEXT, "second line", sortY = 90f, sortX = 10f),
            LiveTextDetectedBlock("b1", LiveTextRecognizedKind.TEXT, "first line", sortY = 10f, sortX = 10f),
        )

        // 1. Capture All preserves reading order
        val captureAllResult = AtomicReference<LiveTextScanResultPayload?>(null)
        var locked by mutableStateOf(false)
        var req by mutableStateOf(LiveTextScanRequest(requestId = "lt_all_1", mode = LiveTextScanMode.ALL))

        composeRule.setContent {
            PocketAgentTheme {
                LiveTextScannerScreen(
                    request = req,
                    isLocked = locked,
                    onComplete = { captureAllResult.set(it) },
                    initialDetectedBlocks = sampleBlocks,
                    skipCameraBindingForTest = true,
                )
            }
        }

        composeRule.onNodeWithTag("liveTextScanner.screen").assertIsDisplayed()
        composeRule.onNodeWithTag("liveTextScanner.detectedList").assertIsDisplayed()
        composeRule.onNodeWithTag("liveTextScanner.captureAllButton").performClick()
        composeRule.waitForIdle()

        val allPayload = captureAllResult.get()
        assertNotNull(allPayload)
        assertEquals("done", allPayload!!.status)
        assertEquals("first line\nsecond line", allPayload.text)
        assertEquals(2, allPayload.itemCount)

        // 2. Cancel returns USER without mutating anything
        captureAllResult.set(null)
        composeRule.runOnUiThread {
            req = LiveTextScanRequest(requestId = "lt_cancel_2", mode = LiveTextScanMode.TEXT)
        }
        composeRule.waitForIdle()
        composeRule.onNodeWithTag("liveTextScanner.cancelButton").performClick()
        composeRule.waitForIdle()
        assertEquals("cancelled", captureAllResult.get()?.status)
        assertEquals(LiveTextScanCancelReason.USER, captureAllResult.get()?.reason)

        // 3. App Lock immediately cancels with LOCKED
        captureAllResult.set(null)
        composeRule.runOnUiThread {
            req = LiveTextScanRequest(requestId = "lt_lock_3", mode = LiveTextScanMode.ALL)
            locked = true
        }
        composeRule.waitUntil(timeoutMillis = 5_000L) {
            captureAllResult.get()?.reason == LiveTextScanCancelReason.LOCKED
        }
        assertEquals("cancelled", captureAllResult.get()?.status)
    }

    @Test
    fun liveTextScannerRealCameraXScreenOpensCleanlyAndCancelsWithoutCrash() {
        // Explicitly grant CAMERA so this test stays deterministic even when another suite
        // revoked CAMERA beforehand (avoiding an occluding OS permission dialog).
        val context = ApplicationProvider.getApplicationContext<android.content.Context>()
        InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(
            context.packageName,
            Manifest.permission.CAMERA,
        )

        val resultRef = AtomicReference<LiveTextScanResultPayload?>(null)
        composeRule.setContent {
            PocketAgentTheme {
                LiveTextScannerScreen(
                    request = LiveTextScanRequest(requestId = "lt_real_cam_1", mode = LiveTextScanMode.ALL),
                    isLocked = false,
                    onComplete = { resultRef.set(it) },
                    skipCameraBindingForTest = false,
                )
            }
        }

        composeRule.onNodeWithTag("liveTextScanner.screen").assertIsDisplayed()
        composeRule.waitUntil(timeoutMillis = 6_000L) {
            composeRule.onAllNodesWithTag("liveTextScanner.cancelButton").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithTag("liveTextScanner.cancelButton").performClick()
        composeRule.waitUntil(timeoutMillis = 5_000L) { resultRef.get() != null }
        assertEquals("cancelled", resultRef.get()?.status)
        assertTrue(
            "Expected USER, DENIED, or UNAVAILABLE cancel reason, got ${resultRef.get()?.reason}",
            resultRef.get()?.reason in setOf(
                LiveTextScanCancelReason.USER,
                LiveTextScanCancelReason.DENIED,
                LiveTextScanCancelReason.UNAVAILABLE,
            ),
        )
    }

    @Test
    fun liveTextScannerUngrantedPermissionShowsGracefulDeniedUiWithoutSystemDialog() {
        val resultRef = AtomicReference<LiveTextScanResultPayload?>(null)
        val permissionRequested = AtomicBoolean(false)
        var req by mutableStateOf(LiveTextScanRequest(requestId = "lt_ungranted_1", mode = LiveTextScanMode.ALL))
        var simulateLaunchBlocked by mutableStateOf(false)

        composeRule.setContent {
            PocketAgentTheme {
                LiveTextScannerScreen(
                    request = req,
                    isLocked = false,
                    onComplete = { resultRef.set(it) },
                    skipCameraBindingForTest = false,
                    cameraPermissionGrantedOverride = false,
                    requestCameraPermissionOverride = { onResult ->
                        permissionRequested.set(true)
                        if (simulateLaunchBlocked) {
                            false
                        } else {
                            onResult(false)
                            true
                        }
                    },
                )
            }
        }

        composeRule.waitUntil(timeoutMillis = 5_000L) {
            permissionRequested.get() &&
                composeRule.onAllNodesWithTag("liveTextScanner.fallback").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Camera access needed").assertIsDisplayed()
        composeRule.onNodeWithTag("liveTextScanner.settingsButton").assertIsDisplayed()
        composeRule.onNodeWithTag("liveTextScanner.cancelButton").performClick()
        composeRule.waitUntil(timeoutMillis = 5_000L) { resultRef.get() != null }
        assertEquals("cancelled", resultRef.get()?.status)
        assertEquals(LiveTextScanCancelReason.DENIED, resultRef.get()?.reason)

        // Also verify blocked/failed launcher launch degrades gracefully to PERMISSION_DENIED without hanging.
        resultRef.set(null)
        permissionRequested.set(false)
        composeRule.runOnUiThread {
            simulateLaunchBlocked = true
            req = LiveTextScanRequest(requestId = "lt_ungranted_blocked_2", mode = LiveTextScanMode.TEXT)
        }
        composeRule.waitUntil(timeoutMillis = 5_000L) {
            permissionRequested.get() &&
                composeRule.onAllNodesWithTag("liveTextScanner.settingsButton").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithText("Camera access needed").assertIsDisplayed()
        composeRule.onNodeWithTag("liveTextScanner.cancelButton").performClick()
        composeRule.waitUntil(timeoutMillis = 5_000L) { resultRef.get() != null }
        assertEquals("cancelled", resultRef.get()?.status)
        assertEquals(LiveTextScanCancelReason.DENIED, resultRef.get()?.reason)
    }

    @Test
    fun pipStatusCoordinatorAndScreenRenderCountsAndRedactOnIdleAndAppLock() {
        val context = ApplicationProvider.getApplicationContext<android.content.Context>()
        val coordinator = PiPStatusCoordinator(
            context = context,
            initialLocked = false,
            initialAppLockEnabled = false,
        )
        coordinator.setAuthenticated(true)
        coordinator.applyStatus(
            PiPStatusSyncPayload(
                activeKind = PiPStatusSourceKind.AGENT,
                agentKind = NativeApprovalAgentKind.CODING,
                phase = PiPStatusPhase.WAITING_APPROVAL,
                pendingApprovals = 1,
                runningAgents = 2,
                startedAtEpochSec = System.currentTimeMillis() / 1_000L - 30L,
            ),
        )
        coordinator.setInPictureInPictureMode(true)

        val activeState = coordinator.state.value
        assertTrue(activeState.canEnterPiP)
        assertTrue(activeState.canAutoEnterOnUserLeave)
        assertFalse(activeState.shouldExitPiP)
        assertEquals(
            listOf(PiPRemoteActionKind.OPEN_AGENTS, PiPRemoteActionKind.TOGGLE_VOICE),
            activeState.remoteActions().map { it.kind },
        )

        // Build real Android PictureInPictureParams without crashing
        val params = coordinator.buildPictureInPictureParams(context, activeState)
        assertNotNull(params)

        var renderedState by mutableStateOf(activeState)
        composeRule.setContent {
            PocketAgentTheme {
                PiPStatusScreen(state = renderedState)
            }
        }

        composeRule.onNodeWithTag("pipStatus.card").assertIsDisplayed()
        composeRule.onNodeWithTag("pipStatus.headline").assertTextContains("Approval Needed")
        composeRule.onNodeWithTag("pipStatus.runningCount").assertTextContains("2 running")
        composeRule.onNodeWithTag("pipStatus.approvalCount").assertTextContains("1 approval")

        // Transition to idle -> immediate redaction + shouldExitPiP + empty actions
        coordinator.applyStatus(PiPStatusSyncPayload.IDLE)
        val idleState = coordinator.state.value
        assertTrue(idleState.shouldExitPiP)
        assertTrue(idleState.remoteActions().isEmpty())
        composeRule.runOnUiThread { renderedState = idleState }
        composeRule.waitUntil(timeoutMillis = 4_000L) {
            composeRule.onAllNodesWithTag("pipStatus.redactedPlaceholder").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithTag("pipStatus.subtitle").assertTextContains("Idle")

        // Restore active then engage App Lock -> immediate redaction + shouldExitPiP + FLAG_SECURE safety
        coordinator.applyNavCounts(runningAgents = 3, pendingApprovals = 2, isHub = false)
        coordinator.setAppLockState(isEnabled = true, isLocked = true)
        val lockedState = coordinator.state.value
        assertTrue(lockedState.shouldExitPiP)
        assertFalse(lockedState.canAutoEnterOnUserLeave)
        assertTrue(lockedState.remoteActions().isEmpty())
        composeRule.runOnUiThread { renderedState = lockedState }
        composeRule.waitForIdle()
        composeRule.onNodeWithTag("pipStatus.redactedPlaceholder").assertIsDisplayed()
        composeRule.onNodeWithTag("pipStatus.headline").assertTextContains("PocketAgent")
        composeRule.onNodeWithTag("pipStatus.subtitle").assertTextContains("Locked")
    }

    @Test
    fun externalDisplayScaleWrapperClampsRunawayExternalMonitorFontScale() {
        val metrics = ExternalDisplayLayout.computeScalingMetrics(
            ExternalDisplayBoundsInput(
                windowWidthDp = 1920,
                windowHeightDp = 1080,
                densityDpi = 160,
                fontScale = 2.40f,
                layoutKind = DeviceLayoutKind.TABLET,
                isExternalDisplay = true,
                isDeXMode = true,
                hasPointerHardware = true,
            ),
        )
        assertEquals(ExternalDisplayLayout.MAX_EXTERNAL_FONT_SCALE, metrics.effectiveFontScale, 0.0001f)

        var observedFontScale = 0f
        composeRule.setContent {
            PocketAgentTheme {
                ExternalDisplayScaleWrapper(metrics = metrics) {
                    observedFontScale = LocalDensity.current.fontScale
                    Text(
                        text = "External Display Scaled",
                        modifier = Modifier.testTag("externalDisplay.sampleText"),
                    )
                }
            }
        }
        composeRule.onNodeWithTag("externalDisplay.sampleText").assertIsDisplayed()
        assertEquals(ExternalDisplayLayout.MAX_EXTERNAL_FONT_SCALE, observedFontScale, 0.0001f)
    }
}
