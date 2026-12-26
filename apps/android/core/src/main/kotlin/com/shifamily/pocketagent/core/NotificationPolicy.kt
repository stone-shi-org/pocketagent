package com.shifamily.pocketagent.core

/** Importance level for Android NotificationChannels (maps to `NotificationManager.IMPORTANCE_*`). */
enum class NotificationChannelImportance {
    LOW,
    DEFAULT,
    HIGH,
}

/** Android NotificationChannel definitions for PocketAgent local and push notifications. */
enum class NotificationChannelSpec(
    val channelId: String,
    val displayName: String,
    val description: String,
    val importance: NotificationChannelImportance,
) {
    APPROVALS(
        channelId = "pocketagent_approvals",
        displayName = "Approvals",
        description = "Alerts when an agent is waiting for your explicit approval",
        importance = NotificationChannelImportance.HIGH,
    ),
    SESSIONS(
        channelId = "pocketagent_sessions",
        displayName = "Agent Activity",
        description = "Alerts when a turn completes or a session becomes idle",
        importance = NotificationChannelImportance.DEFAULT,
    ),
    CI_BUILDS(
        channelId = "pocketagent_ci_builds",
        displayName = "CI Builds",
        description = "Alerts when watched CI builds pass or fail",
        importance = NotificationChannelImportance.DEFAULT,
    ),
    LIVE_CONNECTION(
        channelId = "pocketagent_live_connection",
        displayName = "Background Live Connection",
        description = "Low-priority status while connected to your PocketAgent server over LAN or Tailscale",
        importance = NotificationChannelImportance.LOW,
    ),
    LIVE_UPDATES(
        channelId = "pocketagent_live_updates",
        displayName = "Live Updates",
        description = "Ongoing progress notifications for running agents and watched CI builds",
        importance = NotificationChannelImportance.DEFAULT,
    );

    val highImportance: Boolean
        get() = importance == NotificationChannelImportance.HIGH
}

/**
 * Privacy-safe, strictly generic local notification ready to post to Android's NotificationManager.
 *
 * Never carries commands, diffs, prompts, transcripts, file paths, or secrets.
 * Tapping opens PocketAgent to [hashRoute] (gated by `AppLockPolicy` + `DeferredUnlockBuffer`);
 * never auto-approves anything.
 */
data class GenericLocalNotification(
    val channel: NotificationChannelSpec,
    val title: String,
    val body: String,
    val hashRoute: String,
    val originSerialized: String,
    val tag: String?,
    val kind: NativeNotificationKind,
    val notificationId: Int,
)

/**
 * Pure JVM policy transforming `BridgeMessage.Notify` payloads into strictly generic
 * Android notification alerts and validating tap-target routes against [OriginGuard].
 */
object NotificationPolicy {
    fun buildGenericAlert(
        payload: NativeNotificationPayload,
        allowedOrigin: Origin,
    ): GenericLocalNotification? {
        val safeHashRoute = DeepLinkRouter.extractHashRoute(payload.url, allowedOrigin = allowedOrigin)
            ?: return null

        val (channel, title, body) = when (payload.kind) {
            NativeNotificationKind.APPROVAL -> Triple(
                NotificationChannelSpec.APPROVALS,
                "PocketAgent — Approval needed",
                "An agent is waiting for your approval. Open PocketAgent to review.",
            )

            NativeNotificationKind.TURN_COMPLETE -> Triple(
                NotificationChannelSpec.SESSIONS,
                "PocketAgent — Turn complete",
                "An agent finished its turn and is waiting for your next prompt.",
            )

            NativeNotificationKind.IDLE -> Triple(
                NotificationChannelSpec.SESSIONS,
                "PocketAgent — Session idle",
                "A terminal session appears to be waiting for input.",
            )

            NativeNotificationKind.INFO -> Triple(
                NotificationChannelSpec.SESSIONS,
                "PocketAgent",
                "New activity in PocketAgent.",
            )
        }

        val stableKey = payload.tag?.takeIf { it.isNotBlank() }
            ?: "${payload.kind.wireValue}:$safeHashRoute"
        val notificationId = (stableKey.hashCode() and 0x7fffffff).let { if (it == 0) 1 else it }

        return GenericLocalNotification(
            channel = channel,
            title = title,
            body = body,
            hashRoute = safeHashRoute,
            originSerialized = allowedOrigin.serialized,
            tag = payload.tag,
            kind = payload.kind,
            notificationId = notificationId,
        )
    }

    /** True on Android 13 (API 33) and newer where `POST_NOTIFICATIONS` is a runtime permission. */
    fun requiresRuntimeNotificationPermission(sdkInt: Int): Boolean = sdkInt >= 33
}
