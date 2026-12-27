package com.shifamily.pocketagent

import android.content.ComponentName
import android.content.pm.PackageManager
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.shifamily.pocketagent.audio.AudioFocusManager
import com.shifamily.pocketagent.audio.SpokenCueService
import com.shifamily.pocketagent.audio.SpokenCueUiState
import com.shifamily.pocketagent.capture.CaptureQueueCoordinator
import com.shifamily.pocketagent.capture.NativeQuickCaptureSheet
import com.shifamily.pocketagent.core.AudioMicLeaseAcquireResult
import com.shifamily.pocketagent.core.AudioMicOwnerKind
import com.shifamily.pocketagent.core.BridgeMessage
import com.shifamily.pocketagent.core.DeviceLayoutClassifier
import com.shifamily.pocketagent.core.KeepAwakeState
import com.shifamily.pocketagent.core.NativeChromeActionKind
import com.shifamily.pocketagent.core.NativeHapticStyle
import com.shifamily.pocketagent.core.NativeVoiceCaptionRole
import com.shifamily.pocketagent.core.NativeVoiceMode
import com.shifamily.pocketagent.core.NativeVoicePhase
import com.shifamily.pocketagent.core.NativeVoiceTurnEvent
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.core.SpokenCueDecision
import com.shifamily.pocketagent.core.SpokenCueKind
import com.shifamily.pocketagent.core.SpokenCueLimits
import com.shifamily.pocketagent.core.SpokenCueRequest
import com.shifamily.pocketagent.core.SpokenCueSuppressionReason
import com.shifamily.pocketagent.core.VoiceCaptionUpdate
import com.shifamily.pocketagent.core.VoiceStateSyncPayload
import com.shifamily.pocketagent.display.KeepAwakeManager
import com.shifamily.pocketagent.palette.CommandPaletteDialog
import com.shifamily.pocketagent.palette.CommandPaletteStore
import com.shifamily.pocketagent.security.AppLockUiState
import com.shifamily.pocketagent.security.EncryptedSessionCookieMirror
import com.shifamily.pocketagent.tiles.VoiceAssistTileService
import com.shifamily.pocketagent.ui.chrome.NativeChromeStore
import com.shifamily.pocketagent.ui.screens.ServerSwitcherSheet
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import com.shifamily.pocketagent.ui.voice.VoiceModeScreen
import com.shifamily.pocketagent.webview.PocketWebViewController
import com.shifamily.pocketagent.webview.WebShellState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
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
class Phase5AVoiceModeInstrumentedTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun voiceModeRendersOrbDisplaysCaptionsHoldsKeepAwakeAndClearsOnDismissAndLock() {
        val keepAwake = KeepAwakeManager(KeepAwakeState(isLocked = false))
        val haptics = CopyOnWriteArrayList<NativeHapticStyle>()
        val chromeStore = NativeChromeStore(
            keepAwakeManager = keepAwake,
            onVoiceModeHaptic = { haptics.add(it) },
        )
        var lastAction by mutableStateOf<NativeChromeActionKind?>(null)

        // Drive Compose animation frames manually so the live 120 Hz infinite orb animation can be
        // stepped across multiple vsync frames without hanging Espresso's waitForIdle().
        composeRule.mainClock.autoAdvance = false

        composeRule.setContent {
            PocketAgentTheme {
                VoiceModeScreen(
                    state = chromeStore.voiceMode,
                    windowWidthDp = 412,
                    reducedMotion = false,
                    onPrimaryTap = {
                        lastAction = chromeStore.voiceMode.actionForPrimaryTap(isLocked = chromeStore.isLocked)?.action
                    },
                    onToggleMute = {
                        lastAction = chromeStore.voiceMode.actionForToggleMute(isLocked = chromeStore.isLocked)?.action
                    },
                    onEnd = {
                        lastAction = chromeStore.endVoiceModeSession()?.action
                    },
                    onMinimize = {
                        chromeStore.dismissVoiceMode()
                    },
                    onHaptic = { haptics.add(it) },
                )
            }
        }

        // Open Voice Mode -> KeepAwake lease acquired immediately
        composeRule.runOnUiThread {
            assertTrue(chromeStore.openVoiceMode(mode = NativeVoiceMode.GEMINI_LIVE, hostLabel = "homesrv"))
        }
        repeat(6) { composeRule.mainClock.advanceTimeBy(8L) }
        assertTrue("Voice Mode must hold KeepAwake lease while open", keepAwake.shouldKeepScreenOn)
        composeRule.onNodeWithTag("voiceMode.container").assertIsDisplayed()
        composeRule.onNodeWithTag("voiceMode.reactiveOrb", useUnmergedTree = true).assertIsDisplayed()
        composeRule.onNodeWithText("Gemini Live").assertIsDisplayed()
        composeRule.onNodeWithText("homesrv").assertIsDisplayed()

        // Stream an active-turn caption while speaking -> displayed in memory & emits speech-start light haptic
        composeRule.runOnUiThread {
            chromeStore.applyVoiceState(
                VoiceStateSyncPayload(
                    active = true,
                    mode = NativeVoiceMode.GEMINI_LIVE,
                    muted = false,
                    level = 0.42,
                    playbackLevel = 0.65,
                    phase = NativeVoicePhase.SPEAKING,
                    caption = VoiceCaptionUpdate(
                        role = NativeVoiceCaptionRole.ASSISTANT,
                        text = "Build passed on main branch.",
                        isFinal = true,
                        turnId = "turn-42",
                    ),
                    turnEvent = NativeVoiceTurnEvent.SPEECH_START,
                ),
            )
        }
        repeat(6) { composeRule.mainClock.advanceTimeBy(8L) }
        composeRule.onNodeWithText("Build passed on main branch.").assertIsDisplayed()
        assertTrue("Expected LIGHT turn-boundary haptic", NativeHapticStyle.LIGHT in haptics)

        // Primary tap while speaking -> VOICE_INTERRUPT
        composeRule.onNodeWithTag("voiceMode.primaryActionArea").performClick()
        composeRule.mainClock.advanceTimeByFrame()
        assertEquals(NativeChromeActionKind.VOICE_INTERRUPT, lastAction)

        // Minimize -> dismisses overlay, clears captions immediately, releases KeepAwake lease
        composeRule.onNodeWithTag("voiceMode.minimizeButton").performClick()
        composeRule.mainClock.advanceTimeByFrame()
        assertFalse(chromeStore.isVoiceModePresented)
        assertTrue("Captions must clear immediately on minimize", chromeStore.voiceMode.captions.isEmpty())
        assertFalse("KeepAwake lease must release on minimize", keepAwake.shouldKeepScreenOn)

        // Reopen, populate caption, then engage App Lock -> immediately dismisses, wipes captions, releases KeepAwake
        composeRule.runOnUiThread {
            assertTrue(chromeStore.openVoiceMode(mode = NativeVoiceMode.LIVE_LISTEN, hostLabel = "dev01"))
            chromeStore.applyVoiceState(
                VoiceStateSyncPayload(
                    active = true,
                    mode = NativeVoiceMode.LIVE_LISTEN,
                    muted = false,
                    level = 0.5,
                    phase = NativeVoicePhase.LISTENING,
                    caption = VoiceCaptionUpdate(
                        role = NativeVoiceCaptionRole.USER,
                        text = "Sensitive spoken phrase",
                        isFinal = false,
                        turnId = "turn-43",
                    ),
                ),
            )
        }
        repeat(6) { composeRule.mainClock.advanceTimeBy(8L) }
        composeRule.onNodeWithText("Sensitive spoken phrase").assertIsDisplayed()
        assertTrue(keepAwake.shouldKeepScreenOn)

        composeRule.runOnUiThread {
            chromeStore.setLocked(true)
        }
        composeRule.mainClock.advanceTimeByFrame()
        assertFalse(chromeStore.isVoiceModePresented)
        assertTrue("Captions must clear immediately on App Lock", chromeStore.voiceMode.captions.isEmpty())
        assertFalse("KeepAwake lease must release on App Lock", keepAwake.shouldKeepScreenOn)

        // Cannot reopen while locked
        composeRule.runOnUiThread {
            assertFalse(chromeStore.openVoiceMode(mode = NativeVoiceMode.GEMINI_LIVE, hostLabel = "dev01"))
        }
        composeRule.mainClock.autoAdvance = true
    }

    @Test
    fun spokenCuesStayStrictlyOffByDefaultAndSwitcherDisplaysToggleOff() {
        val context = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        context.getSharedPreferences(SpokenCueLimits.PREFS_NAME, android.content.Context.MODE_PRIVATE)
            .edit()
            .clear()
            .commit()

        val audioFocus = AudioFocusManager(context)
        val service = SpokenCueService(context, audioFocus)
        try {
            assertFalse("Spoken cues must default OFF", service.settings.isEnabled)
            assertFalse("Allow while locked must default OFF", service.settings.allowWhileLocked)

            service.setAuthenticated(true)
            val suppressed = service.announce(
                SpokenCueRequest(SpokenCueKind.APPROVAL_NEEDED, hostLabel = "homesrv"),
            )
            assertEquals(
                SpokenCueDecision.Suppressed(SpokenCueSuppressionReason.DISABLED_BY_OPT_IN),
                suppressed,
            )

            // Verify ServerSwitcherSheet shows Announce Status on Headphones strictly OFF by default
            var toggledValue: Boolean? = null
            composeRule.setContent {
                PocketAgentTheme {
                    ServerSwitcherSheet(
                        profiles = emptyList(),
                        activeProfileId = null,
                        currentUrl = null,
                        appLockState = AppLockUiState(),
                        spokenCueState = SpokenCueUiState(isEnabled = false, allowWhileLocked = false),
                        onToggleSpokenCues = { toggledValue = it },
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
            composeRule.onNodeWithTag("switcher.spokenCuesToggle")
                .performScrollTo()
                .assertIsDisplayed()
                .assertIsOff()
                .performClick()
            assertEquals(true, toggledValue)
        } finally {
            service.shutdown()
        }
    }

    @Test
    fun quickCaptureAndCommandPaletteExposeDictationAndAudioFocusArbitratesSingleMic() {
        val context = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val audioFocus = AudioFocusManager(context)

        // Single-mic arbitration: dictation blocks voice memo and web voice blocks dictation
        val r1 = audioFocus.acquireMicLease("dict-qa-1", AudioMicOwnerKind.ON_DEVICE_DICTATION)
        assertTrue(r1.isAcquired)
        assertTrue(audioFocus.isMicBusy)
        assertEquals(AudioMicOwnerKind.ON_DEVICE_DICTATION, audioFocus.activeMicOwner)

        val r2 = audioFocus.acquireMicLease("memo-qa-1", AudioMicOwnerKind.VOICE_MEMO)
        assertEquals(AudioMicLeaseAcquireResult.Busy(AudioMicOwnerKind.ON_DEVICE_DICTATION), r2)

        assertTrue(audioFocus.releaseMicLease("dict-qa-1"))
        assertFalse(audioFocus.isMicBusy)

        audioFocus.setWebVoiceActive("web-qa-1", true)
        val r3 = audioFocus.acquireMicLease("dict-qa-2", AudioMicOwnerKind.ON_DEVICE_DICTATION)
        assertEquals(AudioMicLeaseAcquireResult.Busy(AudioMicOwnerKind.WEB_VOICE), r3)
        audioFocus.releaseAll()
        assertFalse(audioFocus.isMicBusy)

        // Verify Quick Capture displays Dictate button and Command Palette displays Voice Search button
        val store = ServerStore()
        val profile = store.add(
            id = "srv-5a-qa",
            name = "QA Box",
            urlString = "http://127.0.0.1:8787",
            kind = ServerKind.STANDALONE,
            select = true,
        )
        val cookieMirror = EncryptedSessionCookieMirror(context)
        val captureCoordinator = CaptureQueueCoordinator(context, store, cookieMirror)
        val paletteStore = CommandPaletteStore(initialLocked = false)

        var showPalette by mutableStateOf(false)
        composeRule.setContent {
            PocketAgentTheme {
                if (!showPalette) {
                    NativeQuickCaptureSheet(
                        activity = null,
                        profile = profile,
                        isLocked = false,
                        captureQueueCoordinator = captureCoordinator,
                        audioFocusManager = audioFocus,
                        onDismiss = {},
                        onCompleted = {},
                    )
                } else {
                    CommandPaletteDialog(
                        paletteStore = paletteStore,
                        activeProfile = profile,
                        allProfiles = store.profiles,
                        isMultiWindowSupported = false,
                        hasOfflineNotes = false,
                        isLocked = false,
                        audioFocusManager = audioFocus,
                        onSelectItem = { _, _ -> },
                        onDismiss = {},
                    )
                }
            }
        }

        composeRule.onNodeWithTag("quickCapture.dictateButton").performScrollTo().assertIsDisplayed()

        showPalette = true
        composeRule.waitForIdle()
        composeRule.onNodeWithTag("commandPalette.voiceSearchButton").assertIsDisplayed()
    }

    @Test
    fun webViewBridgeExposesPhase5ACapabilitiesAndDeliversOpenVoiceModeAndAnnounceStatusCue() {
        val context = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val server = LocalHttpServer { _, _ ->
            val html = """
                <!doctype html>
                <html>
                <head><meta charset="utf-8"><title>PA-383 Bridge QA</title></head>
                <body>
                  <script>
                    window.__phase5aReady = true;
                  </script>
                </body>
                </html>
            """.trimIndent()
            HttpReply(200, "text/html; charset=utf-8", html.toByteArray())
        }
        server.start()

        val pageLoaded = CountDownLatch(1)
        val received = CopyOnWriteArrayList<BridgeMessage>()
        val controllerRef = AtomicReference<PocketWebViewController?>()

        try {
            val profile = ServerProfile.create(
                id = "srv-5a-bridge",
                name = "Bridge QA",
                urlString = "http://127.0.0.1:${server.port}",
                kind = ServerKind.STANDALONE,
            )

            composeRule.runOnUiThread {
                val controller = PocketWebViewController(
                    context = context,
                    shellState = WebShellState(),
                    isLockedProvider = { false },
                    onDidFinishLoad = { _, _ -> pageLoaded.countDown() },
                    onBridgeMessage = { msg -> received.add(msg) },
                    onDeepLink = {},
                )
                val container = FrameLayout(context)
                container.addView(controller.webView, ViewGroup.LayoutParams(1080, 1920))
                controllerRef.set(controller)
                controller.bindServer(profile, DeviceLayoutClassifier.classify(412, 915))
            }

            assertTrue("Bridge page did not load", pageLoaded.await(15, TimeUnit.SECONDS))
            val controller = controllerRef.get()!!

            assertEquals("true", evalJsSync(controller, "String(window.__pocketAgentNative.capabilities.voiceMode)"))
            assertEquals("true", evalJsSync(controller, "String(window.__pocketAgentNative.capabilities.spokenCues)"))

            evalJsSync(
                controller,
                "window.__pocketAgentNative.openVoiceMode({ mode: 'gemini-live', hostLabel: 'homesrv' }); 'ok'",
            )
            evalJsSync(
                controller,
                "window.__pocketAgentNative.announceStatusCue({ kind: 'approval-needed', hostLabel: 'dev01' }); 'ok'",
            )

            composeRule.waitUntil(timeoutMillis = 5_000L) {
                received.any { it is BridgeMessage.OpenVoiceMode } &&
                    received.any { it is BridgeMessage.AnnounceStatusCue }
            }

            val openMsg = received.filterIsInstance<BridgeMessage.OpenVoiceMode>().first()
            assertEquals(NativeVoiceMode.GEMINI_LIVE, openMsg.request.mode)
            assertEquals("homesrv", openMsg.request.hostLabel)

            val cueMsg = received.filterIsInstance<BridgeMessage.AnnounceStatusCue>().first()
            assertEquals(SpokenCueKind.APPROVAL_NEEDED, cueMsg.request.kind)
            assertEquals("dev01", cueMsg.request.hostLabel)

            // Verify VoiceAssistTileService is registered in manifest
            val tileInfo = context.packageManager.getServiceInfo(
                ComponentName(context, VoiceAssistTileService::class.java),
                PackageManager.GET_META_DATA,
            )
            assertNotNull(tileInfo)
            assertTrue(tileInfo.exported)
        } finally {
            composeRule.runOnUiThread { controllerRef.get()?.destroy() }
            server.stop()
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

    private data class HttpReply(
        val statusCode: Int,
        val contentType: String,
        val body: ByteArray,
    )

    private class LocalHttpServer(
        private val handler: (path: String, method: String) -> HttpReply,
    ) {
        private val socket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        private val running = AtomicBoolean(true)

        val port: Int
            get() = socket.localPort

        fun start() {
            thread(isDaemon = true, name = "Phase5A-TestHttp-Accept") {
                while (running.get() && !socket.isClosed) {
                    val client = try {
                        socket.accept()
                    } catch (_: Exception) {
                        break
                    }
                    thread(isDaemon = true, name = "Phase5A-TestHttp-Client") {
                        try {
                            client.soTimeout = 5_000
                            val reader = BufferedReader(InputStreamReader(client.getInputStream()))
                            val reqLine = reader.readLine() ?: return@thread
                            val parts = reqLine.split(' ')
                            val method = parts.getOrNull(0) ?: "GET"
                            val path = parts.getOrNull(1) ?: "/"
                            while (true) {
                                val line = reader.readLine() ?: break
                                if (line.isEmpty()) break
                            }
                            val reply = handler(path, method)
                            val out = client.getOutputStream()
                            val headers = "HTTP/1.1 ${reply.statusCode} OK\r\n" +
                                "Content-Type: ${reply.contentType}\r\n" +
                                "Content-Length: ${reply.body.size}\r\n" +
                                "Connection: close\r\n\r\n"
                            out.write(headers.toByteArray(Charsets.UTF_8))
                            out.write(reply.body)
                            out.flush()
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
