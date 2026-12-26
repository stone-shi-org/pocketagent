package com.shifamily.pocketagent.widget

import android.content.Context
import android.webkit.CookieManager
import androidx.glance.appwidget.GlanceAppWidgetManager
import androidx.glance.appwidget.state.updateAppWidgetState
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.PushCookieFilter
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.core.WidgetReachability
import com.shifamily.pocketagent.core.WidgetSummaryClient
import com.shifamily.pocketagent.core.WidgetSummaryMapper
import com.shifamily.pocketagent.core.WidgetSummaryRedactor
import com.shifamily.pocketagent.core.WidgetSummarySnapshot
import com.shifamily.pocketagent.core.WidgetSummarySnapshotStore
import com.shifamily.pocketagent.network.OkHttpSameOriginTransport
import com.shifamily.pocketagent.security.AppLockManager
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/**
 * Process-scoped coordinator for Small & Medium Jetpack Glance Home Screen widgets (PA-372).
 *
 * Security & privacy invariants:
 * - Uses ONLY existing counts-only endpoints (`GET /api/agents/summary` or
 *   `GET /api/hub/agents/summary`) — zero new backend endpoints, zero prompts/commands/note text.
 * - Fail-closed App Lock redaction: whenever App Lock is active, clears persisted counts and
 *   renders a strictly neutral locked placeholder with zero counts (and zero network requests).
 * - Immediately clears cached snapshots on logout, server switch, server URL edit, or deletion.
 */
class PocketAgentWidgetCoordinator(
    context: Context,
    private val serverStore: ServerStore,
    private val appLockManager: AppLockManager,
) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val revisionCounter = AtomicLong(0L)

    private val snapshotStore = WidgetSummarySnapshotStore(
        snapshotFile = File(appContext.noBackupFilesDir, "widget-summary.json"),
    )
    private val client = WidgetSummaryClient(
        transport = OkHttpSameOriginTransport(
            client = OkHttpSameOriginTransport.defaultClient(readTimeoutSeconds = 12),
        ),
        cookieHeaderProvider = { origin -> sessionCookieHeaderFor(origin) },
    )

    @Volatile
    private var isSignedOut: Boolean = false

    @Volatile
    private var lastNetworkRefreshMs: Long = 0L

    private val _effectiveSnapshotState = MutableStateFlow(currentEffectiveSnapshot())
    val effectiveSnapshotState: StateFlow<WidgetSummarySnapshot> = _effectiveSnapshotState.asStateFlow()

    fun sessionCookieHeaderFor(origin: Origin): String? {
        val raw = try {
            CookieManager.getInstance().getCookie(origin.serialized)
        } catch (_: Exception) {
            null
        }
        return PushCookieFilter.extractSessionCookieHeader(raw)
    }

    /**
     * Returns the fail-closed snapshot safe to display right now in Glance widgets.
     * Guaranteed to return neutral zero counts whenever App Lock is active or signed out.
     */
    fun currentEffectiveSnapshot(nowEpochMs: Long = System.currentTimeMillis()): WidgetSummarySnapshot {
        val active = serverStore.activeProfile
        val raw = snapshotStore.load()
        return WidgetSummaryRedactor.effectiveSnapshot(
            rawSnapshot = raw,
            isAppLockEnabled = appLockManager.isEnabled,
            isAppLocked = appLockManager.isLocked,
            hasConfiguredServer = active != null,
            activeProfileId = active?.id,
            isSignedOut = isSignedOut,
            nowEpochMs = nowEpochMs,
        )
    }

    /** Fetches fresh counts-only summary (if unlocked & authenticated) and updates all Glance widgets. */
    suspend fun refreshNow(force: Boolean = false): WidgetSummarySnapshot = withContext(Dispatchers.IO) {
        val now = System.currentTimeMillis()
        if (AppLockPolicy.shouldRedactWidgetSummary(appLockManager.isEnabled, appLockManager.isLocked)) {
            snapshotStore.clear()
            val locked = WidgetSummaryMapper.locked(now)
            publishSnapshotAndUpdateWidgets(locked)
            return@withContext locked
        }

        val active = serverStore.activeProfile
        if (active == null) {
            snapshotStore.clear()
            val unconfigured = WidgetSummaryMapper.unconfigured(now)
            publishSnapshotAndUpdateWidgets(unconfigured)
            return@withContext unconfigured
        }

        if (isSignedOut) {
            snapshotStore.clear()
            val unauth = WidgetSummaryMapper.unauthenticated(profile = active, fetchedAtEpochMs = now)
            publishSnapshotAndUpdateWidgets(unauth)
            return@withContext unauth
        }

        val previous = snapshotStore.load()
        if (!force && previous != null && previous.profileId == active.id && (now - lastNetworkRefreshMs) < MIN_REFRESH_INTERVAL_MS) {
            val effective = currentEffectiveSnapshot(now)
            publishSnapshotAndUpdateWidgets(effective)
            return@withContext effective
        }

        lastNetworkRefreshMs = now
        val fetched = client.fetchSummary(
            profile = active,
            previous = previous,
            isAppLockEnabled = appLockManager.isEnabled,
            isAppLocked = appLockManager.isLocked,
            nowEpochMs = now,
        )

        // Re-check App Lock after network I/O so locking mid-request never persists counts.
        if (AppLockPolicy.shouldRedactWidgetSummary(appLockManager.isEnabled, appLockManager.isLocked)) {
            snapshotStore.clear()
            val locked = WidgetSummaryMapper.locked(System.currentTimeMillis())
            publishSnapshotAndUpdateWidgets(locked)
            return@withContext locked
        }

        if (fetched.reachability == WidgetReachability.UNAUTHENTICATED ||
            fetched.reachability == WidgetReachability.UNCONFIGURED ||
            fetched.reachability == WidgetReachability.LOCKED
        ) {
            snapshotStore.clear()
        } else {
            try {
                snapshotStore.save(fetched)
            } catch (_: Exception) {
            }
        }
        publishSnapshotAndUpdateWidgets(currentEffectiveSnapshot(now))
        fetched
    }

    fun onAppLockChanged(isLocked: Boolean) {
        if (AppLockPolicy.shouldRedactWidgetSummary(appLockManager.isEnabled, isLocked)) {
            // Update in-memory StateFlow synchronously so any warm Glance session recomposes immediately.
            _effectiveSnapshotState.value = WidgetSummaryMapper.locked()
            scope.launch {
                snapshotStore.clear()
                updateAllWidgets()
            }
        } else {
            scope.launch {
                refreshNow(force = true)
            }
        }
    }

    fun onAuthenticated(authenticated: Boolean, profile: ServerProfile?) {
        isSignedOut = !authenticated
        if (!authenticated) {
            _effectiveSnapshotState.value = WidgetSummaryMapper.unauthenticated(profile = profile)
            scope.launch {
                snapshotStore.clear()
                updateAllWidgets()
            }
        } else if (profile != null || serverStore.activeProfile != null) {
            scope.launch {
                refreshNow(force = true)
                ensurePeriodicRefreshScheduledIfWidgetsPlaced()
            }
        }
    }

    fun onServerSwitchedOrCleared() {
        isSignedOut = false
        lastNetworkRefreshMs = 0L
        _effectiveSnapshotState.value = currentEffectiveSnapshot()
        scope.launch {
            snapshotStore.clear()
            _effectiveSnapshotState.value = currentEffectiveSnapshot()
            updateAllWidgets()
            if (serverStore.activeProfile != null && !appLockManager.isLocked) {
                refreshNow(force = true)
            }
        }
    }

    fun onLiveActivitySignal() {
        if (appLockManager.isLocked || isSignedOut) return
        scope.launch {
            if (hasPlacedWidgets()) {
                refreshNow(force = false)
            }
        }
    }

    fun enqueueOneTimeRefresh() {
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()
        val req = OneTimeWorkRequestBuilder<WidgetRefreshWorker>()
            .setConstraints(constraints)
            .build()
        try {
            WorkManager.getInstance(appContext).enqueueUniqueWork(
                UNIQUE_ONE_TIME_REFRESH,
                ExistingWorkPolicy.REPLACE,
                req,
            )
        } catch (_: Exception) {
        }
    }

    fun schedulePeriodicRefresh() {
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()
        val req = PeriodicWorkRequestBuilder<WidgetRefreshWorker>(15, TimeUnit.MINUTES)
            .setConstraints(constraints)
            .build()
        try {
            WorkManager.getInstance(appContext).enqueueUniquePeriodicWork(
                UNIQUE_PERIODIC_REFRESH,
                ExistingPeriodicWorkPolicy.KEEP,
                req,
            )
        } catch (_: Exception) {
        }
    }

    fun cancelPeriodicRefreshIfNoWidgets() {
        scope.launch {
            if (!hasPlacedWidgets()) {
                try {
                    WorkManager.getInstance(appContext).cancelUniqueWork(UNIQUE_PERIODIC_REFRESH)
                } catch (_: Exception) {
                }
            }
        }
    }

    private suspend fun publishSnapshotAndUpdateWidgets(snapshot: WidgetSummarySnapshot) {
        _effectiveSnapshotState.value = snapshot
        updateAllWidgets()
    }

    private suspend fun ensurePeriodicRefreshScheduledIfWidgetsPlaced() {
        if (hasPlacedWidgets()) {
            schedulePeriodicRefresh()
        }
    }

    private suspend fun hasPlacedWidgets(): Boolean = try {
        val mgr = GlanceAppWidgetManager(appContext)
        mgr.getGlanceIds(PocketAgentSmallWidget::class.java).isNotEmpty() ||
            mgr.getGlanceIds(PocketAgentMediumWidget::class.java).isNotEmpty()
    } catch (_: Exception) {
        false
    }

    suspend fun updateAllWidgets() {
        val rev = revisionCounter.incrementAndGet()
        val mgr = GlanceAppWidgetManager(appContext)
        try {
            val smallWidget = PocketAgentSmallWidget()
            for (glanceId in mgr.getGlanceIds(PocketAgentSmallWidget::class.java)) {
                updateAppWidgetState(appContext, glanceId) { prefs ->
                    prefs[WIDGET_REVISION_KEY] = rev
                }
                smallWidget.update(appContext, glanceId)
            }
        } catch (_: Exception) {
        }
        try {
            val mediumWidget = PocketAgentMediumWidget()
            for (glanceId in mgr.getGlanceIds(PocketAgentMediumWidget::class.java)) {
                updateAppWidgetState(appContext, glanceId) { prefs ->
                    prefs[WIDGET_REVISION_KEY] = rev
                }
                mediumWidget.update(appContext, glanceId)
            }
        } catch (_: Exception) {
        }
    }

    companion object {
        private const val MIN_REFRESH_INTERVAL_MS = 15_000L
        const val UNIQUE_ONE_TIME_REFRESH = "pocketagent_widget_refresh_once"
        const val UNIQUE_PERIODIC_REFRESH = "pocketagent_widget_refresh_periodic"
    }
}
