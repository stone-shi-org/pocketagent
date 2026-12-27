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
                fetchedAtEpochMs = snapshot.fetchedAtEpochMs,
                lastErrorMessage = "Sign in to view status",
            )

            WidgetReachability.UNCONFIGURED -> unconfigured(fetchedAtEpochMs = snapshot.fetchedAtEpochMs)
            WidgetReachability.ONLINE,
            WidgetReachability.DEGRADED,
            WidgetReachability.OFFLINE,
            -> snapshot.copy(
                serverName = safeName,
                pendingApprovals = maxOf(0, snapshot.pendingApprovals),
                activeAgents = maxOf(0, snapshot.activeAgents),
                activeCodingAgents = maxOf(0, snapshot.activeCodingAgents),
                activePocketAgents = maxOf(0, snapshot.activePocketAgents),
                unreadCount = maxOf(0, snapshot.unreadCount),
                queuedCount = maxOf(0, snapshot.queuedCount),
                onlineHosts = maxOf(0, snapshot.onlineHosts),
                totalHosts = maxOf(0, snapshot.totalHosts),
                lastErrorMessage = safeError,
            )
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
    ): WidgetSummarySnapshot = fetchSummaryOutcome(
        profile = profile,
        previous = previous,
        isAppLockEnabled = isAppLockEnabled,
        isAppLocked = isAppLocked,
        nowEpochMs = nowEpochMs,
    ).snapshot

    suspend fun fetchSummaryOutcome(
        profile: ServerProfile?,
        previous: WidgetSummarySnapshot? = null,
        isAppLockEnabled: Boolean = false,
        isAppLocked: Boolean = false,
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
                            WidgetSummaryFetchOutcome(
                                snapshot = WidgetSummaryMapper.fromHub(dto, profile, fetchedAtEpochMs = nowEpochMs),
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
                            WidgetSummaryFetchOutcome(
                                snapshot = WidgetSummaryMapper.fromStandalone(dto, profile, fetchedAtEpochMs = nowEpochMs),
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
}
