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
import com.shifamily.pocketagent.core.DiagnosticsPluggablePushState
import com.shifamily.pocketagent.core.DiagnosticsSanitizer
import com.shifamily.pocketagent.core.HttpRequest
import com.shifamily.pocketagent.core.HttpResponse
import com.shifamily.pocketagent.core.HttpTransport
import com.shifamily.pocketagent.core.LiveActivityStatusTracker
import com.shifamily.pocketagent.core.LiveActivityStreamEvent
import com.shifamily.pocketagent.core.LiveConnectionStatus
import com.shifamily.pocketagent.core.LiveConnectionUiState
import com.shifamily.pocketagent.core.NativeNotificationKind
import com.shifamily.pocketagent.core.NativePushEnvironment
import com.shifamily.pocketagent.core.NativePushPayloadDecoder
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
import com.shifamily.pocketagent.core.RemotePushProvider
import com.shifamily.pocketagent.core.RemotePushReceiverPolicy
import com.shifamily.pocketagent.core.RemotePushUiState
import com.shifamily.pocketagent.core.SameOriginRedirectException
import com.shifamily.pocketagent.core.SameOriginRedirectPolicy
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.core.ServerURLNormalizer
import com.shifamily.pocketagent.core.ServerURLValidationError
import com.shifamily.pocketagent.core.SpokenCuePolicy
import com.shifamily.pocketagent.core.SpokenCueRequest
import com.shifamily.pocketagent.core.UnifiedPushTokenFactory
import com.shifamily.pocketagent.network.MTLSClientRegistry
import com.shifamily.pocketagent.network.OkHttpSameOriginTransport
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
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient
import java.util.Collections
import java.util.concurrent.TimeUnit

data class ApprovalResolvedEvent(
    val hashRoute: String?,
    val originSerialized: String?,
    val allow: Boolean,
    val notificationId: Int,
    val approvalId: String? = null,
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
    private val liveUpdateNotificationManager: LiveUpdateNotificationManager? = null,
    private val persistence: NativePushStatePersistence,
    private val onLiveActivitySignal: () -> Unit = {},
    private val onSpokenCue: (SpokenCueRequest) -> Unit = {},
    private val onUrgentApprovalBubble: (com.shifamily.pocketagent.core.SanitizedPushNotification, ServerProfile?) -> Unit = { _, _ -> },
    private val unifiedPushManager: UnifiedPushManager = UnifiedPushManager(context.applicationContext),
    private val fcmPushBridge: FcmPushBridge = FcmPushManager,
    customTransport: HttpTransport? = null,
    private val cookieHeaderOverride: ((Origin) -> String?)? = null,
) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val stateLock = Any()
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    private val httpClient: OkHttpClient = MTLSClientRegistry.applyMtls(
        OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS),
    ).build()

    private val transport: HttpTransport = customTransport ?: OkHttpSameOriginTransport(httpClient)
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

    @Volatile
    private var lastRemotePushError: String? = null

    private val _remotePushState = MutableStateFlow(buildRemotePushUiState())
    val remotePushState: StateFlow<RemotePushUiState> = _remotePushState.asStateFlow()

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

    /**
     * Strictly scrubbed 8-hex push token prefix (`a1b2c3d4…`) for on-device Diagnostics (PA-386).
     * Never returns a raw device token or credential.
     */
    fun redactedTokenPrefixForDiagnostics(): String? = synchronized(stateLock) {
        val raw = state.registeredDeviceToken ?: return@synchronized null
        DiagnosticsSanitizer.sha256PrefixHex(raw)
    }

    /** Sanitized pluggable FCM/UnifiedPush registration state for the active server (PA-386). */
    fun pluggablePushStateFor(profile: ServerProfile?): DiagnosticsPluggablePushState = synchronized(stateLock) {
        val token = state.registeredDeviceToken
        val regUrl = state.registeredServerUrl
        if (token.isNullOrBlank()) {
            return@synchronized DiagnosticsPluggablePushState.NotRegistered
        }
        val activeNorm = profile?.urlString?.let(::normalizeUrl)
        if (activeNorm != null && regUrl == activeNorm && state.registrationConfirmed) {
            DiagnosticsPluggablePushState.Registered
        } else {
            DiagnosticsPluggablePushState.TokenPendingSync
        }
    }

    /** Last confirmed push registration timestamp for [profile] (never leaks across servers). */
    fun lastRegisteredAtEpochMsFor(profile: ServerProfile?): Long? = synchronized(stateLock) {
        val activeNorm = profile?.urlString?.let(::normalizeUrl) ?: return@synchronized null
        if (state.registeredServerUrl == activeNorm && state.registrationConfirmed) {
            state.lastRegisteredAtEpochMs
        } else {
            null
        }
    }

    /** Returns a point-in-time snapshot of known opaque server IDs keyed by normalized server URL. */
    fun snapshotServerIdsByUrl(): Map<String, String> = synchronized(stateLock) {
        state.serverIdsByUrl.toMap()
    }

    /** Returns a point-in-time snapshot of server URLs currently detaching or pending push unregister. */
    fun snapshotDetachingServerUrls(): Set<String> {
        val pending = synchronized(stateLock) { state.pendingUnregisterUrls() }
        return LinkedHashSet<String>().apply {
            addAll(pending)
            synchronized(detachingServerUrls) { addAll(detachingServerUrls) }
        }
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
        cookieHeaderOverride?.let { return PushCookieFilter.extractSessionCookieHeader(it(origin)) }
        val raw = try {
            CookieManager.getInstance().getCookie(origin.serialized)
        } catch (_: Exception) {
            null
        }
        return PushCookieFilter.extractSessionCookieHeader(raw)
    }

    /** Refreshes the list of installed UnifiedPush distributors and remote push status for UI. */
    fun refreshRemotePushStatus() {
        _remotePushState.value = buildRemotePushUiState()
    }

    /**
     * Opt-in toggle for UnifiedPush (PA-371).
     *
     * Registers with an installed UnifiedPush distributor (e.g. `ntfy`, `NextPush`, `Sunup`)
     * without requiring Firebase or Google Play Services, or unregisters cleanly when turned off.
     */
    fun setUnifiedPushEnabled(enabled: Boolean, preferredDistributor: String? = null) {
        if (!enabled) {
            val activeUrl = (activeProfile ?: serverStore.activeProfile)?.urlString
            synchronized(stateLock) {
                if (state.registeredServerUrl != null &&
                    state.registeredDeviceToken != null &&
                    state.activeRemoteProvider == RemotePushProvider.UNIFIED_PUSH
                ) {
                    state = state.withEnqueuedUnregister(
                        state.registeredServerUrl!!,
                        state.registeredDeviceToken!!,
                    )
                } else if (activeUrl != null && state.registeredDeviceToken != null && state.registeredRelayUrl != null) {
                    state = state.withEnqueuedUnregister(normalizeUrl(activeUrl), state.registeredDeviceToken!!)
                }
                state = state.withUnifiedPushPreference(enabled = false, distributor = null)
                persistStateLocked()
            }
            lastRemotePushError = null
            unifiedPushManager.unregister()
            refreshRemotePushStatus()
            scope.launch { flushPendingUnregisters() }
            return
        }

        // Turning on UnifiedPush disables FCM if it was active so both don't collide.
        val prevWasFcm = synchronized(stateLock) { state.fcmEnabled }
        if (prevWasFcm) {
            disableFcmInternal(enqueueUnregister = true)
        }

        val chosen = unifiedPushManager.register(preferredDistributor)
        if (chosen == null) {
            lastRemotePushError = "No distributor installed"
            synchronized(stateLock) {
                state = state.withUnifiedPushPreference(enabled = false, distributor = null)
                persistStateLocked()
            }
            refreshRemotePushStatus()
            return
        }

        lastRemotePushError = null
        synchronized(stateLock) {
            state = state.withUnifiedPushPreference(enabled = true, distributor = chosen)
            persistStateLocked()
        }
        refreshRemotePushStatus()
    }

    /**
     * Opt-in toggle for optional Firebase Cloud Messaging (PA-371).
     *
     * Only active in builds supplied with build-time Firebase project parameters; credential-free
     * debug/FOSS builds stay strictly dormant with zero Google credentials or network calls.
     */
    fun setFcmEnabled(enabled: Boolean) {
        if (!enabled) {
            disableFcmInternal(enqueueUnregister = true)
            refreshRemotePushStatus()
            scope.launch { flushPendingUnregisters() }
            return
        }

        if (!fcmPushBridge.isConfigured) {
            lastRemotePushError = "Unavailable in credential-free build"
            refreshRemotePushStatus()
            return
        }

        val prevWasUp = synchronized(stateLock) { state.unifiedPushEnabled }
        if (prevWasUp) {
            setUnifiedPushEnabled(false)
        }

        lastRemotePushError = null
        synchronized(stateLock) {
            state = state.withFcmPreference(enabled = true)
            persistStateLocked()
        }
        refreshRemotePushStatus()

        fcmPushBridge.fetchToken(
            context = appContext,
            onToken = { token -> onFcmTokenReceived(token) },
            onFailure = { reason ->
                lastRemotePushError = reason
                refreshRemotePushStatus()
            },
        )
    }

    /** Called by [PocketAgentUnifiedPushService.onNewEndpoint] when the distributor assigns an endpoint. */
    fun onUnifiedPushEndpointReceived(endpointUrl: String) {
        val validUrl = UnifiedPushTokenFactory.validateEndpointUrl(endpointUrl)
        val deviceToken = UnifiedPushTokenFactory.deriveDeviceToken(endpointUrl)
        if (validUrl == null || deviceToken == null) {
            lastRemotePushError = "Invalid distributor endpoint"
            refreshRemotePushStatus()
            return
        }
        val shouldAccept = synchronized(stateLock) { state.unifiedPushEnabled }
        if (!shouldAccept) return
        lastRemotePushError = null
        syncPluggablePushToken(
            deviceToken = deviceToken,
            relayUrl = validUrl,
            provider = RemotePushProvider.UNIFIED_PUSH,
        )
    }

    fun onUnifiedPushRegistrationFailed(reason: String) {
        lastRemotePushError = reason.lowercase().replace('_', ' ')
        refreshRemotePushStatus()
    }

    fun onUnifiedPushUnregistered() {
        synchronized(stateLock) {
            if (state.registeredServerUrl != null &&
                state.registeredDeviceToken != null &&
                (state.activeRemoteProvider == RemotePushProvider.UNIFIED_PUSH || state.registeredRelayUrl != null)
            ) {
                state = state.withEnqueuedUnregister(
                    state.registeredServerUrl!!,
                    state.registeredDeviceToken!!,
                )
            }
            state = state.withUnifiedPushPreference(enabled = false, distributor = null)
            persistStateLocked()
        }
        refreshRemotePushStatus()
        scope.launch { flushPendingUnregisters() }
    }

    /** Called by [PocketAgentFirebaseMessagingService.onNewToken] or [FcmPushBridge.fetchToken]. */
    fun onFcmTokenReceived(token: String) {
        if (!fcmPushBridge.isConfigured) return
        val shouldAccept = synchronized(stateLock) { state.fcmEnabled }
        if (!shouldAccept) return
        if (!NativePushRegistrationState.isValidAndroidDeviceToken(token)) return
        lastRemotePushError = null
        syncPluggablePushToken(
            deviceToken = token,
            relayUrl = null,
            provider = RemotePushProvider.FCM,
        )
    }

    /**
     * Handles an incoming UnifiedPush distributor payload byte array (PA-371).
     * Routes strictly through [NativePushPayloadDecoder] + [handleIncomingRemotePush].
     */
    fun handleIncomingUnifiedPushBytes(rawBytes: ByteArray): Boolean {
        val event = NativePushPayloadDecoder.decodeUnifiedPushMessage(rawBytes) ?: return false
        return handleIncomingRemotePush(event, provider = RemotePushProvider.UNIFIED_PUSH)
    }

    /**
     * Handles an incoming FCM HTTP v1 `data`-only message map (PA-371).
     * Routes strictly through [NativePushPayloadDecoder] + [handleIncomingRemotePush].
     */
    fun handleIncomingFcmData(data: Map<String, String>): Boolean {
        val event = NativePushPayloadDecoder.decodeFcmDataMap(data) ?: return false
        return handleIncomingRemotePush(event, provider = RemotePushProvider.FCM)
    }

    /**
     * Common generic-only receiver path for BOTH UnifiedPush and FCM remote pushes.
     *
     * Verifies originating server identity against saved non-detaching servers, enforces
     * strictly generic copy via [NativePushSanitizer], preserves `setAuthenticationRequired(true)`
     * on Allow/Deny actions, and NEVER auto-approves anything.
     */
    internal fun handleIncomingRemotePush(
        event: RawPushEvent,
        provider: RemotePushProvider,
    ): Boolean {
        val snapshot = synchronized(stateLock) { state }
        val detaching = snapshotDetachingServerUrls()
        val matchedProfile = RemotePushReceiverPolicy.resolveServer(
            event = event,
            profiles = serverStore.profiles,
            activeProfile = activeProfile ?: serverStore.activeProfile,
            registeredServerUrl = snapshot.registeredServerUrl,
            serverIdsByUrl = snapshot.serverIdsByUrl,
            detachingServerUrls = detaching,
        ) ?: return false

        val origin = matchedProfile.origin ?: return false
        val effectiveServerId = event.serverId ?: serverIdFor(matchedProfile.urlString)
        val sanitized = NativePushSanitizer.buildNotification(
            event = event,
            serverOrigin = origin,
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
        if (sanitized.routing.kind == com.shifamily.pocketagent.core.NativePushKind.APPROVAL) {
            onUrgentApprovalBubble(sanitized, matchedProfile)
        }
        SpokenCuePolicy.cueRequestForPushAlert(
            kind = sanitized.routing.kind,
            hostLabel = matchedProfile.name,
        )?.let { cueRequest ->
            onSpokenCue(cueRequest)
        }
        return true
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
                reconcileRemotePushProvidersForActiveServer()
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
            refreshRemotePushStatus()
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
                reconcileRemotePushProvidersForActiveServer()
            }
        }
        refreshRemotePushStatus()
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
     * Registers a UnifiedPush or FCM device token with the active server/Hub
     * (`POST /api/push/native/register`) and persists state in Tink AEAD-encrypted storage.
     */
    fun syncPluggablePushToken(
        deviceToken: String,
        relayUrl: String? = null,
        provider: RemotePushProvider = if (!relayUrl.isNullOrBlank()) RemotePushProvider.UNIFIED_PUSH else RemotePushProvider.FCM,
    ) {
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
                provider = provider,
                confirmed = false,
            )
            persistStateLocked()
        }
        lastRemotePushError = null
        refreshRemotePushStatus()
        scope.launch {
            performRegister(profile.urlString, deviceToken, relayUrl, provider)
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
        if (sanitized.routing.kind == com.shifamily.pocketagent.core.NativePushKind.APPROVAL) {
            onUrgentApprovalBubble(sanitized, activeProfile ?: serverStore.activeProfile)
        }
        SpokenCuePolicy.cueRequestForPushAlert(
            kind = sanitized.routing.kind,
            hostLabel = (activeProfile ?: serverStore.activeProfile)?.name,
        )?.let { cueRequest ->
            onSpokenCue(cueRequest)
        }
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
        liveUpdateNotificationManager?.onSseLiveActivity(
            event = update,
            serverOrigin = (activeProfile ?: serverStore.activeProfile)?.origin,
        )
        SpokenCuePolicy.cueRequestForLiveActivity(update)?.let { cueRequest ->
            onSpokenCue(cueRequest)
        }
        refreshLiveCounts()
        onLiveActivitySignal()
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
                    approvalId = payload.approvalId,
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
            liveUpdateNotificationManager?.clearAll()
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
        val (token, relay, provider) = synchronized(stateLock) {
            val norm = normalizeUrl(profile.urlString)
            if (state.registeredServerUrl == norm && state.registeredDeviceToken != null) {
                Triple(state.registeredDeviceToken, state.registeredRelayUrl, state.activeRemoteProvider)
            } else {
                Triple(null, null, RemotePushProvider.NONE)
            }
        }
        if (token != null) {
            performRegister(profile.urlString, token, relay, provider)
        }
    }

    private fun reconcileRemotePushProvidersForActiveServer() {
        val snapshot = synchronized(stateLock) { state }
        val activeUrl = (activeProfile ?: serverStore.activeProfile)?.urlString?.let(::normalizeUrl) ?: return
        val alreadyRegisteredHere = snapshot.registeredServerUrl == activeUrl &&
            !snapshot.registeredDeviceToken.isNullOrBlank() &&
            snapshot.registrationConfirmed
        if (alreadyRegisteredHere) return

        if (snapshot.unifiedPushEnabled) {
            unifiedPushManager.register(snapshot.unifiedPushDistributor)
        } else if (snapshot.fcmEnabled && fcmPushBridge.isConfigured) {
            fcmPushBridge.fetchToken(
                context = appContext,
                onToken = { token -> onFcmTokenReceived(token) },
                onFailure = { reason ->
                    lastRemotePushError = reason
                    refreshRemotePushStatus()
                },
            )
        }
    }

    private fun disableFcmInternal(enqueueUnregister: Boolean) {
        synchronized(stateLock) {
            if (enqueueUnregister &&
                state.registeredServerUrl != null &&
                state.registeredDeviceToken != null &&
                state.activeRemoteProvider == RemotePushProvider.FCM
            ) {
                state = state.withEnqueuedUnregister(
                    state.registeredServerUrl!!,
                    state.registeredDeviceToken!!,
                )
            }
            state = state.withFcmPreference(enabled = false)
            persistStateLocked()
        }
        lastRemotePushError = null
        fcmPushBridge.disableAndDeleteToken(appContext)
    }

    private fun buildRemotePushUiState(): RemotePushUiState {
        val snapshot = synchronized(stateLock) { state }
        val activeNorm = (activeProfile ?: serverStore.activeProfile)?.urlString?.let(::normalizeUrl)
        val registeredHere = activeNorm != null &&
            snapshot.registeredServerUrl == activeNorm &&
            !snapshot.registeredDeviceToken.isNullOrBlank() &&
            snapshot.registrationConfirmed
        return RemotePushUiState(
            unifiedPushEnabled = snapshot.unifiedPushEnabled,
            unifiedPushDistributorPackage = snapshot.unifiedPushDistributor ?: unifiedPushManager.savedDistributor(),
            availableDistributors = unifiedPushManager.availableDistributors(),
            fcmBuildConfigured = fcmPushBridge.isConfigured,
            fcmEnabled = snapshot.fcmEnabled,
            activeProvider = snapshot.activeRemoteProvider,
            isRegisteredOnActiveServer = registeredHere,
            lastError = lastRemotePushError,
        )
    }

    private suspend fun performRegister(
        serverUrlString: String,
        deviceToken: String,
        relayUrl: String?,
        provider: RemotePushProvider = if (!relayUrl.isNullOrBlank()) RemotePushProvider.UNIFIED_PUSH else RemotePushProvider.FCM,
    ) {
        val norm = normalizeUrl(serverUrlString)
        val origin = Origin.fromUrlString(serverUrlString) ?: return
        val cookieHeader = sessionCookieHeaderFor(origin)
        if (cookieHeader == null) {
            synchronized(stateLock) {
                state = state.withRegistrationUnconfirmed(norm)
                persistStateLocked()
            }
            lastRemotePushError = "Sign in required"
            refreshRemotePushStatus()
            return
        }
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
                deletedServerUrlsPendingPrune.remove(norm)
                detachingServerUrls.remove(norm)
                val sid = fetchAndStoreServerId(serverUrlString)
                synchronized(stateLock) {
                    state = state.withRegistration(
                        serverUrl = norm,
                        deviceToken = deviceToken,
                        relayUrl = relayUrl,
                        serverId = sid,
                        provider = provider,
                        confirmed = true,
                    )
                    persistStateLocked()
                }
                lastRemotePushError = null
                refreshRemotePushStatus()
            } else {
                synchronized(stateLock) {
                    state = state.withRegistrationUnconfirmed(norm)
                    persistStateLocked()
                }
                lastRemotePushError = if (res.statusCode == 401 || res.statusCode == 403) {
                    "Sign in required (HTTP ${res.statusCode})"
                } else {
                    "Server rejected registration (HTTP ${res.statusCode})"
                }
                refreshRemotePushStatus()
            }
        } catch (_: Exception) {
            synchronized(stateLock) {
                state = state.withRegistrationUnconfirmed(norm)
                persistStateLocked()
            }
            lastRemotePushError = "Registration failed (network error)"
            refreshRemotePushStatus()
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
