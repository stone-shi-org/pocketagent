package com.shifamily.pocketagent.core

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
 * Counts-only snapshot rendered by Small & Medium Jetpack Glance Home Screen widgets.
 *
 * Security & privacy invariants:
 * - Zero prompts, commands, transcripts, note text, paths, or secrets.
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
    val fetchedAtEpochMs: Long = 0L,
    val lastErrorMessage: String? = null,
) {
    val hasAttention: Boolean
        get() = reachability != WidgetReachability.LOCKED &&
            reachability != WidgetReachability.UNAUTHENTICATED &&
            reachability != WidgetReachability.UNCONFIGURED &&
            pendingApprovals > 0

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

    fun fromStandalone(
        dto: AgentStatusSummaryDto,
        profile: ServerProfile,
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
        fetchedAtEpochMs = fetchedAtEpochMs,
    )

    fun fromHub(
        dto: HubAgentSummaryResponseDto,
        profile: ServerProfile,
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
        fetchedAtEpochMs = fetchedAtEpochMs,
        lastErrorMessage = "Sign in to view status",
    )

    fun unconfigured(fetchedAtEpochMs: Long = System.currentTimeMillis()): WidgetSummarySnapshot =
        WidgetSummarySnapshot(
            profileId = null,
            serverName = "PocketAgent",
            serverKind = ServerKind.UNKNOWN,
            reachability = WidgetReachability.UNCONFIGURED,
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
            fetchedAtEpochMs = sameProfile?.fetchedAtEpochMs ?: fetchedAtEpochMs,
            lastErrorMessage = sanitizeErrorMessage(errorMessage) ?: "Offline",
        )
    }

    fun sanitizeErrorMessage(raw: String?): String? {
        if (raw == null) return null
        val cleaned = raw.replace(Regex("[\\r\\n\\t\\u0000-\\u001f\\u007f]+"), " ").trim()
        if (cleaned.isEmpty()) return null
        return cleaned.take(MAX_ERROR_MESSAGE_LENGTH)
    }

    private fun sanitizeLabel(raw: String): String {
        val cleaned = raw.replace(Regex("[\\r\\n\\t\\u0000-\\u001f\\u007f]+"), " ").trim()
        return cleaned.take(40).ifEmpty { "PocketAgent" }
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
        return rawSnapshot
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
            json.decodeFromString<WidgetSummarySnapshot>(snapshotFile.readText(Charsets.UTF_8))
        } catch (_: Exception) {
            null
        }
    }

    fun save(snapshot: WidgetSummarySnapshot) = synchronized(lock) {
        val parent = snapshotFile.parentFile
        if (parent != null && !parent.exists()) parent.mkdirs()
        val bytes = json.encodeToString(snapshot).toByteArray(Charsets.UTF_8)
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

    fun buildRequest(profile: ServerProfile, cookieHeader: String): HttpRequest? {
        val normalized = try {
            ServerURLNormalizer.normalize(profile.urlString)
        } catch (_: ServerURLValidationError) {
            return null
        }
        val guard = OriginGuard.fromUrlString(normalized) ?: return null
        val url = "$normalized${WidgetSummaryMapper.endpointPath(profile.kind)}"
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
        nowEpochMs: Long = System.currentTimeMillis(),
    ): WidgetSummarySnapshot {
        // Fail-closed: never perform network fetch or reveal counts while locked.
        if (AppLockPolicy.shouldRedactWidgetSummary(isAppLockEnabled, isAppLocked)) {
            return WidgetSummaryMapper.locked(nowEpochMs)
        }
        if (profile == null) {
            return WidgetSummaryMapper.unconfigured(nowEpochMs)
        }
        val origin = profile.origin ?: return WidgetSummaryMapper.offline(
            profile = profile,
            previous = previous,
            fetchedAtEpochMs = nowEpochMs,
            errorMessage = "Invalid server URL",
        )
        val cookieHeader = PushCookieFilter.extractSessionCookieHeader(cookieHeaderProvider(origin))
            ?: return WidgetSummaryMapper.unauthenticated(profile = profile, fetchedAtEpochMs = nowEpochMs)

        val request = buildRequest(profile, cookieHeader)
            ?: return WidgetSummaryMapper.offline(
                profile = profile,
                previous = previous,
                fetchedAtEpochMs = nowEpochMs,
                errorMessage = "Invalid server URL",
            )

        return try {
            val response = transport.execute(request)
            when (response.statusCode) {
                401, 403 -> WidgetSummaryMapper.unauthenticated(
                    profile = profile,
                    fetchedAtEpochMs = nowEpochMs,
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
                            WidgetSummaryMapper.fromHub(dto, profile, fetchedAtEpochMs = nowEpochMs)
                        } else {
                            WidgetSummaryMapper.offline(
                                profile = profile,
                                previous = previous,
                                fetchedAtEpochMs = nowEpochMs,
                                errorMessage = "Invalid response",
                            )
                        }
                    } else {
                        val dto = try {
                            json.decodeFromString<AgentStatusSummaryDto>(body)
                        } catch (_: Exception) {
                            null
                        }
                        if (dto != null) {
                            WidgetSummaryMapper.fromStandalone(dto, profile, fetchedAtEpochMs = nowEpochMs)
                        } else {
                            WidgetSummaryMapper.offline(
                                profile = profile,
                                previous = previous,
                                fetchedAtEpochMs = nowEpochMs,
                                errorMessage = "Invalid response",
                            )
                        }
                    }
                }

                else -> WidgetSummaryMapper.offline(
                    profile = profile,
                    previous = previous,
                    fetchedAtEpochMs = nowEpochMs,
                    errorMessage = "Server error (${response.statusCode})",
                )
            }
        } catch (_: SameOriginRedirectException) {
            WidgetSummaryMapper.offline(
                profile = profile,
                previous = previous,
                fetchedAtEpochMs = nowEpochMs,
                errorMessage = "Redirect blocked",
            )
        } catch (_: Exception) {
            WidgetSummaryMapper.offline(
                profile = profile,
                previous = previous,
                fetchedAtEpochMs = nowEpochMs,
                errorMessage = "Offline",
            )
        }
    }
}
