package com.shifamily.pocketagent.capture

import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import com.shifamily.pocketagent.core.WidgetDeepLinks
import com.shifamily.pocketagent.tiles.QuickSettingsTileHelper

/**
 * Android Quick Settings Tile opening PocketAgent's zero-load Native Quick Capture sheet
 * (`pocketagent://native-capture`) directly from the notification shade (PA-378 / PA-380).
 *
 * Security invariant: routes strictly through `MainActivity`'s `DeepLinkRouter` +
 * `DeferredUnlockBuffer`, so when App Lock is active, Quick Capture is deferred behind
 * BiometricPrompt unlock rather than bypassing App Lock.
 */
class QuickCaptureTileService : TileService() {

    override fun onStartListening() {
        super.onStartListening()
        val locked = QuickSettingsTileHelper.isAppLockedFailClosed(applicationContext)
        qsTile?.apply {
            label = "Quick Capture"
            subtitle = if (locked) "Locked" else "PocketAgent"
            contentDescription = if (locked) {
                "Quick Capture, PocketAgent locked"
            } else {
                "Open PocketAgent Quick Capture"
            }
            state = Tile.STATE_INACTIVE
            updateTile()
        }
    }

    override fun onClick() {
        super.onClick()
        QuickSettingsTileHelper.launchDeepLinkAndCollapse(
            service = this,
            deepLinkUri = WidgetDeepLinks.nativeCaptureUri(),
            requestCode = REQUEST_CODE_TILE_QUICK_CAPTURE,
        )
    }

    companion object {
        private const val REQUEST_CODE_TILE_QUICK_CAPTURE = 4078
    }
}
