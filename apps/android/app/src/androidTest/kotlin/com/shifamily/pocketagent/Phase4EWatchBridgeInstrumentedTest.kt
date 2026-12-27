package com.shifamily.pocketagent

import android.content.ComponentName
import android.content.pm.PackageManager
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.shifamily.pocketagent.capture.CaptureQueueCoordinator
import com.shifamily.pocketagent.core.InMemoryNativePushStatePersistence
import com.shifamily.pocketagent.core.InMemoryServerStorePersistence
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.core.WatchApprovalDecision
import com.shifamily.pocketagent.core.WatchApprovalDecisionRequest
import com.shifamily.pocketagent.core.WatchApprovalResultStatus
import com.shifamily.pocketagent.core.WatchCaptureDestination
import com.shifamily.pocketagent.core.WatchReachability
import com.shifamily.pocketagent.core.WatchRefreshResult
import com.shifamily.pocketagent.core.WatchVoiceCaptureRequest
import com.shifamily.pocketagent.core.WatchVoiceCaptureResultStatus
import com.shifamily.pocketagent.notifications.LocalNotificationManager
import com.shifamily.pocketagent.notifications.NativePushCoordinator
import com.shifamily.pocketagent.security.AppLockManager
import com.shifamily.pocketagent.security.EncryptedSessionCookieMirror
import com.shifamily.pocketagent.watch.PhoneWearableListenerService
import com.shifamily.pocketagent.watch.WatchDataLayerBridge
import com.shifamily.pocketagent.widget.PocketAgentWidgetCoordinator
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

@RunWith(AndroidJUnit4::class)
class Phase4EWatchBridgeInstrumentedTest {

    @Test
    fun wearListenerServiceAndCapabilityDeclaredAndAppBridgeInitialized() {
        val app = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        assertNotNull(app.watchDataLayerBridge)

        val pm = app.packageManager
        val serviceInfo = pm.getServiceInfo(
            ComponentName(app, PhoneWearableListenerService::class.java),
            PackageManager.GET_META_DATA,
        )
        assertTrue(serviceInfo.exported)

        val wearCapsResId = app.resources.getIdentifier("android_wear_capabilities", "array", app.packageName)
        assertTrue("android_wear_capabilities must be declared", wearCapsResId != 0)
        val caps = app.resources.getStringArray(wearCapsResId).toList()
        assertTrue("pocketagent_phone capability missing", "pocketagent_phone" in caps)
    }

    @Test
    fun watchBridgeColdStartDecisionFetchFailurePreservationAndVoiceCapture() {
        val app = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val summaryFail = AtomicBoolean(false)
        val sessionsFail = AtomicBoolean(false)
        val approvalPosts = CopyOnWriteArrayList<String>()
        val requestLog = CopyOnWriteArrayList<String>()

        val server = LoopbackHttpServer { method, path, _ ->
            requestLog.add("$method $path")
            when (method to path) {
                "GET" to "/api/agents/summary" -> {
                    if (summaryFail.get()) {
                        LoopbackReply(503, "application/json", """{"error":"unavailable"}""")
                    } else {
                        LoopbackReply(
                            200,
                            "application/json",
                            """
                            {
                              "needYou": 1,
                              "running": 2,
                              "unread": 0,
                              "idle": 0,
                              "queued": 0,
                              "byKind": {
                                "coding": { "needYou": 1, "running": 2, "unread": 0, "idle": 0 },
                                "pocket": { "needYou": 0, "running": 0, "unread": 0 }
                              },
                              "computedAt": 1750000000000
                            }
                            """.trimIndent(),
                        )
                    }
                }

                "GET" to "/api/sessions" -> {
                    if (sessionsFail.get()) {
                        LoopbackReply(502, "application/json", """{"error":"bad_gateway"}""")
                    } else {
                        LoopbackReply(
                            200,
                            "application/json",
                            """{"sessions":[{"id":"sess-emu-1","pendingApprovalsCount":1,"pendingApprovalId":"apr-emu-1"}]}""",
                        )
                    }
                }

                "POST" to "/api/sessions/sess-emu-1/permissions/apr-emu-1" -> {
                    approvalPosts.add(path)
                    LoopbackReply(200, "application/json", """{"ok":true}""")
                }

                "GET" to "/api/notes/vaults" -> {
                    LoopbackReply(200, "application/json", """{"vaults":[{"id":"vault-emu","name":"Notes"}]}""")
                }

                else -> LoopbackReply(404, "application/json", """{"error":"not_found"}""")
            }
        }

        val serverStore = ServerStore(persistence = InMemoryServerStorePersistence())
        val profile = serverStore.add(
            name = "Emulator Server",
            urlString = server.baseUrl,
            kind = ServerKind.STANDALONE,
        )
        serverStore.select(profile.id)
        val origin = profile.origin!!
        val cookieMirror = EncryptedSessionCookieMirror(app)
        cookieMirror.putCookieHeader(origin, "pocketagent_sid=emu-test-session")
        val appLockManager = AppLockManager(app)
        val localNotifications = LocalNotificationManager(app)
        val pushCoordinator = NativePushCoordinator(
            context = app,
            serverStore = serverStore,
            appLockManager = appLockManager,
            localNotificationManager = localNotifications,
            persistence = InMemoryNativePushStatePersistence(),
        ).apply {
            recordServerId("srv-emu-1", profile.urlString)
        }
        val captureCoordinator = CaptureQueueCoordinator(
            context = app,
            serverStore = serverStore,
            cookieMirror = cookieMirror,
        )
        val widgetCoordinator = PocketAgentWidgetCoordinator(
            context = app,
            serverStore = serverStore,
            appLockManager = appLockManager,
            cookieMirror = cookieMirror,
        )

        try {
            val nowSec = System.currentTimeMillis() / 1000L

            // 1. Cold-start refresh failure fails closed WITHOUT dropping card or burning nonce
            summaryFail.set(true)
            val failingBridge = WatchDataLayerBridge(
                context = app,
                serverStore = serverStore,
                appLockManager = appLockManager,
                sessionCookieMirror = cookieMirror,
                nativePushCoordinator = pushCoordinator,
                captureQueueCoordinator = captureCoordinator,
                widgetCoordinator = widgetCoordinator,
            )
            val failResp = runBlocking {
                failingBridge.coordinator.handleApprovalDecision(
                    request = WatchApprovalDecisionRequest(
                        approvalId = "apr-emu-1",
                        decision = WatchApprovalDecision.ALLOW,
                        nonce = "w-emu-cold-fail",
                        sentAtEpochSec = nowSec,
                    ),
                    fallbackProfile = profile,
                    nowEpochSec = nowSec,
                ).first
            }
            assertEquals(WatchApprovalResultStatus.ERROR, failResp.status)
            assertFalse(failResp.status.clearsPendingCardLocally)
            assertTrue(approvalPosts.isEmpty())

            // 2. Cold-start with working server hydrates tracked approvals and forwards decision once
            summaryFail.set(false)
            val bridge = WatchDataLayerBridge(
                context = app,
                serverStore = serverStore,
                appLockManager = appLockManager,
                sessionCookieMirror = cookieMirror,
                nativePushCoordinator = pushCoordinator,
                captureQueueCoordinator = captureCoordinator,
                widgetCoordinator = widgetCoordinator,
            )
            val (okResp, afterOk) = runBlocking {
                bridge.coordinator.handleApprovalDecision(
                    request = WatchApprovalDecisionRequest(
                        approvalId = "apr-emu-1",
                        decision = WatchApprovalDecision.ALLOW,
                        nonce = "w-emu-cold-ok",
                        sentAtEpochSec = nowSec,
                    ),
                    fallbackProfile = profile,
                    nowEpochSec = nowSec,
                )
            }
            assertEquals(WatchApprovalResultStatus.RESOLVED, okResp.status)
            assertEquals(1, approvalPosts.size)
            assertTrue(afterOk.pendingApprovals.isEmpty())

            // 3. Re-hydrate, then fail /api/sessions -> previous tracked list preserved!
            runBlocking {
                val hydrated = bridge.coordinator.refreshFromServerOutcome(profile = profile, nowEpochSec = nowSec)
                assertTrue(hydrated is WatchRefreshResult.Refreshed && hydrated.approvalsAuthoritative)
                assertEquals(setOf("apr-emu-1"), bridge.coordinator.currentTrackedApprovalIds())

                sessionsFail.set(true)
                val degraded = bridge.coordinator.refreshFromServerOutcome(profile = profile, nowEpochSec = nowSec + 5L)
                assertTrue(degraded is WatchRefreshResult.Refreshed && !degraded.approvalsAuthoritative)
                assertEquals(setOf("apr-emu-1"), bridge.coordinator.currentTrackedApprovalIds())
            }

            // 4. Voice capture enqueues into OfflineCaptureQueueStore via live /api/notes/vaults fallback
            val voiceResp = runBlocking {
                bridge.coordinator.handleVoiceCapture(
                    request = WatchVoiceCaptureRequest(
                        nonce = "w-emu-voice-1",
                        destination = WatchCaptureDestination.DAILY_NOTE,
                        text = "Emulator wrist capture note",
                        sentAtEpochSec = nowSec,
                    ),
                    fallbackProfile = profile,
                    nowEpochSec = nowSec,
                )
            }
            assertEquals(WatchVoiceCaptureResultStatus.QUEUED, voiceResp.status)
            assertTrue(captureCoordinator.store.items(profile.id).any { it.captureId == "watch-w-emu-voice-1" })

            // Clean up queued test item
            captureCoordinator.store.removeAll(profile.id, includeDetached = true)
            captureCoordinator.metadataCache.clearProfile(profile.id)

            // 5. Locked transition clears tracked approvals to LOCKED wipe summary
            val lockedSummary = runBlocking {
                bridge.coordinator.handleAppLockChanged(
                    isLocked = true,
                    activeProfile = profile,
                    nowEpochSec = nowSec + 10L,
                )
            }
            assertEquals(WatchReachability.LOCKED, lockedSummary.reachability)
            assertTrue(lockedSummary.pendingApprovals.isEmpty())
        } finally {
            cookieMirror.clearOrigin(origin)
            server.close()
        }
    }

    private data class LoopbackReply(
        val statusCode: Int,
        val contentType: String,
        val body: String,
    )

    private class LoopbackHttpServer(
        private val handler: (method: String, path: String, body: String) -> LoopbackReply,
    ) : AutoCloseable {
        private val socket = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        private val running = AtomicBoolean(true)
        private val workerCount = AtomicInteger(0)

        val baseUrl: String = "http://127.0.0.1:${socket.localPort}"

        init {
            thread(isDaemon = true, name = "watch-emu-http-accept") {
                while (running.get()) {
                    val client = try {
                        socket.accept()
                    } catch (_: Exception) {
                        break
                    }
                    thread(isDaemon = true, name = "watch-emu-http-${workerCount.incrementAndGet()}") {
                        client.use { conn ->
                            conn.soTimeout = 5_000
                            val reader = BufferedReader(InputStreamReader(conn.getInputStream(), Charsets.UTF_8))
                            val requestLine = reader.readLine() ?: return@use
                            val parts = requestLine.split(' ')
                            val method = parts.getOrNull(0) ?: "GET"
                            val rawPath = parts.getOrNull(1)?.substringBefore('?') ?: "/"
                            var contentLength = 0
                            while (true) {
                                val line = reader.readLine() ?: break
                                if (line.isEmpty()) break
                                if (line.startsWith("Content-Length:", ignoreCase = true)) {
                                    contentLength = line.substringAfter(':').trim().toIntOrNull() ?: 0
                                }
                            }
                            val bodyChars = if (contentLength > 0) {
                                CharArray(contentLength).also { buf ->
                                    var off = 0
                                    while (off < contentLength) {
                                        val n = reader.read(buf, off, contentLength - off)
                                        if (n <= 0) break
                                        off += n
                                    }
                                }
                            } else {
                                CharArray(0)
                            }
                            val reply = handler(method, rawPath, String(bodyChars))
                            val bodyBytes = reply.body.toByteArray(Charsets.UTF_8)
                            val out = conn.getOutputStream()
                            val head = buildString {
                                append("HTTP/1.1 ${reply.statusCode} OK\r\n")
                                append("Content-Type: ${reply.contentType}\r\n")
                                append("Content-Length: ${bodyBytes.size}\r\n")
                                append("Connection: close\r\n\r\n")
                            }.toByteArray(Charsets.UTF_8)
                            out.write(head)
                            out.write(bodyBytes)
                            out.flush()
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
        }
    }
}
