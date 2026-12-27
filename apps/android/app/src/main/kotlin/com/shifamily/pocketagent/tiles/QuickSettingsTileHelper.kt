package com.shifamily.pocketagent.tiles

import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.service.quicksettings.TileService
import com.shifamily.pocketagent.MainActivity
import com.shifamily.pocketagent.PocketAgentApplication
import com.shifamily.pocketagent.capture.QuickCaptureTileService
import com.shifamily.pocketagent.core.AppLockPolicy

/**
 * Shared Quick Settings `TileService` helpers for launching allowlisted `pocketagent://`
 * deep links cleanly through `MainActivity` (enforcing `DeepLinkRouter` + `AppLockPolicy`
 * + `DeferredUnlockBuffer`) and triggering cheap tile listening refreshes.
 *
 * Security invariants:
 * - Tiles NEVER approve/deny actions, NEVER start the microphone, and NEVER bypass App Lock.
 * - App Lock checks fail CLOSED (`true` on error or missing application state).
 */
internal object QuickSettingsTileHelper {

    fun isAppLockedFailClosed(context: Context): Boolean = try {
        val app = context.applicationContext as? PocketAgentApplication ?: return true
        AppLockPolicy.shouldRedactWidgetSummary(
            isAppLockEnabled = app.appLockManager.isEnabled,
            isAppLocked = app.appLockManager.isLocked,
        )
    } catch (_: Exception) {
        true
    }

    fun buildDeepLinkIntent(context: Context, deepLinkUri: String): Intent =
        Intent(Intent.ACTION_VIEW, Uri.parse(deepLinkUri)).apply {
            setClass(context.applicationContext, MainActivity::class.java)
            addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP,
            )
        }

    fun launchDeepLinkAndCollapse(
        service: TileService,
        deepLinkUri: String,
        requestCode: Int,
    ) {
        val intent = buildDeepLinkIntent(service.applicationContext, deepLinkUri)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val pendingIntent = PendingIntent.getActivity(
                service.applicationContext,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            service.startActivityAndCollapse(pendingIntent)
        } else {
            @Suppress("DEPRECATION")
            service.startActivityAndCollapse(intent)
        }
    }

    fun requestTileUpdates(context: Context) {
        val appContext = context.applicationContext
        requestListeningStateSafe(appContext, AgentsStatusTileService::class.java)
        requestListeningStateSafe(appContext, QuickCaptureTileService::class.java)
        requestListeningStateSafe(appContext, VoiceAssistTileService::class.java)
    }

    fun requestAgentsTileUpdate(context: Context) {
        requestListeningStateSafe(context.applicationContext, AgentsStatusTileService::class.java)
    }

    private fun requestListeningStateSafe(context: Context, serviceClass: Class<out TileService>) {
        try {
            TileService.requestListeningState(context, ComponentName(context, serviceClass))
        } catch (_: Exception) {
        }
    }
}
