package com.shifamily.pocketagent.core

import java.security.MessageDigest

/** Kind of floating Android system Bubble managed by PocketAgent (`PA-390`). */
enum class BubbleKind(val wireValue: String) {
    APPROVAL("approval"),
    POCKET_AGENT_CHAT("chat");

    companion object {
        fun fromWire(raw: String?): BubbleKind? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

/** Explicit reason a Floating Bubble was dismissed and its in-memory state wiped. */
enum class BubbleDismissReason(val wireValue: String) {
    TOGGLE_DISABLED("toggle-disabled"),
    APP_LOCKED("app-locked"),
    LOGGED_OUT("logged-out"),
    SERVER_SWITCHED("server-switched"),
    SERVER_DELETED("server-deleted"),
    ALL_APPROVALS_RESOLVED("all-approvals-resolved"),
    USER_DISMISSED("user-dismissed"),
}

/**
 * Effective presentation mode of `BubbleActivity`.
 *
 * Security invariants:
 * - While App Lock is active, ALWAYS resolves to [REDACTED_LOCKED] with zero
 *   approval details, zero chat content, and all interactive approval buttons disabled.
 * - While disabled or signed out, resolves to [DISABLED] / [SIGNED_OUT] and signals
 *   immediate dismissal.
 */
enum class BubbleSurfaceMode {
    DISABLED,
    REDACTED_LOCKED,
    SIGNED_OUT,
    APPROVAL_TRIAGE,
    PINNED_CHAT,
}

/** Explicit human actions supported inside the Floating Approval Bubble (zero timers, never auto-approves). */
enum class BubbleApprovalDecision(val wireValue: String) {
    ALLOW("allow"),
    DENY("deny"),
    OPEN_IN_APP("open-in-app"),
}

/** Fail-closed gate outcome for an approval decision attempted from a Floating Bubble. */
enum class BubbleApprovalGateResult {
    ALLOWED,
    DENIED_LOCKED,
    DENIED_DISABLED,
    DENIED_NOT_EXPLICIT,
    DENIED_SIGNED_OUT,
    DENIED_SERVER_MISMATCH,
    DENIED_NOT_PENDING,
    DENIED_REQUIRES_IN_APP,
}

/** Strictly memory-only pinned Pocket Agent chat target bound to a single server & origin. */
data class BubblePinnedChatTarget(
    val serverId: String,
    val originSerialized: String,
    val hashRoute: String,
    val hostId: String? = null,
    val label: String = "Pocket Agent",
)

/**
 * Strictly generic, zero-secret metadata attached to Android `NotificationCompat.BubbleMetadata`
 * and its backing long-lived `ShortcutInfoCompat`.
 *
 * Never carries commands, diffs, prompts, transcripts, cookies, tokens, or file paths.
 */
data class BubbleNotificationMetadata(
    val bubbleKind: BubbleKind,
    val shortcutId: String,
    val notificationId: Int,
    val channel: NotificationChannelSpec,
    val title: String,
    val body: String,
    val personName: String,
    val desiredHeightDp: Int,
    val autoExpandBubble: Boolean,
    val suppressNotification: Boolean,
    val serverId: String,
    val originSerialized: String,
    val hashRoute: String,
    val approvalId: String? = null,
    val sessionId: String? = null,
    val hostId: String? = null,
)

/** Constants and strict sanitizers enforcing zero-secret metadata on Android Bubbles (`PA-390`). */
object BubbleMetadataSanitizer {
    const val DEFAULT_BUBBLE_DESIRED_HEIGHT_DP: Int = 600
    const val MAX_PENDING_BUBBLE_APPROVALS: Int = 20
    const val MAX_CHAT_LABEL_CODE_POINTS: Int = 40

    const val GENERIC_APPROVAL_TITLE: String = "PocketAgent — Approval needed"
    const val GENERIC_APPROVAL_BODY: String = "Open bubble to review and explicitly allow or deny."
    const val GENERIC_APPROVAL_PERSON: String = "PocketAgent Approvals"

    const val GENERIC_CHAT_TITLE: String = "PocketAgent — Pinned Chat"
    const val GENERIC_CHAT_BODY: String = "Floating Pocket Agent overlay."
    const val GENERIC_CHAT_PERSON: String = "Pocket Agent"

    const val REDACTED_LOCKED_TITLE: String = "PocketAgent Locked"
    const val REDACTED_LOCKED_BODY: String = "Unlock PocketAgent to review approvals or chat."

    private val disallowedSecretPatterns = listOf(
        Regex("(?i)\\b(bearer|basic)\\s+[a-z0-9._~+/=-]{8,}"),
        Regex("(?i)\\b(cookie|set-cookie|authorization|x-api-key|api[_-]?key|password|passwd|secret|token)\\s*[:=]"),
        Regex("(?i)pah_[a-z0-9_-]{8,}"),
        Regex("-----BEGIN\\s+[A-Z0-9 ]+-----"),
        Regex("eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}"),
        Regex("(?m)(^|\\s)(/etc/|/home/|/Users/|/var/|C:\\\\)"),
    )

    /** Returns true if [raw] looks like a credential, token, PEM block, JWT, or filesystem path. */
    fun containsDisallowedSecretPattern(raw: String): Boolean {
        if (raw.isEmpty()) return false
        return disallowedSecretPatterns.any { it.containsMatchIn(raw) }
    }

    /**
     * Produces a short, safe in-bubble chat label (never placed in system notification metadata).
     * Strips control chars, rejects secret-like strings, and caps to [MAX_CHAT_LABEL_CODE_POINTS].
     */
    fun sanitizeChatLabel(raw: String?): String {
        if (raw.isNullOrBlank()) return GENERIC_CHAT_PERSON
        val collapsed = raw
            .replace(Regex("[\\r\\n\\t\\u0000-\\u001f\\u007f-\\u009f]+"), " ")
            .trim()
        if (collapsed.isEmpty() || containsDisallowedSecretPattern(collapsed)) {
            return GENERIC_CHAT_PERSON
        }
        val sb = StringBuilder()
        var count = 0
        var i = 0
        while (i < collapsed.length && count < MAX_CHAT_LABEL_CODE_POINTS) {
            val cp = collapsed.codePointAt(i)
            val step = Character.charCount(cp)
            if (Character.isValidCodePoint(cp) && cp !in 0xD800..0xDFFF) {
                sb.appendCodePoint(cp)
                count += 1
            }
            i += step
        }
        val out = sb.toString().trim()
        return if (out.isEmpty()) GENERIC_CHAT_PERSON else out
    }

    /** Derives an opaque, deterministic, ASCII-only Android Bubble shortcut ID. */
    fun opaqueShortcutId(kind: BubbleKind, serverId: String): String {
        val digest = sha256Hex("${kind.wireValue}:$serverId").take(16)
        return "pa_bubble_${kind.wireValue}_$digest"
    }

    /** Stable notification ID dedicated to a server's bubble slot (never collides with foreground service IDs). */
    fun bubbleNotificationId(kind: BubbleKind, serverId: String): Int {
        val raw = ("bubble:${kind.wireValue}:$serverId").hashCode() and 0x00ffffff
        val base = when (kind) {
            BubbleKind.APPROVAL -> 0x41000000
            BubbleKind.POCKET_AGENT_CHAT -> 0x42000000
        }
        return base or (if (raw == 0) 1 else raw)
    }

    /**
     * Builds strictly generic [BubbleNotificationMetadata] for an urgent pending approval.
     *
     * Returns `null` (fail-closed) whenever bubbles are disabled, App Lock is active,
     * the user is signed out, or any routing/origin/ID invariant fails.
     */
    fun buildApprovalBubbleMetadata(
        isEnabled: Boolean,
        isAppLockEnabled: Boolean,
        isLocked: Boolean,
        isAuthenticated: Boolean,
        serverId: String,
        originGuard: OriginGuard?,
        hashRoute: String,
        approvalId: String?,
        sessionId: String?,
        hostId: String? = null,
        autoExpand: Boolean = false,
    ): BubbleNotificationMetadata? {
        if (!isEnabled || !isAuthenticated) return null
        if (!AppLockPolicy.allowsFloatingBubble(isAppLockEnabled = isAppLockEnabled, isAppLocked = isLocked)) {
            return null
        }
        if (originGuard == null) return null
        val safeServerId = serverId.trim()
        if (!NativeChromeValidator.isValidOpaqueId(safeServerId)) return null
        val safeHash = DeepLinkRouter.normalizeHashRoute(hashRoute) ?: return null
        if (NativeChromeValidator.containsSensitiveQueryParameter(safeHash)) return null
        val safeApprovalId = approvalId?.trim()?.takeIf { it.isNotEmpty() }?.also {
            if (!NativeChromeValidator.isValidOpaqueId(it)) return null
        }
        val safeSessionId = sessionId?.trim()?.takeIf { it.isNotEmpty() }?.also {
            if (!NativeChromeValidator.isValidOpaqueId(it)) return null
        }
        val safeHostId = hostId?.trim()?.takeIf { it.isNotEmpty() }?.also {
            if (!NativeChromeValidator.isValidOpaqueId(it)) return null
        }

        return BubbleNotificationMetadata(
            bubbleKind = BubbleKind.APPROVAL,
            shortcutId = opaqueShortcutId(BubbleKind.APPROVAL, safeServerId),
            notificationId = bubbleNotificationId(BubbleKind.APPROVAL, safeServerId),
            channel = NotificationChannelSpec.BUBBLES,
            title = GENERIC_APPROVAL_TITLE,
            body = GENERIC_APPROVAL_BODY,
            personName = GENERIC_APPROVAL_PERSON,
            desiredHeightDp = DEFAULT_BUBBLE_DESIRED_HEIGHT_DP,
            autoExpandBubble = autoExpand,
            suppressNotification = false,
            serverId = safeServerId,
            originSerialized = originGuard.allowedOrigin.serialized,
            hashRoute = safeHash,
            approvalId = safeApprovalId,
            sessionId = safeSessionId,
            hostId = safeHostId,
        )
    }

    /**
     * Builds strictly generic [BubbleNotificationMetadata] for a pinned Pocket Agent chat overlay.
     *
     * Returns `null` (fail-closed) whenever bubbles are disabled, App Lock is active,
     * the user is signed out, or any routing/origin/ID invariant fails.
     */
    fun buildPinnedChatBubbleMetadata(
        isEnabled: Boolean,
        isAppLockEnabled: Boolean,
        isLocked: Boolean,
        isAuthenticated: Boolean,
        serverId: String,
        originGuard: OriginGuard?,
        hashRoute: String,
        hostId: String? = null,
        autoExpand: Boolean = true,
    ): BubbleNotificationMetadata? {
        if (!isEnabled || !isAuthenticated) return null
        if (!AppLockPolicy.allowsFloatingBubble(isAppLockEnabled = isAppLockEnabled, isAppLocked = isLocked)) {
            return null
        }
        if (originGuard == null) return null
        val safeServerId = serverId.trim()
        if (!NativeChromeValidator.isValidOpaqueId(safeServerId)) return null
        val safeHash = DeepLinkRouter.normalizeHashRoute(hashRoute) ?: return null
        if (NativeChromeValidator.containsSensitiveQueryParameter(safeHash)) return null
        val safeHostId = hostId?.trim()?.takeIf { it.isNotEmpty() }?.also {
            if (!NativeChromeValidator.isValidOpaqueId(it)) return null
        }

        return BubbleNotificationMetadata(
            bubbleKind = BubbleKind.POCKET_AGENT_CHAT,
            shortcutId = opaqueShortcutId(BubbleKind.POCKET_AGENT_CHAT, safeServerId),
            notificationId = bubbleNotificationId(BubbleKind.POCKET_AGENT_CHAT, safeServerId),
            channel = NotificationChannelSpec.BUBBLES,
            title = GENERIC_CHAT_TITLE,
            body = GENERIC_CHAT_BODY,
            personName = GENERIC_CHAT_PERSON,
            desiredHeightDp = DEFAULT_BUBBLE_DESIRED_HEIGHT_DP,
            autoExpandBubble = autoExpand,
            suppressNotification = false,
            serverId = safeServerId,
            originSerialized = originGuard.allowedOrigin.serialized,
            hashRoute = safeHash,
            approvalId = null,
            sessionId = null,
            hostId = safeHostId,
        )
    }

    private fun sha256Hex(value: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
        val hex = StringBuilder(digest.size * 2)
        for (b in digest) {
            hex.append(String.format("%02x", b.toInt() and 0xff))
        }
        return hex.toString()
    }
}

/**
 * Pure JVM enforcement of explicit-only human approval actions inside Floating Bubbles (`PA-390`).
 *
 * Invariants:
 * - Never auto-approves; has zero timers or timeout decay.
 * - Strictly requires `explicitUserAction == true` on every Allow / Deny action.
 * - Strictly gated by `AppLockPolicy` (denied whenever locked).
 * - Strictly bound to the active server (`serverId` + `origin`) and live pending approval set.
 */
object BubbleApprovalPolicy {
    /**
     * Returns `true` strictly when the event/request's `(targetServerId, targetOriginSerialized)`
     * matches the currently active server's `(activeServerId, activeOriginSerialized)`.
     *
     * Used fail-closed before mutating bubble state or posting system bubbles so a push
     * or secondary-window event from a non-active server can never wipe or hijack the active
     * server's pending approvals or pinned chat.
     */
    fun isForActiveServer(
        targetServerId: String?,
        targetOriginSerialized: String?,
        activeServerId: String?,
        activeOriginSerialized: String?,
    ): Boolean = !targetServerId.isNullOrBlank() &&
        !activeServerId.isNullOrBlank() &&
        !targetOriginSerialized.isNullOrBlank() &&
        !activeOriginSerialized.isNullOrBlank() &&
        targetServerId == activeServerId &&
        targetOriginSerialized == activeOriginSerialized

    fun evaluateDecision(
        decision: BubbleApprovalDecision,
        isEnabled: Boolean,
        isAppLockEnabled: Boolean,
        isLocked: Boolean,
        isAuthenticated: Boolean,
        explicitUserAction: Boolean,
        targetServerId: String?,
        activeServerId: String?,
        targetOriginSerialized: String?,
        activeOriginSerialized: String?,
        approvalId: String?,
        pendingApprovalIds: Set<String>,
    ): BubbleApprovalGateResult {
        if (!isEnabled) return BubbleApprovalGateResult.DENIED_DISABLED
        if (!AppLockPolicy.allowsFloatingBubbleApprovalDecision(
                isAppLockEnabled = isAppLockEnabled,
                isAppLocked = isLocked,
            )
        ) {
            return BubbleApprovalGateResult.DENIED_LOCKED
        }
        if (!isAuthenticated) return BubbleApprovalGateResult.DENIED_SIGNED_OUT
        if (!explicitUserAction) return BubbleApprovalGateResult.DENIED_NOT_EXPLICIT
        if (!isForActiveServer(
                targetServerId = targetServerId,
                targetOriginSerialized = targetOriginSerialized,
                activeServerId = activeServerId,
                activeOriginSerialized = activeOriginSerialized,
            )
        ) {
            return BubbleApprovalGateResult.DENIED_SERVER_MISMATCH
        }
        if (decision == BubbleApprovalDecision.OPEN_IN_APP) {
            return BubbleApprovalGateResult.ALLOWED
        }
        if (approvalId.isNullOrBlank() || !NativeChromeValidator.isValidOpaqueId(approvalId)) {
            return BubbleApprovalGateResult.DENIED_REQUIRES_IN_APP
        }
        if (approvalId !in pendingApprovalIds) {
            return BubbleApprovalGateResult.DENIED_NOT_PENDING
        }
        return BubbleApprovalGateResult.ALLOWED
    }
}

/**
 * Immutable pure-JVM state machine governing opt-in Floating Notification Bubbles (`PA-390`).
 *
 * Security invariants:
 * - Default OFF (`isEnabled = false`).
 * - Strictly memory-only pending approvals and pinned chat target.
 * - Immediately wipes in-memory state and signals bubble dismissal on App Lock, logout,
 *   server switch, server deletion, or toggle OFF.
 */
data class BubbleStateMachine(
    val isEnabled: Boolean = false,
    val isAppLockEnabled: Boolean = false,
    val isLocked: Boolean = false,
    val isAuthenticated: Boolean = false,
    val activeServerId: String? = null,
    val activeOriginSerialized: String? = null,
    val activeKind: BubbleKind? = null,
    val pendingApprovals: List<AttentionApprovalItem> = emptyList(),
    val pinnedChat: BubblePinnedChatTarget? = null,
    val lastDismissReason: BubbleDismissReason? = null,
) {
    /** True whenever system bubble notifications must be cancelled immediately. */
    val shouldDismissSystemBubbles: Boolean
        get() = !isEnabled ||
            isLocked ||
            !isAuthenticated ||
            activeServerId == null ||
            activeOriginSerialized == null

    /** Effective surface mode rendered by `BubbleActivity`. */
    val effectiveSurfaceMode: BubbleSurfaceMode
        get() = when {
            !isEnabled -> BubbleSurfaceMode.DISABLED
            !AppLockPolicy.allowsFloatingBubble(isAppLockEnabled, isLocked) -> BubbleSurfaceMode.REDACTED_LOCKED
            !isAuthenticated || activeServerId == null || activeOriginSerialized == null -> BubbleSurfaceMode.SIGNED_OUT
            activeKind == BubbleKind.POCKET_AGENT_CHAT && pinnedChat != null -> BubbleSurfaceMode.PINNED_CHAT
            else -> BubbleSurfaceMode.APPROVAL_TRIAGE
        }

    /** Pending approvals visible to UI (strictly empty when locked, disabled, or signed out). */
    val visibleApprovals: List<AttentionApprovalItem>
        get() = if (effectiveSurfaceMode == BubbleSurfaceMode.APPROVAL_TRIAGE ||
            effectiveSurfaceMode == BubbleSurfaceMode.PINNED_CHAT
        ) {
            pendingApprovals
        } else {
            emptyList()
        }

    /** Pinned chat target visible to UI (strictly null when locked, disabled, or signed out). */
    val visiblePinnedChat: BubblePinnedChatTarget?
        get() = if (effectiveSurfaceMode == BubbleSurfaceMode.PINNED_CHAT ||
            effectiveSurfaceMode == BubbleSurfaceMode.APPROVAL_TRIAGE
        ) {
            pinnedChat
        } else {
            null
        }

    /** Header title guaranteed to redact completely while App Lock is active. */
    val effectiveHeaderTitle: String
        get() = when (effectiveSurfaceMode) {
            BubbleSurfaceMode.REDACTED_LOCKED -> BubbleMetadataSanitizer.REDACTED_LOCKED_TITLE
            BubbleSurfaceMode.PINNED_CHAT -> visiblePinnedChat?.label ?: BubbleMetadataSanitizer.GENERIC_CHAT_PERSON
            BubbleSurfaceMode.APPROVAL_TRIAGE -> BubbleMetadataSanitizer.GENERIC_APPROVAL_PERSON
            BubbleSurfaceMode.DISABLED,
            BubbleSurfaceMode.SIGNED_OUT,
            -> "PocketAgent"
        }

    fun withEnabled(enabled: Boolean): BubbleStateMachine = if (!enabled) {
        copy(
            isEnabled = false,
            activeKind = null,
            pendingApprovals = emptyList(),
            pinnedChat = null,
            lastDismissReason = BubbleDismissReason.TOGGLE_DISABLED,
        )
    } else {
        copy(
            isEnabled = true,
            lastDismissReason = null,
        )
    }

    fun withAppLockState(isAppLockEnabled: Boolean, isLocked: Boolean): BubbleStateMachine = if (isLocked) {
        copy(
            isAppLockEnabled = isAppLockEnabled,
            isLocked = true,
            pendingApprovals = emptyList(),
            lastDismissReason = BubbleDismissReason.APP_LOCKED,
        )
    } else {
        copy(
            isAppLockEnabled = isAppLockEnabled,
            isLocked = false,
        )
    }

    /** True when `(serverId, originSerialized)` strictly matches this state machine's active server. */
    fun matchesActiveServer(serverId: String?, originSerialized: String?): Boolean =
        BubbleApprovalPolicy.isForActiveServer(
            targetServerId = serverId,
            targetOriginSerialized = originSerialized,
            activeServerId = activeServerId,
            activeOriginSerialized = activeOriginSerialized,
        )

    fun withAuthenticated(authenticated: Boolean): BubbleStateMachine = if (!authenticated) {
        copy(
            isAuthenticated = false,
            activeKind = null,
            pendingApprovals = emptyList(),
            pinnedChat = null,
            lastDismissReason = BubbleDismissReason.LOGGED_OUT,
        )
    } else {
        copy(
            isAuthenticated = true,
            lastDismissReason = null,
        )
    }

    /**
     * Scopes authentication transitions (login/logout from primary or breakout windows)
     * strictly to the active server so a non-active window cannot sign out or alter
     * the active server's bubbles.
     */
    fun withAuthenticatedForServer(
        authenticated: Boolean,
        sourceServerId: String?,
        sourceOriginSerialized: String?,
    ): BubbleStateMachine {
        if (!matchesActiveServer(sourceServerId, sourceOriginSerialized)) {
            return this
        }
        return withAuthenticated(authenticated)
    }

    fun withActiveServer(serverId: String?, originSerialized: String?): BubbleStateMachine {
        val changed = serverId != activeServerId || originSerialized != activeOriginSerialized
        return if (changed) {
            copy(
                activeServerId = serverId,
                activeOriginSerialized = originSerialized,
                activeKind = null,
                pendingApprovals = emptyList(),
                pinnedChat = null,
                lastDismissReason = if (serverId == null) {
                    BubbleDismissReason.SERVER_DELETED
                } else {
                    BubbleDismissReason.SERVER_SWITCHED
                },
            )
        } else {
            this
        }
    }

    fun onServerDeleted(deletedServerId: String): BubbleStateMachine {
        if (deletedServerId != activeServerId && deletedServerId != pinnedChat?.serverId) {
            return this
        }
        return copy(
            activeServerId = if (deletedServerId == activeServerId) null else activeServerId,
            activeOriginSerialized = if (deletedServerId == activeServerId) null else activeOriginSerialized,
            activeKind = null,
            pendingApprovals = emptyList(),
            pinnedChat = null,
            lastDismissReason = BubbleDismissReason.SERVER_DELETED,
        )
    }

    fun onUrgentApprovalReceived(
        item: AttentionApprovalItem,
        sourceServerId: String? = activeServerId,
        sourceOriginSerialized: String? = activeOriginSerialized,
    ): BubbleStateMachine {
        if (!isEnabled ||
            isLocked ||
            !isAuthenticated ||
            !matchesActiveServer(sourceServerId, sourceOriginSerialized)
        ) {
            return this
        }
        val deduped = pendingApprovals.filterNot {
            it.id == item.id || (item.approvalId != null && it.approvalId == item.approvalId)
        }
        val next = (listOf(item) + deduped).take(BubbleMetadataSanitizer.MAX_PENDING_BUBBLE_APPROVALS)
        return copy(
            activeKind = BubbleKind.APPROVAL,
            pendingApprovals = next,
            lastDismissReason = null,
        )
    }

    fun syncPendingApprovals(items: List<AttentionApprovalItem>): BubbleStateMachine {
        if (!isEnabled || isLocked || !isAuthenticated || activeServerId == null) {
            return copy(pendingApprovals = emptyList())
        }
        val bounded = items.take(BubbleMetadataSanitizer.MAX_PENDING_BUBBLE_APPROVALS)
        return copy(
            pendingApprovals = bounded,
        )
    }

    fun onApprovalResolved(approvalId: String): BubbleStateMachine {
        val remaining = pendingApprovals.filterNot { it.approvalId == approvalId }
        val allCleared = remaining.isEmpty() && pinnedChat == null
        return copy(
            pendingApprovals = remaining,
            activeKind = if (allCleared) null else activeKind,
            lastDismissReason = if (allCleared) BubbleDismissReason.ALL_APPROVALS_RESOLVED else lastDismissReason,
        )
    }

    fun onPinPocketAgentChat(target: BubblePinnedChatTarget): BubbleStateMachine {
        if (!isEnabled || isLocked || !isAuthenticated) return this
        if (target.serverId != activeServerId || target.originSerialized != activeOriginSerialized) {
            return this
        }
        val safeHash = DeepLinkRouter.normalizeHashRoute(target.hashRoute) ?: return this
        if (NativeChromeValidator.containsSensitiveQueryParameter(safeHash)) return this
        val sanitized = target.copy(
            hashRoute = safeHash,
            label = BubbleMetadataSanitizer.sanitizeChatLabel(target.label),
        )
        return copy(
            activeKind = BubbleKind.POCKET_AGENT_CHAT,
            pinnedChat = sanitized,
            lastDismissReason = null,
        )
    }

    fun onSwitchSurfaceKind(kind: BubbleKind): BubbleStateMachine {
        if (!isEnabled || isLocked || !isAuthenticated) return this
        if (kind == BubbleKind.POCKET_AGENT_CHAT && pinnedChat == null) return this
        return copy(activeKind = kind)
    }

    fun onUserDismissed(): BubbleStateMachine = copy(
        activeKind = null,
        pendingApprovals = emptyList(),
        pinnedChat = null,
        lastDismissReason = BubbleDismissReason.USER_DISMISSED,
    )
}
