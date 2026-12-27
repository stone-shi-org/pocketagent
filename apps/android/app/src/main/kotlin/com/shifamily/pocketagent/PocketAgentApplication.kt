package com.shifamily.pocketagent

import android.app.Application
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import com.shifamily.pocketagent.audio.AudioFocusManager
import com.shifamily.pocketagent.cache.WebCacheManager
import com.shifamily.pocketagent.capture.CaptureQueueCoordinator
import com.shifamily.pocketagent.core.LastRouteStore
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.haptics.HapticsManager
import com.shifamily.pocketagent.notifications.LiveUpdateNotificationManager
import com.shifamily.pocketagent.notifications.LocalNotificationManager
import com.shifamily.pocketagent.notifications.NativePushCoordinator
import com.shifamily.pocketagent.search.AppSearchIndexManager
import com.shifamily.pocketagent.security.AppLockManager
import com.shifamily.pocketagent.security.EncryptedPushStatePersistence
import com.shifamily.pocketagent.security.EncryptedServerStorePersistence
import com.shifamily.pocketagent.widget.PocketAgentWidgetCoordinator
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * Application container owning the encrypted [ServerStore], process-scoped [AppLockManager],
 * ref-counted [AudioFocusManager], [LocalNotificationManager], [LiveUpdateNotificationManager],
 * [NativePushCoordinator], [CaptureQueueCoordinator], [PocketAgentWidgetCoordinator],
 * and [LastRouteStore].
 *
 * Uses [ProcessLifecycleOwner] so App Lock engages when the whole app backgrounds,
 * without falsely locking on configuration changes, fold/unfold transitions, Split-Screen
 * breakout launches, or BiometricPrompt overlays.
 */
class PocketAgentApplication : Application() {

    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    lateinit var serverStore: ServerStore
        private set

    lateinit var appLockManager: AppLockManager
        private set

    lateinit var audioFocusManager: AudioFocusManager
        private set

    lateinit var localNotificationManager: LocalNotificationManager
        private set

    lateinit var liveUpdateNotificationManager: LiveUpdateNotificationManager
        private set

    lateinit var nativePushCoordinator: NativePushCoordinator
        private set

    lateinit var captureQueueCoordinator: CaptureQueueCoordinator
        private set

    lateinit var widgetCoordinator: PocketAgentWidgetCoordinator
        private set

    lateinit var lastRouteStore: LastRouteStore
        private set

    lateinit var webCacheManager: WebCacheManager
        private set

    lateinit var hapticsManager: HapticsManager
        private set

    lateinit var appSearchIndexManager: AppSearchIndexManager
        private set

    override fun onCreate() {
        super.onCreate()
        webCacheManager = WebCacheManager(this)
        hapticsManager = HapticsManager(this)
        val encryptedPersistence = EncryptedServerStorePersistence(this)
        serverStore = ServerStore(persistence = encryptedPersistence)
        appLockManager = AppLockManager(this)
        appSearchIndexManager = AppSearchIndexManager(this)
        audioFocusManager = AudioFocusManager(this)
        localNotificationManager = LocalNotificationManager(this).apply { ensureChannels() }
        liveUpdateNotificationManager = LiveUpdateNotificationManager(
            context = this,
            appLockManager = appLockManager,
            localNotificationManager = localNotificationManager,
        )
        widgetCoordinator = PocketAgentWidgetCoordinator(
            context = this,
            serverStore = serverStore,
            appLockManager = appLockManager,
        )
        captureQueueCoordinator = CaptureQueueCoordinator(
            context = this,
            serverStore = serverStore,
        )
        nativePushCoordinator = NativePushCoordinator(
            context = this,
            serverStore = serverStore,
            appLockManager = appLockManager,
            localNotificationManager = localNotificationManager,
            liveUpdateNotificationManager = liveUpdateNotificationManager,
            persistence = EncryptedPushStatePersistence(this),
            onLiveActivitySignal = { widgetCoordinator.onLiveActivitySignal() },
        )
        lastRouteStore = LastRouteStore()

        // Immediately abandon AudioFocus, clear Live Updates, redact Glance widgets,
        // gate local AppSearch indexing, and pause/redact live SSE notifications whenever App Lock engages.
        appScope.launch {
            appLockManager.uiState.collect { state ->
                if (state.isLocked) {
                    audioFocusManager.releaseAll()
                    liveUpdateNotificationManager.clearAll()
                }
                nativePushCoordinator.onAppLockChanged(state.isLocked)
                widgetCoordinator.onAppLockChanged(state.isLocked)
                appSearchIndexManager.setLocked(state.isLocked, serverStore.profiles)
            }
        }

        appScope.launch {
            serverStore.state.collect { snapshot ->
                appSearchIndexManager.syncServerProfiles(snapshot.profiles)
            }
        }

        ProcessLifecycleOwner.get().lifecycle.addObserver(
            object : DefaultLifecycleObserver {
                override fun onStop(owner: LifecycleOwner) {
                    appLockManager.lockIfEnabled()
                }

                override fun onStart(owner: LifecycleOwner) {
                    appLockManager.refreshAvailability()
                    captureQueueCoordinator.onAppForeground()
                    if (!appLockManager.isLocked) {
                        appScope.launch {
                            widgetCoordinator.refreshNow(force = false)
                        }
                    }
                }
            },
        )
    }
}
