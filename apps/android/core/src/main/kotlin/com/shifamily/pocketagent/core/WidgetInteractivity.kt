package com.shifamily.pocketagent.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.File
import java.io.FileOutputStream
import java.net.URLEncoder
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.UUID
import kotlin.math.ceil

// ---- Strict closed allowlist of pinned widget shortcuts ----

/**
 * Closed allowlist of safe read/open actions a user may pin to the optional
 * Pinned Shortcut slot on Jetpack Glance Home Screen widgets (PA-380).
 *
 * Security & approval invariant: NEVER exposes Approve, Deny, shell-command,
 * or any state-mutating action from a widget.
 */
@Serializable
enum class WidgetPinnedShortcut(
    val wireName: String,
    val displayTitle: String,
    val shortTitle: String,
    val description: String,
) {
    @SerialName("none")
    NONE(
        wireName = "none",
        displayTitle = "None",
        shortTitle = "",
        description = "Show status counts and Quick Capture only.",
    ),

    @SerialName("open-approvals")
    OPEN_APPROVALS(
        wireName = "open-approvals",
        displayTitle = "Open Approvals",
        shortTitle = "Approvals",
        description = "Open Agents & pending Approvals in PocketAgent.",
    ),

    @SerialName("open-daily-note")
    OPEN_DAILY_NOTE(
        wireName = "open-daily-note",
        displayTitle = "Open Daily Note",
        shortTitle = "Daily Note",
        description = "Jump straight to today's Daily Note.",
    ),

    @SerialName("open-ink-notebook")
    OPEN_INK_NOTEBOOK(
        wireName = "open-ink-notebook",
        displayTitle = "Open Ink Notebook",
        shortTitle = "Ink",
        description = "Open your Ink Notebook.",
    );

    val isActionable: Boolean
        get() = this != NONE

    val deepLinkUri: String?
        get() = WidgetDeepLinks.uriFor(this)

    companion object {
        fun fromWire(raw: String?): WidgetPinnedShortcut {
            val trimmed = raw?.trim()?.lowercase() ?: return NONE
            return entries.firstOrNull { it.wireName == trimmed } ?: NONE
        }
    }
}

/** Per-widget configuration model storing the single optional pinned read/open shortcut. */
@Serializable
data class WidgetStatusConfiguration(
    val pinnedShortcut: WidgetPinnedShortcut = DEFAULT_PINNED_SHORTCUT,
) {
    companion object {
        val DEFAULT_PINNED_SHORTCUT: WidgetPinnedShortcut = WidgetPinnedShortcut.NONE
        val DEFAULT: WidgetStatusConfiguration = WidgetStatusConfiguration()
    }
}

// ---- Fixed allowlisted deep-link URI generator for widgets & Quick Settings tiles ----

/**
 * Pure-JVM generator for all `pocketagent://` URIs launched from interactive
 * Jetpack Glance Home Screen widgets and Android Quick Settings `TileService` controls.
 */
object WidgetDeepLinks {
    fun nativeCaptureUri(hostId: String? = null): String = buildUri("native-capture", hostId)

    fun quickCaptureFallbackUri(hostId: String? = null): String = buildUri("quick-capture", hostId)

    fun voiceUri(hostId: String? = null): String = buildUri("voice", hostId)

    fun voiceModeUri(hostId: String? = null): String = buildUri("voice-mode", hostId)

    fun agentsUri(hostId: String? = null): String = buildUri("agents", hostId)

    fun inboxUri(hostId: String? = null): String = buildUri("inbox", hostId)

    fun dailyNoteUri(hostId: String? = null): String = buildUri("daily-note", hostId)

    fun inkNotebookUri(hostId: String? = null): String = buildUri("ink", hostId)

    fun uriFor(shortcut: WidgetPinnedShortcut, hostId: String? = null): String? = when (shortcut) {
        WidgetPinnedShortcut.NONE -> null
        WidgetPinnedShortcut.OPEN_APPROVALS -> agentsUri(hostId)
        WidgetPinnedShortcut.OPEN_DAILY_NOTE -> dailyNoteUri(hostId)
        WidgetPinnedShortcut.OPEN_INK_NOTEBOOK -> inkNotebookUri(hostId)
    }

    private fun buildUri(actionHost: String, hostId: String?): String {
        val base = "pocketagent://$actionHost"
        val safeHost = sanitizeHostId(hostId) ?: return base
        val encoded = URLEncoder.encode(safeHost, Charsets.UTF_8.name()).replace("+", "%20")
        return "$base?host=$encoded"
    }

    internal fun sanitizeHostId(raw: String?): String? {
        if (raw == null) return null
        val trimmed = raw.trim()
        if (trimmed.isEmpty() ||
            trimmed.length > 128 ||
            trimmed == "." ||
            trimmed == ".." ||
            trimmed.contains('/') ||
            trimmed.contains('\\') ||
            trimmed.contains('?') ||
            trimmed.contains('#') ||
            trimmed.contains('&') ||
            trimmed.any { it.code < 0x20 || it.code == 0x7f }
        ) {
            return null
        }
        return trimmed
    }
}

// ---- Interactive refresh throttling, fail-closed App Lock & coordinator ----

object WidgetRefreshPolicy {
    /**
     * Minimum interval between manual interactive Refresh network calls so repeated taps
     * do not hammer the server or exhaust widget/background execution budgets.
     */
    const val DEFAULT_MINIMUM_INTERVAL_MS: Long = 15_000L
    const val MAX_ERROR_MESSAGE_LENGTH: Int = 80
}

@Serializable
enum class WidgetRefreshFailureReason {
    @SerialName("locked")
    LOCKED,

    @SerialName("unconfigured")
    UNCONFIGURED,

    @SerialName("unauthenticated")
    UNAUTHENTICATED,

    @SerialName("crossOriginRedirectRefused")
    CROSS_ORIGIN_REDIRECT_REFUSED,

    @SerialName("networkUnavailable")
    NETWORK_UNAVAILABLE,

    @SerialName("serverError")
    SERVER_ERROR,

    @SerialName("invalidResponse")
    INVALID_RESPONSE,
}

/** Structured outcome returned by [WidgetSummaryClient.fetchSummaryOutcome]. */
data class WidgetSummaryFetchOutcome(
    val snapshot: WidgetSummarySnapshot,
    val failureReason: WidgetRefreshFailureReason?,
    val didAttemptNetwork: Boolean,
)

/** Fail-closed App Lock checker abstraction for widget & tile refreshes. */
fun interface WidgetAppLockChecker {
    /** Returns `true` when App Lock is active (or lock state cannot be read safely). */
    fun isLockedForWidgetRefresh(): Boolean
}

/** Persisted App Lock state mirror allowing fail-closed disk checks on corrupt/unreadable state. */
@Serializable
data class WidgetAppLockStateSnapshot(
    val isEnabled: Boolean = false,
    val isLocked: Boolean = false,
)

/**
 * Atomic file store & fail-closed checker for App Lock state snapshots.
 *
 * Security invariant:
 * - Missing file -> unlocked (`false`, matches fresh install before App Lock is enabled).
 * - Corrupt / unreadable file -> FAILS CLOSED (`true`, treated as locked).
 * - Valid file -> `AppLockPolicy.shouldRedactWidgetSummary(isEnabled, isLocked)`.
 */
class PersistedWidgetAppLockChecker(
    val stateFile: File,
) : WidgetAppLockChecker {
    private val lock = Any()
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    fun save(state: WidgetAppLockStateSnapshot) = synchronized(lock) {
        val parent = stateFile.parentFile
        if (parent != null && !parent.exists()) parent.mkdirs()
        val bytes = json.encodeToString(state).toByteArray(Charsets.UTF_8)
        val tmp = File(parent, ".${stateFile.name}.${UUID.randomUUID().toString().take(8)}.tmp")
        try {
            FileOutputStream(tmp).use { fos ->
                fos.write(bytes)
                fos.fd.sync()
            }
            try {
                Files.move(
                    tmp.toPath(),
                    stateFile.toPath(),
                    StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING,
                )
            } catch (_: Exception) {
                Files.move(tmp.toPath(), stateFile.toPath(), StandardCopyOption.REPLACE_EXISTING)
            }
        } catch (err: Exception) {
            tmp.delete()
            throw err
        }
    }

    override fun isLockedForWidgetRefresh(): Boolean = synchronized(lock) {
        if (!stateFile.exists()) return@synchronized false
        try {
            val state = json.decodeFromString<WidgetAppLockStateSnapshot>(
                stateFile.readText(Charsets.UTF_8),
            )
            AppLockPolicy.shouldRedactWidgetSummary(
                isAppLockEnabled = state.isEnabled,
                isAppLocked = state.isLocked,
            )
        } catch (_: Exception) {
            // Fail closed on corrupt or unreadable App Lock state.
            true
        }
    }

    fun clear() = synchronized(lock) {
        stateFile.delete()
    }
}

@Serializable
data class WidgetRefreshThrottleState(
    val lastNetworkAttemptEpochMs: Long? = null,
    val lastSuccessEpochMs: Long? = null,
    val consecutiveFailures: Int = 0,
) {
    /**
     * Remaining cooldown milliseconds before another manual refresh may hit the network.
     * Tolerates backward clock skew (`elapsed < 0` -> `0`) so refreshes never jam.
     */
    fun remainingCooldownMs(
        nowEpochMs: Long,
        minimumIntervalMs: Long = WidgetRefreshPolicy.DEFAULT_MINIMUM_INTERVAL_MS,
    ): Long {
        val last = lastNetworkAttemptEpochMs ?: return 0L
        if (minimumIntervalMs <= 0L) return 0L
        val elapsed = nowEpochMs - last
        if (elapsed < 0L || elapsed >= minimumIntervalMs) return 0L
        return minimumIntervalMs - elapsed
    }

    fun retryAfterSeconds(
        nowEpochMs: Long,
        minimumIntervalMs: Long = WidgetRefreshPolicy.DEFAULT_MINIMUM_INTERVAL_MS,
    ): Int {
        val remainingMs = remainingCooldownMs(nowEpochMs, minimumIntervalMs)
        if (remainingMs <= 0L) return 0
        return maxOf(1, ceil(remainingMs / 1000.0).toInt())
    }
}

/** Atomic file persistence for manual widget refresh throttling state (in `noBackupFilesDir`). */
class WidgetRefreshThrottleStore(
    val stateFile: File,
) {
    private val lock = Any()
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    fun load(): WidgetRefreshThrottleState = synchronized(lock) {
        if (!stateFile.exists()) return@synchronized WidgetRefreshThrottleState()
        try {
            val decoded = json.decodeFromString<WidgetRefreshThrottleState>(
                stateFile.readText(Charsets.UTF_8),
            )
            decoded.copy(consecutiveFailures = maxOf(0, decoded.consecutiveFailures))
        } catch (_: Exception) {
            WidgetRefreshThrottleState()
        }
    }

    fun save(state: WidgetRefreshThrottleState) = synchronized(lock) {
        val parent = stateFile.parentFile
        if (parent != null && !parent.exists()) parent.mkdirs()
        val sanitized = state.copy(consecutiveFailures = maxOf(0, state.consecutiveFailures))
        val bytes = json.encodeToString(sanitized).toByteArray(Charsets.UTF_8)
        val tmp = File(parent, ".${stateFile.name}.${UUID.randomUUID().toString().take(8)}.tmp")
        try {
            FileOutputStream(tmp).use { fos ->
                fos.write(bytes)
                fos.fd.sync()
            }
            try {
                Files.move(
                    tmp.toPath(),
                    stateFile.toPath(),
                    StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING,
                )
            } catch (_: Exception) {
                Files.move(tmp.toPath(), stateFile.toPath(), StandardCopyOption.REPLACE_EXISTING)
            }
        } catch (err: Exception) {
            tmp.delete()
            throw err
        }
    }

    fun clear() = synchronized(lock) {
        stateFile.delete()
    }
}

sealed class WidgetRefreshOutcome {
    abstract val snapshot: WidgetSummarySnapshot

    val shouldUpdateWidgets: Boolean
        get() = this !is Throttled

    val statusMessage: String
        get() = when (this) {
            is Refreshed -> "Updated"
            is Throttled -> "Wait ${retryAfterSeconds}s to refresh again"
            is Refused -> message
            is Failed -> message
        }

    data class Refreshed(
        override val snapshot: WidgetSummarySnapshot,
    ) : WidgetRefreshOutcome()

    data class Throttled(
        override val snapshot: WidgetSummarySnapshot,
        val retryAfterSeconds: Int,
    ) : WidgetRefreshOutcome()

    data class Refused(
        val reason: WidgetRefreshFailureReason,
        override val snapshot: WidgetSummarySnapshot,
        val message: String,
    ) : WidgetRefreshOutcome()

    data class Failed(
        val reason: WidgetRefreshFailureReason,
        override val snapshot: WidgetSummarySnapshot,
        val message: String,
    ) : WidgetRefreshOutcome()
}

/**
 * Coordinates counts-only widget refreshes for interactive Glance Refresh actions,
 * WorkManager periodic/one-time updates, and `AgentsStatusTileService` shade opens.
 *
 * Security & privacy invariants:
 * - Fetches ONLY existing counts-only endpoints (`GET /api/agents/summary` or
 *   `GET /api/hub/agents/summary`) with `OriginGuard` + `SameOriginRedirectPolicy`.
 * - Enforces 15 s manual-refresh throttling with backward clock-skew safety.
 * - Checks App Lock fail-closed BEFORE and AFTER network I/O, clearing cached snapshots
 *   on disk whenever locked or signed out so stale counts never leak.
 * - Never writes an unlocked snapshot if App Lock engages or the active server changes mid-flight.
 */
class WidgetSummaryRefreshCoordinator(
    private val activeProfileProvider: () -> ServerProfile?,
    val snapshotStore: WidgetSummarySnapshotStore,
    val throttleStore: WidgetRefreshThrottleStore,
    private val lockChecker: WidgetAppLockChecker,
    private val client: WidgetSummaryClient,
    private val isSignedOutProvider: () -> Boolean = { false },
    val minimumRefreshIntervalMs: Long = WidgetRefreshPolicy.DEFAULT_MINIMUM_INTERVAL_MS,
    val includeCIStatus: Boolean = false,
) {
    suspend fun refreshManual(
        nowEpochMs: Long = System.currentTimeMillis(),
    ): WidgetRefreshOutcome = executeRefresh(
        nowEpochMs = nowEpochMs,
        respectThrottle = true,
    )

    suspend fun refreshForSchedule(
        nowEpochMs: Long = System.currentTimeMillis(),
        respectThrottle: Boolean = false,
    ): WidgetRefreshOutcome = executeRefresh(
        nowEpochMs = nowEpochMs,
        respectThrottle = respectThrottle,
    )

    fun clearAllState() {
        snapshotStore.clear()
        throttleStore.clear()
    }

    private suspend fun executeRefresh(
        nowEpochMs: Long,
        respectThrottle: Boolean,
    ): WidgetRefreshOutcome {
        val lockedNow = try {
            lockChecker.isLockedForWidgetRefresh()
        } catch (_: Exception) {
            true
        }
        if (lockedNow) {
            snapshotStore.clear()
            val locked = WidgetSummaryMapper.locked(fetchedAtEpochMs = nowEpochMs)
            return WidgetRefreshOutcome.Refused(
                reason = WidgetRefreshFailureReason.LOCKED,
                snapshot = locked,
                message = "Unlock PocketAgent to refresh.",
            )
        }

        val profile = activeProfileProvider()
        if (profile == null) {
            snapshotStore.clear()
            val unconfigured = WidgetSummaryMapper.unconfigured(fetchedAtEpochMs = nowEpochMs)
            return WidgetRefreshOutcome.Refused(
                reason = WidgetRefreshFailureReason.UNCONFIGURED,
                snapshot = unconfigured,
                message = "Open PocketAgent to connect a server.",
            )
        }

        if (isSignedOutProvider()) {
            snapshotStore.clear()
            val unauth = WidgetSummaryMapper.unauthenticated(profile = profile, fetchedAtEpochMs = nowEpochMs)
            return WidgetRefreshOutcome.Refused(
                reason = WidgetRefreshFailureReason.UNAUTHENTICATED,
                snapshot = unauth,
                message = "Sign in to PocketAgent to refresh.",
            )
        }

        val previous = snapshotStore.load()
        val throttle = throttleStore.load()
        if (respectThrottle) {
            val remainingMs = throttle.remainingCooldownMs(nowEpochMs, minimumRefreshIntervalMs)
            if (remainingMs > 0L &&
                previous != null &&
                previous.profileId == profile.id &&
                previous.showsCounts
            ) {
                return WidgetRefreshOutcome.Throttled(
                    snapshot = previous,
                    retryAfterSeconds = throttle.retryAfterSeconds(nowEpochMs, minimumRefreshIntervalMs),
                )
            }
        }

        val fetch = client.fetchSummaryOutcome(
            profile = profile,
            previous = previous,
            isAppLockEnabled = false,
            isAppLocked = false,
            includeCIStatus = includeCIStatus,
            nowEpochMs = nowEpochMs,
        )

        // Fail-closed re-check after network I/O so locking, signing out, or switching servers
        // mid-refresh never persists unlocked or cross-server counts to disk.
        val lockedAfter = try {
            lockChecker.isLockedForWidgetRefresh()
        } catch (_: Exception) {
            true
        }
        if (lockedAfter) {
            snapshotStore.clear()
            val locked = WidgetSummaryMapper.locked(fetchedAtEpochMs = nowEpochMs)
            return WidgetRefreshOutcome.Refused(
                reason = WidgetRefreshFailureReason.LOCKED,
                snapshot = locked,
                message = "Unlock PocketAgent to refresh.",
            )
        }

        val currentActive = activeProfileProvider()
        if (currentActive?.id != profile.id) {
            val fallback = snapshotStore.load() ?: if (currentActive != null) {
                WidgetSummaryMapper.offline(profile = currentActive, fetchedAtEpochMs = nowEpochMs)
            } else {
                WidgetSummaryMapper.unconfigured(fetchedAtEpochMs = nowEpochMs)
            }
            return WidgetRefreshOutcome.Refused(
                reason = if (currentActive == null) {
                    WidgetRefreshFailureReason.UNCONFIGURED
                } else {
                    WidgetRefreshFailureReason.NETWORK_UNAVAILABLE
                },
                snapshot = fallback,
                message = "Active server changed.",
            )
        }

        if (isSignedOutProvider()) {
            snapshotStore.clear()
            val unauth = WidgetSummaryMapper.unauthenticated(profile = profile, fetchedAtEpochMs = nowEpochMs)
            return WidgetRefreshOutcome.Refused(
                reason = WidgetRefreshFailureReason.UNAUTHENTICATED,
                snapshot = unauth,
                message = "Sign in to PocketAgent to refresh.",
            )
        }

        val sanitizedSnapshot = WidgetSummaryMapper.sanitizeSnapshot(fetch.snapshot)
        if (sanitizedSnapshot.reachability == WidgetReachability.LOCKED ||
            sanitizedSnapshot.reachability == WidgetReachability.UNAUTHENTICATED ||
            sanitizedSnapshot.reachability == WidgetReachability.UNCONFIGURED
        ) {
            snapshotStore.clear()
        } else {
            try {
                snapshotStore.save(sanitizedSnapshot)
            } catch (_: Exception) {
            }
        }

        if (fetch.didAttemptNetwork) {
            val updatedThrottle = if (fetch.failureReason == null) {
                throttle.copy(
                    lastNetworkAttemptEpochMs = nowEpochMs,
                    lastSuccessEpochMs = nowEpochMs,
                    consecutiveFailures = 0,
                )
            } else {
                throttle.copy(
                    lastNetworkAttemptEpochMs = nowEpochMs,
                    consecutiveFailures = throttle.consecutiveFailures + 1,
                )
            }
            try {
                throttleStore.save(updatedThrottle)
            } catch (_: Exception) {
            }
        }

        val failureReason = fetch.failureReason ?: return WidgetRefreshOutcome.Refreshed(sanitizedSnapshot)

        return when (failureReason) {
            WidgetRefreshFailureReason.UNAUTHENTICATED -> WidgetRefreshOutcome.Refused(
                reason = WidgetRefreshFailureReason.UNAUTHENTICATED,
                snapshot = sanitizedSnapshot,
                message = "Sign in to PocketAgent to refresh.",
            )

            WidgetRefreshFailureReason.LOCKED -> WidgetRefreshOutcome.Refused(
                reason = WidgetRefreshFailureReason.LOCKED,
                snapshot = sanitizedSnapshot,
                message = "Unlock PocketAgent to refresh.",
            )

            WidgetRefreshFailureReason.UNCONFIGURED -> WidgetRefreshOutcome.Refused(
                reason = WidgetRefreshFailureReason.UNCONFIGURED,
                snapshot = sanitizedSnapshot,
                message = "Open PocketAgent to connect a server.",
            )

            WidgetRefreshFailureReason.CROSS_ORIGIN_REDIRECT_REFUSED -> WidgetRefreshOutcome.Failed(
                reason = WidgetRefreshFailureReason.CROSS_ORIGIN_REDIRECT_REFUSED,
                snapshot = sanitizedSnapshot,
                message = "Blocked cross-origin redirect.",
            )

            WidgetRefreshFailureReason.SERVER_ERROR -> WidgetRefreshOutcome.Failed(
                reason = WidgetRefreshFailureReason.SERVER_ERROR,
                snapshot = sanitizedSnapshot,
                message = sanitizedSnapshot.lastErrorMessage ?: "Server error.",
            )

            WidgetRefreshFailureReason.INVALID_RESPONSE -> WidgetRefreshOutcome.Failed(
                reason = WidgetRefreshFailureReason.INVALID_RESPONSE,
                snapshot = sanitizedSnapshot,
                message = "Invalid server response.",
            )

            WidgetRefreshFailureReason.NETWORK_UNAVAILABLE -> WidgetRefreshOutcome.Failed(
                reason = WidgetRefreshFailureReason.NETWORK_UNAVAILABLE,
                snapshot = sanitizedSnapshot,
                message = "PocketAgent server is offline.",
            )
        }
    }
}

// ---- Quick Settings `AgentsStatusTileService` safe subtitle presenter ----

/**
 * Neutral, zero-secret subtitle and active-state presentation for `AgentsStatusTileService`.
 *
 * - Locked -> subtitle `"Locked"`, inactive (`isActive = false`)
 * - Signed out / unconfigured -> subtitle `"Open"`, inactive (`isActive = false`)
 * - Unlocked counts -> live counts only (never server names, prompts, commands, or secrets)
 */
data class AgentsStatusTilePresentation(
    val subtitle: String,
    val isActive: Boolean,
) {
    companion object {
        fun from(snapshot: WidgetSummarySnapshot): AgentsStatusTilePresentation {
            val safe = WidgetSummaryMapper.sanitizeSnapshot(snapshot)
            return when (safe.reachability) {
                WidgetReachability.LOCKED -> AgentsStatusTilePresentation(
                    subtitle = "Locked",
                    isActive = false,
                )

                WidgetReachability.UNAUTHENTICATED,
                WidgetReachability.UNCONFIGURED,
                -> AgentsStatusTilePresentation(
                    subtitle = "Open",
                    isActive = false,
                )

                WidgetReachability.ONLINE,
                WidgetReachability.DEGRADED,
                WidgetReachability.OFFLINE,
                -> {
                    val waiting = safe.pendingApprovals
                    val running = safe.activeAgents
                    when {
                        waiting > 0 && running > 0 -> AgentsStatusTilePresentation(
                            subtitle = "$waiting waiting · $running running",
                            isActive = true,
                        )

                        waiting > 0 -> AgentsStatusTilePresentation(
                            subtitle = "$waiting waiting",
                            isActive = true,
                        )

                        running > 0 -> AgentsStatusTilePresentation(
                            subtitle = "$running running",
                            isActive = true,
                        )

                        safe.reachability == WidgetReachability.OFFLINE -> AgentsStatusTilePresentation(
                            subtitle = "Offline",
                            isActive = false,
                        )

                        else -> AgentsStatusTilePresentation(
                            subtitle = "0 running",
                            isActive = false,
                        )
                    }
                }
            }
        }
    }
}
