package com.shifamily.pocketagent

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.service.quicksettings.TileService
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.shifamily.pocketagent.capture.QuickCaptureTileService
import com.shifamily.pocketagent.core.AgentsStatusTilePresentation
import com.shifamily.pocketagent.core.DeviceLayoutClassifier
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.core.WidgetDeepLinks
import com.shifamily.pocketagent.core.WidgetPinnedShortcut
import com.shifamily.pocketagent.core.WidgetReachability
import com.shifamily.pocketagent.core.WidgetRefreshFailureReason
import com.shifamily.pocketagent.core.WidgetRefreshOutcome
import com.shifamily.pocketagent.core.WidgetSummaryMapper
import com.shifamily.pocketagent.security.AppLockManager
import com.shifamily.pocketagent.security.EncryptedSessionCookieMirror
import com.shifamily.pocketagent.tiles.AgentsStatusTileService
import com.shifamily.pocketagent.tiles.QuickSettingsTileHelper
import com.shifamily.pocketagent.tiles.VoiceAssistTileService
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import com.shifamily.pocketagent.webview.PocketWebViewController
import com.shifamily.pocketagent.webview.WebShellState
import com.shifamily.pocketagent.widget.PocketAgentMediumWidgetReceiver
import com.shifamily.pocketagent.widget.PocketAgentSmallWidgetReceiver
import com.shifamily.pocketagent.widget.PocketAgentWidgetConfigActivity
import com.shifamily.pocketagent.widget.PocketAgentWidgetCoordinator
import com.shifamily.pocketagent.widget.WidgetConfigurationScreen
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
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

@RunWith(AndroidJUnit4::class)
class Phase4DInstrumentedTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun widgetCoordinatorRefreshesLiveCountsThrottlesBlocksRedirectsAndRedactsOnLock() {
        val context = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val totalCallCount = AtomicInteger(0)
        val summaryCallCount = AtomicInteger(0)
        val ciCallCount = AtomicInteger(0)
        val needYouCount = AtomicInteger(2)
        val runningCount = AtomicInteger(3)
        val redirectToExternal = AtomicBoolean(false)

        val server = LocalHttpServer { path, _ ->
            totalCallCount.incrementAndGet()
            if (redirectToExternal.get()) {
                return@LocalHttpServer HttpReply(
                    statusCode = 302,
                    contentType = "text/plain",
                    body = ByteArray(0),
                    headers = mapOf("Location" to "https://evil.example.com/steal"),
                )
            }
            when (path) {
                "/api/agents/summary" -> {
                    summaryCallCount.incrementAndGet()
                    HttpReply(
                        statusCode = 200,
                        contentType = "application/json",
                        body = """
                            {
                              "needYou": ${needYouCount.get()},
                              "running": ${runningCount.get()},
                              "unread": 1,
                              "idle": 2,
                              "queued": 1,
                              "byKind": {
                                "coding": { "needYou": ${needYouCount.get()}, "running": ${runningCount.get()}, "unread": 1, "idle": 2 },
                                "pocket": { "needYou": 0, "running": 0, "unread": 0 }
                              },
                              "computedAt": 1750000000000
                            }
                        """.trimIndent().toByteArray(),
                    )
                }

                "/api/ci/agent-builds" -> {
                    ciCallCount.incrementAndGet()
                    HttpReply(
                        statusCode = 200,
                        contentType = "application/json",
                        body = """{"builds":[]}""".toByteArray(),
                    )
                }

                else -> HttpReply(404, "application/json", """{"error":"not found"}""".toByteArray())
            }
        }
        server.start()

        val baseUrl = "http://127.0.0.1:${server.port}"
        val store = ServerStore()
        val profile = store.add(
            id = "srv-4d-widget",
            name = "Scratch Dev Box",
            urlString = baseUrl,
            kind = ServerKind.STANDALONE,
            select = true,
        )
        val origin = profile.origin!!
        val cookieMirror = EncryptedSessionCookieMirror(context)
        val appLockManager = AppLockManager(context)
        val coordinator = PocketAgentWidgetCoordinator(
            context = context,
            serverStore = store,
            appLockManager = appLockManager,
            cookieMirror = cookieMirror,
            minimumRefreshIntervalMs = 15_000L,
        )

        try {
            coordinator.refreshCoordinator.clearAllState()
            cookieMirror.putCookieHeader(origin, "pocketagent_sid=qa_widget_4d")

            // Ensure unlocked baseline for test
            if (appLockManager.isLocked) {
                // If emulator happens to have App Lock enabled, skip unlocked branch assertions cleanly.
                val lockedOutcome = runBlocking { coordinator.refreshManual(nowEpochMs = 1_750_000_000_000L) }
                assertTrue(lockedOutcome is WidgetRefreshOutcome.Refused)
                assertEquals(WidgetRefreshFailureReason.LOCKED, (lockedOutcome as WidgetRefreshOutcome.Refused).reason)
                assertEquals(0, totalCallCount.get())
                return
            }

            val t0 = 1_750_000_000_000L

            // 1. Live refresh fetches counts-only summary via Keystore-mirrored session cookie
            val first = runBlocking { coordinator.refreshManual(nowEpochMs = t0) }
            assertTrue("Expected Refreshed, got $first", first is WidgetRefreshOutcome.Refreshed)
            val snap1 = (first as WidgetRefreshOutcome.Refreshed).snapshot
            assertEquals(WidgetReachability.ONLINE, snap1.reachability)
            assertEquals(2, snap1.pendingApprovals)
            assertEquals(3, snap1.activeAgents)
            assertEquals(1, summaryCallCount.get())
            assertEquals(1, ciCallCount.get())
            val callsAfterFirst = totalCallCount.get()
            assertEquals(snap1, coordinator.effectiveSnapshotState.value)

            // Live tile subtitle matches counts
            val tileLive = AgentsStatusTilePresentation.from(snap1)
            assertEquals("2 waiting · 3 running", tileLive.subtitle)
            assertTrue(tileLive.isActive)

            // 2. Repeated manual tap within 15 s is throttled (zero extra network calls)
            needYouCount.set(5)
            val throttled = runBlocking { coordinator.refreshManual(nowEpochMs = t0 + 3_000L) }
            assertTrue("Expected Throttled, got $throttled", throttled is WidgetRefreshOutcome.Throttled)
            assertEquals(12, (throttled as WidgetRefreshOutcome.Throttled).retryAfterSeconds)
            assertEquals(callsAfterFirst, totalCallCount.get())

            // 3. After 15 s cooldown elapses, refresh picks up updated counts from server
            val second = runBlocking { coordinator.refreshManual(nowEpochMs = t0 + 15_000L) }
            assertTrue("Expected Refreshed after cooldown, got $second", second is WidgetRefreshOutcome.Refreshed)
            assertEquals(5, second.snapshot.pendingApprovals)
            assertEquals(2, summaryCallCount.get())
            assertEquals(2, ciCallCount.get())

            // 4. Cross-origin redirect refused cleanly by OkHttpSameOriginTransport
            redirectToExternal.set(true)
            val redirected = runBlocking { coordinator.refreshManual(nowEpochMs = t0 + 35_000L) }
            assertTrue("Expected Failed on redirect, got $redirected", redirected is WidgetRefreshOutcome.Failed)
            assertEquals(
                WidgetRefreshFailureReason.CROSS_ORIGIN_REDIRECT_REFUSED,
                (redirected as WidgetRefreshOutcome.Failed).reason,
            )
            assertEquals("Redirect blocked", redirected.snapshot.lastErrorMessage)
            redirectToExternal.set(false)

            // 5. Per-widget pinned shortcut persistence and deletion cleanup
            runBlocking {
                coordinator.setPinnedShortcut(701, WidgetPinnedShortcut.OPEN_DAILY_NOTE)
            }
            assertEquals(WidgetPinnedShortcut.OPEN_DAILY_NOTE, coordinator.getPinnedShortcut(701))
            coordinator.deleteWidgetConfigs(intArrayOf(701))
            assertEquals(WidgetPinnedShortcut.NONE, coordinator.getPinnedShortcut(701))

            // 6. Logout clears cached counts & resets tile subtitle to neutral "Open"
            coordinator.onAuthenticated(authenticated = false, profile = profile)
            assertEquals(WidgetReachability.UNAUTHENTICATED, coordinator.effectiveSnapshotState.value.reachability)
            assertEquals(0, coordinator.effectiveSnapshotState.value.pendingApprovals)
            val tileSignedOut = AgentsStatusTilePresentation.from(coordinator.effectiveSnapshotState.value)
            assertEquals("Open", tileSignedOut.subtitle)
            assertFalse(tileSignedOut.isActive)
        } finally {
            coordinator.refreshCoordinator.clearAllState()
            cookieMirror.clearOrigin(origin)
            server.stop()
        }
    }

    @Test
    fun widgetConfigurationScreenShowsClosedShortcutAllowlistOnlyAndSavesSelection() {
        val savedShortcut = AtomicReference<WidgetPinnedShortcut?>(null)
        val cancelled = AtomicBoolean(false)

        composeRule.setContent {
            PocketAgentTheme {
                WidgetConfigurationScreen(
                    initialShortcut = WidgetPinnedShortcut.NONE,
                    onCancel = { cancelled.set(true) },
                    onSave = { selected -> savedShortcut.set(selected) },
                )
            }
        }

        // All 4 closed read/open options must render; never any Approve/Deny controls.
        composeRule.onNodeWithTag("widgetConfig.option.none").assertIsDisplayed()
        composeRule.onNodeWithTag("widgetConfig.option.open-approvals").assertIsDisplayed()
        composeRule.onNodeWithTag("widgetConfig.option.open-daily-note").assertIsDisplayed()
        composeRule.onNodeWithTag("widgetConfig.option.open-ink-notebook").assertIsDisplayed()
        composeRule.onNodeWithText("Open Daily Note").assertIsDisplayed()
        composeRule.onNodeWithText("Open Ink Notebook").assertIsDisplayed()

        // Select Open Daily Note and Save.
        composeRule.onNodeWithTag("widgetConfig.option.open-daily-note").performClick()
        composeRule.onNodeWithTag("widgetConfig.saveButton").performClick()
        composeRule.waitUntil(timeoutMillis = 5_000L) { savedShortcut.get() != null }
        assertEquals(WidgetPinnedShortcut.OPEN_DAILY_NOTE, savedShortcut.get())
        assertFalse(cancelled.get())
    }

    @Test
    fun allThreeQuickSettingsTilesAndWidgetConfigActivityAreProperlyRegisteredInManifest() {
        val context = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val pm = context.packageManager

        val tileClasses = listOf(
            QuickCaptureTileService::class.java,
            VoiceAssistTileService::class.java,
            AgentsStatusTileService::class.java,
        )
        for (cls in tileClasses) {
            val cn = ComponentName(context, cls)
            val info = pm.getServiceInfo(cn, PackageManager.GET_META_DATA)
            assertNotNull("TileService ${cls.simpleName} must be registered", info)
            assertTrue("${cls.simpleName} must be exported", info.exported)
            assertEquals(
                "android.permission.BIND_QUICK_SETTINGS_TILE",
                info.permission,
            )
            val resolved = pm.queryIntentServices(
                Intent(TileService.ACTION_QS_TILE).setComponent(cn),
                0,
            )
            assertTrue(
                "${cls.simpleName} must declare ACTION_QS_TILE intent filter",
                resolved.isNotEmpty(),
            )
        }

        // Widget configuration Activity and both widget providers must be declared cleanly.
        val configInfo = pm.getActivityInfo(
            ComponentName(context, PocketAgentWidgetConfigActivity::class.java),
            0,
        )
        assertTrue(configInfo.exported)
        val appWidgetManager = AppWidgetManager.getInstance(context)
        val providers = appWidgetManager.getInstalledProvidersForPackage(context.packageName, null)
        val smallProvider = providers.firstOrNull {
            it.provider == ComponentName(context, PocketAgentSmallWidgetReceiver::class.java)
        }
        val mediumProvider = providers.firstOrNull {
            it.provider == ComponentName(context, PocketAgentMediumWidgetReceiver::class.java)
        }
        assertNotNull("Small Glance widget provider missing", smallProvider)
        assertNotNull("Medium Glance widget provider missing", mediumProvider)
        assertEquals(
            ComponentName(context, PocketAgentWidgetConfigActivity::class.java),
            smallProvider!!.configure,
        )
        assertEquals(
            ComponentName(context, PocketAgentWidgetConfigActivity::class.java),
            mediumProvider!!.configure,
        )

        // Tile deep-link intents route strictly to MainActivity with allowlisted URIs.
        val captureIntent = QuickSettingsTileHelper.buildDeepLinkIntent(context, WidgetDeepLinks.nativeCaptureUri())
        val voiceIntent = QuickSettingsTileHelper.buildDeepLinkIntent(context, WidgetDeepLinks.voiceUri())
        val agentsIntent = QuickSettingsTileHelper.buildDeepLinkIntent(context, WidgetDeepLinks.agentsUri())
        assertEquals("pocketagent://native-capture", captureIntent.dataString)
        assertEquals("pocketagent://voice", voiceIntent.dataString)
        assertEquals("pocketagent://agents", agentsIntent.dataString)
        assertEquals(MainActivity::class.java.name, voiceIntent.component?.className)

        // Neutral Locked tile presentation check.
        val lockedTile = AgentsStatusTilePresentation.from(WidgetSummaryMapper.locked())
        assertEquals("Locked", lockedTile.subtitle)
        assertFalse(lockedTile.isActive)
    }

    @Test
    fun coldStartQueuedNavigateEventDeliversAfterPageFinishedAndClearsWhenLocked() {
        val context = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val server = LocalHttpServer { _, _ ->
            val html = """
                <!doctype html>
                <html>
                <head><meta charset="utf-8"><title>PA-380 Navigate Queue</title></head>
                <body>
                  <script>
                    window.__navEvents = [];
                    window.addEventListener('pocketagent:navigate', function(ev) {
                      window.__navEvents.push(ev.detail);
                    });
                  </script>
                </body>
                </html>
            """.trimIndent()
            HttpReply(200, "text/html; charset=utf-8", html.toByteArray())
        }
        server.start()

        val pageLoaded = CountDownLatch(1)
        val controllerRef = AtomicReference<PocketWebViewController?>()
        val locked = AtomicBoolean(false)

        try {
            val baseUrl = "http://127.0.0.1:${server.port}"
            val profile = ServerProfile.create(
                id = "srv-nav-queue",
                name = "Nav Queue QA",
                urlString = baseUrl,
                kind = ServerKind.STANDALONE,
            )

            composeRule.runOnUiThread {
                val shellState = WebShellState()
                val controller = PocketWebViewController(
                    context = context,
                    shellState = shellState,
                    isLockedProvider = { locked.get() },
                    onDidFinishLoad = { _, _ -> pageLoaded.countDown() },
                    onBridgeMessage = {},
                    onDeepLink = {},
                )
                val container = FrameLayout(context)
                container.addView(controller.webView, ViewGroup.LayoutParams(1080, 1920))
                controllerRef.set(controller)

                // Queue navigate BEFORE bindServer/page load (simulates cold start from VoiceAssistTileService)
                assertTrue(
                    controller.dispatchNavigateEvent(
                        route = "#/",
                        action = "voice",
                        expectedProfileId = profile.id,
                    ),
                )
                controller.bindServer(profile, DeviceLayoutClassifier.classify(412, 915))
            }

            assertTrue("Test page did not load", pageLoaded.await(15, TimeUnit.SECONDS))
            val controller = controllerRef.get()!!

            composeRule.waitUntil(timeoutMillis = 5_000L) {
                evalJsSync(controller, "String(window.__navEvents.length)") == "1"
            }
            assertEquals("voice", evalJsSync(controller, "window.__navEvents[0].action"))
            assertEquals("#/", evalJsSync(controller, "window.__navEvents[0].route"))

            // When locked, dispatchNavigateEvent is strictly refused
            locked.set(true)
            composeRule.runOnUiThread {
                assertFalse(controller.dispatchNavigateEvent(route = "#/agents", action = "daily-note"))
            }
            assertEquals("1", evalJsSync(controller, "String(window.__navEvents.length)"))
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
        val headers: Map<String, String> = emptyMap(),
    )

    private class LocalHttpServer(
        private val handler: (path: String, method: String) -> HttpReply,
    ) {
        private val socket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        private val running = AtomicBoolean(true)

        val port: Int
            get() = socket.localPort

        fun start() {
            thread(isDaemon = true, name = "Phase4D-TestHttp-Accept") {
                while (running.get() && !socket.isClosed) {
                    val client = try {
                        socket.accept()
                    } catch (_: Exception) {
                        break
                    }
                    thread(isDaemon = true, name = "Phase4D-TestHttp-Client") {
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
                            val statusText = when (reply.statusCode) {
                                200 -> "OK"
                                302 -> "Found"
                                404 -> "Not Found"
                                else -> "Error"
                            }
                            val headerBuilder = StringBuilder()
                                .append("HTTP/1.1 ${reply.statusCode} $statusText\r\n")
                                .append("Content-Type: ${reply.contentType}\r\n")
                                .append("Content-Length: ${reply.body.size}\r\n")
                                .append("Connection: close\r\n")
                            for ((k, v) in reply.headers) {
                                headerBuilder.append("$k: $v\r\n")
                            }
                            headerBuilder.append("\r\n")
                            out.write(headerBuilder.toString().toByteArray(Charsets.UTF_8))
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
