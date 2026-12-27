package com.shifamily.pocketagent.pip

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.shifamily.pocketagent.PocketAgentApplication

/**
 * Non-exported (`android:exported="false"`) broadcast receiver handling Android Picture-in-Picture
 * `RemoteAction` clicks (`PA-385`).
 *
 * Security invariant: Handles ONLY `ACTION_PIP_TOGGLE_VOICE` (Open Agents routes via `MainActivity`
 * `pocketagent://agents`). NEVER handles approval Allow/Deny actions.
 */
class PiPActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context?, intent: Intent?) {
        if (context == null || intent == null) return
        if (intent.action != ACTION_PIP_TOGGLE_VOICE) return
        val app = context.applicationContext as? PocketAgentApplication ?: return
        app.pipStatusCoordinator.onToggleVoiceRemoteAction()
    }

    companion object {
        const val ACTION_PIP_TOGGLE_VOICE: String =
            "com.shifamily.pocketagent.action.PIP_TOGGLE_VOICE"
    }
}
