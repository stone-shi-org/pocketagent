package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.UUID

// ---- Protocol wire mirrors (`packages/protocol/src/agent-summary.ts`) ----

@Serializable
data class CodingAgentStatusCountsDto(
    val needYou: Int = 0,
    val running: Int = 0,
    val unread: Int = 0,
    val idle: Int = 0,
)

@Serializable
data class PocketAgentStatusCountsDto(
    val needYou: Int = 0,
    val running: Int = 0,
    val unread: Int = 0,
)

@Serializable
data class AgentStatusByKindDto(
    val coding: CodingAgentStatusCountsDto = CodingAgentStatusCountsDto(),
    val pocket: PocketAgentStatusCountsDto = PocketAgentStatusCountsDto(),
)

/** Mirrors `AgentStatusSummary` from `GET /api/agents/summary` (counts only). */
@Serializable
data class AgentStatusSummaryDto(
    val needYou: Int = 0,
    val running: Int = 0,
    val unread: Int = 0,
    val idle: Int = 0,
    val queued: Int = 0,
    val byKind: AgentStatusByKindDto = AgentStatusByKindDto(),
    val computedAt: Long = 0L,
)

@Serializable
data class HubAgentSummaryTotalsDto(
    val needYou: Int = 0,
    val running: Int = 0,
    val unread: Int = 0,
    val idle: Int = 0,
    val queued: Int = 0,
    val byKind: AgentStatusByKindDto = AgentStatusByKindDto(),
)

@Serializable
data class HubAgentSummaryHostDto(
    val hostId: String = "",
    val label: String = "",
    val online: Boolean = false,
    val platform: String? = null,
    val status: String = "",
    val fetchedAt: Long? = null,
    val summary: AgentStatusSummaryDto? = null,
)

/** Mirrors `HubAgentSummaryResponse` from `GET /api/hub/agents/summary` (counts only). */
@Serializable
data class HubAgentSummaryResponseDto(
    val totals: HubAgentSummaryTotalsDto = HubAgentSummaryTotalsDto(),
    val hosts: List<HubAgentSummaryHostDto> = emptyList(),
    val computedAt: Long = 0L,
)

// ---- Widget presentation model ----

@Serializable
enum class WidgetReachability(val shortLabel: String) {
    @SerialName("online")
    ONLINE("Online"),

    @SerialName("degraded")
    DEGRADED("Partial"),

    @SerialName("offline")
    OFFLINE("Offline"),

    @SerialName("unauthenticated")
    UNAUTHENTICATED("Sign in"),

    @SerialName("unconfigured")
    UNCONFIGURED("Set up"),

    @SerialName("locked")
    LOCKED("Locked"),
}

/**
 * Counts-only CI build summary extracted from `GET /api/ci/agent-builds` or
 * `GET /api/hub/ci/agent-builds` (PA-386, mirrors iOS PA-359 `WidgetCIBuildCounts`).
 *
 * Strips all repo names, branches, build keys, host labels, and chat titles so zero
 * private strings ever reach widgets, DreamService, or persisted snapshot files.
 */
@Serializable
data class WidgetCIBuildCounts(
    val running: Int = 0,
    val passed: Int = 0,
    val failed: Int = 0,
) {
    val safeRunning: Int get() = maxOf(0, running)
    val safePassed: Int get() = maxOf(0, passed)
    val safeFailed: Int get() = maxOf(0, failed)

    companion object {
        val ZERO = WidgetCIBuildCounts(running = 0, passed = 0, failed = 0)

        fun fromStates(states: List<String>): WidgetCIBuildCounts =
            fromEnvelope(
                items = states.map { it to null },
                unseenFailedCount = null,
            )

        /**
         * Aggregates counts-only CI build totals from `/api/ci/agent-builds` or
         * `/api/hub/ci/agent-builds`. When `unseenFailedCount` (or per-item `unseen`)
         * is provided by the server, already-seen failures are excluded from `failed`
         * so triaged failures do not keep the desk monitor stuck in red `CI FAILED`.
         */
        fun fromEnvelope(
            items: List<Pair<String, Boolean?>>,
            unseenFailedCount: Int?,
        ): WidgetCIBuildCounts {
            var running = 0
            var passed = 0
            var failedFromItems = 0
            for ((rawState, unseen) in items) {
                when (rawState.trim().lowercase()) {
                    "running", "waiting", "queued" -> running += 1
                    "passed" -> passed += 1
                    "failed" -> {
                        if (unseen != false) {
                            failedFromItems += 1
                        }
                    }
                }
            }
            val effectiveFailed = unseenFailedCount?.let { maxOf(0, it) } ?: failedFromItems
            return WidgetCIBuildCounts(
                running = running,
                passed = passed,
                failed = effectiveFailed,
            )
        }

        /**
         * Aggregates counts-only CI build totals from a Hub `GET /api/hub/ci/agent-builds`
         * response, inspecting per-host probe statuses in `hosts[]`.
         *
         * Hub returns HTTP 200 even when hosts are `unreachable` or `unavailable` and omits
         * their builds from `items`. Unseen failures reported by `ok` hosts are always surfaced;
         * if there are none and any host is non-`ok` (or no host is `ok`), returns `null` (unknown)
         * so callers retain previous known counts (with original age) or hide the CI badge
         * instead of turning an unreachable host into "CI OK".
         */
        fun fromHubEnvelope(
            items: List<Pair<String, Boolean?>>,
            unseenFailedCount: Int?,
            hostStatuses: List<String>?,
        ): WidgetCIBuildCounts? {
            if (hostStatuses.isNullOrEmpty()) return null
            val normalized = hostStatuses.map { it.trim().lowercase() }
            val okHostCount = normalized.count { it == "ok" }
            if (okHostCount <= 0) return null
            val counts = fromEnvelope(items = items, unseenFailedCount = unseenFailedCount)
            if (counts.failed > 0) return counts
            if (okHostCount < normalized.size) return null
            return counts
        }
    }
}

/**
 * Counts-only snapshot rendered by Small, Medium, and Desk Monitor Jetpack Glance widgets
 * and `DreamService`.
 *
 * Security & privacy invariants:
 * - Zero prompts, commands, transcripts, note text, repo/branch names, paths, or secrets.
 * - While App Lock is active or signed out, all counts are strictly zero and labels are neutral.
 */
@Serializable
data class WidgetSummarySnapshot(
    val profileId: String? = null,
    val serverName: String = "PocketAgent",
    val serverKind: ServerKind = ServerKind.UNKNOWN,
    val reachability: WidgetReachability,
    val pendingApprovals: Int = 0,
    val activeAgents: Int = 0,
    val activeCodingAgents: Int = 0,
    val activePocketAgents: Int = 0,
    val unreadCount: Int = 0,
    val queuedCount: Int = 0,
    val onlineHosts: Int = 0,
    val totalHosts: Int = 0,
    val ciRunningCount: Int = 0,
    val ciPassedCount: Int = 0,
    val ciFailedCount: Int = 0,
    val ciStatusKnown: Boolean = (ciRunningCount > 0 || ciPassedCount > 0 || ciFailedCount > 0),
    val ciFetchedAtEpochMs: Long? = null,
    val fetchedAtEpochMs: Long = 0L,
    val lastErrorMessage: String? = null,
) {
    val hasAttention: Boolean
        get() = reachability != WidgetReachability.LOCKED &&
            reachability != WidgetReachability.UNAUTHENTICATED &&
            reachability != WidgetReachability.UNCONFIGURED &&
            pendingApprovals > 0

    val hasCiFailure: Boolean
        get() = showsCounts && ciStatusKnown && ciFailedCount > 0

    val showsCounts: Boolean
        get() = reachability == WidgetReachability.ONLINE ||
            reachability == WidgetReachability.DEGRADED ||
            reachability == WidgetReachability.OFFLINE

    fun isStale(nowEpochMs: Long, maxAgeMs: Long = 900_000L): Boolean =
        (nowEpochMs - fetchedAtEpochMs) >= maxAgeMs
}

/** Pure mapping, endpoint selection, and sanitization helpers for Glance widgets. */
object WidgetSummaryMapper {
    const val MAX_ERROR_MESSAGE_LENGTH: Int = 60

    fun endpointPath(kind: ServerKind): String = when (kind) {
        ServerKind.HUB -> "/api/hub/agents/summary"
        ServerKind.STANDALONE, ServerKind.UNKNOWN -> "/api/agents/summary"
    }

    fun ciEndpointPath(kind: ServerKind): String = when (kind) {
        ServerKind.HUB -> "/api/hub/ci/agent-builds"
        ServerKind.STANDALONE, ServerKind.UNKNOWN -> "/api/ci/agent-builds"
    }

    /**
     * Resolves CI counts after a fetch attempt: uses [fetched] on success, retains previous
     * known CI counts (with their original [WidgetSummarySnapshot.ciFetchedAtEpochMs] age)
     * for the same non-locked profile when the CI endpoint fails, or returns `(null, null)`
     * (unknown -> hide CI badge, never claim "CI OK").
     */
    fun resolveCIStatus(
        fetched: WidgetCIBuildCounts?,
        profileId: String,
        previous: WidgetSummarySnapshot?,
        nowEpochMs: Long,
    ): Pair<WidgetCIBuildCounts?, Long?> {
        if (fetched != null) {
            return fetched to nowEpochMs
        }
        if (previous != null &&
            previous.profileId == profileId &&
            previous.showsCounts &&
            previous.ciStatusKnown
        ) {
            return WidgetCIBuildCounts(
                running = maxOf(0, previous.ciRunningCount),
                passed = maxOf(0, previous.ciPassedCount),
                failed = maxOf(0, previous.ciFailedCount),
            ) to (previous.ciFetchedAtEpochMs ?: previous.fetchedAtEpochMs)
        }
        return null to null
    }

    fun fromStandalone(
        dto: AgentStatusSummaryDto,
        profile: ServerProfile,
        ciCounts: WidgetCIBuildCounts? = null,
        ciFetchedAtEpochMs: Long? = null,
        fetchedAtEpochMs: Long = System.currentTimeMillis(),
    ): WidgetSummarySnapshot = WidgetSummarySnapshot(
        profileId = profile.id,
        serverName = sanitizeLabel(profile.name),
        serverKind = ServerKind.STANDALONE,
        reachability = WidgetReachability.ONLINE,
        pendingApprovals = maxOf(0, dto.needYou),
        activeAgents = maxOf(0, dto.running),
        activeCodingAgents = maxOf(0, dto.byKind.coding.running),
        activePocketAgents = maxOf(0, dto.byKind.pocket.running),
        unreadCount = maxOf(0, dto.unread),
        queuedCount = maxOf(0, dto.queued),
        onlineHosts = 1,
        totalHosts = 1,
        ciRunningCount = ciCounts?.safeRunning ?: 0,
        ciPassedCount = ciCounts?.safePassed ?: 0,
        ciFailedCount = ciCounts?.safeFailed ?: 0,
        ciStatusKnown = ciCounts != null,
        ciFetchedAtEpochMs = if (ciCounts != null) (ciFetchedAtEpochMs ?: fetchedAtEpochMs) else null,
        fetchedAtEpochMs = fetchedAtEpochMs,
    )

    fun fromHub(
        dto: HubAgentSummaryResponseDto,
        profile: ServerProfile,
        ciCounts: WidgetCIBuildCounts? = null,
        ciFetchedAtEpochMs: Long? = null,
        fetchedAtEpochMs: Long = System.currentTimeMillis(),
    ): WidgetSummarySnapshot {
        val total = dto.hosts.size
        val healthy = dto.hosts.count { it.online && it.status == "ok" }
        val reachability = if (total > 0 && healthy < total) {
            WidgetReachability.DEGRADED
        } else {
            WidgetReachability.ONLINE
        }
        return WidgetSummarySnapshot(
            profileId = profile.id,
            serverName = sanitizeLabel(profile.name),
            serverKind = ServerKind.HUB,
            reachability = reachability,
            pendingApprovals = maxOf(0, dto.totals.needYou),
            activeAgents = maxOf(0, dto.totals.running),
            activeCodingAgents = maxOf(0, dto.totals.byKind.coding.running),
            activePocketAgents = maxOf(0, dto.totals.byKind.pocket.running),
            unreadCount = maxOf(0, dto.totals.unread),
            queuedCount = maxOf(0, dto.totals.queued),
            onlineHosts = healthy,
            totalHosts = total,
            ciRunningCount = ciCounts?.safeRunning ?: 0,
            ciPassedCount = ciCounts?.safePassed ?: 0,
            ciFailedCount = ciCounts?.safeFailed ?: 0,
            ciStatusKnown = ciCounts != null,
            ciFetchedAtEpochMs = if (ciCounts != null) (ciFetchedAtEpochMs ?: fetchedAtEpochMs) else null,
            fetchedAtEpochMs = fetchedAtEpochMs,
        )
    }

    /** Neutral fail-closed locked snapshot: zero counts, neutral title, zero server metadata. */
    fun locked(fetchedAtEpochMs: Long = System.currentTimeMillis()): WidgetSummarySnapshot =
        WidgetSummarySnapshot(
            profileId = null,
            serverName = "PocketAgent",
            serverKind = ServerKind.UNKNOWN,
            reachability = WidgetReachability.LOCKED,
            pendingApprovals = 0,
            activeAgents = 0,
            activeCodingAgents = 0,
            activePocketAgents = 0,
            unreadCount = 0,
            queuedCount = 0,
            onlineHosts = 0,
            totalHosts = 0,
            ciRunningCount = 0,
            ciPassedCount = 0,
            ciFailedCount = 0,
            ciStatusKnown = false,
            ciFetchedAtEpochMs = null,
            fetchedAtEpochMs = fetchedAtEpochMs,
            lastErrorMessage = "Unlock PocketAgent",
        )

    /** Signed-out placeholder: strictly zero counts. */
    fun unauthenticated(
        profile: ServerProfile? = null,
        fetchedAtEpochMs: Long = System.currentTimeMillis(),
    ): WidgetSummarySnapshot = WidgetSummarySnapshot(
        profileId = profile?.id,
        serverName = "PocketAgent",
        serverKind = profile?.kind ?: ServerKind.UNKNOWN,
        reachability = WidgetReachability.UNAUTHENTICATED,
        pendingApprovals = 0,
        activeAgents = 0,
        activeCodingAgents = 0,
        activePocketAgents = 0,
        unreadCount = 0,
        queuedCount = 0,
        onlineHosts = 0,
        totalHosts = 0,
        ciRunningCount = 0,
        ciPassedCount = 0,
        ciFailedCount = 0,
        ciStatusKnown = false,
        ciFetchedAtEpochMs = null,
        fetchedAtEpochMs = fetchedAtEpochMs,
        lastErrorMessage = "Sign in to view status",
    )

    fun unconfigured(fetchedAtEpochMs: Long = System.currentTimeMillis()): WidgetSummarySnapshot =
        WidgetSummarySnapshot(
            profileId = null,
            serverName = "PocketAgent",
            serverKind = ServerKind.UNKNOWN,
            reachability = WidgetReachability.UNCONFIGURED,
            ciRunningCount = 0,
            ciPassedCount = 0,
            ciFailedCount = 0,
            ciStatusKnown = false,
            ciFetchedAtEpochMs = null,
            fetchedAtEpochMs = fetchedAtEpochMs,
            lastErrorMessage = "Connect a server",
        )

    fun offline(
        profile: ServerProfile,
        previous: WidgetSummarySnapshot? = null,
        fetchedAtEpochMs: Long = System.currentTimeMillis(),
        errorMessage: String? = null,
    ): WidgetSummarySnapshot {
        val sameProfile = if (previous != null &&
            previous.profileId == profile.id &&
            previous.showsCounts
        ) {
            previous
        } else {
            null
        }
        val ciKnown = sameProfile?.ciStatusKnown == true
        return WidgetSummarySnapshot(
            profileId = profile.id,
            serverName = sanitizeLabel(profile.name),
            serverKind = profile.kind,
            reachability = WidgetReachability.OFFLINE,
            pendingApprovals = sameProfile?.pendingApprovals ?: 0,
            activeAgents = sameProfile?.activeAgents ?: 0,
            activeCodingAgents = sameProfile?.activeCodingAgents ?: 0,
            activePocketAgents = sameProfile?.activePocketAgents ?: 0,
            unreadCount = sameProfile?.unreadCount ?: 0,
            queuedCount = sameProfile?.queuedCount ?: 0,
            onlineHosts = 0,
            totalHosts = sameProfile?.totalHosts ?: if (profile.kind == ServerKind.HUB) 0 else 1,
            ciRunningCount = if (ciKnown) maxOf(0, sameProfile.ciRunningCount) else 0,
            ciPassedCount = if (ciKnown) maxOf(0, sameProfile.ciPassedCount) else 0,
            ciFailedCount = if (ciKnown) maxOf(0, sameProfile.ciFailedCount) else 0,
            ciStatusKnown = ciKnown,
            ciFetchedAtEpochMs = if (ciKnown) sameProfile.ciFetchedAtEpochMs else null,
            fetchedAtEpochMs = sameProfile?.fetchedAtEpochMs ?: fetchedAtEpochMs,
            lastErrorMessage = sanitizeErrorMessage(errorMessage) ?: "Offline",
        )
    }

    fun sanitizeErrorMessage(raw: String?): String? {
        if (raw == null) return null
        val cleaned = stripControlCharsAndUnpairedSurrogates(raw).trim()
        if (cleaned.isEmpty()) return null
        if (looksLikeSecretOrSensitive(cleaned)) return "Request failed"
        return cleaned.take(MAX_ERROR_MESSAGE_LENGTH)
    }

    /**
     * Enforces zero-secret & fail-closed invariants on any [WidgetSummarySnapshot]
     * loaded from disk or received from upstream mappers.
     */
    fun sanitizeSnapshot(snapshot: WidgetSummarySnapshot): WidgetSummarySnapshot {
        val safeName = sanitizeLabel(snapshot.serverName)
        val safeError = sanitizeErrorMessage(snapshot.lastErrorMessage)
        return when (snapshot.reachability) {
            WidgetReachability.LOCKED -> locked(fetchedAtEpochMs = snapshot.fetchedAtEpochMs)
            WidgetReachability.UNAUTHENTICATED -> WidgetSummarySnapshot(
                profileId = null,
                serverName = "PocketAgent",
                serverKind = ServerKind.UNKNOWN,
                reachability = WidgetReachability.UNAUTHENTICATED,
                pendingApprovals = 0,
                activeAgents = 0,
                activeCodingAgents = 0,
                activePocketAgents = 0,
                unreadCount = 0,
                queuedCount = 0,
                onlineHosts = 0,
                totalHosts = 0,
                ciRunningCount = 0,
                ciPassedCount = 0,
                ciFailedCount = 0,
                ciStatusKnown = false,
                ciFetchedAtEpochMs = null,
                fetchedAtEpochMs = snapshot.fetchedAtEpochMs,
                lastErrorMessage = "Sign in to view status",
            )

            WidgetReachability.UNCONFIGURED -> unconfigured(fetchedAtEpochMs = snapshot.fetchedAtEpochMs)
            WidgetReachability.ONLINE,
            WidgetReachability.DEGRADED,
            WidgetReachability.OFFLINE,
            -> {
                val clampedCiRunning = maxOf(0, snapshot.ciRunningCount)
                val clampedCiPassed = maxOf(0, snapshot.ciPassedCount)
                val clampedCiFailed = maxOf(0, snapshot.ciFailedCount)
                val resolvedCiKnown = snapshot.ciStatusKnown ||
                    clampedCiRunning > 0 ||
                    clampedCiPassed > 0 ||
                    clampedCiFailed > 0
                snapshot.copy(
                    serverName = safeName,
                    pendingApprovals = maxOf(0, snapshot.pendingApprovals),
                    activeAgents = maxOf(0, snapshot.activeAgents),
                    activeCodingAgents = maxOf(0, snapshot.activeCodingAgents),
                    activePocketAgents = maxOf(0, snapshot.activePocketAgents),
                    unreadCount = maxOf(0, snapshot.unreadCount),
                    queuedCount = maxOf(0, snapshot.queuedCount),
                    onlineHosts = maxOf(0, snapshot.onlineHosts),
                    totalHosts = maxOf(0, snapshot.totalHosts),
                    ciRunningCount = clampedCiRunning,
                    ciPassedCount = clampedCiPassed,
                    ciFailedCount = clampedCiFailed,
                    ciStatusKnown = resolvedCiKnown,
                    ciFetchedAtEpochMs = if (resolvedCiKnown) snapshot.ciFetchedAtEpochMs else null,
                    lastErrorMessage = safeError,
                )
            }
        }
    }

    internal fun sanitizeLabel(raw: String): String {
        val cleaned = stripControlCharsAndUnpairedSurrogates(raw).trim()
        if (cleaned.isEmpty() || looksLikeSecretOrSensitive(cleaned)) return "PocketAgent"
        return truncateSafeUnicode(cleaned, 40).trim().ifEmpty { "PocketAgent" }
    }

    private val credentialPrefixes = listOf(
        "pah_",
        "pam_",
        "pan_",
        "phm_",
        "pax_",
        "pab_",
        "pad_",
        "sk-",
        "ghp_",
        "xoxb-",
    )

    internal fun looksLikeSecretOrSensitive(text: String): Boolean {
        val lower = text.lowercase()
        if (lower.contains("-----begin ") ||
            lower.contains("bearer ") ||
            lower.contains("pocketagent_sid=") ||
            lower.contains("pocketagent_hub_sid=") ||
            lower.contains("cookie:") ||
            lower.contains("authorization:") ||
            lower.contains("password=") ||
            lower.contains("token=")
        ) {
            return true
        }
        val tokens = text.split(Regex("[\\s=:\"'()\\[\\],;]+"))
        for (tok in tokens) {
            if (tok.length < 12) continue
            val tLower = tok.lowercase()
            if (credentialPrefixes.any { prefix ->
                    tLower.startsWith(prefix) && (if (prefix.length <= 4) tok.length >= 12 else tok.length >= 20)
                }
            ) {
                return true
            }
        }
        return false
    }

    private fun stripControlCharsAndUnpairedSurrogates(raw: String): String {
        val sb = StringBuilder(raw.length)
        var i = 0
        while (i < raw.length) {
            val ch = raw[i]
            when {
                ch.code < 0x20 || ch.code == 0x7f || (ch.code in 0x80..0x9f) -> {
                    sb.append(' ')
                    i += 1
                }

                Character.isHighSurrogate(ch) -> {
                    if (i + 1 < raw.length && Character.isLowSurrogate(raw[i + 1])) {
                        sb.append(ch)
                        sb.append(raw[i + 1])
                        i += 2
                    } else {
                        i += 1
                    }
                }

                Character.isLowSurrogate(ch) -> {
                    i += 1
                }

                else -> {
                    sb.append(ch)
                    i += 1
                }
            }
        }
        return sb.toString().replace(Regex(" {2,}"), " ")
    }

    private fun truncateSafeUnicode(raw: String, maxCodePoints: Int): String {
        if (maxCodePoints <= 0) return ""
        val sb = StringBuilder()
        var count = 0
        var i = 0
        while (i < raw.length && count < maxCodePoints) {
            val ch = raw[i]
            if (Character.isHighSurrogate(ch) && i + 1 < raw.length && Character.isLowSurrogate(raw[i + 1])) {
                sb.append(ch)
                sb.append(raw[i + 1])
                i += 2
                count += 1
            } else if (!Character.isSurrogate(ch)) {
                sb.append(ch)
                i += 1
                count += 1
            } else {
                i += 1
            }
        }
        return sb.toString()
    }
}

/**
 * Fail-closed presentation redactor ensuring Glance widgets NEVER display stale counts
 * or server names while App Lock is active, signed out, or unconfigured.
 */
object WidgetSummaryRedactor {
    fun effectiveSnapshot(
        rawSnapshot: WidgetSummarySnapshot?,
        isAppLockEnabled: Boolean,
        isAppLocked: Boolean,
        hasConfiguredServer: Boolean,
        activeProfileId: String?,
        isSignedOut: Boolean = false,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): WidgetSummarySnapshot {
        // Fail closed first on App Lock, even if a cached snapshot exists on disk.
        if (AppLockPolicy.shouldRedactWidgetSummary(isAppLockEnabled, isAppLocked)) {
            return WidgetSummaryMapper.locked(nowEpochMs)
        }
        if (!hasConfiguredServer || activeProfileId == null) {
            return WidgetSummaryMapper.unconfigured(nowEpochMs)
        }
        if (isSignedOut) {
            return WidgetSummaryMapper.unauthenticated(fetchedAtEpochMs = nowEpochMs)
        }
        if (rawSnapshot == null) {
            return WidgetSummaryMapper.unauthenticated(fetchedAtEpochMs = nowEpochMs)
        }
        if (rawSnapshot.reachability == WidgetReachability.LOCKED) {
            return WidgetSummaryMapper.locked(nowEpochMs)
        }
        if (rawSnapshot.reachability == WidgetReachability.UNAUTHENTICATED) {
            return WidgetSummaryMapper.unauthenticated(fetchedAtEpochMs = nowEpochMs)
        }
        if (rawSnapshot.reachability == WidgetReachability.UNCONFIGURED) {
            return WidgetSummaryMapper.unconfigured(nowEpochMs)
        }
        // Prevent cross-server stale snapshot display right after server switch.
        if (rawSnapshot.profileId != null && rawSnapshot.profileId != activeProfileId) {
            return WidgetSummaryMapper.unauthenticated(fetchedAtEpochMs = nowEpochMs)
        }
        return WidgetSummaryMapper.sanitizeSnapshot(rawSnapshot)
    }
}

/** Atomic file persistence for counts-only widget snapshots (in `noBackupFilesDir`). */
class WidgetSummarySnapshotStore(
    val snapshotFile: File,
) {
    private val lock = Any()
    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    fun load(): WidgetSummarySnapshot? = synchronized(lock) {
        if (!snapshotFile.exists()) return@synchronized null
        try {
            val decoded = json.decodeFromString<WidgetSummarySnapshot>(snapshotFile.readText(Charsets.UTF_8))
            WidgetSummaryMapper.sanitizeSnapshot(decoded)
        } catch (_: Exception) {
            null
        }
    }

    fun save(snapshot: WidgetSummarySnapshot) = synchronized(lock) {
        val sanitized = WidgetSummaryMapper.sanitizeSnapshot(snapshot)
        val parent = snapshotFile.parentFile
        if (parent != null && !parent.exists()) parent.mkdirs()
        val bytes = json.encodeToString(sanitized).toByteArray(Charsets.UTF_8)
        val tmp = File(parent, ".${snapshotFile.name}.${UUID.randomUUID().toString().take(8)}.tmp")
        try {
            FileOutputStream(tmp).use { fos ->
                fos.write(bytes)
                fos.fd.sync()
            }
            try {
                Files.move(
                    tmp.toPath(),
                    snapshotFile.toPath(),
                    StandardCopyOption.ATOMIC_MOVE,
                    StandardCopyOption.REPLACE_EXISTING,
                )
            } catch (_: Exception) {
                Files.move(tmp.toPath(), snapshotFile.toPath(), StandardCopyOption.REPLACE_EXISTING)
            }
        } catch (err: Exception) {
            tmp.delete()
            throw err
        }
    }

    fun clear() = synchronized(lock) {
        snapshotFile.delete()
    }
}

/**
 * Counts-only client fetching `GET /api/agents/summary` or `GET /api/hub/agents/summary`
 * (zero new backend endpoints) with fail-closed App Lock enforcement and `OriginGuard`
 * + `SameOriginRedirectPolicy`.
 */
class WidgetSummaryClient(
    private val transport: HttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
) {
    private val json = Json { ignoreUnknownKeys = true }

    fun buildRequest(profile: ServerProfile, cookieHeader: String): HttpRequest? =
        buildGetRequest(
            profile = profile,
            path = WidgetSummaryMapper.endpointPath(profile.kind),
            cookieHeader = cookieHeader,
        )

    fun buildCIRequest(profile: ServerProfile, cookieHeader: String): HttpRequest? =
        buildGetRequest(
            profile = profile,
            path = WidgetSummaryMapper.ciEndpointPath(profile.kind),
            cookieHeader = cookieHeader,
        )

    private fun buildGetRequest(
        profile: ServerProfile,
        path: String,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = try {
            ServerURLNormalizer.normalize(profile.urlString)
        } catch (_: ServerURLValidationError) {
            return null
        }
        val guard = OriginGuard.fromUrlString(normalized) ?: return null
        val url = "$normalized$path"
        if (!guard.isSameOriginNavigation(url)) return null
        return HttpRequest(
            url = url,
            method = "GET",
            headers = mapOf(
                "Accept" to "application/json",
                "Cookie" to cookieHeader,
            ),
        )
    }

    suspend fun fetchSummary(
        profile: ServerProfile?,
        previous: WidgetSummarySnapshot? = null,
        isAppLockEnabled: Boolean = false,
        isAppLocked: Boolean = false,
        includeCIStatus: Boolean = false,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): WidgetSummarySnapshot = fetchSummaryOutcome(
        profile = profile,
        previous = previous,
        isAppLockEnabled = isAppLockEnabled,
        isAppLocked = isAppLocked,
        includeCIStatus = includeCIStatus,
        nowEpochMs = nowEpochMs,
    ).snapshot

    suspend fun fetchSummaryOutcome(
        profile: ServerProfile?,
        previous: WidgetSummarySnapshot? = null,
        isAppLockEnabled: Boolean = false,
        isAppLocked: Boolean = false,
        includeCIStatus: Boolean = false,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): WidgetSummaryFetchOutcome {
        // Fail-closed: never perform network fetch or reveal counts while locked.
        if (AppLockPolicy.shouldRedactWidgetSummary(isAppLockEnabled, isAppLocked)) {
            return WidgetSummaryFetchOutcome(
                snapshot = WidgetSummaryMapper.locked(nowEpochMs),
                failureReason = WidgetRefreshFailureReason.LOCKED,
                didAttemptNetwork = false,
            )
        }
        if (profile == null) {
            return WidgetSummaryFetchOutcome(
                snapshot = WidgetSummaryMapper.unconfigured(nowEpochMs),
                failureReason = WidgetRefreshFailureReason.UNCONFIGURED,
                didAttemptNetwork = false,
            )
        }
        val origin = profile.origin ?: return WidgetSummaryFetchOutcome(
            snapshot = WidgetSummaryMapper.offline(
                profile = profile,
                previous = previous,
                fetchedAtEpochMs = nowEpochMs,
                errorMessage = "Invalid server URL",
            ),
            failureReason = WidgetRefreshFailureReason.NETWORK_UNAVAILABLE,
            didAttemptNetwork = false,
        )
        val cookieHeader = PushCookieFilter.extractSessionCookieHeader(cookieHeaderProvider(origin))
            ?: return WidgetSummaryFetchOutcome(
                snapshot = WidgetSummaryMapper.unauthenticated(profile = profile, fetchedAtEpochMs = nowEpochMs),
                failureReason = WidgetRefreshFailureReason.UNAUTHENTICATED,
                didAttemptNetwork = false,
            )

        val request = buildRequest(profile, cookieHeader)
            ?: return WidgetSummaryFetchOutcome(
                snapshot = WidgetSummaryMapper.offline(
                    profile = profile,
                    previous = previous,
                    fetchedAtEpochMs = nowEpochMs,
                    errorMessage = "Invalid server URL",
                ),
                failureReason = WidgetRefreshFailureReason.NETWORK_UNAVAILABLE,
                didAttemptNetwork = false,
            )

        return try {
            val response = transport.execute(request)
            when (response.statusCode) {
                401, 403 -> WidgetSummaryFetchOutcome(
                    snapshot = WidgetSummaryMapper.unauthenticated(
                        profile = profile,
                        fetchedAtEpochMs = nowEpochMs,
                    ),
                    failureReason = WidgetRefreshFailureReason.UNAUTHENTICATED,
                    didAttemptNetwork = true,
                )

                in 200..299 -> {
                    val body = response.body.toString(Charsets.UTF_8)
                    if (profile.kind == ServerKind.HUB) {
                        val dto = try {
                            json.decodeFromString<HubAgentSummaryResponseDto>(body)
                        } catch (_: Exception) {
                            null
                        }
                        if (dto != null) {
                            val fetchedCi = if (includeCIStatus) {
                                fetchCIBuildCounts(profile, cookieHeader)
                            } else {
                                null
                            }
                            val (resolvedCi, resolvedCiFetchedAt) = WidgetSummaryMapper.resolveCIStatus(
                                fetched = fetchedCi,
                                profileId = profile.id,
                                previous = previous,
                                nowEpochMs = nowEpochMs,
                            )
                            WidgetSummaryFetchOutcome(
                                snapshot = WidgetSummaryMapper.fromHub(
                                    dto = dto,
                                    profile = profile,
                                    ciCounts = resolvedCi,
                                    ciFetchedAtEpochMs = resolvedCiFetchedAt,
                                    fetchedAtEpochMs = nowEpochMs,
                                ),
                                failureReason = null,
                                didAttemptNetwork = true,
                            )
                        } else {
                            WidgetSummaryFetchOutcome(
                                snapshot = WidgetSummaryMapper.offline(
                                    profile = profile,
                                    previous = previous,
                                    fetchedAtEpochMs = nowEpochMs,
                                    errorMessage = "Invalid response",
                                ),
                                failureReason = WidgetRefreshFailureReason.INVALID_RESPONSE,
                                didAttemptNetwork = true,
                            )
                        }
                    } else {
                        val dto = try {
                            json.decodeFromString<AgentStatusSummaryDto>(body)
                        } catch (_: Exception) {
                            null
                        }
                        if (dto != null) {
                            val fetchedCi = if (includeCIStatus) {
                                fetchCIBuildCounts(profile, cookieHeader)
                            } else {
                                null
                            }
                            val (resolvedCi, resolvedCiFetchedAt) = WidgetSummaryMapper.resolveCIStatus(
                                fetched = fetchedCi,
                                profileId = profile.id,
                                previous = previous,
                                nowEpochMs = nowEpochMs,
                            )
                            WidgetSummaryFetchOutcome(
                                snapshot = WidgetSummaryMapper.fromStandalone(
                                    dto = dto,
                                    profile = profile,
                                    ciCounts = resolvedCi,
                                    ciFetchedAtEpochMs = resolvedCiFetchedAt,
                                    fetchedAtEpochMs = nowEpochMs,
                                ),
                                failureReason = null,
                                didAttemptNetwork = true,
                            )
                        } else {
                            WidgetSummaryFetchOutcome(
                                snapshot = WidgetSummaryMapper.offline(
                                    profile = profile,
                                    previous = previous,
                                    fetchedAtEpochMs = nowEpochMs,
                                    errorMessage = "Invalid response",
                                ),
                                failureReason = WidgetRefreshFailureReason.INVALID_RESPONSE,
                                didAttemptNetwork = true,
                            )
                        }
                    }
                }

                else -> WidgetSummaryFetchOutcome(
                    snapshot = WidgetSummaryMapper.offline(
                        profile = profile,
                        previous = previous,
                        fetchedAtEpochMs = nowEpochMs,
                        errorMessage = "Server error (${response.statusCode})",
                    ),
                    failureReason = WidgetRefreshFailureReason.SERVER_ERROR,
                    didAttemptNetwork = true,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: SameOriginRedirectException) {
            WidgetSummaryFetchOutcome(
                snapshot = WidgetSummaryMapper.offline(
                    profile = profile,
                    previous = previous,
                    fetchedAtEpochMs = nowEpochMs,
                    errorMessage = "Redirect blocked",
                ),
                failureReason = WidgetRefreshFailureReason.CROSS_ORIGIN_REDIRECT_REFUSED,
                didAttemptNetwork = true,
            )
        } catch (_: Exception) {
            WidgetSummaryFetchOutcome(
                snapshot = WidgetSummaryMapper.offline(
                    profile = profile,
                    previous = previous,
                    fetchedAtEpochMs = nowEpochMs,
                    errorMessage = "Offline",
                ),
                failureReason = WidgetRefreshFailureReason.NETWORK_UNAVAILABLE,
                didAttemptNetwork = true,
            )
        }
    }

    /**
     * Fetches counts-only CI build totals from `/api/ci/agent-builds` or `/api/hub/ci/agent-builds`.
     *
     * Returns `null` (unknown) on any HTTP error, timeout, network failure, redirect block,
     * decode failure, or Hub host-probe degradation (`unreachable`/`unavailable` with no failures
     * reported by `ok` hosts, or zero `ok` hosts) so callers never conflate an unreachable host
     * with "CI OK".
     */
    private suspend fun fetchCIBuildCounts(
        profile: ServerProfile,
        cookieHeader: String,
    ): WidgetCIBuildCounts? {
        val request = buildCIRequest(profile, cookieHeader) ?: return null
        return try {
            val response = transport.execute(request)
            if (response.statusCode !in 200..299) return null
            val decoded = json.decodeFromString<CIBuildsCountsOnlyEnvelopeDto>(
                response.body.toString(Charsets.UTF_8),
            )
            val items = decoded.items.map { it.state to it.unseen }
            if (profile.kind == ServerKind.HUB) {
                WidgetCIBuildCounts.fromHubEnvelope(
                    items = items,
                    unseenFailedCount = decoded.unseenFailedCount,
                    hostStatuses = decoded.hosts?.map { it.status },
                )
            } else {
                WidgetCIBuildCounts.fromEnvelope(
                    items = items,
                    unseenFailedCount = decoded.unseenFailedCount,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Exception) {
            null
        }
    }
}

@Serializable
private data class CIBuildItemStateOnlyDto(
    val state: String = "",
    val unseen: Boolean? = null,
)

@Serializable
private data class HubCIBuildHostStatusOnlyDto(
    val status: String = "",
)

@Serializable
private data class CIBuildsCountsOnlyEnvelopeDto(
    val items: List<CIBuildItemStateOnlyDto> = emptyList(),
    val unseenFailedCount: Int? = null,
    val hosts: List<HubCIBuildHostStatusOnlyDto>? = null,
)
