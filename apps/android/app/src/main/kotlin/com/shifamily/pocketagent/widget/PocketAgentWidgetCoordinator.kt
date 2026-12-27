package com.shifamily.pocketagent.widget

import android.content.Context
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
import com.shifamily.pocketagent.core.HttpTransport
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.core.WidgetAppLockChecker
import com.shifamily.pocketagent.core.WidgetPinnedShortcut
import com.shifamily.pocketagent.core.WidgetRefreshOutcome
import com.shifamily.pocketagent.core.WidgetRefreshPolicy
import com.shifamily.pocketagent.core.WidgetRefreshThrottleStore
import com.shifamily.pocketagent.core.WidgetSummaryClient
import com.shifamily.pocketagent.core.WidgetSummaryMapper
import com.shifamily.pocketagent.core.WidgetSummaryRedactor
import com.shifamily.pocketagent.core.WidgetSummaryRefreshCoordinator
import com.shifamily.pocketagent.core.WidgetSummarySnapshot
import com.shifamily.pocketagent.core.WidgetSummarySnapshotStore
import com.shifamily.pocketagent.network.OkHttpSameOriginTransport
import com.shifamily.pocketagent.security.AppLockManager
import com.shifamily.pocketagent.security.EncryptedSessionCookieMirror
import com.shifamily.pocketagent.tiles.QuickSettingsTileHelper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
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
 * Process-scoped coordinator for interactive Small & Medium Jetpack Glance Home Screen
 * widgets (PA-372 / PA-380) and live Quick Settings `TileService` updates.
 *
 * Security & privacy invariants:
 * - Delegates network refresh, 15 s clock-skew-safe manual throttling, `OriginGuard` +
 *   `SameOriginRedirect`, and fail-closed App Lock checks to `:core`'s
 *   [WidgetSummaryRefreshCoordinator].
 * - Uses ONLY existing counts-only endpoints (`GET /api/agents/summary` or
 *   `GET /api/hub/agents/summary`) — zero prompts, commands, note text, or secrets.
 * - Reads session cookies preferentially from [EncryptedSessionCookieMirror] (zero WebView boot)
 *   with Chromium `CookieManager` fallback when needed.
 * - Immediately clears persisted snapshots & notifies Glance + Quick Settings tiles on
 *   App Lock engage, logout, server switch, server URL edit, or deletion.
 */
class PocketAgentWidgetCoordinator(
    context: Context,
    private val serverStore: ServerStore,
    private val appLockManager: AppLockManager,
    private val cookieMirror: EncryptedSessionCookieMirror = EncryptedSessionCookieMirror(context),
    transport: HttpTransport = OkHttpSameOriginTransport(
        client = OkHttpSameOriginTransport.defaultClient(readTimeoutSeconds = 12),
    ),
    minimumRefreshIntervalMs: Long = WidgetRefreshPolicy.DEFAULT_MINIMUM_INTERVAL_MS,
) {
    private val appContext = context.applicationContext
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val revisionCounter = AtomicLong(0L)

    private val configPrefs = appContext.getSharedPreferences(CONFIG_PREFS_NAME, Context.MODE_PRIVATE)

    internal val snapshotStore = WidgetSummarySnapshotStore(
        snapshotFile = File(appContext.noBackupFilesDir, "widget-summary.json"),
    )
    internal val throttleStore = WidgetRefreshThrottleStore(
        stateFile = File(appContext.noBackupFilesDir, "widget-refresh-throttle.json"),
    )

    @Volatile
    private var isSignedOut: Boolean = false

    @Volatile
    private var lockTransitionJob: Job? = null

    val refreshCoordinator: WidgetSummaryRefreshCoordinator = WidgetSummaryRefreshCoordinator(
        activeProfileProvider = { serverStore.activeProfile },
        snapshotStore = snapshotStore,
        throttleStore = throttleStore,
        lockChecker = WidgetAppLockChecker {
            try {
                AppLockPolicy.shouldRedactWidgetSummary(
                    isAppLockEnabled = appLockManager.isEnabled,
                    isAppLocked = appLockManager.isLocked,
                )
            } catch (_: Exception) {
                true
            }
        },
        client = WidgetSummaryClient(
            transport = transport,
            cookieHeaderProvider = { origin -> sessionCookieHeaderFor(origin) },
        ),
        isSignedOutProvider = { isSignedOut },
        minimumRefreshIntervalMs = minimumRefreshIntervalMs,
        includeCIStatus = true,
    )

    private val _effectiveSnapshotState = MutableStateFlow(currentEffectiveSnapshot())
    val effectiveSnapshotState: StateFlow<WidgetSummarySnapshot> = _effectiveSnapshotState.asStateFlow()

    fun sessionCookieHeaderFor(origin: Origin): String? =
        cookieMirror.resolveCookieHeaderFor(origin, allowCookieManagerFallback = true)

    /** Returns the closed-enum pinned shortcut configured for [appWidgetId] (defaults to `NONE`). */
    fun getPinnedShortcut(appWidgetId: Int): WidgetPinnedShortcut {
        if (appWidgetId <= 0) return WidgetPinnedShortcut.NONE
        val raw = configPrefs.getString(configKey(appWidgetId), null)
        return WidgetPinnedShortcut.fromWire(raw)
    }

    /** Persists the closed-enum pinned shortcut for [appWidgetId] and recomposes Glance widgets. */
    suspend fun setPinnedShortcut(
        appWidgetId: Int,
        shortcut: WidgetPinnedShortcut,
    ) = withContext(Dispatchers.IO) {
        if (appWidgetId <= 0) return@withContext
        configPrefs.edit()
            .putString(configKey(appWidgetId), shortcut.wireName)
            .apply()
        updateAllWidgets()
    }

    /** Removes persisted shortcut configuration for deleted home-screen widget instances. */
    fun deleteWidgetConfigs(appWidgetIds: IntArray) {
        if (appWidgetIds.isEmpty()) return
        val editor = configPrefs.edit()
        for (id in appWidgetIds) {
            if (id > 0) {
                editor.remove(configKey(id))
            }
        }
        editor.apply()
    }

    /**
     * Returns the fail-closed snapshot safe to display right now in Glance widgets and
     * `AgentsStatusTileService`. Guaranteed to return neutral zero counts whenever App Lock
     * is active or signed out.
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

    /**
     * Interactive manual refresh triggered by Glance's Refresh `ActionCallback` or
     * `AgentsStatusTileService`. Enforces 15 s clock-skew-safe throttling and fail-closed
     * App Lock gating via [WidgetSummaryRefreshCoordinator].
     */
    suspend fun refreshManual(
        nowEpochMs: Long = System.currentTimeMillis(),
    ): WidgetRefreshOutcome = withContext(Dispatchers.IO) {
        val outcome = refreshCoordinator.refreshManual(nowEpochMs = nowEpochMs)
        val effective = currentEffectiveSnapshot(nowEpochMs)
        _effectiveSnapshotState.value = effective
        if (outcome.shouldUpdateWidgets) {
            updateAllWidgets()
            QuickSettingsTileHelper.requestTileUpdates(appContext)
        }
        outcome
    }

    /** Fetches fresh counts-only summary for lifecycle/WorkManager updates and refreshes widgets & tiles. */
    suspend fun refreshNow(
        force: Boolean = false,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): WidgetSummarySnapshot = withContext(Dispatchers.IO) {
        val outcome = refreshCoordinator.refreshForSchedule(
            nowEpochMs = nowEpochMs,
            respectThrottle = !force,
        )
        val effective = currentEffectiveSnapshot(nowEpochMs)
        _effectiveSnapshotState.value = effective
        if (outcome.shouldUpdateWidgets || force) {
            updateAllWidgets()
            QuickSettingsTileHelper.requestTileUpdates(appContext)
        }
        effective
    }

    fun onAppLockChanged(isLocked: Boolean) {
        val shouldRedact = AppLockPolicy.shouldRedactWidgetSummary(appLockManager.isEnabled, isLocked)
        lockTransitionJob?.cancel()
        if (shouldRedact) {
            // Update in-memory StateFlow synchronously so any warm Glance session recomposes immediately.
            _effectiveSnapshotState.value = WidgetSummaryMapper.locked()
            QuickSettingsTileHelper.requestTileUpdates(appContext)
            lockTransitionJob = scope.launch {
                if (!AppLockPolicy.shouldRedactWidgetSummary(appLockManager.isEnabled, appLockManager.isLocked)) {
                    return@launch
                }
                snapshotStore.clear()
                updateAllWidgets()
                QuickSettingsTileHelper.requestTileUpdates(appContext)
            }
        } else {
            QuickSettingsTileHelper.requestTileUpdates(appContext)
            lockTransitionJob = scope.launch {
                refreshNow(force = true)
            }
        }
    }

    fun onAuthenticated(authenticated: Boolean, profile: ServerProfile?) {
        isSignedOut = !authenticated
        if (!authenticated) {
            _effectiveSnapshotState.value = WidgetSummaryMapper.unauthenticated(profile = profile)
            QuickSettingsTileHelper.requestTileUpdates(appContext)
            scope.launch {
                refreshCoordinator.clearAllState()
                updateAllWidgets()
                QuickSettingsTileHelper.requestTileUpdates(appContext)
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
        _effectiveSnapshotState.value = currentEffectiveSnapshot()
        QuickSettingsTileHelper.requestTileUpdates(appContext)
        scope.launch {
            refreshCoordinator.clearAllState()
            _effectiveSnapshotState.value = currentEffectiveSnapshot()
            updateAllWidgets()
            QuickSettingsTileHelper.requestTileUpdates(appContext)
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
            } else {
                QuickSettingsTileHelper.requestAgentsTileUpdate(appContext)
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

    private suspend fun ensurePeriodicRefreshScheduledIfWidgetsPlaced() {
        if (hasPlacedWidgets()) {
            schedulePeriodicRefresh()
        }
    }

    private suspend fun hasPlacedWidgets(): Boolean = try {
        val mgr = GlanceAppWidgetManager(appContext)
        mgr.getGlanceIds(PocketAgentSmallWidget::class.java).isNotEmpty() ||
            mgr.getGlanceIds(PocketAgentMediumWidget::class.java).isNotEmpty() ||
            mgr.getGlanceIds(PocketAgentDeskMonitorWidget::class.java).isNotEmpty()
    } catch (_: Exception) {
        false
    }

    suspend fun updateAllWidgets() {
        val rev = revisionCounter.incrementAndGet()
        val mgr = GlanceAppWidgetManager(appContext)
        try {
            val smallWidget = PocketAgentSmallWidget()
            for (glanceId in mgr.getGlanceIds(PocketAgentSmallWidget::class.java)) {
                val appWidgetId = try {
                    mgr.getAppWidgetId(glanceId)
                } catch (_: Exception) {
                    -1
                }
                val shortcut = getPinnedShortcut(appWidgetId)
                updateAppWidgetState(appContext, glanceId) { prefs ->
                    prefs[WIDGET_REVISION_KEY] = rev
                    prefs[WIDGET_PINNED_SHORTCUT_KEY] = shortcut.wireName
                }
                smallWidget.update(appContext, glanceId)
            }
        } catch (_: Exception) {
        }
        try {
            val mediumWidget = PocketAgentMediumWidget()
            for (glanceId in mgr.getGlanceIds(PocketAgentMediumWidget::class.java)) {
                val appWidgetId = try {
                    mgr.getAppWidgetId(glanceId)
                } catch (_: Exception) {
                    -1
                }
                val shortcut = getPinnedShortcut(appWidgetId)
                updateAppWidgetState(appContext, glanceId) { prefs ->
                    prefs[WIDGET_REVISION_KEY] = rev
                    prefs[WIDGET_PINNED_SHORTCUT_KEY] = shortcut.wireName
                }
                mediumWidget.update(appContext, glanceId)
            }
        } catch (_: Exception) {
        }
        try {
            val deskWidget = PocketAgentDeskMonitorWidget()
            for (glanceId in mgr.getGlanceIds(PocketAgentDeskMonitorWidget::class.java)) {
                updateAppWidgetState(appContext, glanceId) { prefs ->
                    prefs[WIDGET_REVISION_KEY] = rev
                }
                deskWidget.update(appContext, glanceId)
            }
        } catch (_: Exception) {
        }
    }

    companion object {
        const val CONFIG_PREFS_NAME = "pocketagent_widget_config_prefs"
        const val UNIQUE_ONE_TIME_REFRESH = "pocketagent_widget_refresh_once"
        const val UNIQUE_PERIODIC_REFRESH = "pocketagent_widget_refresh_periodic"

        private fun configKey(appWidgetId: Int): String = "pinned_shortcut_$appWidgetId"
    }
}
