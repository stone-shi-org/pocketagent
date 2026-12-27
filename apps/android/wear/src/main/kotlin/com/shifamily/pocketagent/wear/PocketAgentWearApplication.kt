package com.shifamily.pocketagent.wear

import android.app.Application
import com.shifamily.pocketagent.core.WatchComplicationSnapshotStore
import com.shifamily.pocketagent.wear.datalayer.WatchSessionManager

/**
 * Standalone Wear OS 4 companion Application container.
 *
 * Security invariants:
 * - Zero WebView, zero direct server networking, zero credentials or session cookies on watch.
 * - Persists ONLY counts-only [WatchComplicationSnapshot] in `noBackupFilesDir` for
 *   Watch Face Complications and Wear Tiles.
 */
class PocketAgentWearApplication : Application() {

    lateinit var complicationSnapshotStore: WatchComplicationSnapshotStore
        private set

    lateinit var sessionManager: WatchSessionManager
        private set

    override fun onCreate() {
        super.onCreate()
        complicationSnapshotStore = WatchComplicationSnapshotStore(noBackupFilesDir)
        sessionManager = WatchSessionManager(
            context = this,
            complicationStore = complicationSnapshotStore,
        )
        sessionManager.hydrateFromDataLayer()
    }
}
