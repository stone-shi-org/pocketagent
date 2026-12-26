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
import com.shifamily.pocketagent.core.GenericLocalNotification
import com.shifamily.pocketagent.core.NativeNotificationKind
import com.shifamily.pocketagent.core.NativeNotificationPayload
import com.shifamily.pocketagent.core.NotificationChannelSpec
import com.shifamily.pocketagent.core.NotificationPolicy
import com.shifamily.pocketagent.core.Origin

/**
 * Local notification bridge (`capabilities.localNotify`) backed by Android Notification Channels.
 *
 * Security & privacy invariants:
 * - Strictly generic alert text from [NotificationPolicy.buildGenericAlert] — zero commands,
 *   diffs, prompts, transcripts, file paths, or secrets ever enter Android notifications.
 * - Never auto-approves anything: tapping opens [MainActivity] with a validated relative `#/...`
 *   hash route (deferred via `DeferredUnlockBuffer` whenever App Lock is active).
 * - Checks and requests `POST_NOTIFICATIONS` once on Android 13 (API 33+) without nagging.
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
            val importance = if (spec.highImportance) {
                NotificationManager.IMPORTANCE_HIGH
            } else {
                NotificationManager.IMPORTANCE_DEFAULT
            }
            val channel = NotificationChannel(spec.channelId, spec.displayName, importance).apply {
                description = spec.description
                lockscreenVisibility = NotificationCompat.VISIBILITY_PRIVATE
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
     * Posts a generic local notification for `payload` after validating its route against `serverOrigin`.
     *
     * If `POST_NOTIFICATIONS` is not yet granted on API 33+, invokes `requestPermissionOnce`
     * (at most once) and holds the latest alert to post immediately if granted.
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

        return postNow(genericAlert)
    }

    fun onPermissionResult(granted: Boolean) {
        val pending = pendingAfterPermissionGrant
        pendingAfterPermissionGrant = null
        if (granted && pending != null) {
            postNow(pending)
        }
    }

    fun cancelAll() {
        pendingAfterPermissionGrant = null
        try {
            NotificationManagerCompat.from(appContext).cancelAll()
        } catch (_: Exception) {
        }
    }

    private fun postNow(alert: GenericLocalNotification): Boolean {
        if (!hasNotificationPermission()) return false
        ensureChannels()

        val tapIntent = Intent(appContext, MainActivity::class.java).apply {
            action = ACTION_OPEN_FROM_NOTIFICATION
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(EXTRA_HASH_ROUTE, alert.hashRoute)
            putExtra(EXTRA_ORIGIN, alert.originSerialized)
            if (alert.tag != null) putExtra(EXTRA_TAG, alert.tag)
            putExtra(EXTRA_KIND, alert.kind.wireValue)
        }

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

    companion object {
        const val ACTION_OPEN_FROM_NOTIFICATION = "com.shifamily.pocketagent.OPEN_NOTIFICATION"
        const val EXTRA_HASH_ROUTE = "com.shifamily.pocketagent.extra.HASH_ROUTE"
        const val EXTRA_ORIGIN = "com.shifamily.pocketagent.extra.ORIGIN"
        const val EXTRA_TAG = "com.shifamily.pocketagent.extra.TAG"
        const val EXTRA_KIND = "com.shifamily.pocketagent.extra.KIND"

        private const val PREFS_NAME = "pocketagent_notifications_prefs"
        private const val KEY_PERMISSION_REQUESTED = "post_notifications_requested"
    }
}
