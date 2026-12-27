package com.shifamily.pocketagent.notifications

import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import com.shifamily.pocketagent.PocketAgentApplication

/**
 * Optional Firebase Cloud Messaging [FirebaseMessagingService] (PA-371).
 *
 * Security & privacy invariants:
 * - Dormant in default/debug builds compiled without Firebase project parameters
 *   (`FirebaseInitProvider` removed, `firebase_messaging_auto_init_enabled=false`).
 * - Incoming FCM HTTP v1 `data`-only messages route strictly through
 *   [NativePushCoordinator.handleIncomingFcmData] -> `NativePushSanitizer` (generic-only
 *   text, opaque routing metadata, `setAuthenticationRequired(true)` on Allow/Deny actions,
 *   never auto-approving, never logging tokens or payloads).
 */
class PocketAgentFirebaseMessagingService : FirebaseMessagingService() {

    private val app: PocketAgentApplication?
        get() = application as? PocketAgentApplication

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        app?.nativePushCoordinator?.onFcmTokenReceived(token)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        super.onMessageReceived(message)
        if (message.data.isEmpty()) return
        app?.nativePushCoordinator?.handleIncomingFcmData(message.data)
    }
}
