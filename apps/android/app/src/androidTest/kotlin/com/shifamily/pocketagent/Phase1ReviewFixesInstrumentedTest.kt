package com.shifamily.pocketagent

import android.content.Context
import android.net.Uri
import android.os.SystemClock
import android.view.KeyEvent
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.viewinterop.AndroidView
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.shifamily.pocketagent.core.DeferredUnlockEvent
import com.shifamily.pocketagent.core.DeviceLayoutClassifier
import com.shifamily.pocketagent.core.DownloadValidationResult
import com.shifamily.pocketagent.core.HardwareKeyAction
import com.shifamily.pocketagent.core.NativeNotificationKind
import com.shifamily.pocketagent.core.NotificationTapResolution
import com.shifamily.pocketagent.core.NotificationTapTargetResolver
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.download.AuthenticatedDownloadManager
import com.shifamily.pocketagent.download.DownloadBannerState
import com.shifamily.pocketagent.download.handleWebDownloadRequest
import com.shifamily.pocketagent.input.HardwareKeyRouter
import com.shifamily.pocketagent.webview.PocketWebViewController
import com.shifamily.pocketagent.webview.PocketWebViewHost
import com.shifamily.pocketagent.webview.WebShellState
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.BufferedReader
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
class Phase1ReviewFixesInstrumentedTest {

    @get:Rule
    val composeRule = createComposeRule()

    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    @Test
    fun finding1_ctrlCDZLNotConsumedOutsideTerminalAndForwardedWhenTerminalFocused() {
        val server = Phase1LocalHttpServer { _ ->
            val html = """
                <!doctype html>
                <html>
                <body style="margin:0;padding:12px;">
                  <textarea id="prompt">hello prompt</textarea>
                  <div class="xterm">
                    <textarea id="xterm-ta" class="xterm-helper-textarea"></textarea>
                  </div>
                  <script>
                    window.__nativeKeys = [];
                    window.addEventListener('pocketagent:native-key', function(ev) {
                      window.__nativeKeys.push(ev.detail.key + ':' + (ev.detail.sequence || ''));
                    });
                  </script>
                </body>
                </html>
            """.trimIndent()
            Phase1HttpReply(200, "text/html; charset=utf-8", html.toByteArray())
        }
        server.start()

        val pageLoaded = CountDownLatch(1)
        val locked = AtomicBoolean(false)
        val shellState = WebShellState()
        val controllerRef = AtomicReference<PocketWebViewController?>()
        val router = HardwareKeyRouter()

        try {
            val baseUrl = "http://127.0.0.1:${server.port}"
            val profile = ServerProfile.create(
                id = "srv-keys",
                name = "Keys Test",
                urlString = baseUrl,
                kind = ServerKind.STANDALONE,
            )

            composeRule.runOnUiThread {
                val controller = PocketWebViewController(
                    context = context,
                    shellState = shellState,
                    isLockedProvider = { locked.get() },
                    onDidFinishLoad = { _, _ -> pageLoaded.countDown() },
                    onBridgeMessage = {},
                    onDeepLink = {},
                )
                controllerRef.set(controller)
            }
            val controller = controllerRef.get()!!
            composeRule.setContent {
                AndroidView(
                    factory = { controller.webView },
                    modifier = Modifier.fillMaxSize(),
                )
            }
            composeRule.waitForIdle()
            composeRule.runOnUiThread {
                controller.bindServer(profile, DeviceLayoutClassifier.classify(412, 915))
            }

            assertTrue("Test page did not load", pageLoaded.await(15, TimeUnit.SECONDS))
            composeRule.waitForIdle()
            composeRule.runOnUiThread {
                controller.webView.requestFocus()
            }
            composeRule.waitForIdle()

            // 1) Focus regular prompt textarea (outside terminal): Ctrl+C/D/Z/L must NOT be consumed.
            evalJsSync(controller, "document.getElementById('prompt').focus(); 'ok'")
            composeRule.waitUntil(timeoutMillis = 5_000L) { !shellState.isTerminalFocused }

            val ctrlChords = listOf(
                KeyEvent.KEYCODE_C,
                KeyEvent.KEYCODE_D,
                KeyEvent.KEYCODE_Z,
                KeyEvent.KEYCODE_L,
            )
            var t = SystemClock.uptimeMillis()
            for (keyCode in ctrlChords) {
                t += 10
                val ev = KeyEvent(t, t, KeyEvent.ACTION_DOWN, keyCode, 0, KeyEvent.META_CTRL_ON)
                var consumed = false
                composeRule.runOnUiThread {
                    consumed = router.handleAndroidKeyEvent(
                        event = ev,
                        supportsMultiWindow = true,
                        isTerminalFocused = shellState.isTerminalFocused,
                        isLocked = locked.get(),
                        isAppLockEnabled = true,
                    ) { action ->
                        if (action is HardwareKeyAction.ForwardToWeb) {
                            controller.dispatchNativeKey(action.payload)
                        } else {
                            true
                        }
                    }
                }
                assertFalse("KeyCode $keyCode must NOT be consumed outside terminal", consumed)
            }
            assertEquals("0", evalJsSync(controller, "String(window.__nativeKeys.length)"))

            // 2) Focus xterm helper textarea: BridgeScript.js focus probe sets isTerminalFocused = true,
            //    and Ctrl+C/D/Z/L MUST be intercepted and delivered to pocketagent:native-key.
            evalJsSync(controller, "document.getElementById('xterm-ta').focus(); 'ok'")
            composeRule.waitUntil(timeoutMillis = 5_000L) { shellState.isTerminalFocused }

            for (keyCode in ctrlChords) {
                t += 10
                val ev = KeyEvent(t, t, KeyEvent.ACTION_DOWN, keyCode, 0, KeyEvent.META_CTRL_ON)
                var consumed = false
                composeRule.runOnUiThread {
                    consumed = router.handleAndroidKeyEvent(
                        event = ev,
                        supportsMultiWindow = true,
                        isTerminalFocused = shellState.isTerminalFocused,
                        isLocked = locked.get(),
                        isAppLockEnabled = true,
                    ) { action ->
                        if (action is HardwareKeyAction.ForwardToWeb) {
                            controller.dispatchNativeKey(action.payload)
                        } else {
                            true
                        }
                    }
                }
                assertTrue("KeyCode $keyCode must be consumed when terminal is focused", consumed)
            }
            composeRule.waitUntil(timeoutMillis = 5_000L) {
                evalJsSync(controller, "String(window.__nativeKeys.length)") == "4"
            }
            val deliveredKeys = evalJsSync(controller, "window.__nativeKeys.map(function(x){return x.split(':')[0];}).join(',')")
            assertEquals("c,d,z,l", deliveredKeys)

            // 3) Return focus to prompt textarea: BridgeScript.js probe flips isTerminalFocused = false again.
            evalJsSync(controller, "document.getElementById('prompt').focus(); 'ok'")
            composeRule.waitUntil(timeoutMillis = 5_000L) { !shellState.isTerminalFocused }

            t += 10
            val copyEvent = KeyEvent(t, t, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_C, 0, KeyEvent.META_CTRL_ON)
            var copyConsumed = true
            composeRule.runOnUiThread {
                copyConsumed = router.handleAndroidKeyEvent(
                    event = copyEvent,
                    supportsMultiWindow = true,
                    isTerminalFocused = shellState.isTerminalFocused,
                    isLocked = false,
                ) { true }
            }
            assertFalse("Ctrl+C must NOT be consumed after leaving terminal", copyConsumed)

            // 4) Locked app still blocks terminal chords even if terminal was focused.
            locked.set(true)
            t += 10
            val lockedEvent = KeyEvent(t, t, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_C, 0, KeyEvent.META_CTRL_ON)
            var lockedConsumed = true
            composeRule.runOnUiThread {
                lockedConsumed = router.handleAndroidKeyEvent(
                    event = lockedEvent,
                    supportsMultiWindow = true,
                    isTerminalFocused = true,
                    isLocked = true,
                ) { true }
            }
            assertFalse("Locked app must refuse all shortcuts", lockedConsumed)
        } finally {
            composeRule.runOnUiThread { controllerRef.get()?.destroy() }
            server.stop()
        }
    }

    @Test
    fun finding2_sameOriginBlobAndDataDownloadsSaveAndBlockOffOriginOrLocked() {
        val securityHeaders = mapOf(
            "Content-Security-Policy" to PRODUCTION_APP_CSP,
            "X-Content-Type-Options" to "nosniff",
            "X-Frame-Options" to "DENY",
            "Referrer-Policy" to "no-referrer",
        )
        val html = """
            <!doctype html>
            <html>
            <body>
              <script src="/export-test.js"></script>
            </body>
            </html>
        """.trimIndent().toByteArray(Charsets.UTF_8)
        val scriptJs = """
            window.__cspBlocksBlobFetch = 'pending';
            (function verifyCspBlocksBlobFetch() {
              try {
                var probeUrl = URL.createObjectURL(new Blob(['probe'], { type: 'text/plain' }));
                fetch(probeUrl).then(
                  function() {
                    URL.revokeObjectURL(probeUrl);
                    window.__cspBlocksBlobFetch = 'allowed';
                  },
                  function() {
                    URL.revokeObjectURL(probeUrl);
                    window.__cspBlocksBlobFetch = 'blocked';
                  }
                );
              } catch (_) {
                window.__cspBlocksBlobFetch = 'blocked';
              }
            })();

            window.triggerBlobExport = function() {
              var payload = JSON.stringify({ kind: 'transcript', ok: true });
              var blob = new Blob([payload], { type: 'application/json;charset=utf-8' });
              var url = URL.createObjectURL(blob);
              var a = document.createElement('a');
              a.href = url;
              a.download = 'transcript-export.json';
              document.body.appendChild(a);
              a.click();
              document.body.removeChild(a);
              // Synchronous revoke right after click (matching json-transfer.ts)!
              URL.revokeObjectURL(url);
            };

            window.triggerMultiChunkBlobExport = function() {
              // 600 KiB > 256 KiB chunk size to verify multi-chunk blob.slice() streaming under APP_CSP.
              var chunk = new Uint8Array(600 * 1024);
              for (var i = 0; i < chunk.length; i += 1) {
                chunk[i] = i & 0xff;
              }
              var blob = new Blob([chunk], { type: 'application/pdf' });
              var url = URL.createObjectURL(blob);
              var a = document.createElement('a');
              a.href = url;
              a.download = 'ink-export.pdf';
              document.body.appendChild(a);
              a.click();
              document.body.removeChild(a);
              URL.revokeObjectURL(url);
            };

            window.triggerOversizeBlobExport = function() {
              // 26 MiB real Blob (> 25 MiB cap) built by repeating one 1 MiB Uint8Array buffer.
              var oneMb = new Uint8Array(1024 * 1024);
              var parts = [];
              for (var i = 0; i < 26; i += 1) {
                parts.push(oneMb);
              }
              var huge = new Blob(parts, { type: 'application/octet-stream' });
              var url = URL.createObjectURL(huge);
              var a = document.createElement('a');
              a.href = url;
              a.download = 'oversize-export.bin';
              document.body.appendChild(a);
              a.click();
              document.body.removeChild(a);
              URL.revokeObjectURL(url);
            };

            window.triggerDataExport = function() {
              var a = document.createElement('a');
              a.href = 'data:text/markdown;charset=utf-8,%23%20Notes%0Aa+b';
              a.download = 'notes-export.md';
              document.body.appendChild(a);
              a.click();
              document.body.removeChild(a);
            };
        """.trimIndent().toByteArray(Charsets.UTF_8)

        val server = Phase1LocalHttpServer { path ->
            if (path.startsWith("/export-test.js")) {
                Phase1HttpReply(200, "application/javascript; charset=utf-8", scriptJs, securityHeaders)
            } else {
                Phase1HttpReply(200, "text/html; charset=utf-8", html, securityHeaders)
            }
        }
        server.start()

        val pageLoaded = CountDownLatch(1)
        val locked = AtomicBoolean(false)
        val shellState = WebShellState()
        val controllerRef = AtomicReference<PocketWebViewController?>()
        val downloadManager = AuthenticatedDownloadManager(
            context = context,
            isLockedProvider = { locked.get() },
        )
        val savedUrisToClean = CopyOnWriteArrayList<Uri>()

        try {
            val baseUrl = "http://127.0.0.1:${server.port}"
            val profile = ServerProfile.create(
                id = "srv-blob",
                name = "Blob Test",
                urlString = baseUrl,
                kind = ServerKind.STANDALONE,
            )
            val guard = OriginGuard.fromUrlString(baseUrl)!!

            composeRule.runOnUiThread {
                val controller = PocketWebViewController(
                    context = context,
                    shellState = shellState,
                    isLockedProvider = { locked.get() },
                    onDidFinishLoad = { _, _ -> pageLoaded.countDown() },
                    onBridgeMessage = {},
                    onDeepLink = {},
                    onDownloadRequest = { url, ua, disp, mime ->
                        val ctrl = controllerRef.get()
                        handleWebDownloadRequest(
                            url = url,
                            userAgent = ua,
                            contentDisposition = disp,
                            mimeType = mime,
                            originGuard = ctrl?.currentOriginGuard ?: guard,
                            pageUrl = ctrl?.currentLiveUrl ?: shellState.currentUrl,
                            downloadManager = downloadManager,
                            webController = ctrl,
                        )
                    },
                )
                controllerRef.set(controller)
            }
            val controller = controllerRef.get()!!
            composeRule.setContent {
                AndroidView(
                    factory = { controller.webView },
                    modifier = Modifier.fillMaxSize(),
                )
            }
            composeRule.waitForIdle()
            composeRule.runOnUiThread {
                controller.bindServer(profile, DeviceLayoutClassifier.classify(412, 915))
            }
            assertTrue("Test page did not load", pageLoaded.await(15, TimeUnit.SECONDS))
            composeRule.waitForIdle()

            // 0) Confirm the real production APP_CSP (`connect-src 'self' ws: wss:`) actually
            //    blocks fetch(blobUrl) in Chromium WebView so this test genuinely covers round 2!
            composeRule.waitUntil(timeoutMillis = 10_000L) {
                val status = evalJsSync(controller, "String(window.__cspBlocksBlobFetch || '')")
                status == "blocked" || status == "allowed"
            }
            assertEquals(
                "Production APP_CSP must block fetch(blobUrl) via connect-src 'self' ws: wss:",
                "blocked",
                evalJsSync(controller, "String(window.__cspBlocksBlobFetch || '')"),
            )

            // 1) Trigger same-origin blob: export WITH synchronous URL.revokeObjectURL(url) under APP_CSP.
            evalJsSync(controller, "window.triggerBlobExport(); 'triggered'")
            composeRule.waitUntil(timeoutMillis = 15_000L) {
                downloadManager.bannerState.value is DownloadBannerState.Completed ||
                    downloadManager.bannerState.value is DownloadBannerState.Failed
            }
            val blobState = downloadManager.bannerState.value
            assertTrue("Expected Completed banner for blob export under APP_CSP, got $blobState", blobState is DownloadBannerState.Completed)
            val blobCompleted = blobState as DownloadBannerState.Completed
            savedUrisToClean.add(blobCompleted.savedUri)
            assertEquals("transcript-export.json", blobCompleted.filename)
            assertEquals("application/json", blobCompleted.mimeType)
            val blobSavedContent = context.contentResolver.openInputStream(blobCompleted.savedUri)?.use {
                it.readBytes().toString(Charsets.UTF_8)
            }
            assertEquals("""{"kind":"transcript","ok":true}""", blobSavedContent)

            // 2) Trigger multi-chunk (600 KiB) blob: export with synchronous revoke under APP_CSP.
            downloadManager.dismissBanner()
            evalJsSync(controller, "window.triggerMultiChunkBlobExport(); 'triggered'")
            composeRule.waitUntil(timeoutMillis = 15_000L) {
                downloadManager.bannerState.value is DownloadBannerState.Completed ||
                    downloadManager.bannerState.value is DownloadBannerState.Failed
            }
            val multiState = downloadManager.bannerState.value
            assertTrue("Expected Completed banner for multi-chunk blob export, got $multiState", multiState is DownloadBannerState.Completed)
            val multiCompleted = multiState as DownloadBannerState.Completed
            savedUrisToClean.add(multiCompleted.savedUri)
            assertEquals("ink-export.pdf", multiCompleted.filename)
            assertEquals("application/pdf", multiCompleted.mimeType)
            assertEquals(600L * 1024L, multiCompleted.byteCount)
            val multiBytes = context.contentResolver.openInputStream(multiCompleted.savedUri)?.use {
                it.readBytes()
            }
            assertNotNull(multiBytes)
            assertEquals(600 * 1024, multiBytes!!.size)
            assertEquals(0.toByte(), multiBytes[0])
            assertEquals(17.toByte(), multiBytes[17])
            assertEquals((599_999 and 0xff).toByte(), multiBytes[599_999])

            // 3) Trigger same-origin data: URL export under APP_CSP.
            downloadManager.dismissBanner()
            evalJsSync(controller, "window.triggerDataExport(); 'triggered'")
            composeRule.waitUntil(timeoutMillis = 15_000L) {
                downloadManager.bannerState.value is DownloadBannerState.Completed ||
                    downloadManager.bannerState.value is DownloadBannerState.Failed
            }
            val dataState = downloadManager.bannerState.value
            assertTrue("Expected Completed banner for data export, got $dataState", dataState is DownloadBannerState.Completed)
            val dataCompleted = dataState as DownloadBannerState.Completed
            savedUrisToClean.add(dataCompleted.savedUri)
            assertEquals("notes-export.md", dataCompleted.filename)
            val dataSavedContent = context.contentResolver.openInputStream(dataCompleted.savedUri)?.use {
                it.readBytes().toString(Charsets.UTF_8)
            }
            assertEquals("# Notes\na+b", dataSavedContent)

            // 4) Oversize (> 25 MiB) blob export MUST be refused with a visible Failed banner.
            downloadManager.dismissBanner()
            evalJsSync(controller, "window.triggerOversizeBlobExport(); 'triggered'")
            composeRule.waitUntil(timeoutMillis = 15_000L) {
                downloadManager.bannerState.value is DownloadBannerState.Completed ||
                    downloadManager.bannerState.value is DownloadBannerState.Failed
            }
            val oversizeState = downloadManager.bannerState.value
            assertTrue(
                "Oversize >25 MiB blob must show visible Failed banner, got $oversizeState",
                oversizeState is DownloadBannerState.Failed,
            )
            assertTrue(
                "Oversize error should mention 25 MB limit, got ${(oversizeState as DownloadBannerState.Failed).message}",
                oversizeState.message.contains("25 MB"),
            )

            // 5) Off-origin page, off-origin blob, and invalid URL show visible Failed banner instead of silent drop.
            downloadManager.dismissBanner()
            composeRule.runOnUiThread {
                val offOriginPageRes = handleWebDownloadRequest(
                    url = "blob:$baseUrl/550e8400-e29b-41d4-a716-446655440001",
                    userAgent = "",
                    contentDisposition = "",
                    mimeType = "application/json",
                    originGuard = guard,
                    pageUrl = "https://evil.example/phish",
                    downloadManager = downloadManager,
                    webController = controller,
                )
                assertEquals(DownloadValidationResult.OffOriginPageDenied, offOriginPageRes)
            }
            assertTrue(
                "Off-origin page blob download must show visible Failed banner",
                downloadManager.bannerState.value is DownloadBannerState.Failed,
            )

            downloadManager.dismissBanner()
            composeRule.runOnUiThread {
                val res = handleWebDownloadRequest(
                    url = "blob:https://evil.example/550e8400-e29b-41d4-a716-446655440000",
                    userAgent = "",
                    contentDisposition = "",
                    mimeType = "application/json",
                    originGuard = guard,
                    pageUrl = controller.currentLiveUrl,
                    downloadManager = downloadManager,
                    webController = controller,
                )
                assertEquals(DownloadValidationResult.OffOriginPageDenied, res)
            }
            assertTrue(
                "Off-origin blob must show visible Failed banner",
                downloadManager.bannerState.value is DownloadBannerState.Failed,
            )

            downloadManager.dismissBanner()
            composeRule.runOnUiThread {
                val res = handleWebDownloadRequest(
                    url = "javascript:alert(1)",
                    userAgent = "",
                    contentDisposition = "",
                    mimeType = "",
                    originGuard = guard,
                    pageUrl = controller.currentLiveUrl,
                    downloadManager = downloadManager,
                    webController = controller,
                )
                assertEquals(DownloadValidationResult.InvalidUrl, res)
            }
            assertTrue(
                "Invalid download URL must show visible Failed banner",
                downloadManager.bannerState.value is DownloadBannerState.Failed,
            )

            // 6) App Lock active denies both blob and data downloads with zero banner.
            downloadManager.cancelAllAndClear()
            locked.set(true)
            composeRule.runOnUiThread {
                val lockedBlobRes = handleWebDownloadRequest(
                    url = "blob:$baseUrl/550e8400-e29b-41d4-a716-446655440002",
                    userAgent = "",
                    contentDisposition = "",
                    mimeType = "application/json",
                    originGuard = guard,
                    pageUrl = controller.currentLiveUrl,
                    downloadManager = downloadManager,
                    webController = controller,
                )
                assertEquals(DownloadValidationResult.LockedDenied, lockedBlobRes)
                val lockedDataRes = handleWebDownloadRequest(
                    url = "data:text/plain,secret",
                    userAgent = "",
                    contentDisposition = "",
                    mimeType = "text/plain",
                    originGuard = guard,
                    pageUrl = controller.currentLiveUrl,
                    downloadManager = downloadManager,
                    webController = controller,
                )
                assertEquals(DownloadValidationResult.LockedDenied, lockedDataRes)
            }
            assertNull("Locked download must not display a banner", downloadManager.bannerState.value)
        } finally {
            downloadManager.cancelAllAndClear()
            for (uri in savedUrisToClean) {
                try {
                    context.contentResolver.delete(uri, null, null)
                } catch (_: Exception) {
                }
            }
            composeRule.runOnUiThread { controllerRef.get()?.destroy() }
            server.stop()
        }
    }

    @Test
    fun finding3_notificationTapForNonActiveServerSwitchesAndNavigatesWhenReady() {
        val serverANavHits = AtomicBoolean(false)
        val serverALoaded = CountDownLatch(1)
        val serverBLoaded = CountDownLatch(1)

        fun htmlForServer(label: String): ByteArray = """
            <!doctype html>
            <html>
            <body>
              <div id="server">$label</div>
              <script>
                window.__serverLabel = '$label';
                window.__navEvents = [];
                window.addEventListener('pocketagent:navigate', function(ev) {
                  window.__navEvents.push(JSON.stringify(ev.detail || {}));
                  window.location.hash = (ev.detail && ev.detail.route) ? ev.detail.route : window.location.hash;
                  try { fetch('/nav-hit'); } catch (_) {}
                });
              </script>
            </body>
            </html>
        """.trimIndent().toByteArray()

        val serverA = Phase1LocalHttpServer { path ->
            if (path.startsWith("/nav-hit")) {
                serverANavHits.set(true)
                Phase1HttpReply(200, "text/plain", "ok".toByteArray())
            } else {
                Phase1HttpReply(200, "text/html; charset=utf-8", htmlForServer("A"))
            }
        }
        val serverB = Phase1LocalHttpServer { path ->
            if (path.startsWith("/nav-hit")) {
                Phase1HttpReply(200, "text/plain", "ok".toByteArray())
            } else {
                Phase1HttpReply(200, "text/html; charset=utf-8", htmlForServer("B"))
            }
        }
        serverA.start()
        serverB.start()

        val store = ServerStore()
        val profileA = store.add(
            name = "Alpha",
            urlString = "http://127.0.0.1:${serverA.port}",
            id = "srv-alpha",
            kind = ServerKind.STANDALONE,
            select = true,
        )
        val profileB = store.add(
            name = "Beta",
            urlString = "http://127.0.0.1:${serverB.port}",
            id = "srv-beta",
            kind = ServerKind.STANDALONE,
            select = false,
        )
        store.select(profileA.id)

        val controllerRef = AtomicReference<PocketWebViewController?>()
        val tapState = mutableStateOf<DeferredUnlockEvent.NotificationTap?>(null)

        try {
            composeRule.setContent {
                val snapshot by store.state.collectAsState()
                val activeProfile = snapshot.activeProfile
                val shellState = remember { WebShellState() }
                val layoutProfile = remember { DeviceLayoutClassifier.classify(412, 915) }
                var prevId by remember { mutableStateOf<String?>(null) }

                val controller = remember {
                    PocketWebViewController(
                        context = context,
                        shellState = shellState,
                        isLockedProvider = { false },
                        onDidFinishLoad = { profileId, _ ->
                            if (profileId == profileA.id) serverALoaded.countDown()
                            if (profileId == profileB.id) serverBLoaded.countDown()
                        },
                        onBridgeMessage = {},
                        onDeepLink = {},
                    ).also { controllerRef.set(it) }
                }

                // Mirrors RootShellScreen's server-switch effect using clearPendingNavigateUnlessFor.
                LaunchedEffect(activeProfile?.id) {
                    val previous = prevId
                    prevId = activeProfile?.id
                    if (previous != null && previous != activeProfile?.id) {
                        controller.clearPendingNavigateUnlessFor(activeProfile?.id)
                    }
                }

                val pendingTap = tapState.value
                LaunchedEffect(pendingTap) {
                    if (pendingTap != null) {
                        val resolution = NotificationTapTargetResolver.resolve(
                            tap = pendingTap,
                            profiles = store.profiles,
                            currentActiveProfileId = store.activeProfileId,
                        )
                        if (resolution is NotificationTapResolution.Navigate) {
                            if (resolution.requiresServerSwitch) {
                                store.select(resolution.targetProfile.id)
                            }
                            val selected = store.activeProfile
                            if (selected != null && selected.id == resolution.targetProfile.id) {
                                controller.dispatchNavigateEvent(
                                    route = resolution.hashRoute,
                                    action = resolution.action?.wireName,
                                    notificationTag = resolution.notificationTag,
                                    expectedProfileId = selected.id,
                                )
                            }
                        }
                        tapState.value = null
                    }
                }

                if (activeProfile != null) {
                    PocketWebViewHost(
                        controller = controller,
                        profile = activeProfile,
                        layoutProfile = layoutProfile,
                        reloadToken = 0,
                        modifier = Modifier.fillMaxSize(),
                    )
                }
            }

            assertTrue("Server A did not finish loading", serverALoaded.await(15, TimeUnit.SECONDS))
            composeRule.waitForIdle()
            val controller = controllerRef.get()!!
            assertEquals("A", evalJsSync(controller, "window.__serverLabel"))

            // Tap a notification targeting non-active Server B while Server A is active.
            composeRule.runOnUiThread {
                tapState.value = DeferredUnlockEvent.NotificationTap(
                    hashRoute = "#/s/sess-42",
                    expectedOriginSerialized = profileB.origin!!.serialized,
                    notificationTag = "approval-42",
                    kind = NativeNotificationKind.APPROVAL,
                )
            }

            // Store switches immediately to Server B, Server B loads, and deferred navigate fires on Server B.
            composeRule.waitUntil(timeoutMillis = 15_000L) { store.activeProfileId == profileB.id }
            composeRule.waitForIdle()
            composeRule.waitUntil(timeoutMillis = 15_000L) {
                serverBLoaded.count == 0L
            }

            composeRule.waitUntil(timeoutMillis = 10_000L) {
                evalJsSync(controller, "window.__serverLabel") == "B" &&
                    evalJsSync(controller, "String((window.__navEvents || []).length)") == "1"
            }

            val navJson = evalJsSync(controller, "window.__navEvents[0]")
            assertTrue("Expected target route #/s/sess-42 in $navJson", navJson.contains("#/s/sess-42"))
            assertTrue("Expected approval-open action in $navJson", navJson.contains("approval-open"))
            assertTrue("Expected notificationTag approval-42 in $navJson", navJson.contains("approval-42"))
            assertEquals("#/s/sess-42", evalJsSync(controller, "window.location.hash"))
            assertFalse("Server A must NOT receive notification navigation intended for Server B", serverANavHits.get())
        } finally {
            composeRule.runOnUiThread { controllerRef.get()?.destroy() }
            serverA.stop()
            serverB.stop()
        }
    }

    private fun evalJsSync(controller: PocketWebViewController, expression: String): String {
        val latch = CountDownLatch(1)
        val resultRef = AtomicReference<String>("")
        composeRule.runOnUiThread {
            controller.webView.evaluateJavascript(expression) { raw ->
                val decoded = try {
                    if (raw == null || raw == "null") "" else Json.decodeFromString<String>(raw)
                } catch (_: Exception) {
                    raw.orEmpty().trim('"')
                }
                resultRef.set(decoded)
                latch.countDown()
            }
        }
        assertTrue("JS evaluation timed out for: $expression", latch.await(10, TimeUnit.SECONDS))
        return resultRef.get()
    }
}

/**
 * Exact production `APP_CSP` header copied from `apps/server/src/security-headers.ts`
 * and `apps/hub/src/app.ts` (`connect-src 'self' ws: wss:` blocks `fetch(blob:)`).
 */
private val PRODUCTION_APP_CSP = listOf(
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    "connect-src 'self' ws: wss:",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
).joinToString("; ")

private data class Phase1HttpReply(
    val status: Int,
    val contentType: String,
    val body: ByteArray,
    val headers: Map<String, String> = emptyMap(),
)

private class Phase1LocalHttpServer(
    private val handler: (path: String) -> Phase1HttpReply,
) {
    private val socket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
    @Volatile
    private var running = false
    private var worker: Thread? = null

    val port: Int get() = socket.localPort

    fun start() {
        running = true
        worker = thread(isDaemon = true, name = "Phase1ReviewTestHttp") {
            while (running) {
                val client = try {
                    socket.accept()
                } catch (_: Exception) {
                    break
                }
                thread(isDaemon = true) {
                    client.use { conn ->
                        try {
                            conn.soTimeout = 5000
                            val reader = BufferedReader(InputStreamReader(conn.getInputStream()))
                            val requestLine = reader.readLine() ?: return@use
                            while (true) {
                                val line = reader.readLine()
                                if (line.isNullOrEmpty()) break
                            }
                            val path = requestLine.split(" ").getOrNull(1) ?: "/"
                            val reply = handler(path)
                            val out = conn.getOutputStream()
                            val header = buildString {
                                append("HTTP/1.1 ${reply.status} OK\r\n")
                                append("Content-Type: ${reply.contentType}\r\n")
                                append("Content-Length: ${reply.body.size}\r\n")
                                for ((k, v) in reply.headers) {
                                    append("$k: $v\r\n")
                                }
                                append("Connection: close\r\n")
                                append("\r\n")
                            }
                            out.write(header.toByteArray(Charsets.ISO_8859_1))
                            out.write(reply.body)
                            out.flush()
                        } catch (_: Exception) {
                        }
                    }
                }
            }
        }
    }

    fun stop() {
        running = false
        try {
            socket.close()
        } catch (_: Exception) {
        }
        worker?.join(1000)
    }
}
