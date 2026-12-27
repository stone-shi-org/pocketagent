package com.shifamily.pocketagent.notifications

import com.shifamily.pocketagent.PocketAgentApplication
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

/**
 * UnifiedPush 3.x [PushService] receiving distributor endpoint assignments and push
 * payloads (PA-371).
 *
 * Security & privacy invariants:
 * - Non-exported (`android:exported="false"` in `AndroidManifest.xml`); only the library's
 *   internal connector receiver dispatches `PUSH_EVENT` intents to this service.
 * - Incoming bytes are decoded and passed strictly through [NativePushCoordinator.handleIncomingUnifiedPushBytes]
 *   -> `NativePushSanitizer` (generic-only copy, opaque routing metadata, `setAuthenticationRequired(true)`
 *   on Allow/Deny actions, zero auto-approvals, zero raw payload logging).
 */
class PocketAgentUnifiedPushService : PushService() {

    private val app: PocketAgentApplication?
        get() = application as? PocketAgentApplication

    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        app?.nativePushCoordinator?.onUnifiedPushEndpointReceived(endpoint.url)
    }

    override fun onMessage(message: PushMessage, instance: String) {
        app?.nativePushCoordinator?.handleIncomingUnifiedPushBytes(message.content)
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) {
        app?.nativePushCoordinator?.onUnifiedPushRegistrationFailed(reason.name)
    }

    override fun onUnregistered(instance: String) {
        app?.nativePushCoordinator?.onUnifiedPushUnregistered()
    }
}
