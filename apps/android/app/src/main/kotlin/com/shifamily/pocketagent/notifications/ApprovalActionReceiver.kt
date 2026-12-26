package com.shifamily.pocketagent.notifications

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.shifamily.pocketagent.PocketAgentApplication
import com.shifamily.pocketagent.core.NativePushKind
import com.shifamily.pocketagent.core.NativePushRoutingPayload
import com.shifamily.pocketagent.core.Origin
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * Non-exported [BroadcastReceiver] handling lock-screen / notification shade `Allow` and `Deny`
 * actions after Android 12+ enforces `NotificationCompat.Action.Builder.setAuthenticationRequired(true)`.
 *
 * Security invariants:
 * - Declared `android:exported="false"` in `AndroidManifest.xml` so third-party apps cannot
 *   forge approval broadcasts.
 * - Delegates strictly to [NativePushCoordinator.handleApprovalBroadcast], which checks
 *   `AppLockPolicy`, verifies `serverId`/origin match against saved non-detaching servers,
 *   enforces `SameOriginRedirectPolicy`, treats 404 as already-resolved ONLY on verified
 *   server match, and falls back to opening in-app on 409/401/403/errors.
 * - Never auto-approves; zero timeouts that resolve approvals.
 */
class ApprovalActionReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent?) {
        val action = intent?.action ?: return
        val allow = when (action) {
            ACTION_ALLOW -> true
            ACTION_DENY -> false
            else -> return
        }

        val app = context.applicationContext as? PocketAgentApplication ?: return
        val notificationId = intent.getIntExtra(EXTRA_NOTIFICATION_ID, -1)
        val rawKind = intent.getStringExtra(EXTRA_PUSH_KIND)
        val kind = NativePushKind.fromWire(rawKind) ?: NativePushKind.APPROVAL
        val rawOrigin = intent.getStringExtra(EXTRA_ORIGIN)

        val payload = NativePushRoutingPayload(
            url = intent.getStringExtra(EXTRA_HASH_ROUTE),
            origin = rawOrigin?.let { Origin.fromUrlString(it) },
            tag = NativePushRoutingPayload.sanitizeTag(intent.getStringExtra(EXTRA_TAG)),
            kind = kind,
            serverId = NativePushRoutingPayload.sanitizeOpaqueId(intent.getStringExtra(EXTRA_SERVER_ID)),
            hostId = NativePushRoutingPayload.sanitizeOpaqueId(intent.getStringExtra(EXTRA_HOST_ID)),
            sessionId = NativePushRoutingPayload.sanitizeOpaqueId(intent.getStringExtra(EXTRA_SESSION_ID)),
            approvalId = NativePushRoutingPayload.sanitizeOpaqueId(intent.getStringExtra(EXTRA_APPROVAL_ID)),
        )

        val pendingResult = goAsync()
        receiverScope.launch {
            try {
                app.nativePushCoordinator.handleApprovalBroadcast(
                    allow = allow,
                    payload = payload,
                    notificationId = notificationId,
                )
            } finally {
                pendingResult.finish()
            }
        }
    }

    companion object {
        const val ACTION_ALLOW = "com.shifamily.pocketagent.action.APPROVAL_ALLOW"
        const val ACTION_DENY = "com.shifamily.pocketagent.action.APPROVAL_DENY"

        const val EXTRA_APPROVAL_ID = "com.shifamily.pocketagent.extra.APPROVAL_ID"
        const val EXTRA_SESSION_ID = "com.shifamily.pocketagent.extra.SESSION_ID"
        const val EXTRA_HOST_ID = "com.shifamily.pocketagent.extra.HOST_ID"
        const val EXTRA_SERVER_ID = "com.shifamily.pocketagent.extra.SERVER_ID"
        const val EXTRA_ORIGIN = "com.shifamily.pocketagent.extra.APPROVAL_ORIGIN"
        const val EXTRA_HASH_ROUTE = "com.shifamily.pocketagent.extra.APPROVAL_HASH_ROUTE"
        const val EXTRA_TAG = "com.shifamily.pocketagent.extra.APPROVAL_TAG"
        const val EXTRA_PUSH_KIND = "com.shifamily.pocketagent.extra.APPROVAL_PUSH_KIND"
        const val EXTRA_NOTIFICATION_ID = "com.shifamily.pocketagent.extra.NOTIFICATION_ID"

        private val receiverScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    }
}
