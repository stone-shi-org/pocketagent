package com.shifamily.pocketagent.bubble

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.os.Build
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import com.shifamily.pocketagent.MainActivity
import com.shifamily.pocketagent.R
import com.shifamily.pocketagent.core.AppLockPolicy
import com.shifamily.pocketagent.core.AttentionApprovalDecision
import com.shifamily.pocketagent.core.AttentionApprovalItem
import com.shifamily.pocketagent.core.AttentionInboxStore
import com.shifamily.pocketagent.core.BubbleApprovalDecision
import com.shifamily.pocketagent.core.BubbleApprovalGateResult
import com.shifamily.pocketagent.core.BubbleApprovalPolicy
import com.shifamily.pocketagent.core.BubbleKind
import com.shifamily.pocketagent.core.BubbleMetadataSanitizer
import com.shifamily.pocketagent.core.BubbleNotificationMetadata
import com.shifamily.pocketagent.core.BubblePinnedChatTarget
import com.shifamily.pocketagent.core.BubbleStateMachine
import com.shifamily.pocketagent.core.DeepLinkAction
import com.shifamily.pocketagent.core.DeepLinkRouter
import com.shifamily.pocketagent.core.NativeNotificationKind
import com.shifamily.pocketagent.core.NotificationChannelSpec
import com.shifamily.pocketagent.core.OriginGuard
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.core.ServerStore
import com.shifamily.pocketagent.notifications.LocalNotificationManager
import com.shifamily.pocketagent.security.AppLockManager
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * Process-scoped coordinator for opt-in Floating Notification Bubbles (`PA-390`).
 *
 * Security & privacy invariants:
 * - Persists ONLY the default-OFF boolean preference in backup-excluded `pocketagent_bubbles_prefs.xml`
 *   (zero transcripts, approvals, tokens, or chat titles persisted).
 * - Uses strictly generic metadata via [BubbleMetadataSanitizer] on Android `NotificationCompat.BubbleMetadata`
 *   and long-lived `ShortcutInfoCompat`.
 * - Strictly gated by [AppLockPolicy] (cancels & redacts immediately when locked).
 * - Never auto-approves; zero timers; every Allow/Deny decision requires explicit human interaction.
 * - Immediately dismisses system bubbles and wipes in-memory state on toggle OFF, App Lock, logout,
 *   server switch, or server deletion.
 */
class BubbleNotificationManager(
    context: Context,
    private val serverStore: ServerStore,
    private val appLockManager: AppLockManager,
    private val localNotificationManager: LocalNotificationManager,
) {
    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val notificationManager =
        appContext.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
    private val stateLock = Any()

    private val activeNotificationIds = LinkedHashSet<Int>()
    private val activeShortcutIds = LinkedHashSet<String>()

    private val _state = MutableStateFlow(
        BubbleStateMachine(
            isEnabled = prefs.getBoolean(KEY_FLOATING_BUBBLES_ENABLED, false),
            isAppLockEnabled = appLockManager.isEnabled,
            isLocked = appLockManager.isLocked,
            isAuthenticated = false,
            activeServerId = serverStore.activeProfile?.id,
            activeOriginSerialized = serverStore.activeProfile?.origin?.serialized,
        ),
    )
    val state: StateFlow<BubbleStateMachine> = _state.asStateFlow()

    val isEnabled: Boolean
        get() = _state.value.isEnabled

    /** True when the OS allows bubbles for this app (best-effort check on API 31+). */
    fun areOsBubblesAllowed(): Boolean {
        val nm = notificationManager ?: return false
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                nm.bubblePreference != NotificationManager.BUBBLE_PREFERENCE_NONE
            } else {
                @Suppress("DEPRECATION")
                nm.areBubblesAllowed()
            }
        } catch (_: Exception) {
            true
        }
    }

    /** Intent opening Android's per-app Bubble settings screen so users can enable system bubbles if disabled. */
    fun buildBubbleSettingsIntent(): Intent =
        Intent(Settings.ACTION_APP_NOTIFICATION_BUBBLE_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, appContext.packageName)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }

    fun setEnabled(enabled: Boolean) {
        prefs.edit().putBoolean(KEY_FLOATING_BUBBLES_ENABLED, enabled).apply()
        val next = synchronized(stateLock) {
            val updated = _state.value.withEnabled(enabled)
            _state.value = updated
            updated
        }
        if (!enabled || next.shouldDismissSystemBubbles) {
            cancelAllSystemBubbles()
        }
    }

    fun onAppLockChanged(isAppLockEnabled: Boolean, isLocked: Boolean) {
        val next = synchronized(stateLock) {
            val updated = _state.value.withAppLockState(
                isAppLockEnabled = isAppLockEnabled,
                isLocked = isLocked,
            )
            _state.value = updated
            updated
        }
        if (isLocked || next.shouldDismissSystemBubbles) {
            cancelAllSystemBubbles()
        }
    }

    fun onAuthenticatedChanged(authenticated: Boolean, profile: ServerProfile?) {
        val currentActive = serverStore.activeProfile
        val currentActiveOrigin = currentActive?.origin?.serialized
        if (profile != null &&
            !BubbleApprovalPolicy.isForActiveServer(
                targetServerId = profile.id,
                targetOriginSerialized = profile.origin?.serialized,
                activeServerId = currentActive?.id,
                activeOriginSerialized = currentActiveOrigin,
            )
        ) {
            return
        }
        val next = synchronized(stateLock) {
            var updated = _state.value
            if (currentActive != null &&
                currentActiveOrigin != null &&
                (updated.activeServerId != currentActive.id ||
                    updated.activeOriginSerialized != currentActiveOrigin)
            ) {
                updated = updated.withActiveServer(currentActive.id, currentActiveOrigin)
            }
            updated = if (currentActive != null && currentActiveOrigin != null) {
                updated.withAuthenticatedForServer(
                    authenticated = authenticated,
                    sourceServerId = currentActive.id,
                    sourceOriginSerialized = currentActiveOrigin,
                )
            } else {
                updated.withAuthenticated(authenticated)
            }
            _state.value = updated
            updated
        }
        if (!authenticated || next.shouldDismissSystemBubbles) {
            cancelAllSystemBubbles()
        }
    }

    fun onActiveProfileChanged(profile: ServerProfile?) {
        val prev = _state.value
        val next = synchronized(stateLock) {
            val updated = _state.value.withActiveServer(
                serverId = profile?.id,
                originSerialized = profile?.origin?.serialized,
            )
            _state.value = updated
            updated
        }
        if (prev.activeServerId != profile?.id ||
            prev.activeOriginSerialized != profile?.origin?.serialized ||
            next.shouldDismissSystemBubbles
        ) {
            cancelAllSystemBubbles()
        }
    }

    fun onServerDeleted(deletedProfileId: String) {
        val next = synchronized(stateLock) {
            val updated = _state.value.onServerDeleted(deletedProfileId)
            _state.value = updated
            updated
        }
        if (next.shouldDismissSystemBubbles || next.activeServerId == null) {
            cancelAllSystemBubbles()
        }
    }

    /**
     * Pops an urgent pending approval into a Floating Notification Bubble (strictly generic metadata,
     * gated by opt-in toggle, App Lock, authentication, and strict active-server matching).
     *
     * Never mutates bubble state or posts a bubble when [profile] does not match the currently
     * active server in [serverStore].
     */
    fun postApprovalBubble(
        item: AttentionApprovalItem,
        profile: ServerProfile? = serverStore.activeProfile,
        autoExpand: Boolean = false,
    ): Boolean {
        val currentActive = serverStore.activeProfile ?: return false
        val currentActiveOrigin = currentActive.origin?.serialized ?: return false
        val target = profile ?: currentActive
        val originGuard = OriginGuard.fromUrlString(target.urlString) ?: return false

        if (!BubbleApprovalPolicy.isForActiveServer(
                targetServerId = target.id,
                targetOriginSerialized = originGuard.allowedOrigin.serialized,
                activeServerId = currentActive.id,
                activeOriginSerialized = currentActiveOrigin,
            )
        ) {
            return false
        }

        val acceptedSnapshot = synchronized(stateLock) {
            var cur = _state.value
            if (cur.activeServerId == null && cur.activeOriginSerialized == null) {
                cur = cur.withActiveServer(currentActive.id, currentActiveOrigin)
            }
            if (!cur.matchesActiveServer(target.id, originGuard.allowedOrigin.serialized)) {
                return false
            }
            val updated = cur.onUrgentApprovalReceived(
                item = item,
                sourceServerId = target.id,
                sourceOriginSerialized = originGuard.allowedOrigin.serialized,
            )
            if (updated === cur) {
                return false
            }
            _state.value = updated
            updated
        }

        val metadata = BubbleMetadataSanitizer.buildApprovalBubbleMetadata(
            isEnabled = acceptedSnapshot.isEnabled,
            isAppLockEnabled = appLockManager.isEnabled,
            isLocked = appLockManager.isLocked,
            isAuthenticated = acceptedSnapshot.isAuthenticated,
            serverId = target.id,
            originGuard = originGuard,
            hashRoute = item.route,
            approvalId = item.approvalId,
            sessionId = item.sessionId,
            hostId = item.hostId,
            autoExpand = autoExpand,
        ) ?: return false

        return postSystemBubble(metadata)
    }

    /**
     * Pins a Pocket Agent chat (or default approvals/chat route for the active server) into an
     * Android Floating Notification Bubble floating over other apps.
     *
     * Never mutates bubble state or posts a bubble when [profile] does not match the currently
     * active server in [serverStore].
     */
    fun pinPocketAgentChatBubble(
        profile: ServerProfile? = serverStore.activeProfile,
        hashRoute: String? = null,
        hostId: String? = null,
        label: String? = null,
        autoExpand: Boolean = true,
    ): Boolean {
        val currentActive = serverStore.activeProfile ?: return false
        val currentActiveOrigin = currentActive.origin?.serialized ?: return false
        val target = profile ?: currentActive
        val originGuard = OriginGuard.fromUrlString(target.urlString) ?: return false

        if (!BubbleApprovalPolicy.isForActiveServer(
                targetServerId = target.id,
                targetOriginSerialized = originGuard.allowedOrigin.serialized,
                activeServerId = currentActive.id,
                activeOriginSerialized = currentActiveOrigin,
            )
        ) {
            return false
        }

        val defaultRoute = if (target.kind == ServerKind.HUB) "#/hub/agents" else "#/agents"
        val resolvedRoute = DeepLinkRouter.normalizeHashRoute(hashRoute ?: defaultRoute) ?: defaultRoute

        val pinnedTarget = BubblePinnedChatTarget(
            serverId = target.id,
            originSerialized = originGuard.allowedOrigin.serialized,
            hashRoute = resolvedRoute,
            hostId = hostId,
            label = BubbleMetadataSanitizer.sanitizeChatLabel(label ?: target.name),
        )

        val acceptedSnapshot = synchronized(stateLock) {
            var cur = _state.value
            if (cur.activeServerId == null && cur.activeOriginSerialized == null) {
                cur = cur.withActiveServer(currentActive.id, currentActiveOrigin)
            }
            if (!cur.matchesActiveServer(target.id, originGuard.allowedOrigin.serialized)) {
                return false
            }
            val updated = cur.onPinPocketAgentChat(pinnedTarget)
            if (updated === cur) {
                return false
            }
            _state.value = updated
            updated
        }

        val metadata = BubbleMetadataSanitizer.buildPinnedChatBubbleMetadata(
            isEnabled = acceptedSnapshot.isEnabled,
            isAppLockEnabled = appLockManager.isEnabled,
            isLocked = appLockManager.isLocked,
            isAuthenticated = acceptedSnapshot.isAuthenticated,
            serverId = target.id,
            originGuard = originGuard,
            hashRoute = pinnedTarget.hashRoute,
            hostId = hostId,
            autoExpand = autoExpand,
        ) ?: return false

        return postSystemBubble(metadata)
    }

    fun syncPendingApprovals(items: List<AttentionApprovalItem>) {
        synchronized(stateLock) {
            _state.value = _state.value.syncPendingApprovals(items)
        }
    }

    fun onApprovalResolved(approvalId: String) {
        val next = synchronized(stateLock) {
            val updated = _state.value.onApprovalResolved(approvalId)
            _state.value = updated
            updated
        }
        if (next.pendingApprovals.isEmpty() && next.pinnedChat == null) {
            val serverId = next.activeServerId
            if (serverId != null) {
                cancelBubbleSlot(BubbleKind.APPROVAL, serverId)
            } else {
                cancelAllSystemBubbles()
            }
        }
    }

    fun switchSurfaceKind(kind: BubbleKind) {
        synchronized(stateLock) {
            _state.value = _state.value.onSwitchSurfaceKind(kind)
        }
    }

    fun dismissAllByUser() {
        synchronized(stateLock) {
            _state.value = _state.value.onUserDismissed()
        }
        cancelAllSystemBubbles()
    }

    /**
     * Evaluates and submits an explicit human Allow/Deny approval decision from [BubbleActivity].
     * Strictly gated by [BubbleApprovalPolicy] and [AppLockPolicy]; zero timers, never auto-approves.
     */
    suspend fun submitExplicitApprovalDecision(
        inboxStore: AttentionInboxStore,
        item: AttentionApprovalItem,
        decision: BubbleApprovalDecision,
        explicitUserAction: Boolean,
    ): BubbleApprovalGateResult {
        val snapshot = _state.value
        val activeProfile = serverStore.activeProfile
        val livePendingIds = buildSet {
            snapshot.pendingApprovals.mapNotNullTo(this) { it.approvalId }
            inboxStore.current.approvals.mapNotNullTo(this) { it.approvalId }
        }
        val gate = BubbleApprovalPolicy.evaluateDecision(
            decision = decision,
            isEnabled = snapshot.isEnabled,
            isAppLockEnabled = appLockManager.isEnabled,
            isLocked = appLockManager.isLocked,
            isAuthenticated = snapshot.isAuthenticated,
            explicitUserAction = explicitUserAction,
            targetServerId = snapshot.activeServerId,
            activeServerId = activeProfile?.id,
            targetOriginSerialized = snapshot.activeOriginSerialized,
            activeOriginSerialized = activeProfile?.origin?.serialized,
            approvalId = item.approvalId,
            pendingApprovalIds = livePendingIds,
        )
        if (gate != BubbleApprovalGateResult.ALLOWED) {
            return gate
        }
        if (decision == BubbleApprovalDecision.OPEN_IN_APP) {
            return BubbleApprovalGateResult.ALLOWED
        }
        val profile = activeProfile ?: return BubbleApprovalGateResult.DENIED_SERVER_MISMATCH
        val inboxDecision = when (decision) {
            BubbleApprovalDecision.ALLOW -> AttentionApprovalDecision.ALLOW
            BubbleApprovalDecision.DENY -> AttentionApprovalDecision.DENY
            BubbleApprovalDecision.OPEN_IN_APP -> return BubbleApprovalGateResult.ALLOWED
        }
        val outcome = inboxStore.resolveApproval(
            itemId = item.id,
            decision = inboxDecision,
            explicitUserAction = true,
            profile = profile,
        )
        return when (outcome) {
            is com.shifamily.pocketagent.core.AttentionApprovalActionOutcome.Resolved,
            is com.shifamily.pocketagent.core.AttentionApprovalActionOutcome.AlreadyResolved,
            -> {
                item.approvalId?.let { onApprovalResolved(it) }
                BubbleApprovalGateResult.ALLOWED
            }

            is com.shifamily.pocketagent.core.AttentionApprovalActionOutcome.RequiresInApp ->
                BubbleApprovalGateResult.DENIED_REQUIRES_IN_APP

            com.shifamily.pocketagent.core.AttentionApprovalActionOutcome.DeniedWhileLocked ->
                BubbleApprovalGateResult.DENIED_LOCKED

            com.shifamily.pocketagent.core.AttentionApprovalActionOutcome.RequiresExplicitUserAction ->
                BubbleApprovalGateResult.DENIED_NOT_EXPLICIT

            com.shifamily.pocketagent.core.AttentionApprovalActionOutcome.NeedsReauth ->
                BubbleApprovalGateResult.DENIED_SIGNED_OUT

            com.shifamily.pocketagent.core.AttentionApprovalActionOutcome.NotPending,
            com.shifamily.pocketagent.core.AttentionApprovalActionOutcome.StaleGeneration,
            is com.shifamily.pocketagent.core.AttentionApprovalActionOutcome.Failed,
            -> BubbleApprovalGateResult.DENIED_NOT_PENDING
        }
    }

    private fun postSystemBubble(metadata: BubbleNotificationMetadata): Boolean {
        if (!localNotificationManager.hasNotificationPermission()) return false
        if (!AppLockPolicy.allowsFloatingBubble(appLockManager.isEnabled, appLockManager.isLocked)) {
            return false
        }
        localNotificationManager.ensureChannels()

        val bubbleIcon = createAdaptiveBubbleIcon(metadata.bubbleKind)
        val person = Person.Builder()
            .setName(metadata.personName)
            .setImportant(true)
            .setIcon(bubbleIcon)
            .build()

        val bubbleIntent = Intent(appContext, BubbleActivity::class.java).apply {
            action = ACTION_OPEN_BUBBLE
            putExtra(EXTRA_BUBBLE_KIND, metadata.bubbleKind.wireValue)
            putExtra(EXTRA_SERVER_ID, metadata.serverId)
            putExtra(EXTRA_ORIGIN, metadata.originSerialized)
            putExtra(EXTRA_HASH_ROUTE, metadata.hashRoute)
            metadata.approvalId?.let { putExtra(EXTRA_APPROVAL_ID, it) }
            metadata.sessionId?.let { putExtra(EXTRA_SESSION_ID, it) }
            metadata.hostId?.let { putExtra(EXTRA_HOST_ID, it) }
        }

        // Android 12+ (API 31+) REQUIRES FLAG_MUTABLE on BubbleMetadata PendingIntents.
        val bubblePendingIntent = PendingIntent.getActivity(
            appContext,
            metadata.notificationId,
            bubbleIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
        )

        val shortcut = ShortcutInfoCompat.Builder(appContext, metadata.shortcutId)
            .setLongLived(true)
            .setShortLabel(metadata.personName)
            .setPerson(person)
            .setIcon(bubbleIcon)
            .setIntent(
                Intent(appContext, MainActivity::class.java).apply {
                    action = Intent.ACTION_VIEW
                },
            )
            .build()

        try {
            ShortcutManagerCompat.pushDynamicShortcut(appContext, shortcut)
        } catch (_: Exception) {
        }

        val bubbleMetadata = NotificationCompat.BubbleMetadata.Builder(bubblePendingIntent, bubbleIcon)
            .setDesiredHeight(metadata.desiredHeightDp)
            .setAutoExpandBubble(metadata.autoExpandBubble)
            .setSuppressNotification(metadata.suppressNotification)
            .build()

        val openMainIntent = localNotificationManager.buildOpenActivityIntent(
            hashRoute = metadata.hashRoute,
            originSerialized = metadata.originSerialized,
            serverId = metadata.serverId,
            tag = metadata.shortcutId,
            kind = if (metadata.bubbleKind == BubbleKind.APPROVAL) {
                NativeNotificationKind.APPROVAL
            } else {
                NativeNotificationKind.INFO
            },
            actionOverride = if (metadata.bubbleKind == BubbleKind.APPROVAL) {
                DeepLinkAction.OPEN_INBOX.wireName
            } else {
                null
            },
        )
        val contentPendingIntent = PendingIntent.getActivity(
            appContext,
            metadata.notificationId xor 0x17A9,
            openMainIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val publicPlaceholder = NotificationCompat.Builder(appContext, NotificationChannelSpec.BUBBLES.channelId)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle("PocketAgent")
            .setContentText("New notification")
            .build()

        val messagingStyle = NotificationCompat.MessagingStyle(person)
            .setConversationTitle(metadata.title)
            .addMessage(metadata.body, System.currentTimeMillis(), person)

        val notification = NotificationCompat.Builder(appContext, NotificationChannelSpec.BUBBLES.channelId)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle(metadata.title)
            .setContentText(metadata.body)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(publicPlaceholder)
            .setShortcutId(metadata.shortcutId)
            .addPerson(person)
            .setStyle(messagingStyle)
            .setBubbleMetadata(bubbleMetadata)
            .setContentIntent(contentPendingIntent)
            .setAutoCancel(true)
            .build()

        return try {
            NotificationManagerCompat.from(appContext).notify(metadata.notificationId, notification)
            synchronized(stateLock) {
                activeNotificationIds.add(metadata.notificationId)
                activeShortcutIds.add(metadata.shortcutId)
            }
            true
        } catch (_: SecurityException) {
            false
        }
    }

    private fun cancelBubbleSlot(kind: BubbleKind, serverId: String) {
        val notifId = BubbleMetadataSanitizer.bubbleNotificationId(kind, serverId)
        val shortcutId = BubbleMetadataSanitizer.opaqueShortcutId(kind, serverId)
        try {
            NotificationManagerCompat.from(appContext).cancel(notifId)
        } catch (_: Exception) {
        }
        try {
            ShortcutManagerCompat.removeLongLivedShortcuts(appContext, listOf(shortcutId))
        } catch (_: Exception) {
        }
        synchronized(stateLock) {
            activeNotificationIds.remove(notifId)
            activeShortcutIds.remove(shortcutId)
        }
    }

    fun cancelAllSystemBubbles() {
        val notifIds: List<Int>
        val shortcutIds: List<String>
        synchronized(stateLock) {
            notifIds = activeNotificationIds.toList()
            shortcutIds = activeShortcutIds.toList()
            activeNotificationIds.clear()
            activeShortcutIds.clear()
        }
        val nmCompat = NotificationManagerCompat.from(appContext)
        for (id in notifIds) {
            try {
                nmCompat.cancel(id)
            } catch (_: Exception) {
            }
        }
        // Also sweep any active bubble notifications posted on the BUBBLES channel (e.g. across process restart).
        try {
            notificationManager?.activeNotifications?.forEach { sbn ->
                if (sbn.notification.channelId == NotificationChannelSpec.BUBBLES.channelId) {
                    notificationManager.cancel(sbn.tag, sbn.id)
                }
            }
        } catch (_: Exception) {
        }
        if (shortcutIds.isNotEmpty()) {
            try {
                ShortcutManagerCompat.removeLongLivedShortcuts(appContext, shortcutIds)
            } catch (_: Exception) {
            }
        }
    }

    private fun createAdaptiveBubbleIcon(kind: BubbleKind): IconCompat {
        val sizePx = 108
        val bitmap = Bitmap.createBitmap(sizePx, sizePx, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        val bgColor = when (kind) {
            BubbleKind.APPROVAL -> 0xFFDC2626.toInt() // Urgent approval red
            BubbleKind.POCKET_AGENT_CHAT -> 0xFF2563EB.toInt() // PocketAgent accent blue
        }
        canvas.drawColor(bgColor)
        val ringPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = 0xFFFFFFFF.toInt()
            style = Paint.Style.STROKE
            strokeWidth = 7f
        }
        val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = 0xFFFFFFFF.toInt()
            style = Paint.Style.FILL
        }
        val cx = sizePx / 2f
        val cy = sizePx / 2f
        canvas.drawCircle(cx, cy, 24f, ringPaint)
        canvas.drawCircle(cx, cy, 9f, fillPaint)
        return IconCompat.createWithAdaptiveBitmap(bitmap)
    }

    companion object {
        const val PREFS_NAME = "pocketagent_bubbles_prefs"
        private const val KEY_FLOATING_BUBBLES_ENABLED = "floating_bubbles_enabled"

        const val ACTION_OPEN_BUBBLE = "com.shifamily.pocketagent.OPEN_BUBBLE"
        const val EXTRA_BUBBLE_KIND = "com.shifamily.pocketagent.extra.BUBBLE_KIND"
        const val EXTRA_SERVER_ID = "com.shifamily.pocketagent.extra.BUBBLE_SERVER_ID"
        const val EXTRA_ORIGIN = "com.shifamily.pocketagent.extra.BUBBLE_ORIGIN"
        const val EXTRA_HASH_ROUTE = "com.shifamily.pocketagent.extra.BUBBLE_HASH_ROUTE"
        const val EXTRA_APPROVAL_ID = "com.shifamily.pocketagent.extra.BUBBLE_APPROVAL_ID"
        const val EXTRA_SESSION_ID = "com.shifamily.pocketagent.extra.BUBBLE_SESSION_ID"
        const val EXTRA_HOST_ID = "com.shifamily.pocketagent.extra.BUBBLE_HOST_ID"
    }
}
