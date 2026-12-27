package com.shifamily.pocketagent

import android.webkit.CookieManager
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextClearance
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeRight
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.shifamily.pocketagent.core.AttentionInboxClient
import com.shifamily.pocketagent.core.AttentionInboxStore
import com.shifamily.pocketagent.core.AttentionInboxWebEventKind
import com.shifamily.pocketagent.core.AttentionInboxWebEventPayload
import com.shifamily.pocketagent.core.DeviceAuthClient
import com.shifamily.pocketagent.core.HealthProbeClient
import com.shifamily.pocketagent.core.HomeQuickAction
import com.shifamily.pocketagent.core.InMemoryServerStorePersistence
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.network.NsdBrowserUiState
import com.shifamily.pocketagent.network.OkHttpSameOriginTransport
import com.shifamily.pocketagent.security.EncryptedSessionCookieMirror
import com.shifamily.pocketagent.shortcuts.AppShortcutsManager
import com.shifamily.pocketagent.ui.inbox.AttentionInboxScreen
import com.shifamily.pocketagent.ui.onboarding.QRPairingScannerScreen
import com.shifamily.pocketagent.ui.screens.ServerOnboardingMode
import com.shifamily.pocketagent.ui.screens.ServerOnboardingScreen
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import kotlinx.coroutines.flow.MutableStateFlow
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
import java.net.URLEncoder
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

@RunWith(AndroidJUnit4::class)
class Phase5BAttentionInboxAndQRInstrumentedTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun appShortcutsRegistersAllFourCanonicalShortcutsViaShortcutManagerCompat() {
        val context = ApplicationProvider.getApplicationContext<android.content.Context>()
        AppShortcutsManager.syncShortcuts(context)
        val shortcuts = AppShortcutsManager.allRegisteredShortcuts(context)
        val byId = shortcuts.associateBy { it.id }

        for (action in HomeQuickAction.entries) {
            val info = byId[action.shortcutId]
            assertNotNull("Expected shortcut ${action.shortcutId} to be registered", info)
            assertEquals(action.deepLinkUri, info!!.intent.dataString)
        }
    }

    @Test
    fun attentionInboxResolvesApprovalsViaSwipeSendsCiTogglesDigestAndWipesOnLock() {
        val approvalBodies = CopyOnWriteArrayList<String>()
        val toggleBodies = CopyOnWriteArrayList<String>()
        val ciSent = AtomicBoolean(false)

        val server = LocalTestHttpServer { method, path, body ->
            when {
                method == "GET" && path == "/api/agents/summary" -> TestHttpResponse(
                    200,
                    """{"needYou":1,"running":1,"unread":0,"idle":0,"queued":0,"byKind":{"coding":{"needYou":1,"running":1,"unread":0,"idle":0},"pocket":{"needYou":0,"running":0,"unread":0}}}""",
                )

                method == "GET" && path == "/api/sessions" -> TestHttpResponse(
                    200,
                    """{"sessions":[{"id":"sess-42","title":"Run Gradle tests","pendingApprovalsCount":1,"pendingApprovalId":"perm-7"}]}""",
                )

                method == "POST" && path == "/api/sessions/sess-42/permissions/perm-7" -> {
                    approvalBodies.add(body)
                    TestHttpResponse(200, """{"ok":true}""")
                }

                method == "GET" && path == "/api/ci/agent-builds" -> TestHttpResponse(
                    200,
                    """{"items":[{"id":"watch-9","repoName":"pocketagent","branch":"epic/pa-366","chatKind":"session","sessionId":"sess-42","chatTitle":"Run Gradle tests","state":"failed","primaryBuildKey":"PA-384"}]}""",
                )

                method == "POST" && path == "/api/ci/agent-builds/watch-9/send-failure" -> {
                    ciSent.set(true)
                    TestHttpResponse(
                        200,
                        """{"ok":true,"watchId":"watch-9","chatKind":"session","sessionId":"sess-42","delivery":"sent"}""",
                    )
                }

                method == "GET" && path == "/api/notes/vaults" -> TestHttpResponse(
                    200,
                    """{"vaults":[{"id":"vault-1","name":"Notes"}]}""",
                )

                method == "GET" && path == "/api/notes/vaults/vault-1/config" -> TestHttpResponse(
                    200,
                    """{"vaultId":"vault-1","exists":true,"config":{"knowledge":{"enabled":true,"folders":{"inbox":"inbox"}}}}""",
                )

                method == "GET" && path.startsWith("/api/notes/vaults/vault-1/learning/status") -> TestHttpResponse(
                    200,
                    """{"dueForReview":[{"path":"learn/android.md","title":"Compose 120Hz","trackTitle":"Android","mastery":2,"overdueDays":1}]}""",
                )

                method == "GET" && path == "/api/notes/vaults/vault-1/tree" -> TestHttpResponse(
                    200,
                    """{"entries":[{"path":"inbox/digest-2026-12-26.md","name":"digest-2026-12-26.md","isDir":false,"mtimeMs":1000}]}""",
                )

                method == "GET" && path.startsWith("/api/notes/vaults/vault-1/note") -> TestHttpResponse(
                    200,
                    """{"path":"inbox/digest-2026-12-26.md","content":"# Today\n- [ ] Review PA-384\n","version":"v11112222"}""",
                )

                method == "POST" && path == "/api/notes/vaults/vault-1/tasks/toggle" -> {
                    toggleBodies.add(body)
                    TestHttpResponse(200, """{"ok":true,"version":"v33334444","line":2,"statusChar":"x"}""")
                }

                else -> TestHttpResponse(404, """{"error":{"code":"not_found","message":"Not found"}}""")
            }
        }

        try {
            val profile = ServerProfile.create(
                id = "local-test",
                name = "Scratch Box",
                urlString = server.baseUrl,
                kind = ServerKind.STANDALONE,
            )
            val inboxStore = AttentionInboxStore(
                service = AttentionInboxClient(
                    transport = OkHttpSameOriginTransport(),
                    cookieHeaderProvider = { "pocketagent_sid=test_cookie_value" },
                ),
            )
            val webEvents = CopyOnWriteArrayList<AttentionInboxWebEventPayload>()
            var isLocked by mutableStateOf(false)
            val dismissed = AtomicBoolean(false)

            composeRule.setContent {
                PocketAgentTheme {
                    AttentionInboxScreen(
                        inboxStore = inboxStore,
                        profile = profile,
                        isLocked = isLocked,
                        onOpenRoute = {},
                        onInboxWebEvent = { webEvents.add(it) },
                        onDismiss = { dismissed.set(true) },
                    )
                }
            }

            // Wait for all sections to load
            composeRule.waitUntil(timeoutMillis = 8_000L) {
                composeRule.onAllNodesWithTag("inbox.approvalRow.sess-42").fetchSemanticsNodes().isNotEmpty()
            }
            composeRule.onNodeWithTag("inbox.approvalsSection").assertIsDisplayed()
            composeRule.onNodeWithTag("inbox.ciRow.watch-9").performScrollTo().assertIsDisplayed()
            composeRule.onNodeWithTag("inbox.digest.checkbox.2").performScrollTo().assertIsDisplayed()

            // 1. Swipe right on approval row -> Allow
            composeRule.onNodeWithTag("inbox.approvalSwipe.sess-42").performScrollTo().performTouchInput {
                swipeRight(startX = width * 0.1f, endX = width * 0.92f)
            }
            composeRule.waitUntil(timeoutMillis = 8_000L) {
                approvalBodies.isNotEmpty() && inboxStore.current.approvals.isEmpty()
            }
            assertTrue(approvalBodies.first().contains("allow"))
            assertTrue(webEvents.any { it.kind == AttentionInboxWebEventKind.APPROVAL_RESOLVED && it.approvalId == "perm-7" })

            // 2. Click Send failure to agent
            composeRule.onNodeWithTag("inbox.ci.sendFailure.watch-9").performScrollTo().performClick()
            composeRule.waitUntil(timeoutMillis = 8_000L) {
                ciSent.get() && webEvents.any { it.kind == AttentionInboxWebEventKind.CI_FAILURE_SENT }
            }

            // 3. Toggle digest checkbox
            composeRule.onNodeWithTag("inbox.digest.checkbox.2").performScrollTo().performClick()
            composeRule.waitUntil(timeoutMillis = 8_000L) {
                toggleBodies.isNotEmpty() && inboxStore.current.digest?.items?.firstOrNull()?.checked == true
            }
            assertTrue(toggleBodies.first().contains("v11112222"))
            assertTrue(webEvents.any { it.kind == AttentionInboxWebEventKind.DIGEST_TOGGLED })

            // 4. App Lock immediately wipes RAM and dismisses screen
            composeRule.runOnUiThread { isLocked = true }
            composeRule.waitUntil(timeoutMillis = 5_000L) {
                dismissed.get() && inboxStore.current.isEmpty && inboxStore.current.isLocked
            }
            assertTrue(inboxStore.current.ciFailures.isEmpty())
            assertTrue(inboxStore.current.dueReviews.isEmpty())
            assertEquals(null, inboxStore.current.digest)
        } finally {
            server.close()
        }
    }

    @Test
    fun qrPairingManualFallbackRejectsSecretsAndCompletesPA224DeviceAuthWithCookieInjection() {
        val context = ApplicationProvider.getApplicationContext<android.content.Context>()
        val pollCount = AtomicInteger(0)

        val server = LocalTestHttpServer { method, path, _ ->
            when {
                method == "GET" && path == "/health" -> TestHttpResponse(
                    200,
                    """{"status":"ok","version":"0.2.0","protocol":{"min":1,"max":1},"uptimeSeconds":42,"mode":"standalone"}""",
                )

                method == "POST" && path == "/api/auth/device/start" -> TestHttpResponse(
                    200,
                    """{"userCode":"ABCD-EFGH","deviceSecret":"dev_secret_99","expiresAt":${System.currentTimeMillis() + 300_000L},"pollIntervalMs":500}""",
                )

                method == "POST" && path == "/api/auth/device/poll" -> {
                    if (pollCount.incrementAndGet() == 1) {
                        TestHttpResponse(
                            200,
                            """{"status":"pending","expiresAt":${System.currentTimeMillis() + 300_000L}}""",
                        )
                    } else {
                        TestHttpResponse(
                            statusCode = 200,
                            body = """{"status":"approved","ok":true,"expiresAt":${System.currentTimeMillis() + 86_400_000L}}""",
                            extraHeaders = listOf("Set-Cookie: pocketagent_sid=pa224_injected_cookie; Path=/; HttpOnly; SameSite=Lax"),
                        )
                    }
                }

                else -> TestHttpResponse(404, """{"error":{"code":"not_found"}}""")
            }
        }

        try {
            val encodedOrigin = URLEncoder.encode(server.baseUrl, "UTF-8")
            val secretUri = "pocketagent://pair?url=$encodedOrigin&token=forbidden_secret_123"
            val validUri = "pocketagent://pair?url=$encodedOrigin&name=Scratch%20Server"

            val store = ServerStore(persistence = InMemoryServerStorePersistence())
            val cookieMirror = EncryptedSessionCookieMirror(context)
            cookieMirror.clearAll()
            val completedProfile = AtomicReference<ServerProfile?>(null)
            val cookiesInjected = AtomicBoolean(false)
            val transport = OkHttpSameOriginTransport()
            var scannedPayload by mutableStateOf<com.shifamily.pocketagent.core.QRPairingPayload?>(null)

            composeRule.setContent {
                PocketAgentTheme {
                    val activePayload = scannedPayload
                    if (activePayload == null) {
                        QRPairingScannerScreen(
                            startInManualMode = true,
                            onScanned = { scannedPayload = it },
                            onCancel = {},
                        )
                    } else {
                        ServerOnboardingScreen(
                            mode = ServerOnboardingMode.Pair(activePayload),
                            store = store,
                            probeClient = HealthProbeClient(transport),
                            deviceAuthClient = DeviceAuthClient(transport),
                            sessionCookieMirror = cookieMirror,
                            nsdStateOverride = MutableStateFlow(NsdBrowserUiState()),
                            onPairingCookiesInjected = { cookiesInjected.set(true) },
                            onComplete = { completedProfile.set(it) },
                        )
                    }
                }
            }

            // 1. Manual fallback scanner rejects secret-bearing URI
            composeRule.onNodeWithTag("qrScanner.manualInput").performTextInput(secretUri)
            composeRule.onNodeWithTag("qrScanner.manualSubmit").performClick()
            composeRule.onNodeWithTag("qrScanner.errorBanner").assertIsDisplayed()
            assertEquals(null, scannedPayload)

            // 2. Accepts valid zero-secret URI and transitions to onboarding pair confirmation
            composeRule.onNodeWithTag("qrScanner.manualInput").performTextClearance()
            composeRule.onNodeWithTag("qrScanner.manualInput").performTextInput(validUri)
            composeRule.onNodeWithTag("qrScanner.manualSubmit").performClick()
            composeRule.waitUntil(timeoutMillis = 5_000L) { scannedPayload != null }
            assertEquals(server.baseUrl, scannedPayload!!.normalizedUrlString)
            assertEquals("Scratch Server", scannedPayload!!.name)

            // 3. Live /health probe completes and pauses at explicit confirmation with zero saved profiles
            composeRule.waitUntil(timeoutMillis = 8_000L) {
                composeRule.onAllNodesWithTag("onboarding.qrConfirmCard").fetchSemanticsNodes().isNotEmpty()
            }
            assertTrue("Profile must NOT be committed before approval", store.profiles.isEmpty())

            // 4. Explicit user tap confirms and starts PA-224 Device Auth
            composeRule.onNodeWithTag("onboarding.qrConfirmButton").performClick()
            composeRule.waitUntil(timeoutMillis = 8_000L) {
                composeRule.onAllNodesWithTag("onboarding.deviceAuthCode").fetchSemanticsNodes().isNotEmpty() ||
                    completedProfile.get() != null
            }

            // 5. Wait for poll approval, cookie injection into CookieManager & Keystore, and profile commit
            composeRule.waitUntil(timeoutMillis = 10_000L) {
                completedProfile.get() != null && cookiesInjected.get()
            }
            assertEquals(1, store.profiles.size)
            assertEquals(server.baseUrl, store.activeProfile?.urlString)

            val origin = Origin.fromUrlString(server.baseUrl)!!
            val mirrored = cookieMirror.mirroredCookieHeaderFor(origin)
            assertEquals("pocketagent_sid=pa224_injected_cookie", mirrored)
            val webViewCookie = CookieManager.getInstance().getCookie(origin.serialized).orEmpty()
            assertTrue("Expected CookieManager to contain injected cookie, got: $webViewCookie", webViewCookie.contains("pocketagent_sid=pa224_injected_cookie"))
            cookieMirror.clearOrigin(origin)
        } finally {
            server.close()
        }
    }

    private data class TestHttpResponse(
        val statusCode: Int,
        val body: String,
        val extraHeaders: List<String> = emptyList(),
    )

    private class LocalTestHttpServer(
        private val handler: (method: String, path: String, body: String) -> TestHttpResponse,
    ) : AutoCloseable {
        private val socket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        private val running = AtomicBoolean(true)
        val baseUrl: String = "http://127.0.0.1:${socket.localPort}"

        private val worker = thread(isDaemon = true, name = "pa-5b-test-http") {
            while (running.get()) {
                val client = try {
                    socket.accept()
                } catch (_: Exception) {
                    break
                }
                thread(isDaemon = true) {
                    client.use { conn ->
                        try {
                            val reader = BufferedReader(InputStreamReader(conn.getInputStream(), Charsets.UTF_8))
                            val requestLine = reader.readLine() ?: return@use
                            val parts = requestLine.split(' ')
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
                            val bodyChars = if (contentLength > 0) {
                                val buf = CharArray(contentLength)
                                var read = 0
                                while (read < contentLength) {
                                    val n = reader.read(buf, read, contentLength - read)
                                    if (n <= 0) break
                                    read += n
                                }
                                String(buf, 0, read)
                            } else {
                                ""
                            }
                            val resp = handler(method, path, bodyChars)
                            val bodyBytes = resp.body.toByteArray(Charsets.UTF_8)
                            val headerLines = buildString {
                                append("HTTP/1.1 ${resp.statusCode} OK\r\n")
                                append("Content-Type: application/json\r\n")
                                append("Content-Length: ${bodyBytes.size}\r\n")
                                append("Connection: close\r\n")
                                for (h in resp.extraHeaders) {
                                    append(h).append("\r\n")
                                }
                                append("\r\n")
                            }
                            val out = conn.getOutputStream()
                            out.write(headerLines.toByteArray(Charsets.UTF_8))
                            out.write(bodyBytes)
                            out.flush()
                        } catch (_: Exception) {
                        }
                    }
                }
            }
        }

        override fun close() {
            running.set(false)
            try {
                socket.close()
            } catch (_: Exception) {
            }
            worker.join(1_000L)
        }
    }
}
