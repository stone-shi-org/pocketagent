package com.shifamily.pocketagent.capture

import android.app.PendingIntent
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import com.shifamily.pocketagent.MainActivity

/**
 * Android Quick Settings Tile opening PocketAgent's zero-load Native Quick Capture sheet
 * (`pocketagent://native-capture`) directly from the notification shade (PA-378).
 *
 * Security invariant: routes strictly through `MainActivity`'s `DeepLinkRouter` +
 * `DeferredUnlockBuffer`, so when App Lock is active, Quick Capture is deferred behind
 * BiometricPrompt unlock rather than bypassing App Lock.
 */
class QuickCaptureTileService : TileService() {

    override fun onStartListening() {
        super.onStartListening()
        qsTile?.apply {
            label = "Quick Capture"
            subtitle = "PocketAgent"
            state = Tile.STATE_INACTIVE
            updateTile()
        }
    }

    override fun onClick() {
        super.onClick()
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse("pocketagent://native-capture")).apply {
            setClass(applicationContext, MainActivity::class.java)
            addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP,
            )
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val pendingIntent = PendingIntent.getActivity(
                applicationContext,
                REQUEST_CODE_TILE_QUICK_CAPTURE,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            startActivityAndCollapse(pendingIntent)
        } else {
            @Suppress("DEPRECATION")
            startActivityAndCollapse(intent)
        }
    }

    companion object {
        private const val REQUEST_CODE_TILE_QUICK_CAPTURE = 4078
    }
}
