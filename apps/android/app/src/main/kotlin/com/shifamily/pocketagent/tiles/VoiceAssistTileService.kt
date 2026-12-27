package com.shifamily.pocketagent.tiles

import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import com.shifamily.pocketagent.core.WidgetDeepLinks

/**
 * Android Quick Settings Tile opening full-screen PocketAgent Voice Mode
 * (`pocketagent://voice-mode`) from the notification shade (PA-380 / PA-383).
 *
 * Security & privacy invariants:
 * - NEVER accesses the microphone, `AudioFocusManager`, or `MediaRecorder` from the tile.
 * - Routes strictly through `MainActivity`'s `DeepLinkRouter` + `DeferredUnlockBuffer`,
 *   deferring `pocketagent://voice-mode` behind BiometricPrompt unlock when App Lock is
 *   active so neither Voice Mode nor the microphone EVER starts under App Lock.
 */
class VoiceAssistTileService : TileService() {

    override fun onStartListening() {
        super.onStartListening()
        val locked = QuickSettingsTileHelper.isAppLockedFailClosed(applicationContext)
        qsTile?.apply {
            label = "Voice Mode"
            subtitle = if (locked) "Locked" else "PocketAgent"
            contentDescription = if (locked) {
                "Voice Mode, PocketAgent locked"
            } else {
                "Open PocketAgent Voice Mode"
            }
            state = Tile.STATE_INACTIVE
            updateTile()
        }
    }

    override fun onClick() {
        super.onClick()
        QuickSettingsTileHelper.launchDeepLinkAndCollapse(
            service = this,
            deepLinkUri = WidgetDeepLinks.voiceModeUri(),
            requestCode = REQUEST_CODE_TILE_VOICE_ASSIST,
        )
    }

    companion object {
        private const val REQUEST_CODE_TILE_VOICE_ASSIST = 4080
    }
}
