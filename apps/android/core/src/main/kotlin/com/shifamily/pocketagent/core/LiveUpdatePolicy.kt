package com.shifamily.pocketagent.core

/**
 * Closed set of fixed generic Live Update titles.
 *
 * Security & privacy invariant (PA-372): Android 16/17 Live Updates (and API 31-35 progress
 * notifications) NEVER render session titles, chat names, prompts, shell commands, repo names,
 * branch names, or file paths — only these three fixed generic labels.
 */
enum class LiveUpdateLabel(val displayTitle: String) {
    CODING_AGENT("Coding Agent"),
    POCKET_AGENT("Pocket Agent"),
    CI_BUILD("CI Build");

    companion object {
        fun resolve(
            activityKind: LiveActivityKind,
            rawDisplayTitle: String? = null,
            deepLinkHash: String? = null,
            previousLabel: LiveUpdateLabel? = null,
        ): LiveUpdateLabel {
            if (activityKind == LiveActivityKind.CI) return CI_BUILD
            val trimmed = rawDisplayTitle?.trim()
            if (trimmed.equals("Pocket Agent", ignoreCase = true)) return POCKET_AGENT
            if (trimmed.equals("Coding Agent", ignoreCase = true)) return CODING_AGENT
            if (deepLinkHash != null && isPlannerRoute(deepLinkHash)) return POCKET_AGENT
            if (previousLabel == POCKET_AGENT) return POCKET_AGENT
            return CODING_AGENT
        }

        private fun isPlannerRoute(hash: String): Boolean {
            if (hash.startsWith("#/planner/")) return true
            if (hash.startsWith("#/h/")) {
                val after = hash.drop(4)
                val slash = after.indexOf('/')
                if (slash >= 0 && after.substring(slash).startsWith("/planner/")) return true
            }
            return false
        }
    }
}

/** Validated `syncLiveActivity` payload received from `apps/web/src/agent/live-activity.ts`. */
data class LiveActivitySyncRequest(
    val activityKind: LiveActivityKind,
    val targetId: String,
    val hostId: String? = null,
    val label: LiveUpdateLabel,
    val deepLinkHash: String,
    val phase: LiveActivityPhase,
    val pendingApprovals: Int = 0,
    val progressPct: Int? = null,
    val startedAtEpochSec: Long? = null,
)

/** Validated `endLiveActivity` payload received from `apps/web/src/agent/live-activity.ts`. */
data class LiveActivityEndRequest(
    val activityKind: LiveActivityKind,
    val targetId: String,
    val hostId: String? = null,
    val phase: LiveActivityPhase? = null,
    val immediate: Boolean = false,
)

/**
 * Render-ready model for an Android 16/17 promoted Live Update (`Notification.ProgressStyle`)
 * or API 31-35 standard progress notification fallback.
 */
data class LiveUpdateNotificationModel(
    val trackingKey: String,
    val notificationId: Int,
    val activityKind: LiveActivityKind,
    val targetId: String,
    val hostId: String?,
    val label: LiveUpdateLabel,
    val title: String,
    val statusText: String,
    val shortCriticalText: String,
    val phase: LiveActivityPhase,
    val pendingApprovals: Int,
    val progressPct: Int?,
    val isIndeterminate: Boolean,
    val startedAtEpochMs: Long?,
    val deepLinkHash: String,
)

/** Action emitted by [LiveUpdateCoalescer] for `:app`'s `LiveUpdateNotificationManager`. */
sealed class LiveUpdateCommand {
    data class Upsert(val model: LiveUpdateNotificationModel) : LiveUpdateCommand()
    data class Cancel(val notificationId: Int, val trackingKey: String) : LiveUpdateCommand()
}

/**
 * Pure-JVM Live Update state machine and coalescer shared across web bridge updates
 * (`syncLiveActivity`/`endLiveActivity`) and `event: live-activity` SSE frames.
 *
 * Invariants:
 * - Caps concurrent active CI builds strictly at [MAX_CONCURRENT_CI_ACTIVITIES] (4),
 *   evicting the oldest active CI build cleanly when a 5th arrives.
 * - Deduplicates identical consecutive state snapshots so React re-renders or dual
 *   bridge + SSE updates never spam `NotificationManager.notify()`.
 * - Coalesces rapid in-phase progress updates within [minUpdateIntervalMs] while always
 *   emitting phase transitions, approval counts, and terminal clears immediately.
 * - Clears notifications on completion/terminal/end, App Lock, logout, or server switch/delete.
 * - Strictly fixed generic titles & status text only.
 */
class LiveUpdateCoalescer(
    private val maxConcurrentCi: Int = MAX_CONCURRENT_CI_ACTIVITIES,
    private val minUpdateIntervalMs: Long = DEFAULT_MIN_UPDATE_INTERVAL_MS,
) {
    private data class ActiveEntry(
        val model: LiveUpdateNotificationModel,
        val lastEmittedAtMs: Long,
        val createdOrder: Long,
        val lastEffectiveStartMs: Long,
    )

    private val active = LinkedHashMap<String, ActiveEntry>()
    private val dismissedByUser = LinkedHashSet<String>()
    private var orderCounter = 0L

    fun activeCount(): Int = active.size

    fun activeCiCount(): Int = active.values.count { it.model.activityKind == LiveActivityKind.CI }

    fun activeModels(): List<LiveUpdateNotificationModel> = active.values.map { it.model }

    fun onBridgeSync(
        request: LiveActivitySyncRequest,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): List<LiveUpdateCommand> {
        val key = trackingKey(request.activityKind, request.targetId, request.hostId)
        if (request.phase.isTerminal) {
            dismissedByUser.remove(key)
            val removed = active.remove(key) ?: return emptyList()
            return listOf(LiveUpdateCommand.Cancel(removed.model.notificationId, key))
        }
        return upsert(
            key = key,
            activityKind = request.activityKind,
            targetId = request.targetId,
            hostId = request.hostId,
            label = request.label,
            deepLinkHash = request.deepLinkHash,
            phase = request.phase,
            pendingApprovals = request.pendingApprovals,
            progressPct = request.progressPct,
            startedAtEpochMs = request.startedAtEpochSec?.times(1000L),
            nowEpochMs = nowEpochMs,
        )
    }

    fun onBridgeEnd(request: LiveActivityEndRequest): List<LiveUpdateCommand> {
        val key = trackingKey(request.activityKind, request.targetId, request.hostId)
        dismissedByUser.remove(key)
        val removed = active.remove(key) ?: return emptyList()
        return listOf(LiveUpdateCommand.Cancel(removed.model.notificationId, key))
    }

    fun onSseLiveActivity(
        event: LiveActivityStreamEvent,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): List<LiveUpdateCommand> {
        val key = trackingKey(event.activityKind, event.targetId, event.hostId)
        if (event.phase.isTerminal) {
            dismissedByUser.remove(key)
            val removed = active.remove(key) ?: return emptyList()
            return listOf(LiveUpdateCommand.Cancel(removed.model.notificationId, key))
        }
        val existing = active[key]?.model
        val label = LiveUpdateLabel.resolve(
            activityKind = event.activityKind,
            deepLinkHash = existing?.deepLinkHash,
            previousLabel = existing?.label,
        )
        val deepLinkHash = existing?.deepLinkHash ?: defaultDeepLinkHash(
            activityKind = event.activityKind,
            targetId = event.targetId,
            hostId = event.hostId,
            label = label,
        )
        return upsert(
            key = key,
            activityKind = event.activityKind,
            targetId = event.targetId,
            hostId = event.hostId,
            label = label,
            deepLinkHash = deepLinkHash,
            phase = event.phase,
            pendingApprovals = event.pendingApprovals,
            progressPct = event.progressPct,
            startedAtEpochMs = event.startedAtMs ?: existing?.startedAtEpochMs,
            nowEpochMs = nowEpochMs,
        )
    }

    /** Records explicit user swipe-dismissal so we avoid reposting the same ongoing turn/build. */
    fun onUserDismissed(trackingKey: String) {
        active.remove(trackingKey)
        dismissedByUser.add(trackingKey)
    }

    /** Immediately clears all active Live Updates (App Lock, logout, server switch/delete). */
    fun clearAll(): List<LiveUpdateCommand> {
        if (active.isEmpty()) {
            dismissedByUser.clear()
            return emptyList()
        }
        val cancels = active.entries.map { (key, entry) ->
            LiveUpdateCommand.Cancel(entry.model.notificationId, key)
        }
        active.clear()
        dismissedByUser.clear()
        return cancels
    }

    private fun upsert(
        key: String,
        activityKind: LiveActivityKind,
        targetId: String,
        hostId: String?,
        label: LiveUpdateLabel,
        deepLinkHash: String,
        phase: LiveActivityPhase,
        pendingApprovals: Int,
        progressPct: Int?,
        startedAtEpochMs: Long?,
        nowEpochMs: Long,
    ): List<LiveUpdateCommand> {
        if (key in dismissedByUser) {
            // Do not repost a Live Update the user explicitly dismissed until it terminates & restarts.
            return emptyList()
        }
        if (phase == LiveActivityPhase.IDLE && pendingApprovals <= 0) {
            // IDLE without pending approval is not an ongoing active run; clear if previously shown.
            val removed = active.remove(key) ?: return emptyList()
            return listOf(LiveUpdateCommand.Cancel(removed.model.notificationId, key))
        }

        val existingEntry = active[key]
        val clampedPending = pendingApprovals.coerceIn(0, 999)
        val clampedProgress = progressPct?.coerceIn(0, 100)
        val effectiveStartMs = startedAtEpochMs ?: existingEntry?.model?.startedAtEpochMs ?: nowEpochMs
        val effectiveLabel = if (activityKind == LiveActivityKind.CI) {
            LiveUpdateLabel.CI_BUILD
        } else {
            LiveUpdateLabel.resolve(activityKind, label.displayTitle, deepLinkHash, existingEntry?.model?.label)
        }

        val model = LiveUpdateNotificationModel(
            trackingKey = key,
            notificationId = notificationIdFor(key),
            activityKind = activityKind,
            targetId = targetId,
            hostId = hostId,
            label = effectiveLabel,
            title = effectiveLabel.displayTitle,
            statusText = genericStatusText(activityKind, phase, clampedPending, clampedProgress),
            shortCriticalText = shortChipText(phase, clampedPending, clampedProgress),
            phase = phase,
            pendingApprovals = clampedPending,
            progressPct = clampedProgress,
            isIndeterminate = clampedProgress == null && phase != LiveActivityPhase.WAITING_APPROVAL,
            startedAtEpochMs = effectiveStartMs,
            deepLinkHash = deepLinkHash,
        )

        if (existingEntry != null) {
            val prev = existingEntry.model
            // Deduplicate identical consecutive state snapshots.
            if (prev == model) {
                return emptyList()
            }
            // Coalesce rapid same-phase progress/timer ticks within minUpdateIntervalMs
            // unless phase, label, approval count, or route changed.
            val criticalChange = prev.phase != model.phase ||
                prev.pendingApprovals != model.pendingApprovals ||
                prev.label != model.label ||
                prev.deepLinkHash != model.deepLinkHash
            if (!criticalChange && (nowEpochMs - existingEntry.lastEmittedAtMs) < minUpdateIntervalMs) {
                return emptyList()
            }
            active[key] = existingEntry.copy(
                model = model,
                lastEmittedAtMs = nowEpochMs,
                lastEffectiveStartMs = effectiveStartMs,
            )
            return listOf(LiveUpdateCommand.Upsert(model))
        }

        val commands = ArrayList<LiveUpdateCommand>()
        // Enforce 4-active-CI cap by evicting the oldest active CI activity if needed.
        if (activityKind == LiveActivityKind.CI) {
            while (activeCiCount() >= maxConcurrentCi) {
                val oldestCi = active.entries
                    .filter { it.value.model.activityKind == LiveActivityKind.CI }
                    .minWithOrNull(
                        compareBy<Map.Entry<String, ActiveEntry>> { it.value.lastEffectiveStartMs }
                            .thenBy { it.value.createdOrder },
                    ) ?: break
                active.remove(oldestCi.key)
                commands.add(LiveUpdateCommand.Cancel(oldestCi.value.model.notificationId, oldestCi.key))
            }
        }

        orderCounter += 1
        active[key] = ActiveEntry(
            model = model,
            lastEmittedAtMs = nowEpochMs,
            createdOrder = orderCounter,
            lastEffectiveStartMs = effectiveStartMs,
        )
        commands.add(LiveUpdateCommand.Upsert(model))
        return commands
    }

    companion object {
        const val MAX_CONCURRENT_CI_ACTIVITIES: Int = 4
        const val DEFAULT_MIN_UPDATE_INTERVAL_MS: Long = 500L

        fun trackingKey(kind: LiveActivityKind, targetId: String, hostId: String?): String =
            "${kind.wireValue}|${hostId.orEmpty()}|$targetId"

        fun notificationIdFor(trackingKey: String): Int {
            val hash = ("live-update:$trackingKey").hashCode() and 0x0fffffff
            // Keep Live Update IDs cleanly separated from ForegroundService (42) and regular alerts.
            return 200_000 + (hash % 100_000)
        }

        fun genericStatusText(
            activityKind: LiveActivityKind,
            phase: LiveActivityPhase,
            pendingApprovals: Int,
            progressPct: Int?,
        ): String = when (phase) {
            LiveActivityPhase.QUEUED ->
                if (activityKind == LiveActivityKind.CI) "Build queued" else "Queued"

            LiveActivityPhase.RUNNING ->
                if (progressPct != null) "Running · $progressPct%" else "Running"

            LiveActivityPhase.WAITING_APPROVAL ->
                if (pendingApprovals > 1) "Waiting for approval ($pendingApprovals)" else "Waiting for approval"

            LiveActivityPhase.IDLE -> "Waiting for input"
            LiveActivityPhase.COMPLETED -> "Turn complete"
            LiveActivityPhase.PASSED -> "Build passed"
            LiveActivityPhase.FAILED -> "Build failed"
            LiveActivityPhase.CANCELLED -> "Build cancelled"
            LiveActivityPhase.NO_BUILD -> "No build detected"
        }

        /** Concise <= 7-char text for Android 16/17 status bar chips (`setShortCriticalText`). */
        fun shortChipText(
            phase: LiveActivityPhase,
            pendingApprovals: Int,
            progressPct: Int?,
        ): String = when (phase) {
            LiveActivityPhase.WAITING_APPROVAL -> if (pendingApprovals > 1) "Appr $pendingApprovals" else "Approve"
            LiveActivityPhase.RUNNING -> if (progressPct != null) "$progressPct%" else "Live"
            LiveActivityPhase.QUEUED -> "Queued"
            LiveActivityPhase.IDLE -> "Idle"
            LiveActivityPhase.COMPLETED, LiveActivityPhase.PASSED -> "Done"
            LiveActivityPhase.FAILED -> "Failed"
            LiveActivityPhase.CANCELLED, LiveActivityPhase.NO_BUILD -> "Ended"
        }

        private fun defaultDeepLinkHash(
            activityKind: LiveActivityKind,
            targetId: String,
            hostId: String?,
            label: LiveUpdateLabel,
        ): String {
            if (activityKind == LiveActivityKind.CI) {
                return if (hostId != null) "#/h/$hostId/agents" else "#/agents"
            }
            val pathSegment = if (label == LiveUpdateLabel.POCKET_AGENT) "planner" else "s"
            return if (hostId != null) "#/h/$hostId/$pathSegment/$targetId" else "#/$pathSegment/$targetId"
        }
    }
}
