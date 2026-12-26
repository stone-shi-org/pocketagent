package com.shifamily.pocketagent

import android.app.Application
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import com.shifamily.pocketagent.audio.AudioFocusManager
import com.shifamily.pocketagent.core.LastRouteStore
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.notifications.LocalNotificationManager
import com.shifamily.pocketagent.notifications.NativePushCoordinator
import com.shifamily.pocketagent.security.AppLockManager
import com.shifamily.pocketagent.security.EncryptedPushStatePersistence
import com.shifamily.pocketagent.security.EncryptedServerStorePersistence
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * Application container owning the encrypted [ServerStore], process-scoped [AppLockManager],
 * ref-counted [AudioFocusManager], [LocalNotificationManager], and [LastRouteStore].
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

    lateinit var nativePushCoordinator: NativePushCoordinator
        private set

    lateinit var lastRouteStore: LastRouteStore
        private set

    override fun onCreate() {
        super.onCreate()
        val encryptedPersistence = EncryptedServerStorePersistence(this)
        serverStore = ServerStore(persistence = encryptedPersistence)
        appLockManager = AppLockManager(this)
        audioFocusManager = AudioFocusManager(this)
        localNotificationManager = LocalNotificationManager(this).apply { ensureChannels() }
        nativePushCoordinator = NativePushCoordinator(
            context = this,
            serverStore = serverStore,
            appLockManager = appLockManager,
            localNotificationManager = localNotificationManager,
            persistence = EncryptedPushStatePersistence(this),
        )
        lastRouteStore = LastRouteStore()

        // Immediately abandon AudioFocus and pause/redact live SSE notifications whenever App Lock engages.
        appScope.launch {
            appLockManager.uiState.collect { state ->
                if (state.isLocked) {
                    audioFocusManager.releaseAll()
                }
                nativePushCoordinator.onAppLockChanged(state.isLocked)
            }
        }

        ProcessLifecycleOwner.get().lifecycle.addObserver(
            object : DefaultLifecycleObserver {
                override fun onStop(owner: LifecycleOwner) {
                    appLockManager.lockIfEnabled()
                }

                override fun onStart(owner: LifecycleOwner) {
                    appLockManager.refreshAvailability()
                }
            },
        )
    }
}
