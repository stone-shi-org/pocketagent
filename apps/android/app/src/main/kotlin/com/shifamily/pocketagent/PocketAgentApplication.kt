package com.shifamily.pocketagent

import android.app.Application
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.security.AppLockManager
import com.shifamily.pocketagent.security.EncryptedServerStorePersistence

/**
 * Application container owning the encrypted [ServerStore] and process-scoped [AppLockManager].
 *
 * Uses [ProcessLifecycleOwner] so App Lock engages when the whole app backgrounds,
 * without falsely locking on configuration changes, fold/unfold transitions, or BiometricPrompt overlays.
 */
class PocketAgentApplication : Application() {

    lateinit var serverStore: ServerStore
        private set

    lateinit var appLockManager: AppLockManager
        private set

    override fun onCreate() {
        super.onCreate()
        val encryptedPersistence = EncryptedServerStorePersistence(this)
        serverStore = ServerStore(persistence = encryptedPersistence)
        appLockManager = AppLockManager(this)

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
