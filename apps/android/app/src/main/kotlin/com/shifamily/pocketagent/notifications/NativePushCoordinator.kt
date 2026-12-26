package com.shifamily.pocketagent.notifications

import android.content.Context
import android.content.Intent
import android.webkit.CookieManager
import androidx.core.content.ContextCompat
import com.shifamily.pocketagent.BuildConfig
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.ApprovalActionExecutor
import com.shifamily.pocketagent.core.ApprovalActionResult
import com.shifamily.pocketagent.core.DeepLinkAction
import com.shifamily.pocketagent.core.HttpRequest
import com.shifamily.pocketagent.core.HttpResponse
import com.shifamily.pocketagent.core.HttpTransport
import com.shifamily.pocketagent.core.LiveActivityStatusTracker
import com.shifamily.pocketagent.core.LiveActivityStreamEvent
import com.shifamily.pocketagent.core.LiveConnectionStatus
import com.shifamily.pocketagent.core.LiveConnectionUiState
import com.shifamily.pocketagent.core.NativeNotificationKind
import com.shifamily.pocketagent.core.NativePushEnvironment
import com.shifamily.pocketagent.core.NativePushRegistrationState
import com.shifamily.pocketagent.core.NativePushRequestBuilder
import com.shifamily.pocketagent.core.NativePushRoutingPayload
import com.shifamily.pocketagent.core.NativePushSanitizer
import com.shifamily.pocketagent.core.NativePushServerMatcher
import com.shifamily.pocketagent.core.NativePushStatePersistence
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.PendingNativePushUnregister
import com.shifamily.pocketagent.core.PushCookieFilter
import com.shifamily.pocketagent.core.RawPushEvent
import com.shifamily.pocketagent.core.RedirectDecision
import com.shifamily.pocketagent.core.SameOriginRedirectException
import com.shifamily.pocketagent.core.SameOriginRedirectPolicy
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.core.ServerURLNormalizer
import com.shifamily.pocketagent.core.ServerURLValidationError
import com.shifamily.pocketagent.security.AppLockManager
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.util.Collections
import java.util.concurrent.TimeUnit

data class ApprovalResolvedEvent(
    val hashRoute: String?,
    val originSerialized: String?,
    val allow: Boolean,
    val notificationId: Int,
)

/**
 * Process-scoped coordinator for Android native push notifications (PA-371):
 * - Zero-cloud opt-in **Background Live Connection** (`PushEventsForegroundService`) over
 *   `/api/push/events` SSE (pauses/clears on logout, server delete, or App Lock redaction).
 * - Pluggable FCM / UnifiedPush device registration (`POST /api/push/native/{register,unregister}`)
 *   and opaque `serverId` tracking persisted in Tink AEAD-encrypted storage.
 * - Authenticated lock-screen Allow/Deny execution via [ApprovalActionExecutor] with strict
 *   server identity matching, `SameOriginRedirectPolicy`, App Lock enforcement, 404/409 handling,
 *   and zero auto-approval or decision timeouts.
 */
class NativePushCoordinator(
    context: Context,
    private val serverStore: ServerStore,
    private val appLockManager: AppLockManager,
    private val localNotificationManager: LocalNotificationManager,
    private val persistence: NativePushStatePersistence,
) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val stateLock = Any()
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    private val httpClient: OkHttpClient = OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .writeTimeout(15, TimeUnit.SECONDS)
        .build()

    private val transport: HttpTransport = OkHttpSameOriginTransport(httpClient)
    private val approvalExecutor = ApprovalActionExecutor(transport)
    private val liveTracker = LiveActivityStatusTracker()

    private val detachingServerUrls = Collections.synchronizedSet(LinkedHashSet<String>())
    private val deletedServerUrlsPendingPrune = Collections.synchronizedSet(LinkedHashSet<String>())
    private val inFlightUnregisters = Collections.synchronizedSet(LinkedHashSet<String>())

    @Volatile
    private var state: NativePushRegistrationState = loadInitialState()

    @Volatile
    private var isAuthenticated: Boolean = false

    @Volatile
    private var activeProfile: ServerProfile? = serverStore.activeProfile

    private val _liveConnectionState = MutableStateFlow(
        LiveConnectionUiState(
            enabled = state.backgroundLiveConnectionEnabled,
            status = LiveConnectionStatus.OFF,
        ),
    )
    val liveConnectionState: StateFlow<LiveConnectionUiState> = _liveConnectionState.asStateFlow()

    private val _approvalResolvedEvents = MutableSharedFlow<ApprovalResolvedEvent>(extraBufferCapacity = 8)
    val approvalResolvedEvents: SharedFlow<ApprovalResolvedEvent> = _approvalResolvedEvents.asSharedFlow()

    val isBackgroundLiveConnectionEnabled: Boolean
        get() = state.backgroundLiveConnectionEnabled

    fun isLiveConnectedTo(origin: Origin): Boolean =
        _liveConnectionState.value.status == LiveConnectionStatus.CONNECTED &&
            activeProfile?.origin == origin

    fun serverIdFor(serverUrl: String): String? = synchronized(stateLock) {
        state.serverIdFor(serverUrl)
    }

    fun originForServerId(serverId: String?): Origin? {
        val ids = synchronized(stateLock) { state.serverIdsByUrl }
        return NativePushServerMatcher.profileForServerId(
            serverId = serverId,
            profiles = serverStore.profiles,
            activeProfile = activeProfile ?: serverStore.activeProfile,
            serverIdsByUrl = ids,
        )?.origin
    }

    fun sessionCookieHeaderFor(origin: Origin): String? {
        val raw = try {
            CookieManager.getInstance().getCookie(origin.serialized)
        } catch (_: Exception) {
            null
        }
        return PushCookieFilter.extractSessionCookieHeader(raw)
    }

    /** Opt-in toggle for the zero-cloud Background Live Connection (`PushEventsForegroundService`). */
    fun setBackgroundLiveConnectionEnabled(enabled: Boolean) {
        synchronized(stateLock) {
            state = state.withBackgroundLiveConnection(enabled)
            persistStateLocked()
        }
        if (!enabled) {
            stopForegroundServiceAndClear(LiveConnectionStatus.OFF, clearAlerts = false)
        } else {
            reconcileForegroundService()
        }
    }

    /** Updates auth state signaled from `window.__pocketAgentNative.setAuthenticated(...)`. */
    fun setAuthenticated(authenticated: Boolean, profile: ServerProfile?) {
        val target = profile ?: activeProfile ?: serverStore.activeProfile
        val wasAuthenticated = isAuthenticated
        isAuthenticated = authenticated
        if (profile != null) {
            activeProfile = profile
        }

        if (authenticated && target != null) {
            detachingServerUrls.remove(normalizeUrl(target.urlString))
            scope.launch {
                fetchAndStoreServerId(target.urlString)
                syncRegisteredPluggableTokenIfPresent(target)
                flushPendingUnregisters()
            }
            reconcileForegroundService()
        } else if (!authenticated) {
            if (wasAuthenticated && target != null) {
                enqueueUnregisterIfRegistered(target.urlString, pruneServerId = false)
            }
            stopForegroundServiceAndClear(
                status = if (state.backgroundLiveConnectionEnabled) {
                    LiveConnectionStatus.AUTH_REQUIRED
                } else {
                    LiveConnectionStatus.OFF
                },
                clearAlerts = true,
            )
            scope.launch { flushPendingUnregisters() }
        }
    }

    /** Called whenever the active [ServerProfile] changes or finishes loading an authenticated page. */
    fun onActiveProfileChanged(profile: ServerProfile?) {
        val previous = activeProfile
        activeProfile = profile

        if (previous != null && (profile == null || previous.urlString != profile.urlString)) {
            val prevNorm = normalizeUrl(previous.urlString)
            synchronized(stateLock) {
                if (state.registeredServerUrl == prevNorm && state.registeredDeviceToken != null) {
                    state = state.withEnqueuedUnregister(prevNorm, state.registeredDeviceToken!!)
                    persistStateLocked()
                }
            }
            synchronized(liveTracker) { liveTracker.clear() }
            scope.launch { flushPendingUnregisters() }
        }

        if (profile == null) {
            stopForegroundServiceAndClear(LiveConnectionStatus.OFF, clearAlerts = true)
            return
        }

        val origin = profile.origin
        val hasCookie = origin != null && sessionCookieHeaderFor(origin) != null
        if (hasCookie) {
            detachingServerUrls.remove(normalizeUrl(profile.urlString))
            scope.launch {
                fetchAndStoreServerId(profile.urlString)
                syncRegisteredPluggableTokenIfPresent(profile)
            }
        }
        reconcileForegroundService()
    }

    /** Called before or upon deleting a saved server profile or changing its origin. */
    fun onServerDetaching(profile: ServerProfile) {
        val normalized = normalizeUrl(profile.urlString)
        detachingServerUrls.add(normalized)
        deletedServerUrlsPendingPrune.add(normalized)
        enqueueUnregisterIfRegistered(normalized, pruneServerId = true)
        if (activeProfile?.id == profile.id || normalizeUrl(activeProfile?.urlString.orEmpty()) == normalized) {
            stopForegroundServiceAndClear(LiveConnectionStatus.OFF, clearAlerts = true)
        }
        scope.launch { flushPendingUnregisters() }
    }

    /**
     * Pauses and redacts the zero-cloud Background Live Connection whenever App Lock engages,
     * resuming cleanly after unlock if the user opted in and remains authenticated.
     */
    fun onAppLockChanged(isLocked: Boolean) {
        if (AppLockPolicy.shouldPauseLiveConnection(appLockManager.isEnabled, isLocked)) {
            stopForegroundServiceAndClear(
                status = if (state.backgroundLiveConnectionEnabled) {
                    LiveConnectionStatus.PAUSED_APP_LOCK
                } else {
                    LiveConnectionStatus.OFF
                },
                clearAlerts = true,
            )
        } else {
            reconcileForegroundService()
        }
    }

    /**
     * Optional pluggable FCM / UnifiedPush token registration hook (never requires Firebase
     * when using zero-cloud Foreground SSE).
     */
    fun syncPluggablePushToken(deviceToken: String, relayUrl: String? = null) {
        if (!NativePushRegistrationState.isValidAndroidDeviceToken(deviceToken)) return
        val profile = activeProfile ?: serverStore.activeProfile ?: return
        val normalized = normalizeUrl(profile.urlString)
        synchronized(stateLock) {
            val prevUrl = state.registeredServerUrl
            val prevToken = state.registeredDeviceToken
            if (prevUrl != null && prevToken != null && (prevUrl != normalized || prevToken != deviceToken.trim())) {
                state = state.withEnqueuedUnregister(prevUrl, prevToken)
            }
            state = state.withRegistration(
                serverUrl = normalized,
                deviceToken = deviceToken,
                relayUrl = relayUrl,
            )
            persistStateLocked()
        }
        scope.launch {
            performRegister(profile.urlString, deviceToken, relayUrl)
            flushPendingUnregisters()
        }
    }

    fun recordServerId(serverId: String, serverUrl: String) {
        synchronized(stateLock) {
            val next = state.withServerId(serverId, serverUrl)
            if (next != state) {
                state = next
                persistStateLocked()
            }
        }
    }

    internal fun updateConnectionStatus(status: LiveConnectionStatus) {
        val (pending, running) = synchronized(liveTracker) {
            liveTracker.pendingApprovalCount to liveTracker.runningTargetCount
        }
        _liveConnectionState.value = LiveConnectionUiState(
            enabled = state.backgroundLiveConnectionEnabled,
            status = status,
            pendingApprovalCount = pending,
            runningTargetCount = running,
        )
    }

    internal fun handleIncomingSseAlert(
        event: RawPushEvent,
        serverOrigin: Origin,
        serverUrl: String,
    ) {
        if (AppLockPolicy.shouldPauseLiveConnection(appLockManager.isEnabled, appLockManager.isLocked)) {
            return
        }
        val effectiveServerId = event.serverId ?: serverIdFor(serverUrl)
        val sanitized = NativePushSanitizer.buildNotification(
            event = event,
            serverOrigin = serverOrigin,
            serverId = effectiveServerId,
        )
        if (sanitized.routing.kind == com.shifamily.pocketagent.core.NativePushKind.APPROVAL) {
            synchronized(liveTracker) {
                liveTracker.recordApprovalNotification(
                    hostId = sanitized.routing.hostId,
                    sessionId = sanitized.routing.sessionId,
                    notificationId = sanitized.notificationId,
                )
            }
            refreshLiveCounts()
        }
        localNotificationManager.postPushNotification(sanitized)
    }

    internal fun handleIncomingLiveActivity(update: LiveActivityStreamEvent) {
        if (AppLockPolicy.shouldPauseLiveConnection(appLockManager.isEnabled, appLockManager.isLocked)) {
            return
        }
        val dismissedIds = synchronized(liveTracker) {
            liveTracker.applyLiveActivity(update)
        }
        for (id in dismissedIds) {
            localNotificationManager.cancel(id)
        }
        refreshLiveCounts()
    }

    /**
     * Executes an authenticated lock-screen / notification shade Allow or Deny broadcast.
     *
     * Strictly verifies App Lock policy, opaque `serverId` / origin match against saved
     * non-detaching servers, session cookies, and `SameOriginRedirectPolicy`.
     */
    suspend fun handleApprovalBroadcast(
        allow: Boolean,
        payload: NativePushRoutingPayload,
        notificationId: Int,
    ): ApprovalActionResult {
        val currentState = synchronized(stateLock) { state }
        val allDetaching = LinkedHashSet<String>().apply {
            addAll(currentState.pendingUnregisterUrls())
            synchronized(detachingServerUrls) { addAll(detachingServerUrls) }
        }
        val profiles = serverStore.profiles
        val active = activeProfile ?: serverStore.activeProfile

        val result = approvalExecutor.execute(
            allow = allow,
            payload = payload,
            profiles = profiles,
            activeProfile = active,
            serverIdsByUrl = currentState.serverIdsByUrl,
            detachingServerUrls = allDetaching,
            isAppLockEnabled = appLockManager.isEnabled,
            isAppLocked = appLockManager.isLocked,
            cookieHeaderProvider = { origin -> sessionCookieHeaderFor(origin) },
        )

        if (result.outcome.shouldDismissDeliveredNotification) {
            val extraDismissIds = synchronized(liveTracker) {
                if (notificationId >= 0) {
                    liveTracker.markNotificationDismissed(notificationId)
                }
                liveTracker.dismissForTarget(payload.hostId, payload.sessionId)
            }
            if (notificationId >= 0) {
                localNotificationManager.cancel(notificationId)
            }
            for (extraId in extraDismissIds) {
                if (extraId != notificationId) {
                    localNotificationManager.cancel(extraId)
                }
            }
            refreshLiveCounts()
            _approvalResolvedEvents.tryEmit(
                ApprovalResolvedEvent(
                    hashRoute = result.resolvedHashRoute,
                    originSerialized = result.targetOrigin?.serialized ?: payload.origin?.serialized,
                    allow = allow,
                    notificationId = notificationId,
                ),
            )
            return result
        }

        // Fallback on 409 (question_requires_in_app_answer), 401/403, App Lock, mismatch, or error:
        // NEVER auto-approve and NEVER silently dismiss as resolved.
        val fallbackHash = result.resolvedHashRoute ?: payload.resolveHashRoute() ?: "#/"
        val fallbackOrigin = result.targetOrigin?.serialized ?: payload.origin?.serialized
        val actionOverride = if (allow) {
            DeepLinkAction.APPROVAL_REVIEW_ALLOW
        } else {
            DeepLinkAction.APPROVAL_REVIEW_DENY
        }
        val (title, body) = result.outcome.fallbackNoticeCopy()
        val fallbackId = if (notificationId >= 0) notificationId else NativePushSanitizer.stableNotificationId("fallback:$fallbackHash")

        localNotificationManager.postApprovalFallbackNotice(
            title = title,
            body = body,
            hashRoute = fallbackHash,
            originSerialized = fallbackOrigin,
            serverId = payload.serverId,
            tag = payload.tag,
            actionOverride = actionOverride,
            notificationId = fallbackId,
        )

        // Attempt to bring MainActivity forward to the approval route (safe no-op if OS blocks BAL).
        try {
            val openIntent = localNotificationManager.buildOpenActivityIntent(
                hashRoute = fallbackHash,
                originSerialized = fallbackOrigin,
                serverId = payload.serverId,
                tag = payload.tag,
                kind = NativeNotificationKind.APPROVAL,
                actionOverride = actionOverride.wireName,
            )
            appContext.startActivity(openIntent)
        } catch (_: Exception) {
            // Android 12+ may restrict background activity launches; fallback notice above remains actionable.
        }

        return result
    }

    fun reconcileForegroundService() {
        val enabled = state.backgroundLiveConnectionEnabled
        if (!enabled) {
            stopForegroundServiceAndClear(LiveConnectionStatus.OFF, clearAlerts = false)
            return
        }
        if (AppLockPolicy.shouldPauseLiveConnection(appLockManager.isEnabled, appLockManager.isLocked)) {
            stopForegroundServiceAndClear(LiveConnectionStatus.PAUSED_APP_LOCK, clearAlerts = true)
            return
        }
        val profile = activeProfile ?: serverStore.activeProfile
        val origin = profile?.origin
        if (profile == null || origin == null) {
            stopForegroundServiceAndClear(LiveConnectionStatus.OFF, clearAlerts = false)
            return
        }
        val hasCookie = isAuthenticated || sessionCookieHeaderFor(origin) != null
        if (!hasCookie) {
            stopForegroundServiceAndClear(LiveConnectionStatus.AUTH_REQUIRED, clearAlerts = false)
            return
        }
        if (!localNotificationManager.hasNotificationPermission()) {
            updateConnectionStatus(LiveConnectionStatus.OFF)
            return
        }

        updateConnectionStatus(LiveConnectionStatus.CONNECTING)
        try {
            val intent = Intent(appContext, PushEventsForegroundService::class.java).apply {
                action = PushEventsForegroundService.ACTION_START_OR_SYNC
                putExtra(PushEventsForegroundService.EXTRA_SERVER_URL, profile.urlString)
            }
            ContextCompat.startForegroundService(appContext, intent)
        } catch (_: Exception) {
            // Android 12+ background foreground-service launch restriction; will start on next foreground.
            updateConnectionStatus(LiveConnectionStatus.OFF)
        }
    }

    internal suspend fun fetchAndStoreServerId(serverUrlString: String): String? {
        val origin = Origin.fromUrlString(serverUrlString) ?: return null
        val cookieHeader = sessionCookieHeaderFor(origin) ?: return null
        val req = NativePushRequestBuilder.statusRequest(serverUrlString, cookieHeader) ?: return null
        return try {
            val res = transport.execute(req)
            if (res.statusCode in 200..299) {
                val sid = NativePushRequestBuilder.parseServerIdFromStatusJson(
                    res.body.toString(Charsets.UTF_8),
                )
                if (sid != null) {
                    recordServerId(sid, serverUrlString)
                }
                sid
            } else {
                null
            }
        } catch (_: Exception) {
            null
        }
    }

    private fun stopForegroundServiceAndClear(status: LiveConnectionStatus, clearAlerts: Boolean) {
        try {
            appContext.stopService(Intent(appContext, PushEventsForegroundService::class.java))
        } catch (_: Exception) {
        }
        synchronized(liveTracker) { liveTracker.clear() }
        if (clearAlerts) {
            localNotificationManager.cancelAlertNotifications()
        }
        _liveConnectionState.value = LiveConnectionUiState(
            enabled = state.backgroundLiveConnectionEnabled,
            status = status,
            pendingApprovalCount = 0,
            runningTargetCount = 0,
        )
    }

    private fun refreshLiveCounts() {
        val (pending, running) = synchronized(liveTracker) {
            liveTracker.pendingApprovalCount to liveTracker.runningTargetCount
        }
        _liveConnectionState.update { current ->
            current.copy(
                enabled = state.backgroundLiveConnectionEnabled,
                pendingApprovalCount = pending,
                runningTargetCount = running,
            )
        }
    }

    private fun enqueueUnregisterIfRegistered(serverUrlString: String, pruneServerId: Boolean) {
        val normalized = normalizeUrl(serverUrlString)
        synchronized(stateLock) {
            val token = if (state.registeredServerUrl == normalized) state.registeredDeviceToken else null
            if (token != null) {
                state = state.withEnqueuedUnregister(normalized, token)
            } else if (pruneServerId) {
                state = state.withoutServerId(normalized)
            }
            persistStateLocked()
        }
    }

    private suspend fun syncRegisteredPluggableTokenIfPresent(profile: ServerProfile) {
        val (token, relay) = synchronized(stateLock) {
            val norm = normalizeUrl(profile.urlString)
            if (state.registeredServerUrl == norm && state.registeredDeviceToken != null) {
                state.registeredDeviceToken to state.registeredRelayUrl
            } else {
                null to null
            }
        }
        if (token != null) {
            performRegister(profile.urlString, token, relay)
        }
    }

    private suspend fun performRegister(serverUrlString: String, deviceToken: String, relayUrl: String?) {
        val origin = Origin.fromUrlString(serverUrlString) ?: return
        val cookieHeader = sessionCookieHeaderFor(origin) ?: return
        val env = if (BuildConfig.DEBUG) NativePushEnvironment.SANDBOX else NativePushEnvironment.PRODUCTION
        val req = NativePushRequestBuilder.registerRequest(
            baseUrlString = serverUrlString,
            deviceToken = deviceToken,
            environment = env,
            bundleId = appContext.packageName,
            relayUrl = relayUrl,
            cookieHeader = cookieHeader,
        ) ?: return
        try {
            val res = transport.execute(req)
            if (res.statusCode in 200..299) {
                val norm = normalizeUrl(serverUrlString)
                deletedServerUrlsPendingPrune.remove(norm)
                detachingServerUrls.remove(norm)
                val sid = fetchAndStoreServerId(serverUrlString)
                synchronized(stateLock) {
                    state = state.withRegistration(
                        serverUrl = norm,
                        deviceToken = deviceToken,
                        relayUrl = relayUrl,
                        serverId = sid,
                    )
                    persistStateLocked()
                }
            }
        } catch (_: Exception) {
        }
    }

    private suspend fun flushPendingUnregisters() {
        val pending: List<PendingNativePushUnregister> = synchronized(stateLock) {
            val pruned = state.prunedExpiredUnregisters()
            if (pruned != state) {
                state = pruned
                persistStateLocked()
            }
            state.pendingUnregisters
        }
        for (entry in pending) {
            if (!inFlightUnregisters.add(entry.dedupeKey)) continue
            try {
                attemptUnregister(entry)
            } finally {
                inFlightUnregisters.remove(entry.dedupeKey)
            }
        }
    }

    private suspend fun attemptUnregister(entry: PendingNativePushUnregister) {
        val origin = Origin.fromUrlString(entry.serverUrlString) ?: return
        val cookieHeader = sessionCookieHeaderFor(origin) ?: return
        val req = NativePushRequestBuilder.unregisterRequest(
            baseUrlString = entry.serverUrlString,
            deviceToken = entry.deviceToken,
            cookieHeader = cookieHeader,
        ) ?: return
        try {
            val res = transport.execute(req)
            if (NativePushRegistrationState.shouldDropPendingUnregister(res.statusCode)) {
                val pruneId = deletedServerUrlsPendingPrune.remove(entry.serverUrlString)
                synchronized(stateLock) {
                    state = state.withUnregisterCompleted(
                        serverUrl = entry.serverUrlString,
                        deviceToken = entry.deviceToken,
                        pruneServerIdIfUnused = pruneId,
                    )
                    persistStateLocked()
                }
            }
        } catch (_: Exception) {
        }
    }

    private fun loadInitialState(): NativePushRegistrationState {
        val raw = persistence.load() ?: return NativePushRegistrationState()
        return try {
            json.decodeFromString<NativePushRegistrationState>(raw.toString(Charsets.UTF_8))
                .prunedExpiredUnregisters()
        } catch (_: Exception) {
            NativePushRegistrationState()
        }
    }

    private fun persistStateLocked() {
        try {
            persistence.save(json.encodeToString(state).toByteArray(Charsets.UTF_8))
        } catch (_: Exception) {
        }
    }

    private fun normalizeUrl(raw: String): String = try {
        ServerURLNormalizer.normalize(raw)
    } catch (_: ServerURLValidationError) {
        raw
    }
}

/**
 * `OkHttpClient`-backed [HttpTransport] enforcing [SameOriginRedirectPolicy] and returning
 * immediately on 2xx streaming SSE endpoints (e.g. planner approval resume) without hanging.
 */
private class OkHttpSameOriginTransport(
    private val client: OkHttpClient,
    private val maxRedirects: Int = 5,
) : HttpTransport {

    override suspend fun execute(request: HttpRequest): HttpResponse = withContext(Dispatchers.IO) {
        val originGuard = OriginGuard.fromUrlString(request.url)
            ?: throw IOException("Invalid request URL origin")
        val expectsStream = request.headers["Accept"]?.contains("text/event-stream") == true
        var currentUrl = request.url
        var currentMethod = request.method
        var currentBody = request.body
        var redirects = 0

        while (true) {
            if (!originGuard.isSameOriginNavigation(currentUrl)) {
                throw SameOriginRedirectException(currentUrl)
            }
            val builder = Request.Builder().url(currentUrl)
            for ((k, v) in request.headers) {
                builder.header(k, v)
            }
            val contentType = request.headers["Content-Type"]?.toMediaType()
                ?: "application/json; charset=utf-8".toMediaType()
            val reqBody = if (currentBody != null && currentMethod != "GET" && currentMethod != "HEAD") {
                currentBody.toRequestBody(contentType)
            } else if (currentMethod == "POST" || currentMethod == "PUT" || currentMethod == "PATCH") {
                ByteArray(0).toRequestBody(contentType)
            } else {
                null
            }
            builder.method(currentMethod, reqBody)

            client.newCall(builder.build()).execute().use { response ->
                val status = response.code
                val responseHeaders = buildMap {
                    for (name in response.headers.names()) {
                        response.header(name)?.let { put(name, it) }
                    }
                }
                if (SameOriginRedirectPolicy.isRedirectStatus(status)) {
                    if (redirects >= maxRedirects) {
                        throw IOException("Too many redirects")
                    }
                    when (val decision = SameOriginRedirectPolicy.evaluateRedirect(currentUrl, response.header("Location"), originGuard)) {
                        is RedirectDecision.AllowSameOrigin -> {
                            currentUrl = decision.resolvedUrl
                            if (status == 303) {
                                currentMethod = "GET"
                                currentBody = null
                            }
                            redirects += 1
                            continue
                        }

                        is RedirectDecision.RefuseCrossOrigin -> throw SameOriginRedirectException(decision.resolvedUrl)
                        RedirectDecision.InvalidLocation -> throw IOException("Invalid redirect Location")
                    }
                }

                // Planner approval endpoints stream SSE events as the turn resumes; once HTTP 2xx
                // headers arrive, the approval is accepted and we must NOT wait for the full turn.
                val respContentType = response.header("Content-Type").orEmpty()
                val bodyBytes = if (status in 200..299 && (expectsStream || respContentType.contains("text/event-stream"))) {
                    ByteArray(0)
                } else {
                    val stream = response.body?.byteStream()
                    if (stream != null) readBoundedBytes(stream, MAX_RESPONSE_BYTES) else ByteArray(0)
                }
                return@withContext HttpResponse(
                    statusCode = status,
                    body = bodyBytes,
                    headers = responseHeaders,
                )
            }
        }
        @Suppress("UNREACHABLE_CODE")
        error("Unreachable")
    }

    private fun readBoundedBytes(stream: java.io.InputStream, maxBytes: Int): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        val buf = ByteArray(4096)
        var total = 0
        while (total < maxBytes) {
            val read = stream.read(buf, 0, minOf(buf.size, maxBytes - total))
            if (read <= 0) break
            out.write(buf, 0, read)
            total += read
        }
        return out.toByteArray()
    }

    companion object {
        private const val MAX_RESPONSE_BYTES = 64 * 1024
    }
}
