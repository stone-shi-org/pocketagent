package com.shifamily.pocketagent

import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.pdf.PdfDocument
import android.util.Base64
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.shifamily.pocketagent.actions.PocketAgentAppActions
import com.shifamily.pocketagent.audio.AudioFocusManager
import com.shifamily.pocketagent.capture.CaptureQueueCoordinator
import com.shifamily.pocketagent.capture.NativeQuickCaptureSheet
import com.shifamily.pocketagent.capture.VoiceMemoRecorder
import com.shifamily.pocketagent.core.BridgeMessage
import com.shifamily.pocketagent.core.CaptureDestination
import com.shifamily.pocketagent.core.CaptureVaultOption
import com.shifamily.pocketagent.core.DeviceLayoutClassifier
import com.shifamily.pocketagent.core.HeadlessActionRequestValidator
import com.shifamily.pocketagent.core.HealthProbeErrorKind
import com.shifamily.pocketagent.core.HealthProbeFailure
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.QuickLookCancelReason
import com.shifamily.pocketagent.core.QuickLookRequest
import com.shifamily.pocketagent.core.QuickLookRequestValidator
import com.shifamily.pocketagent.core.QuickLookResultPayload
import com.shifamily.pocketagent.core.QuickLookTempStaging
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.core.VoiceMemoStagingStore
import com.shifamily.pocketagent.security.EncryptedSessionCookieMirror
import com.shifamily.pocketagent.ui.screens.ConnectionBanner
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import com.shifamily.pocketagent.viewer.NativeArtifactViewerScreen
import com.shifamily.pocketagent.webview.PocketWebViewController
import com.shifamily.pocketagent.webview.WebShellState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

@RunWith(AndroidJUnit4::class)
class Phase4BInstrumentedTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun encryptedSessionCookieMirrorFiltersAndClearsWithoutWebView() {
        val context = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val mirror = EncryptedSessionCookieMirror(context)
        val origin = Origin.fromUrlString("https://qa4b.example.com:8443")!!
        try {
            mirror.putCookieHeader(origin, "other=1; pocketagent_sid=secret_tok_4b; theme=light")
            assertEquals("pocketagent_sid=secret_tok_4b", mirror.mirroredCookieHeaderFor(origin))

            mirror.clearOrigin(origin)
            assertNull(mirror.mirroredCookieHeaderFor(origin))
        } finally {
            mirror.clearOrigin(origin)
        }
    }

    @Test
    fun quickCaptureOpensFromOfflineBannerQueuesOfflineAndFlushesOnReconnect() {
        val context = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val receivedPaths = CopyOnWriteArrayList<String>()
        val receivedBodies = CopyOnWriteArrayList<String>()
        val serverOnline = AtomicBoolean(false)

        val server = LocalScriptedHttpServer { path, _, body ->
            if (!serverOnline.get()) {
                return@LocalScriptedHttpServer HttpReply(503, "application/json", """{"error":{"message":"Offline"}}""".toByteArray())
            }
            receivedPaths.add(path)
            receivedBodies.add(body)
            when {
                path.startsWith("/api/notes/vaults/v-main/capture") ->
                    HttpReply(201, "application/json", """{"deduplicated":false}""".toByteArray())
                path == "/api/notes/vaults" ->
                    HttpReply(200, "application/json", """{"vaults":[{"id":"v-main","name":"Personal Notes"}]}""".toByteArray())
                else ->
                    HttpReply(200, "application/json", """{"chats":[]}""".toByteArray())
            }
        }
        server.start()

        val baseUrl = "http://127.0.0.1:${server.port}"
        val cookieMirror = EncryptedSessionCookieMirror(context)
        val store = ServerStore()
        val profile = store.add(
            id = "srv-4b-qc",
            name = "QA Server",
            urlString = baseUrl,
            kind = ServerKind.STANDALONE,
            select = true,
        )
        val origin = profile.origin!!
        val coordinator = CaptureQueueCoordinator(context, store, cookieMirror)
        val audioFocus = AudioFocusManager(context)

        try {
            cookieMirror.putCookieHeader(origin, "pocketagent_sid=qa_cookie_4b")
            coordinator.store.removeAll(profile.id, includeDetached = true)
            coordinator.metadataCache.updateVaults(
                profile.id,
                hostId = null,
                vaults = listOf(CaptureVaultOption("v-main", "Personal Notes")),
            )

            var showCapture by mutableStateOf(false)
            var completionToast by mutableStateOf<String?>(null)

            composeRule.setContent {
                PocketAgentTheme {
                    if (showCapture) {
                        NativeQuickCaptureSheet(
                            activity = null,
                            profile = profile,
                            isLocked = false,
                            isOfflineHintInitial = true,
                            captureQueueCoordinator = coordinator,
                            audioFocusManager = audioFocus,
                            onDismiss = { showCapture = false },
                            onCompleted = { toast ->
                                completionToast = toast
                                showCapture = false
                            },
                        )
                    } else {
                        ConnectionBanner(
                            failure = HealthProbeFailure(
                                kind = HealthProbeErrorKind.Offline,
                                title = "Server unreachable",
                                message = "Offline test banner",
                            ),
                            serverName = profile.name,
                            serverUrl = profile.urlString,
                            onRetry = {},
                            onSwitchServer = {},
                            onQuickCapture = { showCapture = true },
                        )
                    }
                }
            }

            // 1. Offline ConnectionBanner exposes instant Quick Capture button before WebView loads
            composeRule.onNodeWithTag("connection.quickCaptureButton").assertIsDisplayed().performClick()
            composeRule.onNodeWithTag("quickCapture.sheet").assertIsDisplayed()
            composeRule.onNodeWithTag("quickCapture.offlineBadge").assertIsDisplayed()
            composeRule.onNodeWithText("Personal Notes").assertIsDisplayed()

            // 2. Capture while server returns 503 -> queued into OfflineCaptureQueueStore
            composeRule.onNodeWithTag("quickCapture.bodyField").performTextInput("Offline zero-load thought")
            composeRule.onNodeWithTag("quickCapture.submitButton").performClick()

            composeRule.waitUntil(timeoutMillis = 8_000L) {
                completionToast != null
            }
            assertTrue(
                "Expected offline queued toast, got $completionToast",
                completionToast!!.contains("offline", ignoreCase = true),
            )
            assertEquals(1, coordinator.store.pendingCount(profile.id))

            // 3. Reconnect server -> reset retry backoff & flush -> delivered to server and queue empty
            serverOnline.set(true)
            coordinator.store.resetAllForImmediateRetry(profile.id)
            val flushReport = runBlocking { coordinator.flushProfileNow(profile) }
            assertEquals(
                "Unexpected flushReport=$flushReport, receivedPaths=$receivedPaths, pending=${coordinator.store.pendingCount(profile.id)}",
                1,
                flushReport.succeeded,
            )
            assertEquals(0, coordinator.store.pendingCount(profile.id))
            assertTrue(receivedPaths.any { it.contains("/api/notes/vaults/v-main/capture") })
            assertTrue(receivedBodies.any { it.contains("Offline zero-load thought") })
        } finally {
            coordinator.store.removeAll(profile.id, includeDetached = true)
            cookieMirror.clearOrigin(origin)
            audioFocus.releaseAll()
            server.stop()
        }
    }

    @Test
    fun artifactViewerPreviewsAndMarksUpPdfAndImageReturningInMemoryAndWipingTempDir() {
        val context = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val pdfBytes = buildTwoPageSamplePdfBytes()
        val pngBytes = buildSamplePngBytes()

        val server = LocalScriptedHttpServer { path, _, _ ->
            when (path) {
                "/api/files/slides.pdf" -> HttpReply(200, "application/pdf", pdfBytes)
                "/api/files/diagram.png" -> HttpReply(200, "image/png", pngBytes)
                else -> HttpReply(404, "text/plain", "not found".toByteArray())
            }
        }
        server.start()

        val baseUrl = "http://127.0.0.1:${server.port}"
        val originGuard = OriginGuard.fromUrlString(baseUrl)!!
        val stagingRoot = File(context.cacheDir, "PocketAgentQuickLook-test-${System.nanoTime()}")
        val staging = QuickLookTempStaging(stagingRoot)

        try {
            // ---- A. 2-page PDF preview + page navigation + Jetpack Ink markup + in-memory %PDF- return ----
            var activeRequest by mutableStateOf<QuickLookRequest?>(
                QuickLookRequest(
                    requestId = "ql-pdf-1",
                    url = "$baseUrl/api/files/slides.pdf",
                    filename = "slides.pdf",
                    mimeType = "application/pdf",
                    allowMarkup = true,
                ),
            )
            val resultRef = AtomicReference<QuickLookResultPayload?>(null)

            composeRule.setContent {
                PocketAgentTheme {
                    val req = activeRequest
                    if (req != null) {
                        NativeArtifactViewerScreen(
                            request = req,
                            originGuard = originGuard,
                            staging = staging,
                            cookieHeaderProvider = { "pocketagent_sid=qa_ql" },
                            isLocked = false,
                            onResult = { payload ->
                                resultRef.set(payload)
                                activeRequest = null
                            },
                        )
                    }
                }
            }

            composeRule.waitUntil(timeoutMillis = 8_000L) {
                composeRule.onAllNodesWithTag("artifactViewer.mediaSurface").fetchSemanticsNodes().isNotEmpty()
            }
            composeRule.onNodeWithTag("artifactViewer.pageIndicator").assertIsDisplayed()
            composeRule.onNodeWithText("Page 1 of 2").assertIsDisplayed()
            composeRule.onNodeWithTag("artifactViewer.nextPageButton").performClick()
            composeRule.onNodeWithText("Page 2 of 2").assertIsDisplayed()

            // Toggle Markup ON, draw a real Jetpack Ink stroke on page 2, and tap Done
            composeRule.onNodeWithTag("artifactViewer.markupToggle").performClick()
            composeRule.onNodeWithTag("artifactViewer.markupToolbar").assertIsDisplayed()
            composeRule.waitUntil(timeoutMillis = 5_000L) {
                composeRule.onAllNodesWithTag("artifactViewer.inkOverlay").fetchSemanticsNodes().isNotEmpty()
            }
            composeRule.onNodeWithTag("artifactViewer.inkOverlay").performTouchInput {
                swipe(
                    start = Offset(width * 0.25f, height * 0.30f),
                    end = Offset(width * 0.75f, height * 0.65f),
                    durationMillis = 220L,
                )
            }

            composeRule.waitUntil(timeoutMillis = 5_000L) {
                composeRule.onAllNodesWithTag("artifactViewer.doneButton").fetchSemanticsNodes().isNotEmpty()
            }
            composeRule.onNodeWithTag("artifactViewer.doneButton").performClick()

            composeRule.waitUntil(timeoutMillis = 10_000L) {
                resultRef.get() != null
            }
            val pdfResult = resultRef.get()!!
            assertEquals("done", pdfResult.status)
            assertTrue(pdfResult.annotated)
            assertEquals("application/pdf", pdfResult.mimeType)
            assertEquals("annotated-slides.pdf", pdfResult.filename)
            val decodedPdf = Base64.decode(pdfResult.dataBase64!!, Base64.DEFAULT)
            assertTrue(QuickLookRequestValidator.hasValidAnnotatedSignature(decodedPdf, "application/pdf"))
            // Per-preview temp dir must be wiped immediately after completion!
            assertEquals(0, stagingRoot.listFiles()?.size ?: 0)

            // ---- B. Image preview + Jetpack Ink markup + in-memory \x89PNG return + wipe ----
            resultRef.set(null)
            composeRule.runOnIdle {
                activeRequest = QuickLookRequest(
                    requestId = "ql-img-1",
                    url = "$baseUrl/api/files/diagram.png",
                    filename = "diagram.png",
                    mimeType = "image/png",
                    allowMarkup = true,
                )
            }
            composeRule.waitUntil(timeoutMillis = 8_000L) {
                composeRule.onAllNodesWithTag("artifactViewer.mediaSurface").fetchSemanticsNodes().isNotEmpty()
            }
            composeRule.onNodeWithTag("artifactViewer.markupToggle").performClick()
            composeRule.waitUntil(timeoutMillis = 5_000L) {
                composeRule.onAllNodesWithTag("artifactViewer.inkOverlay").fetchSemanticsNodes().isNotEmpty()
            }
            composeRule.onNodeWithTag("artifactViewer.inkOverlay").performTouchInput {
                swipe(
                    start = Offset(width * 0.2f, height * 0.4f),
                    end = Offset(width * 0.8f, height * 0.4f),
                    durationMillis = 200L,
                )
            }
            composeRule.waitUntil(timeoutMillis = 5_000L) {
                composeRule.onAllNodesWithTag("artifactViewer.doneButton").fetchSemanticsNodes().isNotEmpty()
            }
            composeRule.onNodeWithTag("artifactViewer.doneButton").performClick()
            composeRule.waitUntil(timeoutMillis = 10_000L) {
                resultRef.get() != null
            }
            val imgResult = resultRef.get()!!
            assertEquals("done", imgResult.status)
            assertTrue(imgResult.annotated)
            assertEquals("image/png", imgResult.mimeType)
            assertEquals("annotated-diagram.png", imgResult.filename)
            val decodedPng = Base64.decode(imgResult.dataBase64!!, Base64.DEFAULT)
            assertTrue(QuickLookRequestValidator.hasValidAnnotatedSignature(decodedPng, "image/png"))
            assertEquals(0, stagingRoot.listFiles()?.size ?: 0)

            // ---- C. Unmodified close returns reason=unmodified and wipes temp dir ----
            resultRef.set(null)
            composeRule.runOnIdle {
                activeRequest = QuickLookRequest(
                    requestId = "ql-close-1",
                    url = "$baseUrl/api/files/diagram.png",
                    filename = "diagram.png",
                    mimeType = "image/png",
                    allowMarkup = true,
                )
            }
            composeRule.waitUntil(timeoutMillis = 8_000L) {
                composeRule.onAllNodesWithTag("artifactViewer.mediaSurface").fetchSemanticsNodes().isNotEmpty()
            }
            composeRule.onNodeWithTag("artifactViewer.closeButton").performClick()
            composeRule.waitUntil(timeoutMillis = 5_000L) {
                resultRef.get() != null
            }
            assertEquals("cancelled", resultRef.get()!!.status)
            assertEquals(QuickLookCancelReason.UNMODIFIED, resultRef.get()!!.reason)
            // ---- D. Verify staged preview dir exists while open and wipes immediately on dismiss ----
            resultRef.set(null)
            composeRule.runOnIdle {
                activeRequest = QuickLookRequest(
                    requestId = "ql-stage-1",
                    url = "$baseUrl/api/files/diagram.png",
                    filename = "diagram.png",
                    mimeType = "image/png",
                    allowMarkup = true,
                )
            }
            composeRule.waitUntil(timeoutMillis = 8_000L) {
                composeRule.onAllNodesWithTag("artifactViewer.mediaSurface").fetchSemanticsNodes().isNotEmpty()
            }
            assertTrue("Expected staged preview dir while open", (stagingRoot.listFiles()?.size ?: 0) >= 1)
            composeRule.onNodeWithTag("artifactViewer.closeButton").performClick()
            composeRule.waitUntil(timeoutMillis = 5_000L) { resultRef.get() != null }
            assertEquals(0, stagingRoot.listFiles()?.size ?: 0)
        } finally {
            stagingRoot.deleteRecursively()
            server.stop()
        }
    }

    @Test
    fun artifactViewerDismissesAndWipesTempDirImmediatelyWhenAppLockEngages() {
        val context = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val pngBytes = buildSamplePngBytes()
        val server = LocalScriptedHttpServer { _, _, _ -> HttpReply(200, "image/png", pngBytes) }
        server.start()

        val baseUrl = "http://127.0.0.1:${server.port}"
        val originGuard = OriginGuard.fromUrlString(baseUrl)!!
        val stagingRoot = File(context.cacheDir, "PocketAgentQuickLook-lock-${System.nanoTime()}")
        val staging = QuickLookTempStaging(stagingRoot)

        try {
            var isLocked by mutableStateOf(false)
            val resultRef = AtomicReference<QuickLookResultPayload?>(null)
            composeRule.setContent {
                PocketAgentTheme {
                    NativeArtifactViewerScreen(
                        request = QuickLookRequest(
                            requestId = "ql-lock-test",
                            url = "$baseUrl/api/files/diagram.png",
                            filename = "diagram.png",
                            mimeType = "image/png",
                            allowMarkup = true,
                        ),
                        originGuard = originGuard,
                        staging = staging,
                        cookieHeaderProvider = { "pocketagent_sid=qa_lock" },
                        isLocked = isLocked,
                        onResult = { payload -> resultRef.set(payload) },
                    )
                }
            }

            composeRule.waitUntil(timeoutMillis = 8_000L) {
                composeRule.onAllNodesWithTag("artifactViewer.mediaSurface").fetchSemanticsNodes().isNotEmpty()
            }
            assertTrue((stagingRoot.listFiles()?.size ?: 0) >= 1)

            composeRule.runOnIdle { isLocked = true }
            composeRule.waitUntil(timeoutMillis = 5_000L) { resultRef.get() != null }
            assertEquals("cancelled", resultRef.get()!!.status)
            assertEquals(QuickLookCancelReason.LOCKED, resultRef.get()!!.reason)
            assertEquals(0, stagingRoot.listFiles()?.size ?: 0)
        } finally {
            stagingRoot.deleteRecursively()
            server.stop()
        }
    }

    @Test
    fun bridgeScriptAdvertisesQuickLookAndRoundTripsOpenQuickLookResult() {
        val context = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val server = LocalScriptedHttpServer { _, _, _ ->
            val html = """
                <!doctype html>
                <html>
                <head><meta charset="utf-8"><title>PA-378 QuickLook Bridge</title></head>
                <body>
                  <script>
                    window.__qlResult = null;
                    window.__startQl = function() {
                      window.__pocketAgentNative.openQuickLook({
                        requestId: 'ql_bridge_1',
                        url: '/api/files/slides.pdf',
                        filename: 'slides.pdf',
                        mimeType: 'application/pdf',
                        allowMarkup: true
                      }).then(function(res) {
                        window.__qlResult = res;
                      });
                    };
                  </script>
                </body>
                </html>
            """.trimIndent()
            HttpReply(200, "text/html; charset=utf-8", html.toByteArray())
        }
        server.start()

        val pageLoaded = CountDownLatch(1)
        val receivedQl = AtomicReference<QuickLookRequest?>(null)
        val controllerRef = AtomicReference<PocketWebViewController?>()

        try {
            val baseUrl = "http://127.0.0.1:${server.port}"
            val profile = ServerProfile.create(
                id = "srv-ql-bridge",
                name = "Bridge QA",
                urlString = baseUrl,
                kind = ServerKind.STANDALONE,
            )

            composeRule.runOnUiThread {
                val shellState = WebShellState()
                val controller = PocketWebViewController(
                    context = context,
                    shellState = shellState,
                    isLockedProvider = { false },
                    onDidFinishLoad = { _, _ -> pageLoaded.countDown() },
                    onBridgeMessage = { msg ->
                        if (msg is BridgeMessage.OpenQuickLook) {
                            receivedQl.set(msg.request)
                        }
                    },
                    onDeepLink = {},
                )
                val container = FrameLayout(context)
                container.addView(controller.webView, ViewGroup.LayoutParams(1080, 1920))
                controllerRef.set(controller)
                controller.bindServer(profile, DeviceLayoutClassifier.classify(412, 915))
            }

            assertTrue("Test page did not load", pageLoaded.await(15, TimeUnit.SECONDS))
            val controller = controllerRef.get()!!

            assertEquals("true", evalJsSync(controller, "String(window.__pocketAgentNative.capabilities.quickLook)"))
            evalJsSync(controller, "window.__startQl(); 'ok'")

            composeRule.waitUntil(timeoutMillis = 5_000L) { receivedQl.get() != null }
            val req = receivedQl.get()!!
            assertEquals("ql_bridge_1", req.requestId)
            assertEquals("application/pdf", req.mimeType)
            assertTrue(req.effectiveAllowMarkup)

            composeRule.runOnUiThread {
                controller.dispatchNativeQuickLookResult(
                    QuickLookResultPayload.cancelled(req.requestId, QuickLookCancelReason.UNMODIFIED),
                )
            }
            composeRule.waitUntil(timeoutMillis = 5_000L) {
                evalJsSync(controller, "String(window.__qlResult && window.__qlResult.reason || '')") == "unmodified"
            }
            assertEquals("cancelled", evalJsSync(controller, "window.__qlResult.status"))
        } finally {
            composeRule.runOnUiThread { controllerRef.get()?.destroy() }
            server.stop()
        }
    }

    @Test
    fun headlessAppActionsExecutesStatusAndAskNeverAutoApprovingAndRejectsShellExtras() {
        val app = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val server = LocalScriptedHttpServer { path, _, _ ->
            when (path) {
                "/api/agents/summary" -> HttpReply(
                    200,
                    "application/json",
                    """{"needYou":1,"running":2,"unread":0,"idle":0,"queued":0,"byKind":{"coding":{"needYou":1,"running":2,"unread":0,"idle":0},"pocket":{"needYou":0,"running":0,"unread":0}},"computedAt":1750000000}""".toByteArray(),
                )
                "/api/planner/workspaces" -> HttpReply(
                    200,
                    "application/json",
                    """{"workspaces":[{"id":"ws-1","name":"Assistant","isDefault":true}]}""".toByteArray(),
                )
                "/api/planner/chats" -> HttpReply(
                    201,
                    "application/json",
                    """{"id":"chat-action-1"}""".toByteArray(),
                )
                "/api/planner/chats/chat-action-1/messages" -> HttpReply(
                    200,
                    "text/event-stream",
                    (
                        "data: {\"kind\":\"permission_request\",\"id\":\"perm-1\",\"toolName\":\"run_command\"}\n\n"
                        ).toByteArray(),
                )
                else -> HttpReply(404, "application/json", """{"error":{"message":"not found"}}""".toByteArray())
            }
        }
        server.start()

        val previousProfiles = app.serverStore.profiles
        val previousActiveId = app.serverStore.activeProfileId
        val testProfile = app.serverStore.add(
            id = "srv-headless-test",
            name = "Headless Test",
            urlString = "http://127.0.0.1:${server.port}",
            kind = ServerKind.STANDALONE,
            select = true,
        )
        val testOrigin = testProfile.origin!!

        try {
            app.sessionCookieMirror.putCookieHeader(testOrigin, "pocketagent_sid=headless_tok")

            // 1. Raw shell command extra rejected before any network call
            val shellOutcome = runBlocking {
                PocketAgentAppActions.executeIntent(
                    app,
                    Intent(PocketAgentAppActions.ACTION_ASK_POCKET_AGENT).apply {
                        putExtra(HeadlessActionRequestValidator.EXTRA_PROMPT, "hi")
                        putExtra("command", "id")
                    },
                )
            }
            assertFalse(shellOutcome.ok)
            assertEquals("invalid_request", shellOutcome.errorCode)

            // 2. Status check returns counts-only spoken summary
            val statusOutcome = runBlocking {
                PocketAgentAppActions.executeIntent(app, Intent(PocketAgentAppActions.ACTION_CHECK_STATUS))
            }
            assertTrue(statusOutcome.ok)
            assertEquals(2, statusOutcome.runningAgents)
            assertEquals(1, statusOutcome.pendingApprovals)
            assertEquals("2 agents running, 1 waiting for approval.", statusOutcome.dialog)

            // 3. AskPocketAgent encountering permission_request NEVER auto-approves
            val askOutcome = runBlocking {
                PocketAgentAppActions.executeIntent(
                    app,
                    Intent(PocketAgentAppActions.ACTION_ASK_POCKET_AGENT).apply {
                        putExtra(HeadlessActionRequestValidator.EXTRA_PROMPT, "Deploy now")
                    },
                )
            }
            assertTrue(askOutcome.ok)
            assertTrue(askOutcome.needsApproval)
            assertEquals("Approval needed — open PocketAgent to review.", askOutcome.dialog)

            // 4. Signed out -> refused fail-closed
            app.sessionCookieMirror.clearOrigin(testOrigin)
            val signedOutOutcome = runBlocking {
                PocketAgentAppActions.executeIntent(app, Intent(PocketAgentAppActions.ACTION_CHECK_STATUS))
            }
            assertFalse(signedOutOutcome.ok)
            assertEquals("signed_out", signedOutOutcome.errorCode)
        } finally {
            app.sessionCookieMirror.clearOrigin(testOrigin)
            app.serverStore.delete(testProfile.id)
            previousActiveId?.let { id ->
                if (previousProfiles.any { it.id == id }) app.serverStore.select(id)
            }
            server.stop()
        }
    }

    @Test
    fun voiceMemoRecorderRespectsAppLockAndCleansUpStagedFiles() {
        val context = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val audioFocus = AudioFocusManager(context)
        val stagingDir = File(context.cacheDir, "voice-memo-test-${System.nanoTime()}")
        val stagingStore = VoiceMemoStagingStore(stagingDirectory = stagingDir)
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val recorder = VoiceMemoRecorder(
            context = context,
            audioFocusManager = audioFocus,
            scope = scope,
            stagingStore = stagingStore,
        )

        try {
            // 1. Locked refusal leaves zero staged files and zero AudioFocus leases
            composeRule.runOnUiThread {
                recorder.startRecording(isLocked = true)
            }
            assertFalse(recorder.isRecording)
            assertTrue(recorder.errorMessage?.contains("Unlock", ignoreCase = true) == true)
            assertFalse(audioFocus.isAudioActive)
            assertEquals(0, stagingStore.activeStagedFileCount)

            // 2. Unlocked attempt: records real M4A if emulator mic is available, OR fails cleanly
            // with zero leaked files and zero leaked AudioFocus leases.
            composeRule.runOnUiThread {
                recorder.startRecording(isLocked = false)
            }
            val startedRecording = recorder.isRecording
            val statusBundle = android.os.Bundle().apply {
                putBoolean("voice_memo_started_recording", startedRecording)
            }
            if (startedRecording) {
                assertTrue("AudioFocus lease should be active during recording", audioFocus.isAudioActive)
                Thread.sleep(1_300L)
                composeRule.runOnUiThread {
                    recorder.stopRecording()
                }
                assertFalse(recorder.isRecording)
                assertFalse("AudioFocus lease must release on stop", audioFocus.isAudioActive)
                val memo = recorder.recordedMemo
                statusBundle.putInt("voice_memo_bytes", memo?.byteCount ?: 0)
                if (memo != null) {
                    assertTrue("Recorded M4A should be non-empty", memo.byteCount > 0)
                    assertTrue(memo.file.exists())
                    val payload = recorder.loadAttachmentPayload()
                    assertNotNull(payload)
                    assertEquals("audio/mp4", payload!!.mimeType)
                    composeRule.runOnUiThread {
                        recorder.cleanupCommittedMemo(memo.id)
                    }
                    assertFalse("Committed memo file must be deleted immediately", memo.file.exists())
                    assertNull(recorder.recordedMemo)
                }
            } else {
                // Emulator without mic permission/hardware must clean up staging & AudioFocus immediately
                statusBundle.putString("voice_memo_error", recorder.errorMessage)
                assertFalse(audioFocus.isAudioActive)
                assertEquals(0, stagingStore.activeStagedFileCount)
                assertNotNull(recorder.errorMessage)
            }
            InstrumentationRegistry.getInstrumentation().sendStatus(0, statusBundle)

            // Final discard guarantees empty staging directory
            composeRule.runOnUiThread { recorder.discardRecording() }
            assertEquals(0, stagingDir.listFiles()?.size ?: 0)
            assertFalse(audioFocus.isAudioActive)
        } finally {
            composeRule.runOnUiThread { recorder.discardRecording() }
            scope.cancel()
            audioFocus.releaseAll()
            stagingDir.deleteRecursively()
        }
    }

    private fun evalJsSync(controller: PocketWebViewController, expression: String): String {
        val latch = CountDownLatch(1)
        val out = AtomicReference("")
        composeRule.runOnUiThread {
            controller.webView.evaluateJavascript(expression) { raw ->
                out.set(raw?.trim('"') ?: "")
                latch.countDown()
            }
        }
        assertTrue("JS eval timed out: $expression", latch.await(5, TimeUnit.SECONDS))
        return out.get()
    }

    private fun buildTwoPageSamplePdfBytes(): ByteArray {
        val doc = PdfDocument()
        try {
            val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.BLACK
                textSize = 24f
            }
            for (pageNum in 1..2) {
                val info = PdfDocument.PageInfo.Builder(300, 420, pageNum).create()
                val page = doc.startPage(info)
                page.canvas.drawColor(Color.WHITE)
                page.canvas.drawText("PocketAgent PDF Page $pageNum", 24f, 64f, paint)
                doc.finishPage(page)
            }
            val out = ByteArrayOutputStream()
            doc.writeTo(out)
            return out.toByteArray()
        } finally {
            doc.close()
        }
    }

    private fun buildSamplePngBytes(): ByteArray {
        val bmp = Bitmap.createBitmap(320, 240, Bitmap.Config.ARGB_8888)
        try {
            val canvas = Canvas(bmp)
            canvas.drawColor(Color.WHITE)
            val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = 0xFF0A66FF.toInt() }
            canvas.drawRect(40f, 40f, 280f, 200f, paint)
            val out = ByteArrayOutputStream()
            bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
            return out.toByteArray()
        } finally {
            bmp.recycle()
        }
    }

    private data class HttpReply(
        val statusCode: Int,
        val contentType: String,
        val body: ByteArray,
    )

    private class LocalScriptedHttpServer(
        private val handler: (path: String, method: String, body: String) -> HttpReply,
    ) {
        private val socket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        private val running = AtomicBoolean(true)

        val port: Int
            get() = socket.localPort

        fun start() {
            thread(isDaemon = true, name = "Phase4B-TestHttp-Accept") {
                while (running.get() && !socket.isClosed) {
                    val client = try {
                        socket.accept()
                    } catch (_: Exception) {
                        break
                    }
                    thread(isDaemon = true, name = "Phase4B-TestHttp-Client") {
                        try {
                            client.soTimeout = 5_000
                            val reader = BufferedReader(InputStreamReader(client.getInputStream()))
                            val reqLine = reader.readLine() ?: return@thread
                            val parts = reqLine.split(' ')
                            val method = parts.getOrNull(0) ?: "GET"
                            val path = parts.getOrNull(1) ?: "/"
                            var contentLength = 0
                            while (true) {
                                val line = reader.readLine() ?: break
                                if (line.isEmpty()) break
                                if (line.startsWith("Content-Length:", ignoreCase = true)) {
                                    contentLength = line.substringAfter(':').trim().toIntOrNull() ?: 0
                                }
                            }
                            val bodyBuf = if (contentLength > 0) {
                                val chars = CharArray(contentLength)
                                var read = 0
                                while (read < contentLength) {
                                    val n = reader.read(chars, read, contentLength - read)
                                    if (n <= 0) break
                                    read += n
                                }
                                String(chars, 0, read)
                            } else {
                                ""
                            }
                            val reply = handler(path, method, bodyBuf)
                            val header = (
                                "HTTP/1.1 ${reply.statusCode} OK\r\n" +
                                    "Content-Type: ${reply.contentType}\r\n" +
                                    "Content-Length: ${reply.body.size}\r\n" +
                                    "Connection: close\r\n\r\n"
                                ).toByteArray(Charsets.US_ASCII)
                            client.getOutputStream().write(header)
                            client.getOutputStream().write(reply.body)
                            client.getOutputStream().flush()
                        } catch (_: Exception) {
                        } finally {
                            try {
                                client.close()
                            } catch (_: Exception) {
                            }
                        }
                    }
                }
            }
        }

        fun stop() {
            running.set(false)
            try {
                socket.close()
            } catch (_: Exception) {
            }
        }
    }
}
