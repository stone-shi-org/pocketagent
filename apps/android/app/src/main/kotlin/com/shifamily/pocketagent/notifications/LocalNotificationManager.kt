package com.shifamily.pocketagent.notifications

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.shifamily.pocketagent.MainActivity
import com.shifamily.pocketagent.R
import com.shifamily.pocketagent.core.DeepLinkAction
import com.shifamily.pocketagent.core.GenericLocalNotification
import com.shifamily.pocketagent.core.NativeNotificationKind
import com.shifamily.pocketagent.core.NativeNotificationPayload
import com.shifamily.pocketagent.core.NotificationActionId
import com.shifamily.pocketagent.core.NotificationChannelImportance
import com.shifamily.pocketagent.core.NotificationChannelSpec
import com.shifamily.pocketagent.core.NotificationPolicy
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.SanitizedPushNotification

/**
 * Local & native push notification presenter backed by Android Notification Channels.
 *
 * Security & privacy invariants:
 * - Registers Approvals (HIGH), Agent Activity (DEFAULT), CI Builds (DEFAULT), and
 *   Background Live Connection (LOW) channels with `VISIBILITY_PRIVATE`.
 * - Strictly generic alert text from [NotificationPolicy] / [NativePushSanitizer] — zero
 *   commands, diffs, prompts, transcripts, file paths, or secrets ever enter notifications.
 * - For approvals carrying an opaque `approvalId`, attaches `Allow`, `Deny`, and `Open`
 *   actions where BOTH `Allow` and `Deny` strictly set `setAuthenticationRequired(true)`
 *   (Android 12 / API 31+ equivalent of iOS `.authenticationRequired`).
 * - Never auto-approves anything; checks and requests `POST_NOTIFICATIONS` once on API 33+.
 */
class LocalNotificationManager(context: Context) {
    private val appContext = context.applicationContext
    private val notificationManager =
        appContext.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
    private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    @Volatile
    private var channelsCreated: Boolean = false

    @Volatile
    private var pendingAfterPermissionGrant: GenericLocalNotification? = null

    fun ensureChannels() {
        if (channelsCreated) return
        val nm = notificationManager ?: return
        for (spec in NotificationChannelSpec.entries) {
            val importance = when (spec.importance) {
                NotificationChannelImportance.LOW -> NotificationManager.IMPORTANCE_LOW
                NotificationChannelImportance.DEFAULT -> NotificationManager.IMPORTANCE_DEFAULT
                NotificationChannelImportance.HIGH -> NotificationManager.IMPORTANCE_HIGH
            }
            val channel = NotificationChannel(spec.channelId, spec.displayName, importance).apply {
                description = spec.description
                lockscreenVisibility = NotificationCompat.VISIBILITY_PRIVATE
                if (spec == NotificationChannelSpec.LIVE_CONNECTION) {
                    setShowBadge(false)
                }
                if (spec == NotificationChannelSpec.LIVE_UPDATES) {
                    setShowBadge(false)
                    setSound(null, null)
                    enableVibration(false)
                }
                if (spec == NotificationChannelSpec.BUBBLES || spec == NotificationChannelSpec.APPROVALS) {
                    setAllowBubbles(true)
                }
            }
            nm.createNotificationChannel(channel)
        }
        channelsCreated = true
    }

    fun hasNotificationPermission(): Boolean {
        if (!NotificationPolicy.requiresRuntimeNotificationPermission(Build.VERSION.SDK_INT)) {
            return true
        }
        return ContextCompat.checkSelfPermission(
            appContext,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
    }

    fun hasRequestedPermissionOnce(): Boolean = prefs.getBoolean(KEY_PERMISSION_REQUESTED, false)

    fun markPermissionRequested() {
        prefs.edit().putBoolean(KEY_PERMISSION_REQUESTED, true).apply()
    }

    /**
     * Posts a generic local notification for `payload` (`nativeBridge.notify`) after validating
     * its route against `serverOrigin`. Local notifications carry no `approvalId` so they are
     * always open-only (never Allow/Deny).
     */
    fun schedule(
        payload: NativeNotificationPayload,
        serverOrigin: Origin,
        requestPermissionOnce: (() -> Unit)? = null,
    ): Boolean {
        ensureChannels()
        val genericAlert = NotificationPolicy.buildGenericAlert(payload, allowedOrigin = serverOrigin)
            ?: return false

        if (!hasNotificationPermission()) {
            if (!hasRequestedPermissionOnce() && requestPermissionOnce != null) {
                pendingAfterPermissionGrant = genericAlert
                markPermissionRequested()
                requestPermissionOnce()
            }
            return false
        }

        return postLocalNow(genericAlert)
    }

    /**
     * Posts a strictly sanitized push alert (from zero-cloud Foreground SSE or FCM/UnifiedPush).
     *
     * Attaches `Allow` and `Deny` actions with `setAuthenticationRequired(true)` ONLY when
     * `alert.actions` includes them (i.e. `kind == APPROVAL` with a valid opaque `approvalId`).
     */
    fun postPushNotification(alert: SanitizedPushNotification): Boolean {
        if (!hasNotificationPermission()) return false
        ensureChannels()

        val tapActionOverride = when {
            alert.routing.requestsAttentionInbox -> DeepLinkAction.OPEN_INBOX.wireName
            alert.routing.kind.toLocalNotificationKind() == NativeNotificationKind.APPROVAL ->
                DeepLinkAction.APPROVAL_OPEN.wireName
            else -> null
        }
        val tapIntent = buildOpenActivityIntent(
            hashRoute = alert.hashRoute,
            originSerialized = alert.originSerialized,
            serverId = alert.routing.serverId,
            tag = alert.routing.tag,
            kind = alert.routing.kind.toLocalNotificationKind(),
            actionOverride = tapActionOverride,
        )
        val contentPendingIntent = PendingIntent.getActivity(
            appContext,
            alert.notificationId,
            tapIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val publicPlaceholder = NotificationCompat.Builder(appContext, alert.channel.channelId)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle("PocketAgent")
            .setContentText("New notification")
            .build()

        val builder = NotificationCompat.Builder(appContext, alert.channel.channelId)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle(alert.title)
            .setContentText(alert.body)
            .setPriority(
                if (alert.isHighPriority) {
                    NotificationCompat.PRIORITY_HIGH
                } else {
                    NotificationCompat.PRIORITY_DEFAULT
                },
            )
            .setCategory(
                if (alert.isHighPriority) {
                    NotificationCompat.CATEGORY_STATUS
                } else {
                    NotificationCompat.CATEGORY_MESSAGE
                },
            )
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(publicPlaceholder)
            .setAutoCancel(true)
            .setContentIntent(contentPendingIntent)

        for (actionSpec in alert.actions) {
            val reqCode = actionRequestCode(alert.notificationId, actionSpec.id)
            val action = when (actionSpec.id) {
                NotificationActionId.ALLOW, NotificationActionId.DENY -> {
                    val broadcastIntent = Intent(appContext, ApprovalActionReceiver::class.java).apply {
                        action = if (actionSpec.id == NotificationActionId.ALLOW) {
                            ApprovalActionReceiver.ACTION_ALLOW
                        } else {
                            ApprovalActionReceiver.ACTION_DENY
                        }
                        putExtra(ApprovalActionReceiver.EXTRA_APPROVAL_ID, alert.routing.approvalId)
                        putExtra(ApprovalActionReceiver.EXTRA_SESSION_ID, alert.routing.sessionId)
                        putExtra(ApprovalActionReceiver.EXTRA_HOST_ID, alert.routing.hostId)
                        putExtra(ApprovalActionReceiver.EXTRA_SERVER_ID, alert.routing.serverId)
                        putExtra(ApprovalActionReceiver.EXTRA_ORIGIN, alert.originSerialized)
                        putExtra(ApprovalActionReceiver.EXTRA_HASH_ROUTE, alert.hashRoute)
                        putExtra(ApprovalActionReceiver.EXTRA_TAG, alert.routing.tag)
                        putExtra(ApprovalActionReceiver.EXTRA_PUSH_KIND, alert.routing.kind.wireValue)
                        putExtra(ApprovalActionReceiver.EXTRA_NOTIFICATION_ID, alert.notificationId)
                    }
                    val pi = PendingIntent.getBroadcast(
                        appContext,
                        reqCode,
                        broadcastIntent,
                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                    )
                    NotificationCompat.Action.Builder(0, actionSpec.title, pi)
                        // Android 12+ (API 31) lock-screen auth gate: strictly required for Allow & Deny.
                        .setAuthenticationRequired(actionSpec.authenticationRequired)
                        .setShowsUserInterface(false)
                        .build()
                }

                NotificationActionId.OPEN -> {
                    val openIntent = buildOpenActivityIntent(
                        hashRoute = alert.hashRoute,
                        originSerialized = alert.originSerialized,
                        serverId = alert.routing.serverId,
                        tag = alert.routing.tag,
                        kind = NativeNotificationKind.APPROVAL,
                        actionOverride = DeepLinkAction.APPROVAL_OPEN.wireName,
                    )
                    val pi = PendingIntent.getActivity(
                        appContext,
                        reqCode,
                        openIntent,
                        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                    )
                    NotificationCompat.Action.Builder(0, actionSpec.title, pi)
                        .setAuthenticationRequired(false)
                        .setShowsUserInterface(true)
                        .build()
                }
            }
            builder.addAction(action)
        }

        return try {
            NotificationManagerCompat.from(appContext).notify(alert.notificationId, builder.build())
            true
        } catch (_: SecurityException) {
            false
        }
    }

    /**
     * Posts a generic open-only fallback notification when a lock-screen Allow/Deny decision
     * could not be confirmed (e.g. HTTP 409 `question_requires_in_app_answer`, 401/403 re-auth,
     * App Lock active, or server mismatch). Never attaches Allow/Deny actions.
     */
    fun postApprovalFallbackNotice(
        title: String,
        body: String,
        hashRoute: String,
        originSerialized: String?,
        serverId: String?,
        tag: String?,
        actionOverride: DeepLinkAction,
        notificationId: Int,
    ): Boolean {
        if (!hasNotificationPermission()) return false
        ensureChannels()

        val openIntent = buildOpenActivityIntent(
            hashRoute = hashRoute,
            originSerialized = originSerialized,
            serverId = serverId,
            tag = tag,
            kind = NativeNotificationKind.APPROVAL,
            actionOverride = actionOverride.wireName,
        )
        val pendingIntent = PendingIntent.getActivity(
            appContext,
            notificationId xor 0x3355,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val notification = NotificationCompat.Builder(appContext, NotificationChannelSpec.APPROVALS.channelId)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle(title)
            .setContentText(body)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
            .addAction(
                NotificationCompat.Action.Builder(0, "Open", pendingIntent)
                    .setAuthenticationRequired(false)
                    .setShowsUserInterface(true)
                    .build(),
            )
            .build()

        return try {
            NotificationManagerCompat.from(appContext).notify(notificationId, notification)
            true
        } catch (_: SecurityException) {
            false
        }
    }

    fun onPermissionResult(granted: Boolean) {
        val pending = pendingAfterPermissionGrant
        pendingAfterPermissionGrant = null
        if (granted && pending != null) {
            postLocalNow(pending)
        }
    }

    fun cancel(notificationId: Int) {
        try {
            NotificationManagerCompat.from(appContext).cancel(notificationId)
        } catch (_: Exception) {
        }
    }

    /** Cancels all alert notifications while optionally keeping the persistent ForegroundService notification. */
    fun cancelAlertNotifications(keepForegroundServiceId: Int? = null) {
        pendingAfterPermissionGrant = null
        val nm = notificationManager ?: return
        try {
            if (keepForegroundServiceId == null) {
                nm.cancelAll()
            } else {
                for (active in nm.activeNotifications) {
                    if (active.id != keepForegroundServiceId) {
                        nm.cancel(active.tag, active.id)
                    }
                }
            }
        } catch (_: Exception) {
        }
    }

    fun cancelAll() {
        cancelAlertNotifications(keepForegroundServiceId = null)
    }

    private fun postLocalNow(alert: GenericLocalNotification): Boolean {
        if (!hasNotificationPermission()) return false
        ensureChannels()

        val tapIntent = buildOpenActivityIntent(
            hashRoute = alert.hashRoute,
            originSerialized = alert.originSerialized,
            serverId = null,
            tag = alert.tag,
            kind = alert.kind,
            actionOverride = if (alert.kind == NativeNotificationKind.APPROVAL) {
                DeepLinkAction.APPROVAL_OPEN.wireName
            } else {
                null
            },
        )

        val pendingIntent = PendingIntent.getActivity(
            appContext,
            alert.notificationId,
            tapIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val priority = if (alert.kind == NativeNotificationKind.APPROVAL) {
            NotificationCompat.PRIORITY_HIGH
        } else {
            NotificationCompat.PRIORITY_DEFAULT
        }

        val notification = NotificationCompat.Builder(appContext, alert.channel.channelId)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle(alert.title)
            .setContentText(alert.body)
            .setPriority(priority)
            .setCategory(
                if (alert.kind == NativeNotificationKind.APPROVAL) {
                    NotificationCompat.CATEGORY_STATUS
                } else {
                    NotificationCompat.CATEGORY_MESSAGE
                },
            )
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
            .build()

        return try {
            NotificationManagerCompat.from(appContext).notify(alert.notificationId, notification)
            true
        } catch (_: SecurityException) {
            false
        }
    }

    fun buildOpenActivityIntent(
        hashRoute: String,
        originSerialized: String?,
        serverId: String?,
        tag: String?,
        kind: NativeNotificationKind,
        actionOverride: String?,
    ): Intent = Intent(appContext, MainActivity::class.java).apply {
        action = ACTION_OPEN_FROM_NOTIFICATION
        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NEW_TASK
        putExtra(EXTRA_HASH_ROUTE, hashRoute)
        if (originSerialized != null) putExtra(EXTRA_ORIGIN, originSerialized)
        if (serverId != null) putExtra(EXTRA_SERVER_ID, serverId)
        if (tag != null) putExtra(EXTRA_TAG, tag)
        putExtra(EXTRA_KIND, kind.wireValue)
        if (actionOverride != null) putExtra(EXTRA_ACTION_OVERRIDE, actionOverride)
    }

    private fun actionRequestCode(notificationId: Int, actionId: NotificationActionId): Int {
        val salt = when (actionId) {
            NotificationActionId.ALLOW -> 11
            NotificationActionId.DENY -> 23
            NotificationActionId.OPEN -> 37
        }
        return ((notificationId * 31) + salt) and 0x7fffffff
    }

    companion object {
        const val ACTION_OPEN_FROM_NOTIFICATION = "com.shifamily.pocketagent.OPEN_NOTIFICATION"
        const val EXTRA_HASH_ROUTE = "com.shifamily.pocketagent.extra.HASH_ROUTE"
        const val EXTRA_ORIGIN = "com.shifamily.pocketagent.extra.ORIGIN"
        const val EXTRA_SERVER_ID = "com.shifamily.pocketagent.extra.SERVER_ID"
        const val EXTRA_TAG = "com.shifamily.pocketagent.extra.TAG"
        const val EXTRA_KIND = "com.shifamily.pocketagent.extra.KIND"
        const val EXTRA_ACTION_OVERRIDE = "com.shifamily.pocketagent.extra.ACTION_OVERRIDE"

        private const val PREFS_NAME = "pocketagent_notifications_prefs"
        private const val KEY_PERMISSION_REQUESTED = "post_notifications_requested"
    }
}
