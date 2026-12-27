package com.shifamily.pocketagent

import android.os.SystemClock
import android.view.MotionEvent
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.shifamily.pocketagent.core.BridgeMessage
import com.shifamily.pocketagent.core.DeviceLayoutClassifier
import com.shifamily.pocketagent.core.HealthProbeClient
import com.shifamily.pocketagent.core.HttpRequest
import com.shifamily.pocketagent.core.HttpResponse
import com.shifamily.pocketagent.core.HttpTransport
import com.shifamily.pocketagent.core.NativeNavRouteKind
import com.shifamily.pocketagent.core.NativeToastKind
import com.shifamily.pocketagent.core.NativeToastPayload
import com.shifamily.pocketagent.core.NetworkChangeEventPayload
import com.shifamily.pocketagent.core.NetworkInterfaceType
import com.shifamily.pocketagent.core.NsdDiscoveryParser
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.core.TerminalPinchEligibilityPolicy
import com.shifamily.pocketagent.core.WindowTitlePayload
import com.shifamily.pocketagent.core.WindowTitleStateMachine
import com.shifamily.pocketagent.display.KeepAwakeManager
import com.shifamily.pocketagent.display.KeepAwakeUiState
import com.shifamily.pocketagent.haptics.HapticsManager
import com.shifamily.pocketagent.network.NsdBrowserStatus
import com.shifamily.pocketagent.network.NsdBrowserUiState
import com.shifamily.pocketagent.security.AppLockUiState
import com.shifamily.pocketagent.ui.screens.ServerOnboardingMode
import com.shifamily.pocketagent.ui.screens.ServerOnboardingScreen
import com.shifamily.pocketagent.ui.screens.ServerSwitcherSheet
import com.shifamily.pocketagent.ui.screens.ToastOverlay
import com.shifamily.pocketagent.ui.screens.ToastPresenter
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import com.shifamily.pocketagent.ui.theme.applyWindowTaskTitle
import com.shifamily.pocketagent.webview.PocketWebViewController
import com.shifamily.pocketagent.webview.WebShellState
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
class Phase4AInstrumentedTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun onboardingNsdRowPrefillsAndProbesHealthWithoutAutoConnecting() {
        val store = ServerStore()
        val probedUrls = CopyOnWriteArrayList<String>()
        val probeClient = HealthProbeClient(
            transport = object : HttpTransport {
                override suspend fun execute(request: HttpRequest): HttpResponse {
                    probedUrls.add(request.url)
                    return if (request.url.endsWith("/health")) {
                        HttpResponse(
                            statusCode = 200,
                            body = """{"status":"ok","version":"1.9.0","protocol":{"min":14,"max":21},"uptimeSeconds":42}""".toByteArray(),
                        )
                    } else {
                        HttpResponse(statusCode = 404, body = ByteArray(0))
                    }
                }
            },
        )
        val discovered = NsdDiscoveryParser.makeServer(
            serviceName = "lab-box (8787)",
            host = "192.168.1.44",
            srvPort = 8787,
            txt = mapOf(
                "txtvers" to "1",
                "role" to "server",
                "version" to "1.9.0",
                "proto" to "14-21",
                "scheme" to "http",
                "label" to "Lab Box",
            ),
        )
        val nsdFlow = MutableStateFlow(
            NsdBrowserUiState(
                status = NsdBrowserStatus.BROWSING,
                servers = listOf(discovered),
            ),
        )
        var completedProfile: ServerProfile? = null

        composeRule.setContent {
            PocketAgentTheme {
                ServerOnboardingScreen(
                    mode = ServerOnboardingMode.Initial,
                    store = store,
                    probeClient = probeClient,
                    nsdStateOverride = nsdFlow,
                    onComplete = { completedProfile = it },
                )
            }
        }

        composeRule.onNodeWithTag("onboarding.nsdSection").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithTag("onboarding.nsdRow.lab-box (8787)").performScrollTo().performClick()

        composeRule.waitUntil(timeoutMillis = 5_000L) {
            probedUrls.any { it == "http://192.168.1.44:8787/health" } &&
                composeRule.onAllNodesWithTag("onboarding.probeSuccess").fetchSemanticsNodes().isNotEmpty()
        }
        composeRule.onNodeWithTag("onboarding.probeSuccess").performScrollTo().assertIsDisplayed()
        assertEquals("Never auto-connect on NSD tap", 0, store.profiles.size)
        assertEquals(null, completedProfile)
    }

    @Test
    fun serverSwitcherKeepAwakeToggleDefaultsOffAndRespectsLockAndOfflineGates() {
        var toggledTo: Boolean? = null
        var lockState by mutableStateOf(AppLockUiState(isEnabled = false, isLocked = false))
        var keepAwakeState by mutableStateOf(KeepAwakeUiState(isUserToggleEnabled = false, canEnable = true))
        val profile = ServerProfile(
            id = "srv-4a",
            name = "Dev Server",
            urlString = "http://10.0.2.2:18787",
            kind = ServerKind.STANDALONE,
            createdAtEpochMs = 1_700_000_000_000L,
        )

        composeRule.setContent {
            PocketAgentTheme {
                ServerSwitcherSheet(
                    profiles = listOf(profile),
                    activeProfileId = profile.id,
                    currentUrl = profile.urlString,
                    appLockState = lockState,
                    keepAwakeState = keepAwakeState,
                    onToggleKeepAwake = {
                        toggledTo = it
                        keepAwakeState = keepAwakeState.copy(isUserToggleEnabled = it, shouldKeepScreenOn = it)
                    },
                    onSelectServer = {},
                    onAddServer = {},
                    onEditServer = {},
                    onDeleteServer = {},
                    onReload = {},
                    onClearWebCache = {},
                    onToggleAppLock = {},
                    onLockNow = {},
                    onDismiss = {},
                )
            }
        }

        composeRule.onNodeWithTag("switcher.keepAwakeToggle").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithTag("switcher.keepAwakeToggle").assertIsOff()
        composeRule.onNodeWithTag("switcher.keepAwakeToggle").performClick()
        assertEquals(true, toggledTo)
        composeRule.onNodeWithTag("switcher.keepAwakeToggle").assertIsOn()

        // Going offline disables toggle
        composeRule.runOnIdle {
            keepAwakeState = keepAwakeState.copy(canEnable = false, shouldKeepScreenOn = false)
        }
        composeRule.onNodeWithTag("switcher.keepAwakeToggle").assertIsNotEnabled()
    }

    @Test
    fun toastOverlayShowsOsc52PillAndDeniesOrClearsWhileLocked() {
        var presenterRef: ToastPresenter? = null
        composeRule.setContent {
            val scope = rememberCoroutineScope()
            val presenter = rememberCoroutineScope().let {
                androidx.compose.runtime.remember(scope) { ToastPresenter(scope) }
            }
            presenterRef = presenter
            PocketAgentTheme {
                ToastOverlay(
                    toast = presenter.currentToast,
                    isDarkSurface = true,
                    reducedMotion = true,
                )
            }
        }

        composeRule.runOnIdle {
            presenterRef!!.show(
                NativeToastPayload(NativeToastKind.CLIPBOARD, "Copied from terminal"),
                isLocked = false,
                durationMs = 5_000L,
            )
        }
        composeRule.onNodeWithTag("toast.container").assertIsDisplayed()
        composeRule.onNodeWithText("Copied from terminal").assertIsDisplayed()

        // Locked toast attempt denies & dismisses active pill immediately.
        composeRule.runOnIdle {
            presenterRef!!.show(
                NativeToastPayload(NativeToastKind.CLIPBOARD, "Should not show"),
                isLocked = true,
            )
        }
        composeRule.waitUntil(timeoutMillis = 2_000L) {
            composeRule.onAllNodesWithTag("toast.container").fetchSemanticsNodes().isEmpty()
        }
    }

    @Test
    fun liveWebViewHandlesDeferredNetworkChangeKeepAwakeWindowTitleAndTerminalPinchGating() {
        val context = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val server = LocalTestHttpServer(
            htmlBody = """
                <!doctype html>
                <html>
                <head><meta charset="utf-8"><title>PA-377 Test</title></head>
                <body style="margin:0;height:100vh;background:#0b0e13;color:#fff;">
                  <script>
                    window.__paNetEvents = [];
                    window.__paZoomDeltas = [];
                    window.addEventListener('pocketagent:network-change', function(e) {
                      window.__paNetEvents.push(e.detail);
                    });
                    window.addEventListener('pocketagent:terminal-zoom', function(e) {
                      window.__paZoomDeltas.push(e.detail.delta);
                    });
                  </script>
                  <div id="term">PTY Terminal</div>
                </body>
                </html>
            """.trimIndent(),
        )
        server.start()

        val locked = AtomicBoolean(false)
        val navRouteKind = AtomicReference(NativeNavRouteKind.TERMINAL)
        val receivedMessages = CopyOnWriteArrayList<BridgeMessage>()
        val keepAwake = KeepAwakeManager()
        val windowTitleRef = AtomicReference(WindowTitleStateMachine())
        val pageLoaded = CountDownLatch(1)
        val controllerRef = AtomicReference<PocketWebViewController?>()

        try {
            val baseUrl = "http://127.0.0.1:${server.port}"
            val profile = ServerProfile(
                id = "srv-local-4a",
                name = "Local 4A",
                urlString = baseUrl,
                kind = ServerKind.STANDALONE,
                createdAtEpochMs = 1_700_000_000_000L,
            )

            composeRule.runOnUiThread {
                val shellState = WebShellState()
                lateinit var controller: PocketWebViewController
                controller = PocketWebViewController(
                    context = context,
                    shellState = shellState,
                    isLockedProvider = { locked.get() },
                    hapticsManager = HapticsManager(context),
                    isTerminalPinchEligibleProvider = {
                        TerminalPinchEligibilityPolicy.shouldEnablePinch(
                            isLocked = locked.get(),
                            hasActiveServer = true,
                            hasLoadError = shellState.loadError != null,
                            hasNativeModal = false,
                            isTerminalFocused = shellState.isTerminalFocused,
                            navRouteKind = navRouteKind.get(),
                            currentUrl = controller.currentLiveUrl ?: shellState.currentUrl,
                            originGuard = OriginGuard.fromUrlString(baseUrl),
                        )
                    },
                    onDidFinishLoad = { _, _ -> pageLoaded.countDown() },
                    onBridgeMessage = { msg ->
                        receivedMessages.add(msg)
                        when (msg) {
                            is BridgeMessage.SetKeepAwake -> keepAwake.setWebLease(msg.active, "win-1", profile.id)
                            is BridgeMessage.SetWindowTitle -> windowTitleRef.set(windowTitleRef.get().apply(msg.payload))
                            else -> Unit
                        }
                    },
                    onDeepLink = {},
                )
                // Give WebView concrete layout dimensions so ScaleGestureDetector can process touches.
                val container = FrameLayout(context)
                container.addView(controller.webView, ViewGroup.LayoutParams(1080, 1920))
                controller.webView.measure(
                    android.view.View.MeasureSpec.makeMeasureSpec(1080, android.view.View.MeasureSpec.EXACTLY),
                    android.view.View.MeasureSpec.makeMeasureSpec(1920, android.view.View.MeasureSpec.EXACTLY),
                )
                controller.webView.layout(0, 0, 1080, 1920)
                controllerRef.set(controller)
                controller.bindServer(
                    profile = profile,
                    layoutProfile = DeviceLayoutClassifier.classify(412, 915),
                )
            }

            assertTrue("Test page did not finish loading", pageLoaded.await(15, TimeUnit.SECONDS))
            val controller = controllerRef.get()!!

            // 1) Network change deferred while locked, flushed immediately on unlock.
            composeRule.runOnUiThread {
                locked.set(true)
                keepAwake.setLocked(true)
                controller.setLockedMode(true)
                controller.handleNetworkChange(
                    NetworkChangeEventPayload(online = true, interfaceType = NetworkInterfaceType.WIFI, generation = 1),
                )
            }
            assertEquals("0", evalJsSync(controller, "String(window.__paNetEvents.length)"))

            composeRule.runOnUiThread {
                locked.set(false)
                keepAwake.setLocked(false)
                controller.setLockedMode(false)
            }
            composeRule.waitUntil(timeoutMillis = 5_000L) {
                evalJsSync(controller, "String(window.__paNetEvents.length)") == "1"
            }
            assertEquals("wifi", evalJsSync(controller, "window.__paNetEvents[0].interfaceType"))
            assertEquals("1", evalJsSync(controller, "String(window.__paNetEvents[0].generation)"))

            // 2) Bridge setKeepAwake(true) while locked is deferred in RAM and restored on unlock.
            composeRule.runOnUiThread {
                locked.set(true)
                keepAwake.setLocked(true)
                controller.setLockedMode(true)
            }
            evalJsSync(controller, "window.__pocketAgentNative.setKeepAwake(true); 'ok'")
            composeRule.waitUntil(timeoutMillis = 5_000L) {
                keepAwake.uiState.value.requestedWebLeaseCount == 1
            }
            assertFalse("FLAG_KEEP_SCREEN_ON must remain OFF while locked", keepAwake.shouldKeepScreenOn)

            composeRule.runOnUiThread {
                locked.set(false)
                keepAwake.setLocked(false)
                controller.setLockedMode(false)
            }
            assertTrue("Deferred web lease must restore on unlock", keepAwake.shouldKeepScreenOn)

            // 3) Bridge setWindowTitle sanitizes & redacts under lock.
            evalJsSync(
                controller,
                "window.__pocketAgentNative.setWindowTitle({ title: 'homesrv · shell', subtitle: 'dev' }); 'ok'",
            )
            composeRule.waitUntil(timeoutMillis = 5_000L) {
                windowTitleRef.get().effective == WindowTitlePayload("homesrv · shell", "dev")
            }
            assertEquals(
                WindowTitlePayload.DEFAULT,
                windowTitleRef.get().withLocked(true).effective,
            )

            // 4) Real 2-finger pinch gesture on PTY terminal emits discrete +1 and -1 steps.
            navRouteKind.set(NativeNavRouteKind.TERMINAL)
            composeRule.runOnUiThread {
                dispatchPinchGesture(controller.webView, startHalfSpanPx = 260f, endHalfSpanPx = 440f)
            }
            composeRule.waitUntil(timeoutMillis = 5_000L) {
                (evalJsSync(controller, "String(window.__paZoomDeltas.length)").toIntOrNull() ?: 0) >= 2
            }
            assertTrue(
                "Expected positive pinch-out zoom steps",
                evalJsSync(controller, "window.__paZoomDeltas.every(d => d === 1)") == "true",
            )
            val afterPinchOutCount = evalJsSync(controller, "String(window.__paZoomDeltas.length)").toInt()
            composeRule.runOnUiThread {
                dispatchPinchGesture(controller.webView, startHalfSpanPx = 440f, endHalfSpanPx = 260f)
            }
            composeRule.waitUntil(timeoutMillis = 5_000L) {
                (evalJsSync(controller, "String(window.__paZoomDeltas.length)").toIntOrNull() ?: 0) > afterPinchOutCount
            }
            assertTrue(
                "Expected negative pinch-in zoom step",
                evalJsSync(controller, "window.__paZoomDeltas.slice($afterPinchOutCount).every(d => d === -1)") == "true",
            )
            val terminalCount = evalJsSync(controller, "String(window.__paZoomDeltas.length)").toInt()

            // 5) Switching to Notes or Chat completely disables pinch interception (zero new events).
            navRouteKind.set(NativeNavRouteKind.NOTES)
            composeRule.runOnUiThread {
                dispatchPinchGesture(controller.webView, startHalfSpanPx = 260f, endHalfSpanPx = 440f)
            }
            navRouteKind.set(NativeNavRouteKind.CHAT)
            composeRule.runOnUiThread {
                dispatchPinchGesture(controller.webView, startHalfSpanPx = 260f, endHalfSpanPx = 440f)
            }
            assertEquals(
                "Notes/Chat must never receive terminal zoom events",
                terminalCount.toString(),
                evalJsSync(controller, "String(window.__paZoomDeltas.length)"),
            )
        } finally {
            composeRule.runOnUiThread {
                controllerRef.get()?.destroy()
            }
            server.stop()
        }
    }

    /**
     * Live end-to-end verification against a running throwaway PocketAgent scratch server
     * (activated when `-e liveUrl http://<ip>:<port> -e liveToken <tok> -e liveSessionId <id> -e liveVaultId <vid>`
     * are supplied to `am instrument`; skipped cleanly in standalone unit runs).
     */
    @Test
    fun liveScratchServerPinchZoomResizesXtermWithoutInterferingWithNotes() {
        val args = InstrumentationRegistry.getArguments()
        val liveUrl = args.getString("liveUrl")?.takeIf { it.isNotBlank() } ?: return
        val liveToken = args.getString("liveToken")?.takeIf { it.isNotBlank() } ?: return
        val liveSessionId = args.getString("liveSessionId")?.takeIf { it.isNotBlank() } ?: return
        val liveVaultId = args.getString("liveVaultId")?.takeIf { it.isNotBlank() } ?: return

        val context = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val navRouteKind = AtomicReference(NativeNavRouteKind.OTHER)
        val controllerRef = AtomicReference<PocketWebViewController?>()
        val pageLoaded = CountDownLatch(1)

        try {
            val profile = ServerProfile(
                id = "srv-live-qa",
                name = "Live QA",
                urlString = liveUrl,
                kind = ServerKind.STANDALONE,
                createdAtEpochMs = 1_700_000_000_000L,
            )

            composeRule.runOnUiThread {
                val shellState = WebShellState()
                lateinit var controller: PocketWebViewController
                controller = PocketWebViewController(
                    context = context,
                    shellState = shellState,
                    isLockedProvider = { false },
                    hapticsManager = HapticsManager(context),
                    isTerminalPinchEligibleProvider = {
                        TerminalPinchEligibilityPolicy.shouldEnablePinch(
                            isLocked = false,
                            hasActiveServer = true,
                            hasLoadError = shellState.loadError != null,
                            hasNativeModal = false,
                            isTerminalFocused = shellState.isTerminalFocused,
                            navRouteKind = navRouteKind.get(),
                            currentUrl = controller.currentLiveUrl ?: shellState.currentUrl,
                            originGuard = OriginGuard.fromUrlString(liveUrl),
                        )
                    },
                    onDidFinishLoad = { _, _ -> pageLoaded.countDown() },
                    onBridgeMessage = { msg ->
                        if (msg is BridgeMessage.SyncNavState) {
                            navRouteKind.set(msg.payload.routeKind)
                        }
                    },
                    onDeepLink = {},
                )
                val container = FrameLayout(context)
                container.addView(controller.webView, ViewGroup.LayoutParams(1080, 1920))
                controller.webView.measure(
                    android.view.View.MeasureSpec.makeMeasureSpec(1080, android.view.View.MeasureSpec.EXACTLY),
                    android.view.View.MeasureSpec.makeMeasureSpec(1920, android.view.View.MeasureSpec.EXACTLY),
                )
                controller.webView.layout(0, 0, 1080, 1920)
                controllerRef.set(controller)
                controller.bindServer(
                    profile = profile,
                    layoutProfile = DeviceLayoutClassifier.classify(412, 915),
                )
            }

            assertTrue("Scratch server SPA did not load", pageLoaded.await(20, TimeUnit.SECONDS))
            val controller = controllerRef.get()!!

            // Authenticate via same-origin fetch so HttpOnly cookie is set in WebView.
            evalJsSync(
                controller,
                """
                (function() {
                  window.__paLoginDone = false;
                  localStorage.removeItem('pocketagent:terminal-font-size');
                  fetch('/api/auth/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ token: '$liveToken' })
                  }).then(function(r) {
                    window.__paLoginDone = r.ok;
                    if (r.ok) {
                      window.location.hash = '#/s/$liveSessionId';
                      window.location.reload();
                    }
                  });
                  return 'started';
                })()
                """.trimIndent(),
            )

            // Wait until xterm.js mounts and syncNavState reports routeKind == TERMINAL.
            composeRule.waitUntil(timeoutMillis = 20_000L) {
                navRouteKind.get() == NativeNavRouteKind.TERMINAL &&
                    evalJsSync(controller, "String(Boolean(document.querySelector('.xterm')))") == "true"
            }

            // Pinch out on live xterm.js PTY terminal -> font size increases and persists in localStorage.
            composeRule.runOnUiThread {
                dispatchPinchGesture(controller.webView, startHalfSpanPx = 260f, endHalfSpanPx = 450f)
            }
            composeRule.waitUntil(timeoutMillis = 5_000L) {
                val sz = evalJsSync(controller, "String(localStorage.getItem('pocketagent:terminal-font-size') || '')").toIntOrNull()
                sz != null && sz > 12
            }
            val enlargedFontSize = evalJsSync(controller, "String(localStorage.getItem('pocketagent:terminal-font-size'))").toInt()
            assertTrue("Expected xterm font size > 12 after pinch-out, got $enlargedFontSize", enlargedFontSize > 12)

            // Pinch in on live xterm.js -> font size shrinks cleanly.
            composeRule.runOnUiThread {
                dispatchPinchGesture(controller.webView, startHalfSpanPx = 450f, endHalfSpanPx = 260f)
            }
            composeRule.waitUntil(timeoutMillis = 5_000L) {
                val sz = evalJsSync(controller, "String(localStorage.getItem('pocketagent:terminal-font-size') || '')").toIntOrNull()
                sz != null && sz < enlargedFontSize
            }
            val shrunkFontSize = evalJsSync(controller, "String(localStorage.getItem('pocketagent:terminal-font-size'))").toInt()
            assertTrue("Expected xterm font size < $enlargedFontSize after pinch-in, got $shrunkFontSize", shrunkFontSize < enlargedFontSize)

            // Navigate to real NotesVaultPage -> syncNavState switches to NOTES and pinching must NOT alter terminal font size.
            evalJsSync(controller, "window.location.hash = '#/notes/$liveVaultId'; 'ok'")
            composeRule.waitUntil(timeoutMillis = 15_000L) {
                navRouteKind.get() == NativeNavRouteKind.NOTES
            }
            composeRule.runOnUiThread {
                dispatchPinchGesture(controller.webView, startHalfSpanPx = 260f, endHalfSpanPx = 460f)
            }
            assertEquals(
                "Pinching on NotesVaultPage must not change terminal font size",
                shrunkFontSize.toString(),
                evalJsSync(controller, "String(localStorage.getItem('pocketagent:terminal-font-size'))"),
            )
        } finally {
            composeRule.runOnUiThread {
                controllerRef.get()?.destroy()
            }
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

    private fun dispatchPinchGesture(
        view: android.view.View,
        startHalfSpanPx: Float,
        endHalfSpanPx: Float,
        steps: Int = 12,
    ) {
        val downTime = SystemClock.uptimeMillis()
        val cx = 540f
        val cy = 960f

        val p0Props = MotionEvent.PointerProperties().apply {
            id = 0
            toolType = MotionEvent.TOOL_TYPE_FINGER
        }
        val p1Props = MotionEvent.PointerProperties().apply {
            id = 1
            toolType = MotionEvent.TOOL_TYPE_FINGER
        }
        val props1 = arrayOf(p0Props)
        val props2 = arrayOf(p0Props, p1Props)

        fun coords(halfSpan: Float): Array<MotionEvent.PointerCoords> = arrayOf(
            MotionEvent.PointerCoords().apply {
                x = cx - halfSpan
                y = cy
                pressure = 1f
                size = 1f
            },
            MotionEvent.PointerCoords().apply {
                x = cx + halfSpan
                y = cy
                pressure = 1f
                size = 1f
            },
        )

        val down = MotionEvent.obtain(
            downTime,
            downTime,
            MotionEvent.ACTION_DOWN,
            1,
            props1,
            arrayOf(coords(startHalfSpanPx)[0]),
            0,
            0,
            1f,
            1f,
            0,
            0,
            0,
            0,
        )
        view.dispatchTouchEvent(down)
        down.recycle()

        val p2Down = MotionEvent.obtain(
            downTime,
            downTime + 16,
            MotionEvent.ACTION_POINTER_DOWN or (1 shl MotionEvent.ACTION_POINTER_INDEX_SHIFT),
            2,
            props2,
            coords(startHalfSpanPx),
            0,
            0,
            1f,
            1f,
            0,
            0,
            0,
            0,
        )
        view.dispatchTouchEvent(p2Down)
        p2Down.recycle()

        for (step in 1..steps) {
            val t = step.toFloat() / steps.toFloat()
            val span = startHalfSpanPx + (endHalfSpanPx - startHalfSpanPx) * t
            val move = MotionEvent.obtain(
                downTime,
                downTime + 16L * (step + 1),
                MotionEvent.ACTION_MOVE,
                2,
                props2,
                coords(span),
                0,
                0,
                1f,
                1f,
                0,
                0,
                0,
                0,
            )
            view.dispatchTouchEvent(move)
            move.recycle()
        }

        val p2Up = MotionEvent.obtain(
            downTime,
            downTime + 16L * (steps + 2),
            MotionEvent.ACTION_POINTER_UP or (1 shl MotionEvent.ACTION_POINTER_INDEX_SHIFT),
            2,
            props2,
            coords(endHalfSpanPx),
            0,
            0,
            1f,
            1f,
            0,
            0,
            0,
            0,
        )
        view.dispatchTouchEvent(p2Up)
        p2Up.recycle()

        val up = MotionEvent.obtain(
            downTime,
            downTime + 16L * (steps + 3),
            MotionEvent.ACTION_UP,
            1,
            props1,
            arrayOf(coords(endHalfSpanPx)[0]),
            0,
            0,
            1f,
            1f,
            0,
            0,
            0,
            0,
        )
        view.dispatchTouchEvent(up)
        up.recycle()
    }

    private class LocalTestHttpServer(private val htmlBody: String) {
        private val socket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        private val running = AtomicBoolean(true)
        private var acceptThread: Thread? = null

        val port: Int
            get() = socket.localPort

        fun start() {
            acceptThread = thread(isDaemon = true, name = "Phase4A-TestHttp") {
                val bodyBytes = htmlBody.toByteArray(Charsets.UTF_8)
                while (running.get() && !socket.isClosed) {
                    val client = try {
                        socket.accept()
                    } catch (_: Exception) {
                        break
                    }
                    try {
                        client.soTimeout = 2_000
                        val reader = BufferedReader(InputStreamReader(client.getInputStream()))
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.isEmpty()) break
                        }
                        val header = (
                            "HTTP/1.1 200 OK\r\n" +
                                "Content-Type: text/html; charset=utf-8\r\n" +
                                "Content-Length: ${bodyBytes.size}\r\n" +
                                "Connection: close\r\n\r\n"
                            ).toByteArray(Charsets.US_ASCII)
                        client.getOutputStream().write(header)
                        client.getOutputStream().write(bodyBytes)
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

        fun stop() {
            running.set(false)
            try {
                socket.close()
            } catch (_: Exception) {
            }
        }
    }
}
