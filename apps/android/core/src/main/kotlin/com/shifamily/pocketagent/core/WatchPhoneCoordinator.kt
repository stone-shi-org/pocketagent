package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.net.URLEncoder

// ---- Phone-Side Watch Relay Seams & Models ----

/**
 * Snapshot of saved server profiles and opaque `serverId` bindings (from `NativePushCoordinator`)
 * so wrist approval resolution enforces the exact same `serverId`-bound server verification
 * rules as PA-371 lock-screen actions.
 */
data class WatchServerIdentitySnapshot(
    val profiles: List<ServerProfile>,
    val serverIdsByUrl: Map<String, String> = emptyMap(),
    val detachingServerUrls: Set<String> = emptySet(),
)

fun interface WatchServerIdentityProvider {
    suspend fun currentServerIdentity(): WatchServerIdentitySnapshot
}

class StaticWatchServerIdentityProvider(
    private val snapshot: WatchServerIdentitySnapshot,
) : WatchServerIdentityProvider {
    override suspend fun currentServerIdentity(): WatchServerIdentitySnapshot = snapshot
}

/** Async provider returning the filtered session cookie header for [origin]. */
fun interface WatchSessionCookieProvider {
    suspend fun cookieHeader(origin: Origin): String?
}

class StaticWatchSessionCookieProvider(
    private val cookie: String?,
) : WatchSessionCookieProvider {
    override suspend fun cookieHeader(origin: Origin): String? = cookie
}

/** Optional callback invoked after a live vault lookup succeeds while still unlocked and on the same generation. */
fun interface WatchVaultHintsUpdater {
    fun onVaultsFetched(profileId: String, hostId: String?, vaults: List<CaptureVaultOption>)
}

/**
 * Authoritative in-memory record of a live pending approval held strictly on the phone.
 *
 * The watch ONLY receives the sanitized [WatchPendingApprovalCard] projection
 * (`approvalId`, `agentKind`, `hostLabel`, `createdAtEpochSec`) — never [target],
 * `sessionId`, `chatId`, [origin], or [serverId].
 */
data class WatchTrackedApproval(
    val approvalId: String,
    val target: ApprovalDecisionTarget,
    val agentKind: WatchAgentKind,
    val hostLabel: String,
    val profileId: String,
    val origin: Origin,
    val serverId: String? = null,
    val createdAtEpochSec: Long = System.currentTimeMillis() / 1000L,
) {
    val safeHostLabel: String = WatchPrivacySanitizer.sanitizeLabel(
        raw = hostLabel,
        fallback = "Server",
        maxCodePoints = WatchCompanionLimits.MAX_HOST_LABEL_LENGTH,
    )

    val safeServerId: String? = NativePushRoutingPayload.sanitizeOpaqueId(serverId)

    val watchCard: WatchPendingApprovalCard
        get() = WatchPendingApprovalCard.sanitized(
            approvalId = approvalId,
            agentKind = agentKind,
            hostLabel = safeHostLabel,
            createdAtEpochSec = createdAtEpochSec,
        )
}

/** Bounded in-memory replay cache rejecting duplicate nonces across Watch requests. */
class WatchNonceReplayTracker(
    val maxEntries: Int = WatchCompanionLimits.MAX_REPLAY_CACHE_ENTRIES,
    val retentionSeconds: Long = WatchCompanionLimits.REPLAY_RETENTION_SECONDS,
) {
    private val safeMaxEntries: Int = maxOf(1, maxEntries)
    private val safeRetentionSeconds: Long = maxOf(1L, retentionSeconds)
    private val seenOrder = ArrayDeque<String>()
    private val seenAtByNonce = HashMap<String, Long>()

    val size: Int
        get() = seenAtByNonce.size

    fun prune(nowEpochSec: Long) {
        val iter = seenOrder.iterator()
        while (iter.hasNext()) {
            val nonce = iter.next()
            val seenAt = seenAtByNonce[nonce]
            if (seenAt == null || (nowEpochSec - seenAt) > safeRetentionSeconds) {
                seenAtByNonce.remove(nonce)
                iter.remove()
            }
        }
    }

    fun contains(nonce: String, nowEpochSec: Long): Boolean {
        val seenAt = seenAtByNonce[nonce] ?: return false
        return (nowEpochSec - seenAt) <= safeRetentionSeconds
    }

    /** Returns `true` if [nonce] is fresh and records it; returns `false` if already seen. */
    fun acceptIfFresh(nonce: String, nowEpochSec: Long): Boolean {
        prune(nowEpochSec)
        if (nonce in seenAtByNonce) return false
        seenAtByNonce[nonce] = nowEpochSec
        seenOrder.addLast(nonce)
        while (seenOrder.size > safeMaxEntries) {
            val oldest = seenOrder.removeFirst()
            seenAtByNonce.remove(oldest)
        }
        return true
    }

    fun clear() {
        seenOrder.clear()
        seenAtByNonce.clear()
    }
}

/**
 * Outcome of [WatchPhoneCoordinator.refreshFromServerOutcome].
 * Distinguishes a live committed refresh from one abandoned due to an intervening
 * wipe (App Lock, logout, server switch, or server delete).
 */
sealed class WatchRefreshResult {
    abstract val summary: WatchSummaryPayload

    val wasAbandoned: Boolean
        get() = this is Abandoned

    data class Refreshed(
        override val summary: WatchSummaryPayload,
        val approvalsAuthoritative: Boolean = true,
    ) : WatchRefreshResult()

    data class Abandoned(override val summary: WatchSummaryPayload) : WatchRefreshResult()
}

private sealed class HostApprovalsFetchResult {
    data class Complete(val items: List<WatchTrackedApproval>) : HostApprovalsFetchResult()
    data class Failed(val partialItems: List<WatchTrackedApproval>) : HostApprovalsFetchResult()
    data object Unauthenticated : HostApprovalsFetchResult()
    data object Abandoned : HostApprovalsFetchResult()
}

private data class InFlightWatchRefresh(
    val profileId: String,
    val generation: Long,
    val deferred: CompletableDeferred<WatchRefreshResult>,
)

// ---- Minimal Private Decoders (strictly discard titles, prompts, transcripts, commands, paths) ----

@Serializable
private data class WatchHubHostDetailDto(
    val hostId: String = "",
    val label: String = "",
    val online: Boolean = false,
    val status: String = "",
    val summary: AgentStatusSummaryDto? = null,
)

@Serializable
private data class WatchHubSummaryWithHostsDto(
    val totals: HubAgentSummaryTotalsDto = HubAgentSummaryTotalsDto(),
    val hosts: List<WatchHubHostDetailDto> = emptyList(),
    val computedAt: Long = 0L,
)

@Serializable
private data class WatchMinimalSessionsResponseDto(
    val sessions: List<Item> = emptyList(),
) {
    @Serializable
    data class Item(
        val id: String = "",
        val pendingApprovalsCount: Int? = null,
        val pendingApprovalId: String? = null,
    )
}

@Serializable
private data class WatchMinimalPlannerChatsResponseDto(
    val chats: List<Item> = emptyList(),
) {
    @Serializable
    data class Item(
        val id: String = "",
        val awaitingApproval: Boolean? = null,
        val pendingApprovalId: String? = null,
    )
}

// ---- Pure Kotlin/JVM Phone Coordinator ----

/**
 * Coordinates all phone-side Wear OS companion logic strictly in pure Kotlin/JVM (`:core`)
 * so `:core:test` covers every security, privacy, replay, lock, expiry, approval resolution,
 * voice-capture, wipe, resync, and concurrency/reentrancy path without needing a watch emulator.
 *
 * Reuses existing `:core` primitives:
 * - [ApprovalActionExecutor] / [NativePushServerMatcher] / [ApprovalActionOutcome] /
 *   [NativePushRequestBuilder] / [PushCookieFilter] (PA-371)
 * - [OfflineCaptureQueueStore] / [CaptureRequestBuilder] / [CaptureTargetMetadataParser] (PA-372)
 * - [WidgetSummarySnapshot] / [WidgetSummaryMapper] / [AgentStatusSummaryDto] /
 *   [HubAgentSummaryTotalsDto] (PA-372 / PA-380)
 * - [HeadlessHttpTransport] / [HeadlessAppLockChecker] / [HeadlessTargetHintsProvider] (PA-378)
 * - [AppLockPolicy]
 *
 * Security invariants:
 * 1. Watch NEVER receives credentials, cookies, tokens, session IDs, URLs, commands, prompts,
 *    transcripts, or file bodies — ONLY counts, reachability, opaque approval IDs, and
 *    sanitized short labels.
 * 2. App Lock is enforced fail-closed (`lockChecker.isLockedForHeadlessExecution()`):
 *    approvals and voice captures are refused while locked, and locking immediately
 *    pushes a `.LOCKED` wipe summary clearing pending cards on the watch.
 * 3. A monotonic `stateGeneration` counter is bumped on every wipe/invalidation path
 *    (App Lock engage, logout, server switch, server delete). Async refreshes,
 *    approval decisions, and voice captures release `stateMutex` around network/IO
 *    suspensions and re-check BOTH `stateGeneration` AND `lockChecker` after every
 *    suspension — abandoning stale results without writing approvals, burning nonces,
 *    sending POSTs, or publishing unlocked summaries.
 * 4. Wrist Allow/Deny validates `approvalId` against the authoritative in-memory pending
 *    set, enforces 120 s expiry + replay nonce protection, verifies `serverId` / origin
 *    and non-detaching status via [NativePushServerMatcher], and submits via
 *    [ApprovalActionExecutor] over same-origin [HeadlessHttpTransport].
 * 5. Logout, server switch, server delete, and App Lock engage immediately clear tracked
 *    approvals and produce a neutral/empty wipe summary for the Wearable Data Layer.
 */
class WatchPhoneCoordinator(
    private val transport: HeadlessHttpTransport,
    private val cookieProvider: WatchSessionCookieProvider,
    private val lockChecker: HeadlessAppLockChecker,
    private val queueStore: OfflineCaptureQueueStore,
    private val hintsProvider: HeadlessTargetHintsProvider = HeadlessTargetHintsProvider { null },
    private val serverIdentityProvider: WatchServerIdentityProvider,
    private val hintsUpdater: WatchVaultHintsUpdater? = null,
    private val coldStartRefreshTimeoutMs: Long = DEFAULT_COLD_START_REFRESH_TIMEOUT_MS,
) {
    private val stateMutex = Mutex()
    private val json = Json { ignoreUnknownKeys = true }

    private var stateGeneration: Long = 0L
    private var activeProfile: ServerProfile? = null
    private var isAuthenticated: Boolean = false
    private var hydratedProfileId: String? = null
    private var inFlightRefresh: InFlightWatchRefresh? = null
    private val trackedApprovals = LinkedHashMap<String, WatchTrackedApproval>()
    private val replayTracker = WatchNonceReplayTracker()
    private val inFlightNonces = HashSet<String>()
    private var latestWidgetSnapshot: WidgetSummarySnapshot? = null
    private var latestSummary: WatchSummaryPayload = WatchSummaryPayload.unconfigured()
    private var hasPendingSummaryPush: Boolean = false

    // ---- Introspection & Defer-or-Resync ----

    suspend fun currentStateGeneration(): Long = stateMutex.withLock { stateGeneration }

    suspend fun currentLatestSummary(): WatchSummaryPayload = stateMutex.withLock { latestSummary }

    suspend fun currentTrackedApprovalIds(): Set<String> = stateMutex.withLock {
        trackedApprovals.keys.toSet()
    }

    suspend fun isNonceRecorded(
        nonce: String,
        nowEpochSec: Long = currentEpochSec(),
    ): Boolean = stateMutex.withLock {
        replayTracker.contains(nonce, nowEpochSec)
    }

    suspend fun needsSummaryPush(): Boolean = stateMutex.withLock { hasPendingSummaryPush }

    suspend fun markSummaryPushed() = stateMutex.withLock {
        hasPendingSummaryPush = false
    }

    /**
     * Returns the safe summary to push when the watch connects or becomes reachable.
     * Re-checks [lockChecker] fail-closed so a previously unlocked summary can never leak after locking.
     */
    suspend fun summaryForResync(nowEpochSec: Long = currentEpochSec()): WatchSummaryPayload =
        stateMutex.withLock {
            if (isLockedFailClosed()) {
                wipeForLockLocked(nowEpochSec)
            } else {
                latestSummary
            }
        }

    // ---- Lifecycle & Wipe Paths ----

    suspend fun handleAppLockChanged(
        isLocked: Boolean,
        activeProfile: ServerProfile?,
        nowEpochSec: Long = currentEpochSec(),
    ): WatchSummaryPayload = stateMutex.withLock {
        val profileChanged = this.activeProfile?.id != activeProfile?.id ||
            this.activeProfile?.urlString != activeProfile?.urlString
        this.activeProfile = activeProfile
        if (isLocked || isLockedFailClosed()) {
            return@withLock wipeForLockLocked(nowEpochSec)
        }
        if (profileChanged) {
            bumpGenerationLocked()
            trackedApprovals.clear()
            latestWidgetSnapshot = null
        }
        rebuildCurrentSummaryLocked(nowEpochSec)
    }

    suspend fun handleAuthenticatedChanged(
        authenticated: Boolean,
        profile: ServerProfile?,
        nowEpochSec: Long = currentEpochSec(),
    ): WatchSummaryPayload = stateMutex.withLock {
        if (profile != null) {
            if (this.activeProfile?.id != profile.id || this.activeProfile?.urlString != profile.urlString) {
                bumpGenerationLocked()
                trackedApprovals.clear()
                latestWidgetSnapshot = null
            }
            this.activeProfile = profile
        }
        this.isAuthenticated = authenticated
        if (!authenticated) {
            bumpGenerationLocked()
            trackedApprovals.clear()
            latestWidgetSnapshot = null
            if (isLockedFailClosed()) {
                return@withLock recordOutboundSummaryLocked(WatchSummaryPayload.locked(nowEpochSec))
            }
            val target = this.activeProfile
                ?: return@withLock recordOutboundSummaryLocked(WatchSummaryPayload.unconfigured(nowEpochSec))
            return@withLock recordOutboundSummaryLocked(
                WatchSummaryPayload.unauthenticated(serverLabel = target.name, nowEpochSec = nowEpochSec),
            )
        }
        rebuildCurrentSummaryLocked(nowEpochSec)
    }

    suspend fun handleServerSwitched(
        toProfile: ServerProfile?,
        nowEpochSec: Long = currentEpochSec(),
    ): WatchSummaryPayload = stateMutex.withLock {
        val changed = activeProfile?.id != toProfile?.id || activeProfile?.urlString != toProfile?.urlString
        activeProfile = toProfile
        if (changed || toProfile == null) {
            bumpGenerationLocked()
            trackedApprovals.clear()
            latestWidgetSnapshot = null
            isAuthenticated = false
        }
        if (isLockedFailClosed()) {
            return@withLock wipeForLockLocked(nowEpochSec)
        }
        val target = toProfile
            ?: return@withLock recordOutboundSummaryLocked(WatchSummaryPayload.unconfigured(nowEpochSec))
        recordOutboundSummaryLocked(
            WatchSummaryPayload.offline(serverLabel = target.name, nowEpochSec = nowEpochSec),
        )
    }

    suspend fun handleServerDeleted(
        deletedProfile: ServerProfile,
        remainingActiveProfile: ServerProfile?,
        nowEpochSec: Long = currentEpochSec(),
    ): WatchSummaryPayload = stateMutex.withLock {
        bumpGenerationLocked()
        val iter = trackedApprovals.entries.iterator()
        while (iter.hasNext()) {
            if (iter.next().value.profileId == deletedProfile.id) {
                iter.remove()
            }
        }
        if (latestWidgetSnapshot?.profileId == deletedProfile.id) {
            latestWidgetSnapshot = null
        }
        if (activeProfile?.id == deletedProfile.id) {
            activeProfile = remainingActiveProfile
            isAuthenticated = false
        }
        if (isLockedFailClosed()) {
            return@withLock wipeForLockLocked(nowEpochSec)
        }
        val remaining = activeProfile
            ?: return@withLock recordOutboundSummaryLocked(WatchSummaryPayload.unconfigured(nowEpochSec))
        rebuildCurrentSummaryLocked(nowEpochSec, fallbackProfile = remaining)
    }

    // ---- Live Updates from Bridge / Widget Summary ----

    suspend fun applyWidgetSummarySnapshot(
        snapshot: WidgetSummarySnapshot,
        profile: ServerProfile?,
        nowEpochSec: Long = currentEpochSec(),
    ): WatchSummaryPayload = stateMutex.withLock {
        if (profile != null) {
            if (activeProfile?.id != profile.id || activeProfile?.urlString != profile.urlString) {
                bumpGenerationLocked()
                trackedApprovals.clear()
            }
            activeProfile = profile
        }
        val safeSnapshot = WidgetSummaryMapper.sanitizeSnapshot(snapshot)
        if (isLockedFailClosed() || safeSnapshot.reachability == WidgetReachability.LOCKED) {
            return@withLock wipeForLockLocked(nowEpochSec)
        }
        latestWidgetSnapshot = safeSnapshot
        if (safeSnapshot.reachability == WidgetReachability.UNAUTHENTICATED ||
            safeSnapshot.reachability == WidgetReachability.UNCONFIGURED
        ) {
            bumpGenerationLocked()
            isAuthenticated = false
            trackedApprovals.clear()
        } else if (safeSnapshot.reachability == WidgetReachability.ONLINE ||
            safeSnapshot.reachability == WidgetReachability.DEGRADED
        ) {
            isAuthenticated = true
            if (safeSnapshot.pendingApprovals == 0) {
                trackedApprovals.clear()
            }
        }
        rebuildCurrentSummaryLocked(nowEpochSec)
    }

    /** Registers an active pending approval observed from the web bridge (`showApprovalBanner`). */
    suspend fun upsertBridgeApproval(
        banner: ApprovalBannerPayload,
        profile: ServerProfile,
        serverId: String? = null,
        nowEpochSec: Long = currentEpochSec(),
    ): WatchSummaryPayload = stateMutex.withLock {
        if (activeProfile?.id != profile.id || activeProfile?.urlString != profile.urlString) {
            bumpGenerationLocked()
            trackedApprovals.clear()
            activeProfile = profile
        }
        if (isLockedFailClosed()) {
            return@withLock wipeForLockLocked(nowEpochSec)
        }
        val origin = profile.origin ?: return@withLock latestSummary
        val routing = NativePushRoutingPayload(
            url = banner.url,
            origin = origin,
            kind = NativePushKind.APPROVAL,
            serverId = serverId,
            hostId = banner.hostId,
            sessionId = banner.sessionId,
            approvalId = banner.approvalId,
        )
        val target = routing.resolveApprovalTarget() ?: return@withLock latestSummary
        val hostLabel = resolveHostLabel(hostId = banner.hostId, profile = profile)
        val tracked = WatchTrackedApproval(
            approvalId = banner.approvalId,
            target = target,
            agentKind = WatchAgentKind.fromNativeKind(banner.agentKind),
            hostLabel = hostLabel,
            profileId = profile.id,
            origin = origin,
            serverId = serverId,
            createdAtEpochSec = trackedApprovals[banner.approvalId]?.createdAtEpochSec ?: nowEpochSec,
        )
        upsertTrackedApprovalLocked(tracked)
        isAuthenticated = true
        rebuildCurrentSummaryLocked(nowEpochSec)
    }

    suspend fun dismissBridgeApproval(
        approvalId: String,
        nowEpochSec: Long = currentEpochSec(),
    ): WatchSummaryPayload = stateMutex.withLock {
        trackedApprovals.remove(approvalId)
        if (isLockedFailClosed()) {
            return@withLock wipeForLockLocked(nowEpochSec)
        }
        rebuildCurrentSummaryLocked(nowEpochSec)
    }

    /** Directly seeds a tracked approval (used by live server sync and unit tests). */
    suspend fun trackApproval(
        tracked: WatchTrackedApproval,
        profile: ServerProfile,
        nowEpochSec: Long = currentEpochSec(),
    ): WatchSummaryPayload = stateMutex.withLock {
        if (activeProfile?.id != profile.id || activeProfile?.urlString != profile.urlString) {
            bumpGenerationLocked()
            trackedApprovals.clear()
            activeProfile = profile
        }
        if (isLockedFailClosed()) {
            return@withLock wipeForLockLocked(nowEpochSec)
        }
        upsertTrackedApprovalLocked(tracked)
        rebuildCurrentSummaryLocked(nowEpochSec)
    }

    // ---- Authenticated Live Refresh (Watch `request_sync` / Foreground Refresh) ----

    /**
     * Refreshes counts-only status (`GET /api/agents/summary` or `/api/hub/agents/summary`)
     * and minimal pending approval IDs (`GET [/h/<id>]/api/sessions` & `/api/planner/chats`)
     * using the phone's Keystore-mirrored session cookie and same-origin [HeadlessHttpTransport].
     */
    suspend fun refreshFromServer(
        profile: ServerProfile? = null,
        nowEpochSec: Long = currentEpochSec(),
    ): WatchSummaryPayload = refreshFromServerOutcome(profile = profile, nowEpochSec = nowEpochSec).summary

    /**
     * Generation- and lock-safe refresh returning [WatchRefreshResult.Abandoned] whenever an
     * intervening wipe (App Lock engage, logout, server switch, or server delete) occurred during
     * any suspended I/O — ensuring stale approvals/summaries are never written back.
     */
    suspend fun refreshFromServerOutcome(
        profile: ServerProfile? = null,
        nowEpochSec: Long = currentEpochSec(),
    ): WatchRefreshResult {
        val existingToJoin: CompletableDeferred<WatchRefreshResult>?
        val ownedRefresh: InFlightWatchRefresh?
        val active: ServerProfile
        val origin: Origin
        val originGuard: OriginGuard
        val startGeneration: Long

        stateMutex.withLock {
            if (isLockedFailClosed()) {
                return WatchRefreshResult.Refreshed(wipeForLockLocked(nowEpochSec), approvalsAuthoritative = true)
            }
            val effective = profile ?: activeProfile
            if (profile != null) {
                if (activeProfile?.id != profile.id || activeProfile?.urlString != profile.urlString) {
                    bumpGenerationLocked()
                    trackedApprovals.clear()
                    latestWidgetSnapshot = null
                }
                activeProfile = profile
            }
            if (effective == null) {
                bumpGenerationLocked()
                trackedApprovals.clear()
                latestWidgetSnapshot = null
                return WatchRefreshResult.Refreshed(
                    recordOutboundSummaryLocked(WatchSummaryPayload.unconfigured(nowEpochSec)),
                    approvalsAuthoritative = true,
                )
            }
            val effOrigin = effective.origin
            val guard = OriginGuard.fromUrlString(effective.urlString)
            if (effOrigin == null || guard == null) {
                return WatchRefreshResult.Refreshed(
                    recordOfflinePreservingTrackedLocked(effective, nowEpochSec),
                    approvalsAuthoritative = false,
                )
            }
            active = effective
            origin = effOrigin
            originGuard = guard
            startGeneration = stateGeneration

            val currentInFlight = inFlightRefresh
            if (currentInFlight != null &&
                currentInFlight.profileId == active.id &&
                currentInFlight.generation == startGeneration &&
                !currentInFlight.deferred.isCompleted
            ) {
                existingToJoin = currentInFlight.deferred
                ownedRefresh = null
            } else {
                existingToJoin = null
                val created = InFlightWatchRefresh(
                    profileId = active.id,
                    generation = startGeneration,
                    deferred = CompletableDeferred(),
                )
                inFlightRefresh = created
                ownedRefresh = created
            }
        }

        if (existingToJoin != null) {
            return existingToJoin.await()
        }

        val mine = ownedRefresh!!
        var completedResult: WatchRefreshResult? = null
        try {
            val result = executeRefreshFromServer(
                active = active,
                origin = origin,
                originGuard = originGuard,
                startGeneration = startGeneration,
                nowEpochSec = nowEpochSec,
            )
            completedResult = result
            return result
        } finally {
            stateMutex.withLock {
                if (inFlightRefresh === mine) {
                    inFlightRefresh = null
                }
            }
            if (completedResult != null) {
                mine.deferred.complete(completedResult)
            } else {
                // Cancelled (e.g. caller timeout): cancel waiter deferred so joiners never hang.
                mine.deferred.cancel()
            }
        }
    }

    private suspend fun executeRefreshFromServer(
        active: ServerProfile,
        origin: Origin,
        originGuard: OriginGuard,
        startGeneration: Long,
        nowEpochSec: Long,
    ): WatchRefreshResult {
        val rawCookie = cookieProvider.cookieHeader(origin)
        val cookieHeader: String = stateMutex.withLock {
            abandonedSummaryIfInvalidLocked(startGeneration, nowEpochSec)?.let {
                return WatchRefreshResult.Abandoned(it)
            }
            PushCookieFilter.extractSessionCookieHeader(rawCookie) ?: run {
                bumpGenerationLocked()
                isAuthenticated = false
                trackedApprovals.clear()
                latestWidgetSnapshot = null
                return WatchRefreshResult.Refreshed(
                    recordOutboundSummaryLocked(
                        WatchSummaryPayload.unauthenticated(serverLabel = active.name, nowEpochSec = nowEpochSec),
                    ),
                    approvalsAuthoritative = true,
                )
            }
        }

        val summaryReq = makeAuthenticatedGet(
            baseUrlString = active.urlString,
            path = WidgetSummaryMapper.endpointPath(active.kind),
            cookieHeader = cookieHeader,
        ) ?: return stateMutex.withLock {
            abandonedSummaryIfInvalidLocked(startGeneration, nowEpochSec)?.let {
                return@withLock WatchRefreshResult.Abandoned(it)
            }
            WatchRefreshResult.Refreshed(
                recordOfflinePreservingTrackedLocked(active, nowEpochSec),
                approvalsAuthoritative = false,
            )
        }

        val summaryResponse = try {
            transport.execute(summaryReq, originGuard)
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Exception) {
            return stateMutex.withLock {
                abandonedSummaryIfInvalidLocked(startGeneration, nowEpochSec)?.let {
                    return@withLock WatchRefreshResult.Abandoned(it)
                }
                WatchRefreshResult.Refreshed(
                    recordOfflinePreservingTrackedLocked(active, nowEpochSec),
                    approvalsAuthoritative = false,
                )
            }
        }

        stateMutex.withLock {
            abandonedSummaryIfInvalidLocked(startGeneration, nowEpochSec)?.let {
                return WatchRefreshResult.Abandoned(it)
            }
            if (summaryResponse.statusCode == 401 || summaryResponse.statusCode == 403) {
                bumpGenerationLocked()
                isAuthenticated = false
                trackedApprovals.clear()
                latestWidgetSnapshot = null
                return WatchRefreshResult.Refreshed(
                    recordOutboundSummaryLocked(
                        WatchSummaryPayload.unauthenticated(serverLabel = active.name, nowEpochSec = nowEpochSec),
                    ),
                    approvalsAuthoritative = true,
                )
            }
            if (summaryResponse.statusCode !in 200..299) {
                return WatchRefreshResult.Refreshed(
                    recordOfflinePreservingTrackedLocked(active, nowEpochSec),
                    approvalsAuthoritative = false,
                )
            }
        }

        val identity = serverIdentityProvider.currentServerIdentity()
        stateMutex.withLock {
            abandonedSummaryIfInvalidLocked(startGeneration, nowEpochSec)?.let {
                return WatchRefreshResult.Abandoned(it)
            }
        }
        val boundServerId = lookupServerId(identity.serverIdsByUrl, active.urlString)
        val bodyText = summaryResponse.body.toString(Charsets.UTF_8)

        if (active.kind == ServerKind.HUB) {
            val hubDto = try {
                json.decodeFromString<WatchHubSummaryWithHostsDto>(bodyText)
            } catch (_: Exception) {
                null
            }
            if (hubDto != null) {
                val totalHosts = hubDto.hosts.size
                val onlineHosts = hubDto.hosts.count { it.online && it.status == "ok" }
                val reachability = if (totalHosts > 0 && onlineHosts < totalHosts) {
                    WatchReachability.DEGRADED
                } else {
                    WatchReachability.ONLINE
                }

                val freshApprovals = LinkedHashMap<String, WatchTrackedApproval>()
                var anyApprovalsFetchFailed = false
                if (hubDto.totals.needYou > 0) {
                    val candidateHosts = hubDto.hosts
                        .filter { it.online && it.status == "ok" && (it.summary?.needYou ?: 0) > 0 }
                        .take(MAX_HUB_HOSTS_TO_QUERY)
                    for (host in candidateHosts) {
                        stateMutex.withLock {
                            abandonedSummaryIfInvalidLocked(startGeneration, nowEpochSec)?.let {
                                return WatchRefreshResult.Abandoned(it)
                            }
                        }
                        val codingNeed = host.summary?.byKind?.coding?.needYou ?: 0
                        val pocketNeed = host.summary?.byKind?.pocket?.needYou ?: 0
                        when (
                            val fetchResult = fetchMinimalApprovalsForHost(
                                profile = active,
                                origin = origin,
                                originGuard = originGuard,
                                cookieHeader = cookieHeader,
                                hostId = host.hostId,
                                hostLabel = host.label,
                                serverId = boundServerId,
                                includeCoding = codingNeed > 0,
                                includePocket = pocketNeed > 0,
                                expectedGeneration = startGeneration,
                                nowEpochSec = nowEpochSec,
                            )
                        ) {
                            HostApprovalsFetchResult.Abandoned -> {
                                return stateMutex.withLock {
                                    WatchRefreshResult.Abandoned(currentSafeSummaryAfterCheckLocked(nowEpochSec))
                                }
                            }

                            HostApprovalsFetchResult.Unauthenticated -> {
                                return stateMutex.withLock {
                                    abandonedSummaryIfInvalidLocked(startGeneration, nowEpochSec)?.let {
                                        return@withLock WatchRefreshResult.Abandoned(it)
                                    }
                                    bumpGenerationLocked()
                                    isAuthenticated = false
                                    trackedApprovals.clear()
                                    latestWidgetSnapshot = null
                                    WatchRefreshResult.Refreshed(
                                        recordOutboundSummaryLocked(
                                            WatchSummaryPayload.unauthenticated(
                                                serverLabel = active.name,
                                                nowEpochSec = nowEpochSec,
                                            ),
                                        ),
                                        approvalsAuthoritative = true,
                                    )
                                }
                            }

                            is HostApprovalsFetchResult.Failed -> {
                                anyApprovalsFetchFailed = true
                                for (item in fetchResult.partialItems) {
                                    freshApprovals[item.approvalId] = item
                                }
                            }

                            is HostApprovalsFetchResult.Complete -> {
                                for (item in fetchResult.items) {
                                    freshApprovals[item.approvalId] = item
                                }
                            }
                        }
                    }
                }

                return stateMutex.withLock {
                    abandonedSummaryIfInvalidLocked(startGeneration, nowEpochSec)?.let {
                        return@withLock WatchRefreshResult.Abandoned(it)
                    }
                    isAuthenticated = true
                    val authoritative = !anyApprovalsFetchFailed
                    if (authoritative) {
                        reconcileTrackedApprovalsLocked(freshApprovals, active.id)
                        hydratedProfileId = active.id
                    } else {
                        mergePreservingExistingApprovalsLocked(freshApprovals, active.id)
                    }
                    val cards = projectedWatchCardsLocked()
                    val payload = WatchSummaryPayload.create(
                        reachability = reachability,
                        serverLabel = active.name,
                        pendingApprovalsCount = maxOf(hubDto.totals.needYou, cards.size),
                        runningAgentsCount = hubDto.totals.running,
                        codingAgentsCount = hubDto.totals.byKind.coding.running,
                        pocketAgentsCount = hubDto.totals.byKind.pocket.running,
                        onlineHosts = onlineHosts,
                        totalHosts = totalHosts,
                        pendingApprovals = cards,
                        updatedAtEpochSec = nowEpochSec,
                    )
                    WatchRefreshResult.Refreshed(
                        summary = recordOutboundSummaryLocked(payload),
                        approvalsAuthoritative = authoritative,
                    )
                }
            }
        }

        val standaloneDto = try {
            json.decodeFromString<AgentStatusSummaryDto>(bodyText)
        } catch (_: Exception) {
            return stateMutex.withLock {
                abandonedSummaryIfInvalidLocked(startGeneration, nowEpochSec)?.let {
                    return@withLock WatchRefreshResult.Abandoned(it)
                }
                WatchRefreshResult.Refreshed(
                    recordOfflinePreservingTrackedLocked(active, nowEpochSec),
                    approvalsAuthoritative = false,
                )
            }
        }

        val freshApprovals = LinkedHashMap<String, WatchTrackedApproval>()
        var anyApprovalsFetchFailed = false
        if (standaloneDto.needYou > 0) {
            when (
                val fetchResult = fetchMinimalApprovalsForHost(
                    profile = active,
                    origin = origin,
                    originGuard = originGuard,
                    cookieHeader = cookieHeader,
                    hostId = null,
                    hostLabel = active.name,
                    serverId = boundServerId,
                    includeCoding = standaloneDto.byKind.coding.needYou > 0,
                    includePocket = standaloneDto.byKind.pocket.needYou > 0,
                    expectedGeneration = startGeneration,
                    nowEpochSec = nowEpochSec,
                )
            ) {
                HostApprovalsFetchResult.Abandoned -> {
                    return stateMutex.withLock {
                        WatchRefreshResult.Abandoned(currentSafeSummaryAfterCheckLocked(nowEpochSec))
                    }
                }

                HostApprovalsFetchResult.Unauthenticated -> {
                    return stateMutex.withLock {
                        abandonedSummaryIfInvalidLocked(startGeneration, nowEpochSec)?.let {
                            return@withLock WatchRefreshResult.Abandoned(it)
                        }
                        bumpGenerationLocked()
                        isAuthenticated = false
                        trackedApprovals.clear()
                        latestWidgetSnapshot = null
                        WatchRefreshResult.Refreshed(
                            recordOutboundSummaryLocked(
                                WatchSummaryPayload.unauthenticated(
                                    serverLabel = active.name,
                                    nowEpochSec = nowEpochSec,
                                ),
                            ),
                            approvalsAuthoritative = true,
                        )
                    }
                }

                is HostApprovalsFetchResult.Failed -> {
                    anyApprovalsFetchFailed = true
                    for (item in fetchResult.partialItems) {
                        freshApprovals[item.approvalId] = item
                    }
                }

                is HostApprovalsFetchResult.Complete -> {
                    for (item in fetchResult.items) {
                        freshApprovals[item.approvalId] = item
                    }
                }
            }
        }

        return stateMutex.withLock {
            abandonedSummaryIfInvalidLocked(startGeneration, nowEpochSec)?.let {
                return@withLock WatchRefreshResult.Abandoned(it)
            }
            isAuthenticated = true
            val authoritative = !anyApprovalsFetchFailed
            if (authoritative) {
                reconcileTrackedApprovalsLocked(freshApprovals, active.id)
                hydratedProfileId = active.id
            } else {
                mergePreservingExistingApprovalsLocked(freshApprovals, active.id)
            }
            val cards = projectedWatchCardsLocked()
            val payload = WatchSummaryPayload.create(
                reachability = WatchReachability.ONLINE,
                serverLabel = active.name,
                pendingApprovalsCount = maxOf(standaloneDto.needYou, cards.size),
                runningAgentsCount = standaloneDto.running,
                codingAgentsCount = standaloneDto.byKind.coding.running,
                pocketAgentsCount = standaloneDto.byKind.pocket.running,
                onlineHosts = 1,
                totalHosts = 1,
                pendingApprovals = cards,
                updatedAtEpochSec = nowEpochSec,
            )
            WatchRefreshResult.Refreshed(
                summary = recordOutboundSummaryLocked(payload),
                approvalsAuthoritative = authoritative,
            )
        }
    }

    // ---- Wrist Approve / Deny Resolution ----

    /**
     * Processes an explicit Allow/Deny decision from the Watch detail confirmation screen.
     *
     * Never auto-approves; always enforces App Lock fail-closed, generation stability across
     * every suspension, 120 s expiry + clock-skew rejection, nonce replay protection,
     * authoritative pending-set membership, `serverId` / origin binding via
     * [NativePushServerMatcher], and HTTP execution via [ApprovalActionExecutor] with
     * cross-origin redirect refusal and 404/409/401/403 handling.
     */
    suspend fun handleApprovalDecision(
        request: WatchApprovalDecisionRequest,
        fallbackProfile: ServerProfile? = null,
        nowEpochSec: Long = currentEpochSec(),
    ): Pair<WatchApprovalDecisionResponse, WatchSummaryPayload> {
        val (profile, origin, originGuard, startGeneration) = stateMutex.withLock {
            // 1. App Lock gating (fail-closed).
            if (isLockedFailClosed()) {
                val locked = wipeForLockLocked(nowEpochSec)
                val resp = WatchApprovalDecisionResponse.create(
                    approvalId = request.approvalId,
                    nonce = request.nonce,
                    status = WatchApprovalResultStatus.REFUSED_LOCKED,
                    message = "Unlock PocketAgent on phone to continue.",
                )
                return resp to locked
            }

            // 2. Expiry & clock-skew check (120 s TTL, 30 s forward skew tolerance).
            val age = nowEpochSec - request.sentAtEpochSec
            if (age > WatchCompanionLimits.APPROVAL_ACTION_TTL_SECONDS ||
                age < -WatchCompanionLimits.MAX_CLOCK_SKEW_FORWARD_SECONDS
            ) {
                val resp = WatchApprovalDecisionResponse.create(
                    approvalId = request.approvalId,
                    nonce = request.nonce,
                    status = WatchApprovalResultStatus.EXPIRED,
                    message = "Request expired. Refresh on watch.",
                )
                return resp to currentSafeSummaryAfterCheckLocked(nowEpochSec)
            }

            // 3. Non-mutating replay / concurrent in-flight nonce check.
            // Nonce is committed only right before sending the POST so an intervening wipe
            // during cookie/identity lookup never burns a nonce.
            if (replayTracker.contains(request.nonce, nowEpochSec) || request.nonce in inFlightNonces) {
                val resp = WatchApprovalDecisionResponse.create(
                    approvalId = request.approvalId,
                    nonce = request.nonce,
                    status = WatchApprovalResultStatus.DUPLICATE,
                    message = "Decision already processed.",
                )
                return resp to currentSafeSummaryAfterCheckLocked(nowEpochSec)
            }

            // 4. Configured profile check.
            val resolved = activeProfile ?: fallbackProfile
            val profOrigin = resolved?.origin
            val guard = resolved?.let { OriginGuard.fromUrlString(it.urlString) }
            if (resolved == null || profOrigin == null || guard == null) {
                val summary = recordOutboundSummaryLocked(WatchSummaryPayload.unconfigured(nowEpochSec))
                val resp = WatchApprovalDecisionResponse.create(
                    approvalId = request.approvalId,
                    nonce = request.nonce,
                    status = WatchApprovalResultStatus.REFUSED_SIGNED_OUT,
                    message = "Sign in to PocketAgent on phone.",
                )
                return resp to summary
            }

            if (activeProfile == null) {
                // Anchor cold-start profile before releasing stateMutex so a concurrent
                // syncInitialState/handleAppLockChanged for the same profile does not bump generation.
                activeProfile = resolved
            }
            val gen = stateGeneration
            inFlightNonces.add(request.nonce)
            Quad(resolved, profOrigin, guard, gen)
        }

        try {
            val rawCookie = cookieProvider.cookieHeader(origin)

            val (cookieHeader, initialTracked, shouldRefreshForColdStart) = stateMutex.withLock {
                abortedDecisionIfInvalidLocked(request, startGeneration, nowEpochSec)?.let { return it }

                val validCookie = PushCookieFilter.extractSessionCookieHeader(rawCookie)
                if (validCookie == null) {
                    bumpGenerationLocked()
                    isAuthenticated = false
                    trackedApprovals.clear()
                    latestWidgetSnapshot = null
                    val summary = recordOutboundSummaryLocked(
                        WatchSummaryPayload.unauthenticated(serverLabel = profile.name, nowEpochSec = nowEpochSec),
                    )
                    val resp = WatchApprovalDecisionResponse.create(
                        approvalId = request.approvalId,
                        nonce = request.nonce,
                        status = WatchApprovalResultStatus.REFUSED_SIGNED_OUT,
                        message = "Sign in to PocketAgent on phone.",
                    )
                    return resp to summary
                }

                // 5. Validate `approvalId` against the authoritative currently pending set.
                val found = trackedApprovals[request.approvalId]
                    ?.takeIf { it.profileId == profile.id && it.origin == profile.origin }
                if (found != null) {
                    Triple(validCookie, found, false)
                } else {
                    val hasInFlightForProfile = inFlightRefresh?.let {
                        it.profileId == profile.id &&
                            it.generation == startGeneration &&
                            !it.deferred.isCompleted
                    } == true
                    val needsBoundedRefresh = (trackedApprovals.isEmpty() && hydratedProfileId != profile.id) ||
                        hasInFlightForProfile
                    if (!needsBoundedRefresh) {
                        val resp = WatchApprovalDecisionResponse.create(
                            approvalId = request.approvalId,
                            nonce = request.nonce,
                            status = WatchApprovalResultStatus.EXPIRED,
                            message = "Approval is no longer pending.",
                        )
                        return resp to rebuildCurrentSummaryLocked(nowEpochSec)
                    }
                    Triple(validCookie, null, true)
                }
            }

            val tracked: WatchTrackedApproval = if (initialTracked != null) {
                initialTracked
            } else {
                // Cold-start / unhydrated approval list: await one bounded refresh (fail-closed on lock/timeout/error).
                check(shouldRefreshForColdStart)
                val refreshOutcome = awaitBoundedRefreshForDecision(
                    profile = profile,
                    startGeneration = startGeneration,
                    nowEpochSec = nowEpochSec,
                )

                stateMutex.withLock {
                    abortedDecisionIfInvalidLocked(request, startGeneration, nowEpochSec)?.let { return it }

                    if (refreshOutcome == null) {
                        val resp = WatchApprovalDecisionResponse.create(
                            approvalId = request.approvalId,
                            nonce = request.nonce,
                            status = WatchApprovalResultStatus.ERROR,
                            message = "Timed out refreshing approvals. Try again.",
                        )
                        return resp to currentSafeSummaryAfterCheckLocked(nowEpochSec)
                    }

                    when (refreshOutcome) {
                        is WatchRefreshResult.Abandoned -> {
                            val summary = currentSafeSummaryAfterCheckLocked(nowEpochSec)
                            val (status, msg) = when (summary.reachability) {
                                WatchReachability.LOCKED ->
                                    WatchApprovalResultStatus.REFUSED_LOCKED to "Unlock PocketAgent on phone to continue."

                                WatchReachability.UNAUTHENTICATED,
                                WatchReachability.UNCONFIGURED,
                                -> WatchApprovalResultStatus.REFUSED_SIGNED_OUT to "Sign in to PocketAgent on phone."

                                else -> WatchApprovalResultStatus.ERROR to "Could not verify approval. Try again."
                            }
                            val resp = WatchApprovalDecisionResponse.create(
                                approvalId = request.approvalId,
                                nonce = request.nonce,
                                status = status,
                                message = msg,
                            )
                            return resp to summary
                        }

                        is WatchRefreshResult.Refreshed -> {
                            when (refreshOutcome.summary.reachability) {
                                WatchReachability.LOCKED -> {
                                    val resp = WatchApprovalDecisionResponse.create(
                                        approvalId = request.approvalId,
                                        nonce = request.nonce,
                                        status = WatchApprovalResultStatus.REFUSED_LOCKED,
                                        message = "Unlock PocketAgent on phone to continue.",
                                    )
                                    return resp to refreshOutcome.summary
                                }

                                WatchReachability.UNAUTHENTICATED,
                                WatchReachability.UNCONFIGURED,
                                -> {
                                    val resp = WatchApprovalDecisionResponse.create(
                                        approvalId = request.approvalId,
                                        nonce = request.nonce,
                                        status = WatchApprovalResultStatus.REFUSED_SIGNED_OUT,
                                        message = "Sign in to PocketAgent on phone.",
                                    )
                                    return resp to refreshOutcome.summary
                                }

                                WatchReachability.ONLINE,
                                WatchReachability.DEGRADED,
                                WatchReachability.OFFLINE,
                                -> Unit
                            }

                            val refreshedTracked = trackedApprovals[request.approvalId]
                                ?.takeIf { it.profileId == profile.id && it.origin == profile.origin }
                            if (refreshedTracked != null) {
                                refreshedTracked
                            } else if (!refreshOutcome.approvalsAuthoritative) {
                                // Fail closed WITHOUT dropping the card on watch when refresh failed.
                                val resp = WatchApprovalDecisionResponse.create(
                                    approvalId = request.approvalId,
                                    nonce = request.nonce,
                                    status = WatchApprovalResultStatus.ERROR,
                                    message = "Could not verify approval with server. Try again.",
                                )
                                return resp to currentSafeSummaryAfterCheckLocked(nowEpochSec)
                            } else {
                                val resp = WatchApprovalDecisionResponse.create(
                                    approvalId = request.approvalId,
                                    nonce = request.nonce,
                                    status = WatchApprovalResultStatus.EXPIRED,
                                    message = "Approval is no longer pending.",
                                )
                                return resp to rebuildCurrentSummaryLocked(nowEpochSec)
                            }
                        }
                    }
                }
            }

            // 6. Server identity (`serverId` + origin + non-detaching) verification matching PA-371.
            val identity = serverIdentityProvider.currentServerIdentity()

            val (matchedProfile, currentTracked) = stateMutex.withLock {
                abortedDecisionIfInvalidLocked(request, startGeneration, nowEpochSec)?.let { return it }

                val latestTracked = trackedApprovals[request.approvalId]
                if (latestTracked == null || latestTracked != tracked) {
                    val resp = WatchApprovalDecisionResponse.create(
                        approvalId = request.approvalId,
                        nonce = request.nonce,
                        status = WatchApprovalResultStatus.EXPIRED,
                        message = "Approval is no longer pending.",
                    )
                    return resp to rebuildCurrentSummaryLocked(nowEpochSec)
                }

                val match = NativePushServerMatcher.resolve(
                    profiles = identity.profiles,
                    activeProfile = profile,
                    serverIdsByUrl = identity.serverIdsByUrl,
                    detachingServerUrls = identity.detachingServerUrls,
                    payloadServerId = latestTracked.safeServerId,
                    expectedOrigin = latestTracked.origin,
                )
                val matched = when (match) {
                    is ApprovalServerMatchResult.Matched -> {
                        if (match.profile.id == profile.id) {
                            match.profile
                        } else {
                            null
                        }
                    }

                    is ApprovalServerMatchResult.Mismatched,
                    is ApprovalServerMatchResult.Unverified,
                    -> null
                }
                if (matched == null) {
                    trackedApprovals.remove(request.approvalId)
                    val resp = WatchApprovalDecisionResponse.create(
                        approvalId = request.approvalId,
                        nonce = request.nonce,
                        status = WatchApprovalResultStatus.ERROR,
                        message = "Server changed. Refresh on watch.",
                    )
                    return resp to rebuildCurrentSummaryLocked(nowEpochSec)
                }

                // Verify the request can be built cleanly before committing the nonce.
                val allow = request.decision == WatchApprovalDecision.ALLOW
                if (NativePushRequestBuilder.approvalDecisionRequest(
                        baseUrlString = matched.urlString,
                        target = latestTracked.target,
                        allow = allow,
                        cookieHeader = cookieHeader,
                    ) == null
                ) {
                    val resp = WatchApprovalDecisionResponse.create(
                        approvalId = request.approvalId,
                        nonce = request.nonce,
                        status = WatchApprovalResultStatus.ERROR,
                        message = "Invalid approval endpoint.",
                    )
                    return resp to currentSafeSummaryAfterCheckLocked(nowEpochSec)
                }

                // 7. Final synchronous fail-closed lock + generation gate right before burning nonce & POSTing.
                abortedDecisionIfInvalidLocked(request, startGeneration, nowEpochSec)?.let { return it }

                if (!replayTracker.acceptIfFresh(request.nonce, nowEpochSec)) {
                    val resp = WatchApprovalDecisionResponse.create(
                        approvalId = request.approvalId,
                        nonce = request.nonce,
                        status = WatchApprovalResultStatus.DUPLICATE,
                        message = "Decision already processed.",
                    )
                    return resp to currentSafeSummaryAfterCheckLocked(nowEpochSec)
                }
                matched to latestTracked
            }

            // 8. Execute approval via existing PA-371 ApprovalActionExecutor over same-origin HeadlessHttpTransport.
            val allow = request.decision == WatchApprovalDecision.ALLOW
            var sawCrossOriginRedirect = false
            var lastHttpStatusCode: Int? = null

            val adapterTransport = object : HttpTransport {
                override suspend fun execute(request: HttpRequest): HttpResponse {
                    return try {
                        if (currentTracked.target.expectsStreamingResponse) {
                            val status = transport.streamSse(
                                request = request,
                                originGuard = originGuard,
                                maxBytes = 4096,
                                onLine = { false },
                            )
                            lastHttpStatusCode = status
                            HttpResponse(statusCode = status, body = ByteArray(0))
                        } else {
                            val response = transport.execute(request, originGuard)
                            lastHttpStatusCode = response.statusCode
                            response
                        }
                    } catch (ce: CancellationException) {
                        throw ce
                    } catch (_: HeadlessClientError.CrossOriginRedirectRefused) {
                        sawCrossOriginRedirect = true
                        throw SameOriginRedirectException(request.url)
                    } catch (err: SameOriginRedirectException) {
                        sawCrossOriginRedirect = true
                        throw err
                    }
                }
            }

            val routingPayload = buildRoutingPayloadForTarget(currentTracked)
            val executor = ApprovalActionExecutor(adapterTransport)
            val lockedAtExecution = isLockedFailClosed()
            val actionResult = executor.execute(
                allow = allow,
                payload = routingPayload,
                profiles = identity.profiles,
                activeProfile = matchedProfile,
                serverIdsByUrl = identity.serverIdsByUrl,
                detachingServerUrls = identity.detachingServerUrls,
                isAppLockEnabled = lockedAtExecution,
                isAppLocked = lockedAtExecution,
                cookieHeaderProvider = { cookieHeader },
            )

            // Re-check generation and App Lock after the POST await so an intervening wipe
            // is NEVER overwritten with unlocked/stale summary state.
            return stateMutex.withLock {
                abortedDecisionIfInvalidLocked(request, startGeneration, nowEpochSec)?.let { return@withLock it }

                when (actionResult.outcome) {
                    ApprovalActionOutcome.RESOLVED -> {
                        isAuthenticated = true
                        trackedApprovals.remove(request.approvalId)
                        val summary = rebuildSummaryAfterLocalRemovalLocked(matchedProfile, nowEpochSec)
                        val resp = WatchApprovalDecisionResponse.create(
                            approvalId = request.approvalId,
                            nonce = request.nonce,
                            status = WatchApprovalResultStatus.RESOLVED,
                            message = if (allow) "Allowed." else "Denied.",
                        )
                        resp to summary
                    }

                    ApprovalActionOutcome.ALREADY_RESOLVED -> {
                        isAuthenticated = true
                        trackedApprovals.remove(request.approvalId)
                        val summary = rebuildSummaryAfterLocalRemovalLocked(matchedProfile, nowEpochSec)
                        val resp = WatchApprovalDecisionResponse.create(
                            approvalId = request.approvalId,
                            nonce = request.nonce,
                            status = WatchApprovalResultStatus.ALREADY_RESOLVED,
                            message = "Already resolved.",
                        )
                        resp to summary
                    }

                    ApprovalActionOutcome.NEEDS_REAUTH -> {
                        bumpGenerationLocked()
                        isAuthenticated = false
                        trackedApprovals.clear()
                        latestWidgetSnapshot = null
                        val summary = recordOutboundSummaryLocked(
                            WatchSummaryPayload.unauthenticated(
                                serverLabel = matchedProfile.name,
                                nowEpochSec = nowEpochSec,
                            ),
                        )
                        val resp = WatchApprovalDecisionResponse.create(
                            approvalId = request.approvalId,
                            nonce = request.nonce,
                            status = WatchApprovalResultStatus.REFUSED_SIGNED_OUT,
                            message = "Sign in to PocketAgent on phone.",
                        )
                        resp to summary
                    }

                    ApprovalActionOutcome.REQUIRES_IN_APP -> {
                        val resp = WatchApprovalDecisionResponse.create(
                            approvalId = request.approvalId,
                            nonce = request.nonce,
                            status = WatchApprovalResultStatus.REFUSED_REQUIRES_IN_APP,
                            message = "Answer this prompt on phone.",
                        )
                        resp to currentSafeSummaryAfterCheckLocked(nowEpochSec)
                    }

                    ApprovalActionOutcome.APP_LOCKED -> {
                        val locked = wipeForLockLocked(nowEpochSec)
                        val resp = WatchApprovalDecisionResponse.create(
                            approvalId = request.approvalId,
                            nonce = request.nonce,
                            status = WatchApprovalResultStatus.REFUSED_LOCKED,
                            message = "Unlock PocketAgent on phone to continue.",
                        )
                        resp to locked
                    }

                    ApprovalActionOutcome.SERVER_MISMATCH,
                    ApprovalActionOutcome.UNVERIFIED_SERVER,
                    ApprovalActionOutcome.NOT_FOUND_UNVERIFIED,
                    ApprovalActionOutcome.INVALID_TARGET,
                    ApprovalActionOutcome.FAILED,
                    -> {
                        val msg = when {
                            sawCrossOriginRedirect -> "Blocked cross-origin redirect."
                            lastHttpStatusCode != null -> "Server error ($lastHttpStatusCode)."
                            else -> "Could not reach server."
                        }
                        val resp = WatchApprovalDecisionResponse.create(
                            approvalId = request.approvalId,
                            nonce = request.nonce,
                            status = WatchApprovalResultStatus.ERROR,
                            message = msg,
                        )
                        resp to currentSafeSummaryAfterCheckLocked(nowEpochSec)
                    }
                }
            }
        } finally {
            stateMutex.withLock {
                inFlightNonces.remove(request.nonce)
            }
        }
    }

    // ---- Wrist Voice Capture -> OfflineCaptureQueueStore ----

    /**
     * Accepts a bounded, surrogate-safe voice note from the Wear OS watch and enqueues it
     * into [OfflineCaptureQueueStore] (Daily Note or Inbox). Strictly refuses while App Lock
     * is active or if a wipe occurs across any suspended lookup.
     */
    suspend fun handleVoiceCapture(
        request: WatchVoiceCaptureRequest,
        fallbackProfile: ServerProfile? = null,
        nowEpochSec: Long = currentEpochSec(),
    ): WatchVoiceCaptureResponse {
        val (profile, origin, cleanText, startGeneration) = stateMutex.withLock {
            // 1. App Lock gating (fail-closed).
            if (isLockedFailClosed()) {
                wipeForLockLocked(nowEpochSec)
                return WatchVoiceCaptureResponse.create(
                    nonce = request.nonce,
                    status = WatchVoiceCaptureResultStatus.REFUSED_LOCKED,
                    destination = request.destination,
                    message = "Unlock PocketAgent on phone to save notes.",
                )
            }

            // 2. Expiry & clock-skew check.
            val age = nowEpochSec - request.sentAtEpochSec
            if (age > WatchCompanionLimits.VOICE_CAPTURE_TTL_SECONDS ||
                age < -WatchCompanionLimits.MAX_CLOCK_SKEW_FORWARD_SECONDS
            ) {
                return WatchVoiceCaptureResponse.create(
                    nonce = request.nonce,
                    status = WatchVoiceCaptureResultStatus.INVALID,
                    destination = request.destination,
                    message = "Voice note expired. Try again.",
                )
            }

            // 3. Surrogate-safe validation & 2,000 code-point truncation.
            val sanitized = WatchPrivacySanitizer.sanitizeVoiceNoteText(
                raw = request.text,
                maxCodePoints = WatchCompanionLimits.MAX_VOICE_NOTE_CODE_POINTS,
            ) ?: return WatchVoiceCaptureResponse.create(
                nonce = request.nonce,
                status = WatchVoiceCaptureResultStatus.INVALID,
                destination = request.destination,
                message = "Nothing to save.",
            )

            // 4. Non-mutating replay / concurrent in-flight nonce check.
            if (replayTracker.contains(request.nonce, nowEpochSec) || request.nonce in inFlightNonces) {
                return WatchVoiceCaptureResponse.create(
                    nonce = request.nonce,
                    status = WatchVoiceCaptureResultStatus.DEDUPLICATED,
                    destination = request.destination,
                    message = "Already saved to ${request.destination.displayName}.",
                )
            }

            // 5. Require configured profile.
            val resolved = activeProfile ?: fallbackProfile
            val profOrigin = resolved?.origin
            if (resolved == null || profOrigin == null) {
                return WatchVoiceCaptureResponse.create(
                    nonce = request.nonce,
                    status = WatchVoiceCaptureResultStatus.REFUSED_SIGNED_OUT,
                    destination = request.destination,
                    message = "Connect a server in PocketAgent on phone.",
                )
            }

            val gen = stateGeneration
            inFlightNonces.add(request.nonce)
            Quad(resolved, profOrigin, sanitized, gen)
        }

        try {
            val rawCookie = cookieProvider.cookieHeader(origin)
            val cookieHeader = PushCookieFilter.extractSessionCookieHeader(rawCookie)

            stateMutex.withLock {
                abortedVoiceCaptureIfInvalidLocked(request, startGeneration, nowEpochSec)?.let { return it }
                if (!isAuthenticated && cookieHeader == null) {
                    return WatchVoiceCaptureResponse.create(
                        nonce = request.nonce,
                        status = WatchVoiceCaptureResultStatus.REFUSED_SIGNED_OUT,
                        destination = request.destination,
                        message = "Sign in to PocketAgent on phone.",
                    )
                }
            }

            // 6. Resolve cached (or live) host + vault destination.
            val (hostId, vaultId) = resolveHostAndVaultForCapture(
                profile = profile,
                cookieHeader = cookieHeader,
                expectedGeneration = startGeneration,
            )

            return stateMutex.withLock {
                abortedVoiceCaptureIfInvalidLocked(request, startGeneration, nowEpochSec)?.let { return@withLock it }

                if (vaultId == null) {
                    return@withLock WatchVoiceCaptureResponse.create(
                        nonce = request.nonce,
                        status = WatchVoiceCaptureResultStatus.ERROR,
                        destination = request.destination,
                        message = "Open Notes on phone once to choose a vault.",
                    )
                }

                // 7. Commit nonce and enqueue synchronously after final lock + generation gate.
                if (!replayTracker.acceptIfFresh(request.nonce, nowEpochSec)) {
                    return@withLock WatchVoiceCaptureResponse.create(
                        nonce = request.nonce,
                        status = WatchVoiceCaptureResultStatus.DEDUPLICATED,
                        destination = request.destination,
                        message = "Already saved to ${request.destination.displayName}.",
                    )
                }

                val draft = CaptureDraft(
                    captureId = "watch-${request.nonce}",
                    profileId = profile.id,
                    hostId = hostId,
                    vaultId = vaultId,
                    destination = request.destination.captureDestination,
                    text = cleanText,
                    originSerialized = profile.origin?.serialized,
                    serverLabel = profile.name,
                )

                when (val enq = queueStore.enqueue(draft, nowEpochMs = nowEpochSec * 1000L)) {
                    is EnqueueCaptureResult.Enqueued -> WatchVoiceCaptureResponse.create(
                        nonce = request.nonce,
                        status = WatchVoiceCaptureResultStatus.QUEUED,
                        destination = request.destination,
                        message = "Saved to ${request.destination.displayName}.",
                    )

                    is EnqueueCaptureResult.Deduplicated -> WatchVoiceCaptureResponse.create(
                        nonce = request.nonce,
                        status = WatchVoiceCaptureResultStatus.DEDUPLICATED,
                        destination = request.destination,
                        message = "Already saved to ${request.destination.displayName}.",
                    )

                    is EnqueueCaptureResult.Rejected -> WatchVoiceCaptureResponse.create(
                        nonce = request.nonce,
                        status = WatchVoiceCaptureResultStatus.ERROR,
                        destination = request.destination,
                        message = WatchPrivacySanitizer.sanitizeMessage(
                            raw = enq.reason.userMessage,
                            fallback = "Could not save note.",
                        ),
                    )
                }
            }
        } finally {
            stateMutex.withLock {
                inFlightNonces.remove(request.nonce)
            }
        }
    }

    // ---- Private Helpers ----

    private fun isLockedFailClosed(): Boolean = try {
        val locked = lockChecker.isLockedForHeadlessExecution()
        !AppLockPolicy.allowsWatchCompanionExecution(isAppLockEnabled = locked, isAppLocked = locked)
    } catch (_: Exception) {
        true
    }

    private fun bumpGenerationLocked() {
        stateGeneration += 1L
        hydratedProfileId = null
        inFlightRefresh = null
    }

    private fun recordOfflinePreservingTrackedLocked(
        profile: ServerProfile,
        nowEpochSec: Long,
    ): WatchSummaryPayload {
        val cards = projectedWatchCardsLocked()
        val offlinePayload = WatchSummaryPayload.create(
            reachability = WatchReachability.OFFLINE,
            serverLabel = profile.name,
            pendingApprovalsCount = if (cards.isEmpty()) 0 else maxOf(latestSummary.pendingApprovalsCount, cards.size),
            runningAgentsCount = if (cards.isEmpty()) 0 else latestSummary.runningAgentsCount,
            codingAgentsCount = if (cards.isEmpty()) 0 else latestSummary.codingAgentsCount,
            pocketAgentsCount = if (cards.isEmpty()) 0 else latestSummary.pocketAgentsCount,
            onlineHosts = 0,
            totalHosts = if (profile.kind == ServerKind.HUB) latestSummary.totalHosts else 1,
            pendingApprovals = cards,
            updatedAtEpochSec = nowEpochSec,
        )
        return recordOutboundSummaryLocked(offlinePayload)
    }

    private suspend fun awaitBoundedRefreshForDecision(
        profile: ServerProfile,
        startGeneration: Long,
        nowEpochSec: Long,
    ): WatchRefreshResult? {
        val timeoutMs = maxOf(1L, coldStartRefreshTimeoutMs)
        val existing = stateMutex.withLock {
            inFlightRefresh?.takeIf {
                it.profileId == profile.id &&
                    it.generation == startGeneration &&
                    !it.deferred.isCompleted
            }?.deferred
        }
        return withTimeoutOrNull(timeoutMs) {
            if (existing != null) {
                try {
                    existing.await()
                } catch (ce: CancellationException) {
                    if (!currentCoroutineContext().isActive) {
                        throw ce
                    }
                    null
                }
            } else {
                refreshFromServerOutcome(profile = profile, nowEpochSec = nowEpochSec)
            }
        }
    }

    private fun wipeForLockLocked(nowEpochSec: Long): WatchSummaryPayload {
        bumpGenerationLocked()
        trackedApprovals.clear()
        latestWidgetSnapshot = null
        return recordOutboundSummaryLocked(WatchSummaryPayload.locked(nowEpochSec))
    }

    private fun currentSafeSummaryAfterCheckLocked(nowEpochSec: Long): WatchSummaryPayload {
        if (isLockedFailClosed()) {
            if (latestSummary.reachability != WatchReachability.LOCKED || trackedApprovals.isNotEmpty()) {
                return wipeForLockLocked(nowEpochSec)
            }
            return latestSummary
        }
        return latestSummary
    }

    private fun abandonedSummaryIfInvalidLocked(
        startGeneration: Long,
        nowEpochSec: Long,
    ): WatchSummaryPayload? {
        if (isLockedFailClosed()) {
            return currentSafeSummaryAfterCheckLocked(nowEpochSec)
        }
        if (stateGeneration != startGeneration) {
            return latestSummary
        }
        return null
    }

    private fun abortedDecisionIfInvalidLocked(
        request: WatchApprovalDecisionRequest,
        startGeneration: Long,
        nowEpochSec: Long,
    ): Pair<WatchApprovalDecisionResponse, WatchSummaryPayload>? {
        if (isLockedFailClosed()) {
            val locked = currentSafeSummaryAfterCheckLocked(nowEpochSec)
            val resp = WatchApprovalDecisionResponse.create(
                approvalId = request.approvalId,
                nonce = request.nonce,
                status = WatchApprovalResultStatus.REFUSED_LOCKED,
                message = "Unlock PocketAgent on phone to continue.",
            )
            return resp to locked
        }
        if (stateGeneration == startGeneration) return null
        val summary = latestSummary
        val (status, message) = when (summary.reachability) {
            WatchReachability.LOCKED ->
                WatchApprovalResultStatus.REFUSED_LOCKED to "Unlock PocketAgent on phone to continue."

            WatchReachability.UNAUTHENTICATED,
            WatchReachability.UNCONFIGURED,
            -> WatchApprovalResultStatus.REFUSED_SIGNED_OUT to "Sign in to PocketAgent on phone."

            WatchReachability.ONLINE,
            WatchReachability.DEGRADED,
            WatchReachability.OFFLINE,
            -> WatchApprovalResultStatus.EXPIRED to "Approval is no longer pending."
        }
        val resp = WatchApprovalDecisionResponse.create(
            approvalId = request.approvalId,
            nonce = request.nonce,
            status = status,
            message = message,
        )
        return resp to summary
    }

    private fun abortedVoiceCaptureIfInvalidLocked(
        request: WatchVoiceCaptureRequest,
        startGeneration: Long,
        nowEpochSec: Long,
    ): WatchVoiceCaptureResponse? {
        if (isLockedFailClosed()) {
            currentSafeSummaryAfterCheckLocked(nowEpochSec)
            return WatchVoiceCaptureResponse.create(
                nonce = request.nonce,
                status = WatchVoiceCaptureResultStatus.REFUSED_LOCKED,
                destination = request.destination,
                message = "Unlock PocketAgent on phone to save notes.",
            )
        }
        if (stateGeneration == startGeneration) return null
        return when (latestSummary.reachability) {
            WatchReachability.LOCKED -> WatchVoiceCaptureResponse.create(
                nonce = request.nonce,
                status = WatchVoiceCaptureResultStatus.REFUSED_LOCKED,
                destination = request.destination,
                message = "Unlock PocketAgent on phone to save notes.",
            )

            WatchReachability.UNAUTHENTICATED,
            WatchReachability.UNCONFIGURED,
            -> WatchVoiceCaptureResponse.create(
                nonce = request.nonce,
                status = WatchVoiceCaptureResultStatus.REFUSED_SIGNED_OUT,
                destination = request.destination,
                message = "Sign in to PocketAgent on phone.",
            )

            WatchReachability.ONLINE,
            WatchReachability.DEGRADED,
            WatchReachability.OFFLINE,
            -> WatchVoiceCaptureResponse.create(
                nonce = request.nonce,
                status = WatchVoiceCaptureResultStatus.ERROR,
                destination = request.destination,
                message = "Server changed. Try again on watch.",
            )
        }
    }

    private fun recordOutboundSummaryLocked(summary: WatchSummaryPayload): WatchSummaryPayload {
        if (isLockedFailClosed() && summary.reachability != WatchReachability.LOCKED) {
            val locked = WatchSummaryPayload.locked(summary.updatedAtEpochSec)
            latestSummary = locked
            hasPendingSummaryPush = true
            return locked
        }
        latestSummary = summary
        hasPendingSummaryPush = true
        return summary
    }

    private fun upsertTrackedApprovalLocked(tracked: WatchTrackedApproval) {
        trackedApprovals[tracked.approvalId] = tracked
        if (trackedApprovals.size > MAX_TRACKED_APPROVALS_IN_MEMORY) {
            val excess = trackedApprovals.size - MAX_TRACKED_APPROVALS_IN_MEMORY
            val toDrop = trackedApprovals.values
                .sortedWith(compareBy<WatchTrackedApproval> { it.createdAtEpochSec }.thenBy { it.approvalId })
                .take(excess)
            for (item in toDrop) {
                trackedApprovals.remove(item.approvalId)
            }
        }
    }

    private fun reconcileTrackedApprovalsLocked(
        fresh: Map<String, WatchTrackedApproval>,
        profileId: String,
    ) {
        val merged = LinkedHashMap<String, WatchTrackedApproval>()
        for ((id, item) in fresh) {
            val existing = trackedApprovals[id]
            if (existing != null && existing.profileId == profileId) {
                merged[id] = item.copy(createdAtEpochSec = existing.createdAtEpochSec)
            } else {
                merged[id] = item
            }
        }
        trackedApprovals.clear()
        trackedApprovals.putAll(merged)
    }

    private fun mergePreservingExistingApprovalsLocked(
        partialFresh: Map<String, WatchTrackedApproval>,
        profileId: String,
    ) {
        val iter = trackedApprovals.entries.iterator()
        while (iter.hasNext()) {
            if (iter.next().value.profileId != profileId) {
                iter.remove()
            }
        }
        for ((id, item) in partialFresh) {
            val existing = trackedApprovals[id]
            val mergedItem = if (existing != null && existing.profileId == profileId) {
                item.copy(createdAtEpochSec = existing.createdAtEpochSec)
            } else {
                item
            }
            upsertTrackedApprovalLocked(mergedItem)
        }
    }

    private fun projectedWatchCardsLocked(): List<WatchPendingApprovalCard> =
        trackedApprovals.values
            .sortedWith(
                compareByDescending<WatchTrackedApproval> { it.createdAtEpochSec }
                    .thenBy { it.approvalId },
            )
            .take(WatchCompanionLimits.MAX_PENDING_APPROVAL_CARDS)
            .map { it.watchCard }

    private fun rebuildCurrentSummaryLocked(
        nowEpochSec: Long,
        fallbackProfile: ServerProfile? = null,
    ): WatchSummaryPayload {
        if (isLockedFailClosed()) {
            trackedApprovals.clear()
            return recordOutboundSummaryLocked(WatchSummaryPayload.locked(nowEpochSec))
        }
        val profile = activeProfile ?: fallbackProfile
        if (profile == null) {
            trackedApprovals.clear()
            return recordOutboundSummaryLocked(WatchSummaryPayload.unconfigured(nowEpochSec))
        }

        val cards = projectedWatchCardsLocked()
        val snap = latestWidgetSnapshot
        if (snap != null && snap.profileId == profile.id) {
            val reach = WatchReachability.fromWidgetReachability(snap.reachability)
            val effectivePending = if (reach.isRestricted) 0 else maxOf(snap.pendingApprovals, cards.size)
            val payload = WatchSummaryPayload.create(
                reachability = reach,
                serverLabel = profile.name,
                pendingApprovalsCount = effectivePending,
                runningAgentsCount = snap.activeAgents,
                codingAgentsCount = snap.activeCodingAgents,
                pocketAgentsCount = snap.activePocketAgents,
                onlineHosts = snap.onlineHosts,
                totalHosts = snap.totalHosts,
                pendingApprovals = cards,
                updatedAtEpochSec = nowEpochSec,
            )
            return recordOutboundSummaryLocked(payload)
        }

        val reach = if (isAuthenticated) WatchReachability.ONLINE else WatchReachability.UNAUTHENTICATED
        val payload = WatchSummaryPayload.create(
            reachability = reach,
            serverLabel = profile.name,
            pendingApprovalsCount = cards.size,
            runningAgentsCount = latestSummary.runningAgentsCount,
            codingAgentsCount = latestSummary.codingAgentsCount,
            pocketAgentsCount = latestSummary.pocketAgentsCount,
            onlineHosts = if (profile.kind == ServerKind.HUB) {
                latestSummary.onlineHosts
            } else if (reach == WatchReachability.ONLINE) {
                1
            } else {
                0
            },
            totalHosts = if (profile.kind == ServerKind.HUB) latestSummary.totalHosts else 1,
            pendingApprovals = cards,
            updatedAtEpochSec = nowEpochSec,
        )
        return recordOutboundSummaryLocked(payload)
    }

    private fun rebuildSummaryAfterLocalRemovalLocked(
        profile: ServerProfile,
        nowEpochSec: Long,
    ): WatchSummaryPayload {
        if (isLockedFailClosed()) {
            trackedApprovals.clear()
            return recordOutboundSummaryLocked(WatchSummaryPayload.locked(nowEpochSec))
        }
        val cards = projectedWatchCardsLocked()
        val nextCount = maxOf(cards.size, maxOf(0, latestSummary.pendingApprovalsCount - 1))
        val reachability = if (latestSummary.reachability.isRestricted) {
            WatchReachability.ONLINE
        } else {
            latestSummary.reachability
        }
        val payload = WatchSummaryPayload.create(
            reachability = reachability,
            serverLabel = profile.name,
            pendingApprovalsCount = nextCount,
            runningAgentsCount = latestSummary.runningAgentsCount,
            codingAgentsCount = latestSummary.codingAgentsCount,
            pocketAgentsCount = latestSummary.pocketAgentsCount,
            onlineHosts = if (profile.kind == ServerKind.HUB) latestSummary.onlineHosts else maxOf(1, latestSummary.onlineHosts),
            totalHosts = if (profile.kind == ServerKind.HUB) latestSummary.totalHosts else maxOf(1, latestSummary.totalHosts),
            pendingApprovals = cards,
            updatedAtEpochSec = nowEpochSec,
        )
        return recordOutboundSummaryLocked(payload)
    }

    private fun resolveHostLabel(hostId: String?, profile: ServerProfile): String {
        if (hostId != null) {
            val hints = hintsProvider.loadHints(profile.id)
            val host = hints?.hosts?.firstOrNull { it.hostId == hostId }
            if (host != null) {
                return WatchPrivacySanitizer.sanitizeLabel(
                    raw = host.label,
                    fallback = profile.name,
                    maxCodePoints = WatchCompanionLimits.MAX_HOST_LABEL_LENGTH,
                )
            }
        }
        return WatchPrivacySanitizer.sanitizeLabel(
            raw = profile.name,
            fallback = "Server",
            maxCodePoints = WatchCompanionLimits.MAX_HOST_LABEL_LENGTH,
        )
    }

    private suspend fun fetchMinimalApprovalsForHost(
        profile: ServerProfile,
        origin: Origin,
        originGuard: OriginGuard,
        cookieHeader: String,
        hostId: String?,
        hostLabel: String,
        serverId: String?,
        includeCoding: Boolean,
        includePocket: Boolean,
        expectedGeneration: Long,
        nowEpochSec: Long,
    ): HostApprovalsFetchResult {
        val found = ArrayList<WatchTrackedApproval>()
        val prefix = CaptureRequestBuilder.hostPrefix(hostId)
        var hadFailure = false

        if (includeCoding) {
            val req = makeAuthenticatedGet(
                baseUrlString = profile.urlString,
                path = "$prefix/api/sessions",
                cookieHeader = cookieHeader,
            )
            if (req == null) {
                hadFailure = true
            } else {
                val resp = try {
                    transport.execute(req, originGuard)
                } catch (ce: CancellationException) {
                    throw ce
                } catch (_: Exception) {
                    null
                }
                val stillValid = stateMutex.withLock {
                    stateGeneration == expectedGeneration && !isLockedFailClosed()
                }
                if (!stillValid) return HostApprovalsFetchResult.Abandoned

                if (resp != null && (resp.statusCode == 401 || resp.statusCode == 403)) {
                    return HostApprovalsFetchResult.Unauthenticated
                }
                if (resp != null && resp.statusCode in 200..299) {
                    val decoded = try {
                        json.decodeFromString<WatchMinimalSessionsResponseDto>(resp.body.toString(Charsets.UTF_8))
                    } catch (_: Exception) {
                        null
                    }
                    if (decoded == null) {
                        hadFailure = true
                    } else {
                        for (session in decoded.sessions) {
                            if ((session.pendingApprovalsCount ?: 0) <= 0) continue
                            val approvalId = NativePushRoutingPayload.sanitizeOpaqueId(session.pendingApprovalId) ?: continue
                            val sessionId = NativePushRoutingPayload.sanitizeOpaqueId(session.id) ?: continue
                            found.add(
                                WatchTrackedApproval(
                                    approvalId = approvalId,
                                    target = ApprovalDecisionTarget.Session(
                                        sessionId = sessionId,
                                        approvalId = approvalId,
                                        hostId = hostId,
                                    ),
                                    agentKind = WatchAgentKind.CODING,
                                    hostLabel = hostLabel,
                                    profileId = profile.id,
                                    origin = origin,
                                    serverId = serverId,
                                    createdAtEpochSec = nowEpochSec,
                                ),
                            )
                        }
                    }
                } else {
                    hadFailure = true
                }
            }
        }

        if (includePocket) {
            val stillValidBefore = stateMutex.withLock {
                stateGeneration == expectedGeneration && !isLockedFailClosed()
            }
            if (!stillValidBefore) return HostApprovalsFetchResult.Abandoned

            val req = makeAuthenticatedGet(
                baseUrlString = profile.urlString,
                path = "$prefix/api/planner/chats",
                cookieHeader = cookieHeader,
            )
            if (req == null) {
                hadFailure = true
            } else {
                val resp = try {
                    transport.execute(req, originGuard)
                } catch (ce: CancellationException) {
                    throw ce
                } catch (_: Exception) {
                    null
                }
                val stillValidAfter = stateMutex.withLock {
                    stateGeneration == expectedGeneration && !isLockedFailClosed()
                }
                if (!stillValidAfter) return HostApprovalsFetchResult.Abandoned

                if (resp != null && (resp.statusCode == 401 || resp.statusCode == 403)) {
                    return HostApprovalsFetchResult.Unauthenticated
                }
                if (resp != null && resp.statusCode in 200..299) {
                    val decoded = try {
                        json.decodeFromString<WatchMinimalPlannerChatsResponseDto>(resp.body.toString(Charsets.UTF_8))
                    } catch (_: Exception) {
                        null
                    }
                    if (decoded == null) {
                        hadFailure = true
                    } else {
                        for (chat in decoded.chats) {
                            if (chat.awaitingApproval != true) continue
                            val approvalId = NativePushRoutingPayload.sanitizeOpaqueId(chat.pendingApprovalId) ?: continue
                            val chatId = NativePushRoutingPayload.sanitizeOpaqueId(chat.id) ?: continue
                            found.add(
                                WatchTrackedApproval(
                                    approvalId = approvalId,
                                    target = ApprovalDecisionTarget.Planner(
                                        chatId = chatId,
                                        approvalId = approvalId,
                                        hostId = hostId,
                                    ),
                                    agentKind = WatchAgentKind.POCKET,
                                    hostLabel = hostLabel,
                                    profileId = profile.id,
                                    origin = origin,
                                    serverId = serverId,
                                    createdAtEpochSec = nowEpochSec,
                                ),
                            )
                        }
                    }
                } else {
                    hadFailure = true
                }
            }
        }

        return if (hadFailure) {
            HostApprovalsFetchResult.Failed(found)
        } else {
            HostApprovalsFetchResult.Complete(found)
        }
    }

    private suspend fun resolveHostAndVaultForCapture(
        profile: ServerProfile,
        cookieHeader: String?,
        expectedGeneration: Long,
    ): Pair<String?, String?> {
        val hints = hintsProvider.loadHints(profile.id)
        val hostId = if (profile.kind == ServerKind.HUB) {
            hints?.lastHostId
                ?: hints?.hosts?.firstOrNull { it.online }?.hostId
                ?: hints?.hosts?.firstOrNull()?.hostId
        } else {
            null
        }

        val cachedVaults = hints?.vaultsForHost(hostId).orEmpty()
        val lastVault = hints?.lastVaultIdForHost(hostId)
        if (lastVault != null && (cachedVaults.isEmpty() || cachedVaults.any { it.id == lastVault })) {
            return hostId to lastVault
        }
        if (cachedVaults.isNotEmpty()) {
            return hostId to cachedVaults.first().id
        }

        // Best-effort live vault fetch when online with a valid cookie.
        if (cookieHeader != null) {
            val originGuard = OriginGuard.fromUrlString(profile.urlString)
            val vaultsReq = CaptureRequestBuilder.listVaultsRequest(
                baseUrlString = profile.urlString,
                hostId = hostId,
                cookieHeader = cookieHeader,
            )
            if (originGuard != null && vaultsReq != null) {
                val resp = try {
                    transport.execute(vaultsReq, originGuard)
                } catch (ce: CancellationException) {
                    throw ce
                } catch (_: Exception) {
                    null
                }
                val stillValid = stateMutex.withLock {
                    stateGeneration == expectedGeneration && !isLockedFailClosed()
                }
                if (!stillValid) return hostId to null

                if (resp != null && resp.statusCode in 200..299) {
                    val vaults = CaptureTargetMetadataParser.parseVaults(resp.body.toString(Charsets.UTF_8))
                    if (vaults.isNotEmpty()) {
                        hintsUpdater?.onVaultsFetched(profile.id, hostId, vaults)
                        return hostId to vaults.first().id
                    }
                }
            }
        }

        return hostId to null
    }

    private fun buildRoutingPayloadForTarget(tracked: WatchTrackedApproval): NativePushRoutingPayload {
        val hostPrefix = tracked.target.hostId?.let { "/h/${encodeUrlSegment(it)}" }.orEmpty()
        val (url, sessionId) = when (val target = tracked.target) {
            is ApprovalDecisionTarget.Session ->
                "/#$hostPrefix/s/${encodeUrlSegment(target.sessionId)}" to target.sessionId

            is ApprovalDecisionTarget.Planner ->
                "/#$hostPrefix/planner/${encodeUrlSegment(target.chatId)}" to null
        }
        return NativePushRoutingPayload(
            url = url,
            origin = tracked.origin,
            kind = NativePushKind.APPROVAL,
            serverId = tracked.safeServerId,
            hostId = tracked.target.hostId,
            sessionId = sessionId,
            approvalId = tracked.approvalId,
        )
    }

    private fun lookupServerId(serverIdsByUrl: Map<String, String>, urlString: String): String? {
        serverIdsByUrl[urlString]?.let { return it }
        val normalized = try {
            ServerURLNormalizer.normalize(urlString)
        } catch (_: ServerURLValidationError) {
            urlString
        }
        return serverIdsByUrl.entries.firstOrNull { (k, _) ->
            val normK = try {
                ServerURLNormalizer.normalize(k)
            } catch (_: ServerURLValidationError) {
                k
            }
            normK == normalized
        }?.value
    }

    private fun makeAuthenticatedGet(
        baseUrlString: String,
        path: String,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: ServerURLValidationError) {
            return null
        }
        return HttpRequest(
            url = "$normalized$path",
            method = "GET",
            headers = mapOf(
                "Accept" to "application/json",
                "Cookie" to cookieHeader,
            ),
        )
    }

    private fun encodeUrlSegment(value: String): String =
        URLEncoder.encode(value, Charsets.UTF_8.name()).replace("+", "%20")

    private fun currentEpochSec(): Long = System.currentTimeMillis() / 1000L

    private data class Quad<A, B, C, D>(val first: A, val second: B, val third: C, val fourth: D)

    companion object {
        const val DEFAULT_COLD_START_REFRESH_TIMEOUT_MS: Long = 5_000L
        private const val MAX_TRACKED_APPROVALS_IN_MEMORY: Int =
            WatchCompanionLimits.MAX_PENDING_APPROVAL_CARDS * 4
        private const val MAX_HUB_HOSTS_TO_QUERY: Int = 8
    }
}
