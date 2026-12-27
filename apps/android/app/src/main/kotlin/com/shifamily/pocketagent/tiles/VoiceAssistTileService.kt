package com.shifamily.pocketagent.tiles

import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import com.shifamily.pocketagent.core.WidgetDeepLinks

/**
 * Android Quick Settings Tile opening PocketAgent Voice Assist (`pocketagent://voice`)
 * from the notification shade (PA-380).
 *
 * Security & privacy invariants:
 * - NEVER accesses the microphone, `AudioFocusManager`, or `MediaRecorder` from the tile.
 * - Routes strictly through `MainActivity`'s `DeepLinkRouter` + `DeferredUnlockBuffer`,
 *   deferring `pocketagent://voice` behind BiometricPrompt unlock when App Lock is active
 *   so the microphone NEVER starts under App Lock.
 */
class VoiceAssistTileService : TileService() {

    override fun onStartListening() {
        super.onStartListening()
        val locked = QuickSettingsTileHelper.isAppLockedFailClosed(applicationContext)
        qsTile?.apply {
            label = "Voice Assist"
            subtitle = if (locked) "Locked" else "PocketAgent"
            contentDescription = if (locked) {
                "Voice Assist, PocketAgent locked"
            } else {
                "Open PocketAgent Voice Assist"
            }
            state = Tile.STATE_INACTIVE
            updateTile()
        }
    }

    override fun onClick() {
        super.onClick()
        QuickSettingsTileHelper.launchDeepLinkAndCollapse(
            service = this,
            deepLinkUri = WidgetDeepLinks.voiceUri(),
            requestCode = REQUEST_CODE_TILE_VOICE_ASSIST,
        )
    }

    companion object {
        private const val REQUEST_CODE_TILE_VOICE_ASSIST = 4080
    }
}
