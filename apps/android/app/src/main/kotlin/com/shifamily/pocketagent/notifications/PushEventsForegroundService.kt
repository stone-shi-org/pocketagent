package com.shifamily.pocketagent.notifications

import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import com.shifamily.pocketagent.MainActivity
import com.shifamily.pocketagent.PocketAgentApplication
import com.shifamily.pocketagent.R
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.LiveConnectionStatus
import com.shifamily.pocketagent.core.LiveConnectionUiState
import com.shifamily.pocketagent.core.NativePushRequestBuilder
import com.shifamily.pocketagent.core.NotificationChannelSpec
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.PushEventsSseParser
import com.shifamily.pocketagent.core.PushSseConnectionPolicy
import com.shifamily.pocketagent.core.PushSseFrame
import com.shifamily.pocketagent.core.RedirectDecision
import com.shifamily.pocketagent.core.SameOriginRedirectPolicy
import com.shifamily.pocketagent.network.MTLSClientRegistry
import com.shifamily.pocketagent.security.AppLockManager
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.BufferedReader
import java.io.InputStreamReader
import java.util.concurrent.TimeUnit

/**
 * Zero-cloud opt-in **Background Live Connection** [Service] (PA-371).
 *
 * Subscribes directly to the active server or Hub's authenticated `GET /api/push/events`
 * SSE stream over LAN / Tailscale with a low-priority persistent status notification —
 * delivering instant native notifications (with lock-screen authenticated Allow/Deny actions)
 * and generic Live Updates with zero Firebase account or cloud relay required.
 *
 * Automatically stops/pauses on logout, server delete, App Lock redaction, or user opt-out.
 */
class PushEventsForegroundService : Service() {

    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var sseJob: Job? = null
    private var statusObserverJob: Job? = null

    @Volatile
    private var activeCall: Call? = null

    @Volatile
    private var currentServerUrl: String? = null

    private fun buildSseClient(): OkHttpClient = buildSseHttpClient(sseReadTimeoutMsOverride)

    private val app: PocketAgentApplication
        get() = application as PocketAgentApplication

    private val effectiveAppLockManager: AppLockManager
        get() = appLockManagerOverride ?: app.appLockManager

    private val effectivePushCoordinator: NativePushCoordinator
        get() = coordinatorOverride ?: app.nativePushCoordinator

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        app.localNotificationManager.ensureChannels()
        statusObserverJob = serviceScope.launch {
            effectivePushCoordinator.liveConnectionState.collect { uiState ->
                if (uiState.status == LiveConnectionStatus.CONNECTED ||
                    uiState.status == LiveConnectionStatus.CONNECTING ||
                    uiState.status == LiveConnectionStatus.RECONNECTING
                ) {
                    updateForegroundNotification(uiState)
                }
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_DISCONNECT) {
            effectivePushCoordinator.setBackgroundLiveConnectionEnabled(false)
            stopSelf()
            return START_NOT_STICKY
        }

        val coordinator = effectivePushCoordinator
        val lockManager = effectiveAppLockManager
        val serverUrl = intent?.getStringExtra(EXTRA_SERVER_URL)
            ?: app.serverStore.activeProfile?.urlString

        // Always enter foreground promptly once started via startForegroundService.
        startForegroundWithState(coordinator.liveConnectionState.value)

        if (!coordinator.isBackgroundLiveConnectionEnabled || serverUrl.isNullOrBlank()) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (AppLockPolicy.shouldPauseLiveConnection(lockManager.isEnabled, lockManager.isLocked)) {
            coordinator.updateConnectionStatus(LiveConnectionStatus.PAUSED_APP_LOCK)
            stopSelf()
            return START_NOT_STICKY
        }

        if (currentServerUrl != serverUrl || sseJob?.isActive != true) {
            currentServerUrl = serverUrl
            restartSseLoop(serverUrl)
        }
        return START_STICKY
    }

    override fun onDestroy() {
        // Cancel coroutine jobs/scope BEFORE cancelling the OkHttp call so an IOException
        // from activeCall.cancel() can never overwrite PAUSED_APP_LOCK / OFF with RECONNECTING.
        sseJob?.cancel()
        statusObserverJob?.cancel()
        serviceScope.cancel()
        activeCall?.cancel()
        activeCall = null
        try {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        } catch (_: Exception) {
        }
        super.onDestroy()
    }

    private fun startForegroundWithState(uiState: LiveConnectionUiState) {
        val notification = buildPersistentNotification(uiState)
        val serviceType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
        } else {
            0
        }
        try {
            ServiceCompat.startForeground(this, FOREGROUND_NOTIFICATION_ID, notification, serviceType)
        } catch (_: Exception) {
            stopSelf()
        }
    }

    private fun updateForegroundNotification(uiState: LiveConnectionUiState) {
        if (!app.localNotificationManager.hasNotificationPermission()) return
        try {
            NotificationManagerCompat.from(this)
                .notify(FOREGROUND_NOTIFICATION_ID, buildPersistentNotification(uiState))
        } catch (_: SecurityException) {
        }
    }

    private fun buildPersistentNotification(uiState: LiveConnectionUiState): Notification {
        val (title, body) = uiState.persistentNotificationCopy()

        val openAppIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPendingIntent = PendingIntent.getActivity(
            this,
            FOREGROUND_NOTIFICATION_ID,
            openAppIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val disconnectIntent = Intent(this, PushEventsForegroundService::class.java).apply {
            action = ACTION_DISCONNECT
        }
        val disconnectPendingIntent = PendingIntent.getService(
            this,
            FOREGROUND_NOTIFICATION_ID + 1,
            disconnectIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        return NotificationCompat.Builder(this, NotificationChannelSpec.LIVE_CONNECTION.channelId)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle(title)
            .setContentText(body)
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setContentIntent(openPendingIntent)
            .addAction(
                NotificationCompat.Action.Builder(0, "Disconnect", disconnectPendingIntent)
                    .setShowsUserInterface(false)
                    .build(),
            )
            .build()
    }

    private fun restartSseLoop(serverUrl: String) {
        activeCall?.cancel()
        sseJob?.cancel()
        sseJob = serviceScope.launch {
            runSseLoop(serverUrl)
        }
    }

    private suspend fun runSseLoop(serverUrl: String) {
        val coordinator = effectivePushCoordinator
        val lockManager = effectiveAppLockManager
        val originGuard = OriginGuard.fromUrlString(serverUrl)
        val origin = originGuard?.allowedOrigin
        if (originGuard == null || origin == null) {
            coordinator.updateConnectionStatus(LiveConnectionStatus.OFF)
            stopSelf()
            return
        }

        val initialBackoff = (initialBackoffMsOverride ?: PushSseConnectionPolicy.INITIAL_BACKOFF_MS)
            .coerceAtLeast(100L)
        var backoffMs = initialBackoff
        val sseClient = buildSseClient()
        while (serviceScope.isActive) {
            if (!coordinator.isBackgroundLiveConnectionEnabled) {
                coordinator.updateConnectionStatus(LiveConnectionStatus.OFF)
                stopSelf()
                return
            }
            if (AppLockPolicy.shouldPauseLiveConnection(lockManager.isEnabled, lockManager.isLocked)) {
                coordinator.updateConnectionStatus(LiveConnectionStatus.PAUSED_APP_LOCK)
                stopSelf()
                return
            }

            val cookieHeader = coordinator.sessionCookieHeaderFor(origin)
            if (cookieHeader == null) {
                coordinator.updateConnectionStatus(LiveConnectionStatus.AUTH_REQUIRED)
                stopSelf()
                return
            }

            if (coordinator.serverIdFor(serverUrl) == null) {
                coordinator.fetchAndStoreServerId(serverUrl)
            }

            val base = serverUrl.trimEnd('/')
            var targetUrl = "$base${NativePushRequestBuilder.EVENTS_PATH}"
            coordinator.updateConnectionStatus(
                if (backoffMs == initialBackoff) LiveConnectionStatus.CONNECTING else LiveConnectionStatus.RECONNECTING,
            )

            var shouldStopService = false
            try {
                var redirectCount = 0
                while (serviceScope.isActive) {
                    if (!originGuard.isSameOriginNavigation(targetUrl)) {
                        shouldStopService = true
                        break
                    }
                    val request = Request.Builder()
                        .url(targetUrl)
                        .get()
                        .header("Accept", "text/event-stream")
                        .header("Cache-Control", "no-cache")
                        .header("Cookie", cookieHeader)
                        .build()

                    val call = sseClient.newCall(request)
                    activeCall = call
                    try {
                        call.execute().use { response ->
                            val status = response.code
                            if (SameOriginRedirectPolicy.isRedirectStatus(status)) {
                                if (redirectCount >= MAX_REDIRECTS) {
                                    shouldStopService = true
                                    break
                                }
                                when (val decision = SameOriginRedirectPolicy.evaluateRedirect(targetUrl, response.header("Location"), originGuard)) {
                                    is RedirectDecision.AllowSameOrigin -> {
                                        targetUrl = decision.resolvedUrl
                                        redirectCount += 1
                                        continue
                                    }

                                    is RedirectDecision.RefuseCrossOrigin,
                                    RedirectDecision.InvalidLocation,
                                    -> {
                                        shouldStopService = true
                                        break
                                    }
                                }
                            }

                            if (status == 401 || status == 403) {
                                coordinator.updateConnectionStatus(LiveConnectionStatus.AUTH_REQUIRED)
                                shouldStopService = true
                                break
                            }

                            if (status !in 200..299) {
                                break
                            }

                            backoffMs = initialBackoff
                            coordinator.updateConnectionStatus(LiveConnectionStatus.CONNECTED)

                            val bodyStream = response.body?.byteStream() ?: break
                            val parser = PushEventsSseParser()
                            BufferedReader(InputStreamReader(bodyStream, Charsets.UTF_8)).use { reader ->
                                while (serviceScope.isActive) {
                                    val line = reader.readLine() ?: break
                                    if (AppLockPolicy.shouldPauseLiveConnection(
                                            lockManager.isEnabled,
                                            lockManager.isLocked,
                                        )
                                    ) {
                                        coordinator.updateConnectionStatus(LiveConnectionStatus.PAUSED_APP_LOCK)
                                        shouldStopService = true
                                        break
                                    }
                                    when (val frame = parser.feedLine(line)) {
                                        is PushSseFrame.Ready -> {
                                            frame.serverId?.let { coordinator.recordServerId(it, serverUrl) }
                                        }

                                        is PushSseFrame.Alert -> {
                                            coordinator.handleIncomingSseAlert(
                                                event = frame.event,
                                                serverOrigin = origin,
                                                serverUrl = serverUrl,
                                            )
                                        }

                                        is PushSseFrame.LiveActivity -> {
                                            coordinator.handleIncomingLiveActivity(frame.update)
                                        }

                                        PushSseFrame.Comment, null -> Unit
                                    }
                                }
                            }
                            break
                        }
                    } finally {
                        if (activeCall === call) {
                            activeCall = null
                        }
                    }
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: Exception) {
                // Transient network drop (Wi-Fi <-> Tailscale <-> cellular): retry with backoff.
            }

            if (shouldStopService || !serviceScope.isActive) {
                stopSelf()
                return
            }
            if (!coordinator.isBackgroundLiveConnectionEnabled) {
                coordinator.updateConnectionStatus(LiveConnectionStatus.OFF)
                stopSelf()
                return
            }
            if (AppLockPolicy.shouldPauseLiveConnection(lockManager.isEnabled, lockManager.isLocked)) {
                coordinator.updateConnectionStatus(LiveConnectionStatus.PAUSED_APP_LOCK)
                stopSelf()
                return
            }

            coordinator.updateConnectionStatus(LiveConnectionStatus.RECONNECTING)
            delay(backoffMs)
            backoffMs = if (initialBackoffMsOverride != null) {
                (backoffMs * 2L).coerceAtMost(MAX_BACKOFF_MS)
            } else {
                PushSseConnectionPolicy.nextBackoffMs(backoffMs)
            }
        }
    }

    companion object {
        const val FOREGROUND_NOTIFICATION_ID = 42
        const val ACTION_START_OR_SYNC = "com.shifamily.pocketagent.action.LIVE_CONNECTION_START"
        const val ACTION_DISCONNECT = "com.shifamily.pocketagent.action.LIVE_CONNECTION_DISCONNECT"
        const val EXTRA_SERVER_URL = "com.shifamily.pocketagent.extra.SERVER_URL"

        /** 45 s socket read timeout (3x the 15 s server/Hub `: ping` heartbeat). */
        const val DEFAULT_SSE_READ_TIMEOUT_MS = PushSseConnectionPolicy.DEFAULT_READ_TIMEOUT_MS

        @Volatile
        internal var sseReadTimeoutMsOverride: Long? = null

        @Volatile
        internal var initialBackoffMsOverride: Long? = null

        @Volatile
        internal var appLockManagerOverride: AppLockManager? = null

        @Volatile
        internal var coordinatorOverride: NativePushCoordinator? = null

        internal fun buildSseHttpClient(readTimeoutOverrideMs: Long? = null): OkHttpClient {
            val readTimeoutMs = PushSseConnectionPolicy.effectiveReadTimeoutMs(readTimeoutOverrideMs)
            return MTLSClientRegistry.applyMtls(
                OkHttpClient.Builder()
                    .followRedirects(false)
                    .followSslRedirects(false)
                    .connectTimeout(15, TimeUnit.SECONDS)
                    .readTimeout(readTimeoutMs, TimeUnit.MILLISECONDS)
                    .writeTimeout(15, TimeUnit.SECONDS),
            ).build()
        }

        private const val MAX_BACKOFF_MS = PushSseConnectionPolicy.MAX_BACKOFF_MS
        private const val MAX_REDIRECTS = 5
    }
}
