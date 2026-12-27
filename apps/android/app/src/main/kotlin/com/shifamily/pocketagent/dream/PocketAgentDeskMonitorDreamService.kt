package com.shifamily.pocketagent.dream

import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.net.Uri
import android.service.dreams.DreamService
import android.view.WindowManager
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.ViewCompositionStrategy
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import androidx.lifecycle.ViewModelStore
import androidx.lifecycle.ViewModelStoreOwner
import androidx.lifecycle.setViewTreeLifecycleOwner
import androidx.lifecycle.setViewTreeViewModelStoreOwner
import androidx.savedstate.SavedStateRegistry
import androidx.savedstate.SavedStateRegistryController
import androidx.savedstate.SavedStateRegistryOwner
import androidx.savedstate.setViewTreeSavedStateRegistryOwner
import com.shifamily.pocketagent.MainActivity
import com.shifamily.pocketagent.PocketAgentApplication
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.DeskMonitorBurnInOffset
import com.shifamily.pocketagent.core.DeskMonitorDisplayMode
import com.shifamily.pocketagent.core.DeskMonitorLightingPolicy
import com.shifamily.pocketagent.core.DeskMonitorThemePreference
import com.shifamily.pocketagent.core.DeskMonitorWidgetModel
import com.shifamily.pocketagent.core.WidgetDeepLinks
import com.shifamily.pocketagent.core.WidgetSummaryMapper
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId

/**
 * Android Charging-Stand / Pixel Tablet Hub-Mode Screen Saver (`DreamService`, `PA-386`).
 *
 * Renders [DeskMonitorScreen] with:
 * - Automatic low-light dim/night styling driven by ambient light (`Sensor.TYPE_LIGHT` with
 *   hysteresis), local night hours, and Android system dark mode (plus a subtle tap-to-cycle
 *   `Auto` / `Dim` / `Light` pill), updating `DreamService.setScreenBright` automatically.
 * - Counts-only `WidgetSummarySnapshot` + CI build counts via [PocketAgentWidgetCoordinator]
 *   with zero private strings (never server names, URLs, prompts, commands, or note content).
 * - Fail-closed App Lock redaction + `FLAG_SECURE` whenever App Lock is active.
 * - Periodic OLED burn-in drift (`±12 dp`) and 60 s background counts refresh while unlocked.
 * - Interactive Refresh + deep links to `pocketagent://inbox` and `pocketagent://agents`
 *   only (strictly NEVER Allow or Deny).
 */
class PocketAgentDeskMonitorDreamService :
    DreamService(),
    LifecycleOwner,
    ViewModelStoreOwner,
    SavedStateRegistryOwner {

    private val lifecycleRegistry = LifecycleRegistry(this)
    private val store = ViewModelStore()
    private val savedStateRegistryController = SavedStateRegistryController.create(this)

    override val lifecycle: Lifecycle
        get() = lifecycleRegistry

    override val viewModelStore: ViewModelStore
        get() = store

    override val savedStateRegistry: SavedStateRegistry
        get() = savedStateRegistryController.savedStateRegistry

    private val dreamScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    private var sensorManager: SensorManager? = null
    private var lightSensor: Sensor? = null
    private var tickerJob: Job? = null
    private var lockWatcherJob: Job? = null

    private val nowEpochMsState = mutableLongStateOf(System.currentTimeMillis())
    private val ambientLuxState = mutableStateOf<Float?>(null)
    private val themePreferenceState = mutableStateOf(DeskMonitorThemePreference.AUTO)
    private val resolvedDisplayModeState = mutableStateOf(DeskMonitorDisplayMode.LIGHT)
    private val isRefreshingState = mutableStateOf(false)

    private val lightSensorListener = object : SensorEventListener {
        override fun onSensorChanged(event: SensorEvent?) {
            val lux = event?.values?.firstOrNull() ?: return
            if (lux.isFinite() && lux >= 0f) {
                ambientLuxState.value = lux
                recomputeDisplayMode()
            }
        }

        override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
    }

    override fun onCreate() {
        super.onCreate()
        savedStateRegistryController.performAttach()
        savedStateRegistryController.performRestore(null)
        lifecycleRegistry.handleLifecycleEvent(Lifecycle.Event.ON_CREATE)
        sensorManager = getSystemService(Context.SENSOR_SERVICE) as? SensorManager
        lightSensor = sensorManager?.getDefaultSensor(Sensor.TYPE_LIGHT)
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        isInteractive = true
        isFullscreen = true
        recomputeDisplayMode()

        val app = application as? PocketAgentApplication
        applySecureFlagIfLocked(app)

        // Attach Jetpack Lifecycle / ViewModel / SavedState owners to the dream decor view
        // so ComposeView works cleanly inside a non-Activity DreamService window.
        window?.decorView?.let { decor ->
            decor.setViewTreeLifecycleOwner(this)
            decor.setViewTreeViewModelStoreOwner(this)
            decor.setViewTreeSavedStateRegistryOwner(this)
        }

        val composeView = ComposeView(this).apply {
            setViewCompositionStrategy(ViewCompositionStrategy.DisposeOnViewTreeLifecycleDestroyed)
            setContent {
                PocketAgentTheme {
                    val snapshot = if (app != null) {
                        val flowSnap by app.widgetCoordinator.effectiveSnapshotState.collectAsState()
                        flowSnap
                    } else {
                        WidgetSummaryMapper.locked()
                    }
                    val lockUi = if (app != null) {
                        val lockFlow by app.appLockManager.uiState.collectAsState()
                        lockFlow
                    } else {
                        null
                    }
                    val effectivelyLocked = if (app != null) {
                        val effFlow by app.appLockManager.effectiveLockState.collectAsState()
                        effFlow
                    } else {
                        true
                    }
                    val nowMs = nowEpochMsState.longValue
                    val displayMode = resolvedDisplayModeState.value
                    val model = DeskMonitorWidgetModel.from(
                        snapshot = snapshot,
                        displayMode = displayMode,
                        isDockedFullBleed = true,
                        isAppLockEnabled = lockUi?.isEnabled ?: true,
                        isAppLocked = effectivelyLocked,
                    )
                    val burnInOffset = DeskMonitorBurnInOffset.forMinuteBucket(nowMs / 60_000L)

                    DeskMonitorScreen(
                        model = model,
                        nowEpochMs = nowMs,
                        themePreference = themePreferenceState.value,
                        isRefreshing = isRefreshingState.value,
                        burnInOffset = burnInOffset,
                        onRefresh = { triggerManualRefresh(app) },
                        onOpenInbox = { launchDeepLinkAndFinish(WidgetDeepLinks.inboxUri()) },
                        onOpenAgents = { launchDeepLinkAndFinish(WidgetDeepLinks.agentsUri()) },
                        onCycleThemePreference = {
                            themePreferenceState.value = themePreferenceState.value.nextCycle()
                            recomputeDisplayMode()
                        },
                    )
                }
            }
        }

        setContentView(composeView)
        lifecycleRegistry.handleLifecycleEvent(Lifecycle.Event.ON_START)

        lockWatcherJob?.cancel()
        if (app != null) {
            lockWatcherJob = dreamScope.launch {
                app.appLockManager.effectiveLockState.collect {
                    applySecureFlagIfLocked(app)
                }
            }
        }
    }

    override fun onDreamingStarted() {
        super.onDreamingStarted()
        lifecycleRegistry.handleLifecycleEvent(Lifecycle.Event.ON_RESUME)
        nowEpochMsState.longValue = System.currentTimeMillis()
        recomputeDisplayMode()

        lightSensor?.let { sensor ->
            try {
                sensorManager?.registerListener(
                    lightSensorListener,
                    sensor,
                    SensorManager.SENSOR_DELAY_NORMAL,
                )
            } catch (_: Exception) {
            }
        }

        val app = application as? PocketAgentApplication
        if (app != null && !AppLockPolicy.shouldRedactDeskMonitor(app.appLockManager.isEnabled, app.appLockManager.isLocked)) {
            dreamScope.launch {
                app.widgetCoordinator.refreshNow(force = false)
            }
        }

        tickerJob?.cancel()
        tickerJob = dreamScope.launch {
            var secondsTick = 0
            while (isActive) {
                delay(15_000L)
                nowEpochMsState.longValue = System.currentTimeMillis()
                recomputeDisplayMode()
                secondsTick += 15
                if (secondsTick >= 60 && app != null) {
                    secondsTick = 0
                    if (!AppLockPolicy.shouldRedactDeskMonitor(app.appLockManager.isEnabled, app.appLockManager.isLocked)) {
                        app.widgetCoordinator.refreshNow(force = false)
                    }
                }
            }
        }
    }

    override fun onDreamingStopped() {
        tickerJob?.cancel()
        tickerJob = null
        try {
            sensorManager?.unregisterListener(lightSensorListener)
        } catch (_: Exception) {
        }
        lifecycleRegistry.handleLifecycleEvent(Lifecycle.Event.ON_PAUSE)
        lifecycleRegistry.handleLifecycleEvent(Lifecycle.Event.ON_STOP)
        super.onDreamingStopped()
    }

    override fun onDetachedFromWindow() {
        lockWatcherJob?.cancel()
        lockWatcherJob = null
        tickerJob?.cancel()
        tickerJob = null
        lifecycleRegistry.handleLifecycleEvent(Lifecycle.Event.ON_DESTROY)
        store.clear()
        dreamScope.cancel()
        super.onDetachedFromWindow()
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        recomputeDisplayMode()
    }

    private fun triggerManualRefresh(app: PocketAgentApplication?) {
        if (app == null || isRefreshingState.value) return
        if (AppLockPolicy.shouldRedactDeskMonitor(app.appLockManager.isEnabled, app.appLockManager.isLocked)) {
            return
        }
        isRefreshingState.value = true
        dreamScope.launch {
            try {
                app.widgetCoordinator.refreshManual()
            } finally {
                isRefreshingState.value = false
            }
        }
    }

    private fun launchDeepLinkAndFinish(uriString: String) {
        val intent = Intent(this, MainActivity::class.java).apply {
            action = Intent.ACTION_VIEW
            data = Uri.parse(uriString)
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        try {
            startActivity(intent)
        } catch (_: Exception) {
        }
        try {
            finish()
        } catch (_: Exception) {
        }
    }

    private fun recomputeDisplayMode() {
        val localHour = Instant.ofEpochMilli(nowEpochMsState.longValue)
            .atZone(ZoneId.systemDefault())
            .hour
        val uiNightMask = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
        val isSystemDark = uiNightMask == Configuration.UI_MODE_NIGHT_YES
        val next = DeskMonitorLightingPolicy.resolveDisplayMode(
            ambientLux = ambientLuxState.value,
            localHour24 = localHour,
            isSystemDarkTheme = isSystemDark,
            previousMode = resolvedDisplayModeState.value,
            preference = themePreferenceState.value,
        )
        resolvedDisplayModeState.value = next
        try {
            isScreenBright = next != DeskMonitorDisplayMode.DIM_NIGHT
        } catch (_: Exception) {
        }
    }

    private fun applySecureFlagIfLocked(app: PocketAgentApplication?) {
        val locked = app == null || AppLockPolicy.shouldRedactDeskMonitor(
            isAppLockEnabled = app.appLockManager.isEnabled,
            isAppLocked = app.appLockManager.isLocked,
        )
        val win = window ?: return
        if (locked) {
            win.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        } else {
            win.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }
    }
}
