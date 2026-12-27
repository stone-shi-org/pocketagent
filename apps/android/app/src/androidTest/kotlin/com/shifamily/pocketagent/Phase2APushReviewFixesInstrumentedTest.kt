package com.shifamily.pocketagent

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.os.Build
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.google.firebase.FirebaseApp
import com.shifamily.pocketagent.core.HttpRequest
import com.shifamily.pocketagent.core.HttpResponse
import com.shifamily.pocketagent.core.HttpTransport
import com.shifamily.pocketagent.core.InMemoryNativePushStatePersistence
import com.shifamily.pocketagent.core.RemotePushProvider
import com.shifamily.pocketagent.core.RemotePushUiState
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.core.UnifiedPushTokenFactory
import com.shifamily.pocketagent.notifications.FcmPushBridge
import com.shifamily.pocketagent.notifications.FcmPushManager
import com.shifamily.pocketagent.notifications.LocalNotificationManager
import com.shifamily.pocketagent.notifications.NativePushCoordinator
import com.shifamily.pocketagent.notifications.PushEventsForegroundService
import com.shifamily.pocketagent.notifications.UnifiedPushBridge
import com.shifamily.pocketagent.notifications.UnifiedPushManager
import com.shifamily.pocketagent.security.AppLockManager
import com.shifamily.pocketagent.security.AppLockUiState
import com.shifamily.pocketagent.ui.screens.ServerSwitcherSheet
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import okhttp3.Request
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketTimeoutException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

@RunWith(AndroidJUnit4::class)
class Phase2APushReviewFixesInstrumentedTest {

    @get:Rule
    val composeRule = createComposeRule()

    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    private val notificationManager: NotificationManager
        get() = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

    @Before
    fun grantNotificationsAndClearShade() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(
                context.packageName,
                Manifest.permission.POST_NOTIFICATIONS,
            )
        }
        notificationManager.cancelAll()
    }

    @After
    fun cleanUpNotifications() {
        PushEventsForegroundService.sseReadTimeoutMsOverride = null
        PushEventsForegroundService.initialBackoffMsOverride = null
        notificationManager.cancelAll()
    }

    @Test
    fun finding1_unifiedPushRegistersEndpointAndPostsGenericAuthenticatedApprovalNotification() {
        val requests = CopyOnWriteArrayList<HttpRequest>()
        val registerLatch = CountDownLatch(1)
        val unregisterLatch = CountDownLatch(1)
        val serverId = "srv_up_emu_0123456789abcdef"

        val stubTransport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                requests.add(request)
                return when {
                    request.url.endsWith("/api/push/native/register") -> {
                        registerLatch.countDown()
                        HttpResponse(200, """{"ok":true}""".toByteArray())
                    }

                    request.url.endsWith("/api/push/native/unregister") -> {
                        unregisterLatch.countDown()
                        HttpResponse(200, """{"ok":true}""".toByteArray())
                    }

                    request.url.endsWith("/api/push/status") -> {
                        HttpResponse(
                            200,
                            """{"enabled":true,"subscriptions":0,"native":{"enabled":true,"mode":"relay","devices":1,"serverId":"$serverId"}}""".toByteArray(),
                        )
                    }

                    else -> HttpResponse(404, ByteArray(0))
                }
            }
        }

        val registeredDistributors = CopyOnWriteArrayList<String>()
        val unregisteredInstances = CopyOnWriteArrayList<String>()
        val fakeUpBridge = object : UnifiedPushBridge {
            var saved: String? = null
            override fun getDistributors(context: Context): List<String> = listOf("io.heckel.ntfy")
            override fun getSavedDistributor(context: Context): String? = saved
            override fun saveDistributor(context: Context, distributorPackage: String) {
                saved = distributorPackage
            }

            override fun register(context: Context, instance: String) {
                registeredDistributors.add("${saved.orEmpty()}:$instance")
            }

            override fun unregister(context: Context, instance: String) {
                unregisteredInstances.add(instance)
            }

            override fun removeDistributor(context: Context) {
                saved = null
            }
        }

        val store = ServerStore()
        val profile = store.add(
            name = "Home Server",
            urlString = "https://pa-up.example.com",
            id = "srv-up-1",
            kind = ServerKind.STANDALONE,
            select = true,
        )
        val localNotif = LocalNotificationManager(context).apply { ensureChannels() }
        val appLock = AppLockManager(context)
        val coordinator = NativePushCoordinator(
            context = context,
            serverStore = store,
            appLockManager = appLock,
            localNotificationManager = localNotif,
            persistence = InMemoryNativePushStatePersistence(),
            unifiedPushManager = UnifiedPushManager(context, fakeUpBridge),
            fcmPushBridge = FcmPushManager,
            customTransport = stubTransport,
            cookieHeaderOverride = { "pocketagent_sid=test_up_cookie_123" },
        )

        // 1) Opt in to UnifiedPush -> registers distributor.
        coordinator.setUnifiedPushEnabled(true)
        assertEquals(listOf("io.heckel.ntfy:${UnifiedPushManager.DEFAULT_INSTANCE}"), registeredDistributors)

        // 2) Distributor returns endpoint -> syncPluggablePushToken POSTs /api/push/native/register with relayUrl.
        val endpointUrl = "https://ntfy.example.com/up-pocketagent-emu?up=1"
        val expectedToken = UnifiedPushTokenFactory.deriveDeviceToken(endpointUrl)!!
        coordinator.onUnifiedPushEndpointReceived(endpointUrl)

        assertTrue("Expected /api/push/native/register request", registerLatch.await(5, TimeUnit.SECONDS))
        val regReq = requests.first { it.url.endsWith("/api/push/native/register") }
        val regBody = regReq.body!!.toString(Charsets.UTF_8)
        assertTrue("Expected platform android in $regBody", regBody.contains("\"platform\":\"android\""))
        assertTrue("Expected derived UnifiedPush token in $regBody", regBody.contains(expectedToken))
        assertTrue("Expected relayUrl in $regBody", regBody.contains(endpointUrl))

        // Wait briefly for serverId recording from /api/push/status.
        val statusDeadline = System.currentTimeMillis() + 3_000L
        while (coordinator.serverIdFor(profile.urlString) != serverId && System.currentTimeMillis() < statusDeadline) {
            Thread.sleep(50)
        }
        assertEquals(serverId, coordinator.serverIdFor(profile.urlString))

        // 3) UnifiedPush message arrives with secret command -> generic notification + setAuthenticationRequired(true)!
        val secret = "SECRET_CMD_RM_RF_PROD_DATABASE"
        val envelopeBytes = """
            {
              "platform": "android",
              "deviceToken": "$expectedToken",
              "environment": "production",
              "bundleId": "${context.packageName}",
              "serverId": "$serverId",
              "priority": "high",
              "payload": {
                "title": "Approval needed: $secret",
                "body": "Run $secret right now",
                "url": "/#/s/sess-up-42",
                "kind": "approval",
                "channelId": "pocketagent_approvals",
                "serverId": "$serverId",
                "sessionId": "sess-up-42",
                "approvalId": "perm-up-42"
              }
            }
        """.trimIndent().toByteArray(Charsets.UTF_8)

        assertTrue(coordinator.handleIncomingUnifiedPushBytes(envelopeBytes))

        val posted = waitForActiveNotification { notif ->
            notif.extras.getString(Notification.EXTRA_TITLE) == "Approval needed"
        }
        assertNotNull("Expected generic approval notification posted from UnifiedPush receipt", posted)
        val title = posted!!.extras.getString(Notification.EXTRA_TITLE).orEmpty()
        val text = posted.extras.getString(Notification.EXTRA_TEXT).orEmpty()
        assertEquals("Approval needed", title)
        assertEquals("Open PocketAgent to allow or deny.", text)
        assertFalse("Secret leaked into notification title", title.contains(secret))
        assertFalse("Secret leaked into notification text", text.contains(secret))
        assertEquals(Notification.VISIBILITY_PRIVATE, posted.visibility)

        val actions = posted.actions?.toList().orEmpty()
        assertEquals(3, actions.size)
        val allowAction = actions.first { it.title.toString() == "Allow" }
        val denyAction = actions.first { it.title.toString() == "Deny" }
        val openAction = actions.first { it.title.toString() == "Open" }
        assertTrue("Allow action must enforce setAuthenticationRequired(true)", allowAction.isAuthenticationRequired)
        assertTrue("Deny action must enforce setAuthenticationRequired(true)", denyAction.isAuthenticationRequired)
        assertFalse(openAction.isAuthenticationRequired)

        // Never auto-approved anything (no /permissions/ POSTs).
        assertTrue(requests.none { it.url.contains("/permissions/") })

        // 4) Turning UnifiedPush off unregisters both on server and locally.
        coordinator.setUnifiedPushEnabled(false)
        assertTrue("Expected /api/push/native/unregister request", unregisterLatch.await(5, TimeUnit.SECONDS))
        assertEquals(listOf(UnifiedPushManager.DEFAULT_INSTANCE), unregisteredInstances)
    }

    @Test
    fun finding1_fcmStaysDormantInCredentialFreeBuildAndRoutesConfiguredFcmReceiptsGenerically() {
        // Default credential-free debug build compiles with empty FCM fields and ZERO FirebaseApp init.
        assertFalse("Default debug build must not bundle Firebase credentials", FcmPushManager.isConfigured)
        assertEquals("", BuildConfig.FCM_APP_ID)
        assertEquals("", BuildConfig.FCM_API_KEY)
        assertTrue("FirebaseApp must not auto-initialize in credential-free build", FirebaseApp.getApps(context).isEmpty())

        // With an injected configured FcmPushBridge, token registration and data-map receipt work end-to-end.
        val requests = CopyOnWriteArrayList<HttpRequest>()
        val registerLatch = CountDownLatch(1)
        val serverId = "srv_fcm_emu_abcdef0123456789"
        val fcmToken = "fCmEmU_TestToken:APA91bG8xYzAbCdEfGhIjKlMnOpQr12345"

        val stubTransport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                requests.add(request)
                return when {
                    request.url.endsWith("/api/push/native/register") -> {
                        registerLatch.countDown()
                        HttpResponse(200, """{"ok":true}""".toByteArray())
                    }

                    request.url.endsWith("/api/push/status") -> {
                        HttpResponse(
                            200,
                            """{"enabled":true,"subscriptions":0,"native":{"enabled":true,"mode":"direct","devices":1,"serverId":"$serverId"}}""".toByteArray(),
                        )
                    }

                    else -> HttpResponse(200, """{"ok":true}""".toByteArray())
                }
            }
        }
        val fakeFcmBridge = object : FcmPushBridge {
            override val isConfigured: Boolean = true
            override fun initializeIfConfigured(context: Context): Boolean = true
            override fun fetchToken(context: Context, onToken: (String) -> Unit, onFailure: (String) -> Unit) {
                onToken(fcmToken)
            }

            override fun disableAndDeleteToken(context: Context) {}
        }

        val store = ServerStore()
        val profile = store.add(
            name = "FCM Hub",
            urlString = "https://pa-fcm.example.com",
            id = "srv-fcm-1",
            kind = ServerKind.HUB,
            select = true,
        )
        val localNotif = LocalNotificationManager(context).apply { ensureChannels() }
        val coordinator = NativePushCoordinator(
            context = context,
            serverStore = store,
            appLockManager = AppLockManager(context),
            localNotificationManager = localNotif,
            persistence = InMemoryNativePushStatePersistence(),
            fcmPushBridge = fakeFcmBridge,
            customTransport = stubTransport,
            cookieHeaderOverride = { "pocketagent_hub_sid=hub_cookie_fcm_99" },
        )

        coordinator.setFcmEnabled(true)
        assertTrue("Expected FCM /api/push/native/register request", registerLatch.await(5, TimeUnit.SECONDS))
        val regBody = requests.first { it.url.endsWith("/api/push/native/register") }.body!!.toString(Charsets.UTF_8)
        assertTrue("Expected FCM token in $regBody", regBody.contains(fcmToken))
        assertFalse("FCM registration must not set relayUrl: $regBody", regBody.contains("relayUrl"))
        assertEquals(RemotePushProvider.FCM, coordinator.remotePushState.value.activeProvider)

        val statusDeadline = System.currentTimeMillis() + 3_000L
        while (coordinator.serverIdFor(profile.urlString) != serverId && System.currentTimeMillis() < statusDeadline) {
            Thread.sleep(50)
        }

        // Simulate FCM HTTP v1 data-only message arrival with a secret command.
        val secret = "SECRET_FCM_PRIVATE_KEY_DUMP"
        val delivered = coordinator.handleIncomingFcmData(
            mapOf(
                "title" to "Approval needed: $secret",
                "body" to "cat $secret",
                "url" to "/#/h/mac02/s/sess-fcm-9",
                "kind" to "approval",
                "serverId" to serverId,
                "hostId" to "mac02",
                "sessionId" to "sess-fcm-9",
                "approvalId" to "perm-fcm-9",
            ),
        )
        assertTrue(delivered)

        val posted = waitForActiveNotification { notif ->
            notif.extras.getString(Notification.EXTRA_TITLE) == "Approval needed"
        }
        assertNotNull("Expected generic notification posted from FCM receipt", posted)
        assertFalse(posted!!.extras.getString(Notification.EXTRA_TEXT).orEmpty().contains(secret))
        val actions = posted.actions?.toList().orEmpty()
        assertEquals(3, actions.size)
        assertTrue(actions.first { it.title.toString() == "Allow" }.isAuthenticationRequired)
        assertTrue(actions.first { it.title.toString() == "Deny" }.isAuthenticationRequired)

        // Stale FCM push from an unknown/deleted serverId is dropped silently.
        assertFalse(
            coordinator.handleIncomingFcmData(
                mapOf(
                    "kind" to "approval",
                    "url" to "/#/s/sess-stale",
                    "serverId" to "srv_deleted_other_server",
                    "approvalId" to "perm-stale",
                ),
            ),
        )
    }

    @Test
    fun finding5_sseClientEnforces45sDefaultReadTimeoutAndDetectsSilentDeadSocketForReconnect() {
        // 1) Verify production default is 45 seconds (3x 15s server heartbeat), never 0 (infinite).
        val defaultClient = PushEventsForegroundService.buildSseHttpClient()
        assertEquals(45_000, defaultClient.readTimeoutMillis)
        assertEquals(45_000L, PushEventsForegroundService.DEFAULT_SSE_READ_TIMEOUT_MS)

        // 2) Verify a half-open silent SSE socket throws SocketTimeoutException and reconnects cleanly.
        val connectionCount = AtomicInteger(0)
        val heldSockets = CopyOnWriteArrayList<java.net.Socket>()
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val acceptThread = thread(isDaemon = true, name = "DeadSseTestServer") {
            while (!server.isClosed) {
                val sock = try {
                    server.accept()
                } catch (_: Exception) {
                    break
                }
                heldSockets.add(sock)
                val attempt = connectionCount.incrementAndGet()
                thread(isDaemon = true) {
                    try {
                        val reader = BufferedReader(InputStreamReader(sock.getInputStream()))
                        while (true) {
                            val line = reader.readLine()
                            if (line.isNullOrEmpty()) break
                        }
                        val out = sock.getOutputStream()
                        val headers = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\n\r\n"
                        out.write(headers.toByteArray(Charsets.ISO_8859_1))
                        out.write("event: ready\ndata: {\"serverId\":\"srv_sse_timeout\"}\n\n".toByteArray(Charsets.UTF_8))
                        out.flush()
                        if (attempt == 1) {
                            // Simulate a silent dead TCP connection (never sends heartbeats or FIN).
                            Thread.sleep(10_000L)
                        } else {
                            // Second connection delivers a live event cleanly.
                            out.write(
                                "data: {\"title\":\"Approval needed\",\"body\":\"x\",\"url\":\"/#/s/sess-reconn\",\"approvalId\":\"perm-reconn\"}\n\n"
                                    .toByteArray(Charsets.UTF_8),
                            )
                            out.flush()
                            sock.close()
                        }
                    } catch (_: Exception) {
                    }
                }
            }
        }

        try {
            val fastClient = PushEventsForegroundService.buildSseHttpClient(readTimeoutOverrideMs = 1_200L)
            assertEquals(1_200, fastClient.readTimeoutMillis)
            val url = "http://127.0.0.1:${server.localPort}/api/push/events"

            // Attempt 1: receives ready frame, then stalls -> MUST throw SocketTimeoutException promptly!
            var timedOut = false
            val startedMs = System.currentTimeMillis()
            try {
                fastClient.newCall(Request.Builder().url(url).get().build()).execute().use { resp ->
                    assertEquals(200, resp.code)
                    BufferedReader(InputStreamReader(resp.body!!.byteStream(), Charsets.UTF_8)).use { br ->
                        assertEquals("event: ready", br.readLine())
                        assertTrue(br.readLine()!!.contains("srv_sse_timeout"))
                        assertEquals("", br.readLine())
                        // Next read blocks on silent socket and MUST time out around 1.2s.
                        br.readLine()
                    }
                }
            } catch (_: SocketTimeoutException) {
                timedOut = true
            }
            val elapsedMs = System.currentTimeMillis() - startedMs
            assertTrue("Silent dead SSE socket must throw SocketTimeoutException (elapsed=${elapsedMs}ms)", timedOut)
            assertTrue("Timeout took unexpectedly long (${elapsedMs}ms)", elapsedMs < 6_000L)

            // Attempt 2 (reconnect): succeeds and receives the fresh alert frame.
            var recoveredPayload = ""
            fastClient.newCall(Request.Builder().url(url).get().build()).execute().use { resp ->
                assertEquals(200, resp.code)
                recoveredPayload = resp.body!!.string()
            }
            assertTrue("Expected reconnected stream to receive perm-reconn: $recoveredPayload", recoveredPayload.contains("perm-reconn"))
            assertEquals(2, connectionCount.get())
        } finally {
            server.close()
            heldSockets.forEach { try { it.close() } catch (_: Exception) {} }
            acceptThread.join(1_000L)
        }
    }

    @Test
    fun serverSwitcherDisplaysUnifiedPushAndCredentialFreeFcmControls() {
        val profile = ServerProfile.create(
            id = "srv-ui-1",
            name = "Home Server",
            urlString = "https://pa.example.com",
            kind = ServerKind.STANDALONE,
        )
        composeRule.setContent {
            PocketAgentTheme {
                ServerSwitcherSheet(
                    profiles = listOf(profile),
                    activeProfileId = profile.id,
                    currentUrl = profile.urlString,
                    appLockState = AppLockUiState(isEnabled = false, isLocked = false),
                    remotePushState = RemotePushUiState(
                        unifiedPushEnabled = false,
                        availableDistributors = listOf("io.heckel.ntfy" to "ntfy"),
                        fcmBuildConfigured = false,
                        fcmEnabled = false,
                    ),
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
        composeRule.waitForIdle()
        composeRule.onNodeWithTag("switcher.unifiedPushToggle").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithTag("switcher.fcmToggle").performScrollTo().assertIsDisplayed().assertIsNotEnabled()
    }

    @Test
    fun round2_unifiedPushUiReflectsServerRejectionInsteadOfReportingRegistered() {
        val registerStatus = AtomicInteger(400)
        val firstAttemptLatch = CountDownLatch(1)
        val secondAttemptLatch = CountDownLatch(1)

        val stubTransport = object : HttpTransport {
            override suspend fun execute(request: HttpRequest): HttpResponse {
                if (request.url.endsWith("/api/push/native/register")) {
                    val code = registerStatus.get()
                    if (code == 400) firstAttemptLatch.countDown() else secondAttemptLatch.countDown()
                    return HttpResponse(code, """{"error":{"code":"bad_request"}}""".toByteArray())
                }
                if (request.url.endsWith("/api/push/status")) {
                    return HttpResponse(
                        200,
                        """{"enabled":true,"subscriptions":0,"native":{"enabled":true,"mode":"relay","devices":1,"serverId":"srv_rej_0123456789"}}""".toByteArray(),
                    )
                }
                return HttpResponse(200, """{"ok":true}""".toByteArray())
            }
        }
        val fakeUpBridge = object : UnifiedPushBridge {
            var saved: String? = null
            override fun getDistributors(context: Context): List<String> = listOf("io.heckel.ntfy")
            override fun getSavedDistributor(context: Context): String? = saved
            override fun saveDistributor(context: Context, distributorPackage: String) {
                saved = distributorPackage
            }

            override fun register(context: Context, instance: String) {}
            override fun unregister(context: Context, instance: String) {}
            override fun removeDistributor(context: Context) {
                saved = null
            }
        }

        val store = ServerStore()
        val profile = store.add(
            name = "Reject Test",
            urlString = "https://pa-reject.example.com",
            id = "srv-rej-1",
            kind = ServerKind.STANDALONE,
            select = true,
        )
        val coordinator = NativePushCoordinator(
            context = context,
            serverStore = store,
            appLockManager = AppLockManager(context),
            localNotificationManager = LocalNotificationManager(context).apply { ensureChannels() },
            persistence = InMemoryNativePushStatePersistence(),
            unifiedPushManager = UnifiedPushManager(context, fakeUpBridge),
            fcmPushBridge = FcmPushManager,
            customTransport = stubTransport,
            cookieHeaderOverride = { "pocketagent_sid=rej_cookie_1" },
        )

        coordinator.setUnifiedPushEnabled(true)
        coordinator.onUnifiedPushEndpointReceived("https://ntfy.example.com/up-reject-test?up=1")
        assertTrue(firstAttemptLatch.await(5, TimeUnit.SECONDS))

        // Wait briefly for coordinator state update after HTTP 400.
        val rejectDeadline = System.currentTimeMillis() + 3_000L
        while (coordinator.remotePushState.value.lastError == null && System.currentTimeMillis() < rejectDeadline) {
            Thread.sleep(50)
        }
        val rejectedState = coordinator.remotePushState.value
        assertFalse("Rejected registration must NOT report isRegisteredOnActiveServer=true", rejectedState.isRegisteredOnActiveServer)
        assertFalse("Status summary must NOT claim 'UnifiedPush registered'", rejectedState.statusSummary().contains("registered", ignoreCase = true))
        assertTrue("Expected HTTP 400 error in status summary: ${rejectedState.statusSummary()}", rejectedState.statusSummary().contains("400"))
        assertEquals(
            com.shifamily.pocketagent.core.DiagnosticsPluggablePushState.TokenPendingSync,
            coordinator.pluggablePushStateFor(profile),
        )

        // When server later accepts with HTTP 200, state transitions honestly to registered.
        registerStatus.set(200)
        coordinator.onUnifiedPushEndpointReceived("https://ntfy.example.com/up-reject-test?up=1")
        assertTrue(secondAttemptLatch.await(5, TimeUnit.SECONDS))

        val okDeadline = System.currentTimeMillis() + 3_000L
        while (!coordinator.remotePushState.value.isRegisteredOnActiveServer && System.currentTimeMillis() < okDeadline) {
            Thread.sleep(50)
        }
        assertTrue(coordinator.remotePushState.value.isRegisteredOnActiveServer)
        assertEquals("UnifiedPush registered", coordinator.remotePushState.value.statusSummary())
        assertEquals(
            com.shifamily.pocketagent.core.DiagnosticsPluggablePushState.Registered,
            coordinator.pluggablePushStateFor(profile),
        )
    }

    private fun waitForActiveNotification(
        timeoutMs: Long = 5_000L,
        predicate: (Notification) -> Boolean,
    ): Notification? {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            val found = notificationManager.activeNotifications
                .map { it.notification }
                .firstOrNull(predicate)
            if (found != null) return found
            Thread.sleep(50)
        }
        return null
    }
}
