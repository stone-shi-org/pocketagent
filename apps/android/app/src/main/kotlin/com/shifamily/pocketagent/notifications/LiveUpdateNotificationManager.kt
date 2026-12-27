package com.shifamily.pocketagent.notifications

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Build
import android.provider.Settings
import androidx.annotation.RequiresApi
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import com.shifamily.pocketagent.PocketAgentApplication
import com.shifamily.pocketagent.R
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.DeepLinkAction
import com.shifamily.pocketagent.core.LiveActivityEndRequest
import com.shifamily.pocketagent.core.LiveActivityPhase
import com.shifamily.pocketagent.core.LiveActivityStreamEvent
import com.shifamily.pocketagent.core.LiveActivitySyncRequest
import com.shifamily.pocketagent.core.LiveUpdateCoalescer
import com.shifamily.pocketagent.core.LiveUpdateCommand
import com.shifamily.pocketagent.core.LiveUpdateNotificationModel
import com.shifamily.pocketagent.core.NativeNotificationKind
import com.shifamily.pocketagent.core.NotificationChannelSpec
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.security.AppLockManager

/**
 * Renders Android 16/17 promoted Live Update ongoing notifications (`Notification.ProgressStyle`
 * on API 36+, graceful standard progress notification fallback on API 31-35) from BOTH:
 * - Web bridge updates (`apps/web/src/agent/live-activity.ts` -> `syncLiveActivity` / `endLiveActivity`)
 * - Foreground SSE `event: live-activity` frames (`PushEventsForegroundService`).
 *
 * Security & privacy invariants (PA-372):
 * - Fixed generic titles ONLY (`Coding Agent`, `Pocket Agent`, `CI Build`) and fixed generic
 *   status strings — zero prompts, commands, transcripts, repo/branch names, or file paths.
 * - Capped at 4 concurrent active CI activities via [LiveUpdateCoalescer].
 * - Cleared immediately on completion, App Lock engage, logout, or server switch/delete.
 * - Never auto-approves anything; taps open `MainActivity` gated by `AppLockPolicy`.
 */
class LiveUpdateNotificationManager(
    context: Context,
    private val appLockManager: AppLockManager,
    private val localNotificationManager: LocalNotificationManager,
) {
    private val appContext = context.applicationContext
    private val notificationManager =
        appContext.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
    private val lock = Any()
    private val coalescer = LiveUpdateCoalescer()

    fun onBridgeSync(request: LiveActivitySyncRequest, serverOrigin: Origin?) {
        if (AppLockPolicy.shouldSuspendLiveUpdates(appLockManager.isEnabled, appLockManager.isLocked)) {
            clearAll()
            return
        }
        val commands = synchronized(lock) {
            coalescer.onBridgeSync(request)
        }
        applyCommands(commands, serverOrigin)
    }

    fun onBridgeEnd(request: LiveActivityEndRequest) {
        val commands = synchronized(lock) {
            coalescer.onBridgeEnd(request)
        }
        applyCommands(commands, serverOrigin = null)
    }

    fun onSseLiveActivity(event: LiveActivityStreamEvent, serverOrigin: Origin?) {
        if (AppLockPolicy.shouldSuspendLiveUpdates(appLockManager.isEnabled, appLockManager.isLocked)) {
            clearAll()
            return
        }
        val commands = synchronized(lock) {
            coalescer.onSseLiveActivity(event)
        }
        applyCommands(commands, serverOrigin)
    }

    fun onUserDismissed(trackingKey: String) {
        synchronized(lock) {
            coalescer.onUserDismissed(trackingKey)
        }
    }

    fun clearAll() {
        val commands = synchronized(lock) {
            coalescer.clearAll()
        }
        applyCommands(commands, serverOrigin = null)
    }

    fun activeCount(): Int = synchronized(lock) { coalescer.activeCount() }

    /** True on Android 16+ (API 36+) when the system permits promoted Live Updates for this app. */
    fun canPostPromotedNotifications(): Boolean {
        if (Build.VERSION.SDK_INT < 36) return false
        return try {
            notificationManager?.canPostPromotedNotifications() == true
        } catch (_: Exception) {
            false
        }
    }

    /** Opens system Live Update promotion settings on Android 16+ (API 36+). */
    fun buildPromotionSettingsIntent(): Intent? {
        if (Build.VERSION.SDK_INT < 36) return null
        return Intent(Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, appContext.packageName)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
    }

    private fun applyCommands(commands: List<LiveUpdateCommand>, serverOrigin: Origin?) {
        if (commands.isEmpty()) return
        for (cmd in commands) {
            when (cmd) {
                is LiveUpdateCommand.Upsert -> postLiveUpdate(cmd.model, serverOrigin)
                is LiveUpdateCommand.Cancel -> localNotificationManager.cancel(cmd.notificationId)
            }
        }
    }

    private fun postLiveUpdate(model: LiveUpdateNotificationModel, serverOrigin: Origin?) {
        if (!localNotificationManager.hasNotificationPermission()) return
        localNotificationManager.ensureChannels()

        val tapIntent = localNotificationManager.buildOpenActivityIntent(
            hashRoute = model.deepLinkHash,
            originSerialized = serverOrigin?.serialized,
            serverId = null,
            tag = "live-${model.trackingKey}",
            kind = if (model.phase == LiveActivityPhase.WAITING_APPROVAL) {
                NativeNotificationKind.APPROVAL
            } else {
                NativeNotificationKind.INFO
            },
            actionOverride = if (model.phase == LiveActivityPhase.WAITING_APPROVAL) {
                DeepLinkAction.APPROVAL_OPEN.wireName
            } else {
                null
            },
        )
        val tapPendingIntent = PendingIntent.getActivity(
            appContext,
            model.notificationId,
            tapIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val dismissIntent = Intent(appContext, LiveUpdateDismissReceiver::class.java).apply {
            action = LiveUpdateDismissReceiver.ACTION_DISMISSED
            putExtra(LiveUpdateDismissReceiver.EXTRA_TRACKING_KEY, model.trackingKey)
        }
        val dismissPendingIntent = PendingIntent.getBroadcast(
            appContext,
            (model.notificationId xor 0x1a2b3c) and 0x7fffffff,
            dismissIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val notification = if (Build.VERSION.SDK_INT >= 36) {
            buildPromotedProgressStyleNotificationApi36(
                model = model,
                tapPendingIntent = tapPendingIntent,
                dismissPendingIntent = dismissPendingIntent,
            )
        } else {
            buildFallbackProgressNotification(
                model = model,
                tapPendingIntent = tapPendingIntent,
                dismissPendingIntent = dismissPendingIntent,
            )
        }

        try {
            NotificationManagerCompat.from(appContext).notify(model.notificationId, notification)
        } catch (_: SecurityException) {
        }
    }

    @RequiresApi(36)
    private fun buildPromotedProgressStyleNotificationApi36(
        model: LiveUpdateNotificationModel,
        tapPendingIntent: PendingIntent,
        dismissPendingIntent: PendingIntent,
    ): Notification {
        val accentColor = when (model.phase) {
            LiveActivityPhase.WAITING_APPROVAL -> COLOR_AMBER
            LiveActivityPhase.FAILED -> COLOR_RED
            LiveActivityPhase.PASSED, LiveActivityPhase.COMPLETED -> COLOR_GREEN
            else -> COLOR_BLUE
        }

        val progressStyle = Notification.ProgressStyle()
            .setStyledByProgress(true)
            .setProgressSegments(
                listOf(
                    Notification.ProgressStyle.Segment(100).setColor(accentColor),
                ),
            )

        val pct = model.progressPct
        if (model.phase == LiveActivityPhase.WAITING_APPROVAL) {
            progressStyle
                .setProgressIndeterminate(false)
                .setProgress(50)
                .setProgressPoints(
                    listOf(
                        Notification.ProgressStyle.Point(50).setColor(COLOR_AMBER),
                    ),
                )
        } else if (pct != null) {
            progressStyle
                .setProgressIndeterminate(false)
                .setProgress(pct.coerceIn(0, 100))
        } else {
            progressStyle.setProgressIndeterminate(true)
        }

        val publicPlaceholder = Notification.Builder(appContext, NotificationChannelSpec.LIVE_UPDATES.channelId)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle("PocketAgent")
            .setContentText("Activity in progress")
            .build()

        val builder = Notification.Builder(appContext, NotificationChannelSpec.LIVE_UPDATES.channelId)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle(model.title)
            .setContentText(model.statusText)
            .setSubText("PocketAgent")
            .setStyle(progressStyle)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setColorized(false) // Required for Live Update promotion on Android 16/17.
            .setCategory(Notification.CATEGORY_PROGRESS)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setPublicVersion(publicPlaceholder)
            .setContentIntent(tapPendingIntent)
            .setDeleteIntent(dismissPendingIntent)
            .setShortCriticalText(model.shortCriticalText)

        // Request Android 16/17 Live Update promotion (lock screen, top of shade, status chip).
        builder.extras.putBoolean(Notification.EXTRA_REQUEST_PROMOTED_ONGOING, true)

        val startedMs = model.startedAtEpochMs
        if (startedMs != null && startedMs > 0L) {
            builder
                .setWhen(startedMs)
                .setShowWhen(true)
                .setUsesChronometer(true)
        }

        return builder.build()
    }

    private fun buildFallbackProgressNotification(
        model: LiveUpdateNotificationModel,
        tapPendingIntent: PendingIntent,
        dismissPendingIntent: PendingIntent,
    ): Notification {
        val publicPlaceholder = NotificationCompat.Builder(appContext, NotificationChannelSpec.LIVE_UPDATES.channelId)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle("PocketAgent")
            .setContentText("Activity in progress")
            .build()

        val builder = NotificationCompat.Builder(appContext, NotificationChannelSpec.LIVE_UPDATES.channelId)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle(model.title)
            .setContentText(model.statusText)
            .setSubText("PocketAgent")
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(publicPlaceholder)
            .setContentIntent(tapPendingIntent)
            .setDeleteIntent(dismissPendingIntent)
            .setProgress(100, model.progressPct ?: 0, model.isIndeterminate)

        val startedMs = model.startedAtEpochMs
        if (startedMs != null && startedMs > 0L) {
            builder
                .setWhen(startedMs)
                .setShowWhen(true)
                .setUsesChronometer(true)
        }

        return builder.build()
    }

    companion object {
        private const val COLOR_BLUE = 0xFF2563EB.toInt()
        private const val COLOR_AMBER = 0xFFD97706.toInt()
        private const val COLOR_GREEN = 0xFF16A34A.toInt()
        private const val COLOR_RED = 0xFFDC2626.toInt()
    }
}

/** Non-exported receiver tracking user swipe-dismissal of Live Update notifications. */
class LiveUpdateDismissReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent?.action != ACTION_DISMISSED) return
        val key = intent.getStringExtra(EXTRA_TRACKING_KEY) ?: return
        val app = context.applicationContext as? PocketAgentApplication ?: return
        app.liveUpdateNotificationManager.onUserDismissed(key)
    }

    companion object {
        const val ACTION_DISMISSED = "com.shifamily.pocketagent.action.LIVE_UPDATE_DISMISSED"
        const val EXTRA_TRACKING_KEY = "com.shifamily.pocketagent.extra.LIVE_UPDATE_KEY"
    }
}
