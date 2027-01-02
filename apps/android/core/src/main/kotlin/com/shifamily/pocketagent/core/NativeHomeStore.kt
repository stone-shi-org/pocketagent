package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** Shared cadence and cooldown constants for foreground/active auto-refresh in [NativeHomeStore] (`PA-462`). */
object NativeHomeAutoRefreshPolicy {
    /** Active desktop / DeX foreground poll interval (5 s, matching Web `useHostFleet`). */
    const val DESKTOP_POLL_INTERVAL_MS: Long = 5_000L

    /** Active mobile (Phone / Foldable / Tablet) foreground poll interval (10 s). */
    const val MOBILE_POLL_INTERVAL_MS: Long = 10_000L

    /** Short cooldown on foreground resume so cold-launch refreshes do not double-fetch. */
    const val FOREGROUND_RESUME_COOLDOWN_MS: Long = 2_500L

    /** Staleness threshold when returning from a single-column detail chat or opening an overlay sidebar. */
    const val DETAIL_RETURN_STALE_THRESHOLD_MS: Long = 5_000L

    /** Mobile usage silent refresh cadence (every N home polls = ~30 s on 10 s mobile interval). */
    const val MOBILE_USAGE_REFRESH_EVERY_N_POLLS: Int = 3

    /** Desktop/DeX usage silent refresh cadence (every N home polls = ~30 s on 5 s desktop interval). */
    const val DESKTOP_USAGE_REFRESH_EVERY_N_POLLS: Int = 6
}

/** Strictly memory-only state published by [NativeHomeStore]. */
data class NativeHomeUiState(
    val hosts: List<FleetHostItem> = emptyList(),
    val selectedHostId: String? = null,
    val pendingApprovals: List<FleetPendingApprovalItem> = emptyList(),
    val sessions: List<FleetSessionItem> = emptyList(),
    val shells: List<FleetSessionItem> = emptyList(),
    val plannerChats: List<FleetPlannerChatItem> = emptyList(),
    val projects: List<FleetProjectItem> = emptyList(),
    val vaults: List<FleetVaultItem> = emptyList(),
    val browsers: List<NativeBrowserTreeEntry> = emptyList(),
    val searchQuery: String = "",
    val isLoading: Boolean = false,
    val hasLoadedOnce: Boolean = false,
    val errorMessage: String? = null,
    val partialWarnings: List<String> = emptyList(),
    val requiresWebLogin: Boolean = false,
    val lastRefreshedAtMs: Long? = null,
    val isLocked: Boolean = false,
    val inFlightActionIds: Set<String> = emptySet(),
) {
    private val normalizedQuery: String
        get() = searchQuery.trim().lowercase()

    val filteredPendingApprovals: List<FleetPendingApprovalItem>
        get() {
            if (isLocked) return emptyList()
            val q = normalizedQuery
            if (q.isEmpty()) return pendingApprovals
            return pendingApprovals.filter { item ->
                item.title.lowercase().contains(q) ||
                    item.subtitle.lowercase().contains(q) ||
                    (item.hostLabel?.lowercase()?.contains(q) == true) ||
                    (item.toolName?.lowercase()?.contains(q) == true)
            }
        }

    val filteredHosts: List<FleetHostItem>
        get() {
            if (isLocked) return emptyList()
            val q = normalizedQuery
            if (q.isEmpty()) return hosts
            return hosts.filter { host ->
                host.label.lowercase().contains(q) ||
                    host.id.lowercase().contains(q) ||
                    (host.version?.lowercase()?.contains(q) == true)
            }
        }

    val filteredSessions: List<FleetSessionItem>
        get() {
            if (isLocked) return emptyList()
            val q = normalizedQuery
            if (q.isEmpty()) return sessions
            return sessions.filter { s ->
                s.displayTitle.lowercase().contains(q) ||
                    s.agentDisplayName.lowercase().contains(q) ||
                    s.workspaceLabel.lowercase().contains(q) ||
                    (s.model?.lowercase()?.contains(q) == true)
            }
        }

    val filteredShells: List<FleetSessionItem>
        get() {
            if (isLocked) return emptyList()
            val q = normalizedQuery
            if (q.isEmpty()) return shells
            return shells.filter { s ->
                s.displayTitle.lowercase().contains(q) ||
                    s.workspaceLabel.lowercase().contains(q)
            }
        }

    val isSearching: Boolean
        get() = normalizedQuery.isNotEmpty()

    val filteredPlannerChats: List<FleetPlannerChatItem>
        get() {
            if (isLocked) return emptyList()
            val q = normalizedQuery
            if (q.isEmpty()) return plannerChats
            return plannerChats.filter { c ->
                c.displayTitle.lowercase().contains(q) ||
                    c.workspaceName.lowercase().contains(q)
            }
        }

    val partitionedPlannerChats: FleetPlannerChatPartition
        get() = partitionPlannerChats(visible = filteredPlannerChats, all = plannerChats)

    val filteredProjects: List<FleetProjectItem>
        get() {
            if (isLocked) return emptyList()
            val q = normalizedQuery
            if (q.isEmpty()) return projects
            return projects.filter { p ->
                p.name.lowercase().contains(q) ||
                    p.workspaceLabel.lowercase().contains(q) ||
                    (p.gitBranch?.lowercase()?.contains(q) == true) ||
                    p.chats.any { it.title.lowercase().contains(q) }
            }
        }

    val filteredVaults: List<FleetVaultItem>
        get() {
            if (isLocked) return emptyList()
            val q = normalizedQuery
            if (q.isEmpty()) return vaults
            return vaults.filter { it.name.lowercase().contains(q) }
        }

    val filteredBrowsers: List<NativeBrowserTreeEntry>
        get() {
            if (isLocked) return emptyList()
            val q = normalizedQuery
            if (q.isEmpty()) return browsers
            return browsers.filter { b ->
                b.label.lowercase().contains(q) ||
                    b.id.lowercase().contains(q) ||
                    (b.hostLabel?.lowercase()?.contains(q) == true)
            }
        }

    val isEffectivelyEmpty: Boolean
        get() = filteredPendingApprovals.isEmpty() &&
            filteredHosts.isEmpty() &&
            filteredSessions.isEmpty() &&
            filteredShells.isEmpty() &&
            filteredPlannerChats.isEmpty() &&
            filteredProjects.isEmpty() &&
            filteredVaults.isEmpty() &&
            filteredBrowsers.isEmpty()

    val selectedHostLabel: String?
        get() = selectedHostId?.let { id ->
            hosts.firstOrNull { it.id == id }?.label ?: id
        }
}

/**
 * Observable store driving `NativeHomeScreen` and `TabletWideShellScreen` (`PA-387`, `PA-462`, `PA-465`).
 *
 * Security & privacy invariants:
 * - **Memory-only fleet state**: never writes host lists, sessions, Pocket Agent chats,
 *   projects, approvals, or search queries to disk, SharedPreferences, AppSearch, or logs.
 * - **Device-local last-used Hub host only (`PA-465`)**: persists only the opaque
 *   `selectedHostId` keyed by `serverProfile.id` in strictly app-private, backup-excluded
 *   storage ([LastUsedHostStore], never cloud backup / device transfer / AppSearch) so cold
 *   launches and App Lock lock -> unlock cycles resume the last-used Hub host while still
 *   wiping all live in-memory fleet data while locked. Cleared immediately on logout
 *   (`setAuthenticated(false)`), server delete (`handleServerDeleted()`), and server
 *   URL/origin changes; standalone servers are never persisted.
 * - **Immediate wipe**: cleared on App Lock, logout (`setAuthenticated(false)`),
 *   server switch, and server delete, with a monotonic `stateGeneration` counter
 *   discarding any stale in-flight async responses.
 * - **401 handoff**: flags `requiresWebLogin = true` and notifies [onUnauthorized]
 *   so [FastPathRouter] seamlessly transitions into WebView login.
 * - **Never auto-approve**: [resolveApproval] strictly requires
 *   `explicitUserAction == true`, unlocked state, and `allowsInlineApproval` for Allow.
 */
class NativeHomeStore(
    private val service: NativeFleetService,
    initialLocked: Boolean = false,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
    private val lastUsedHostStore: LastUsedHostStore = InMemoryLastUsedHostStore(),
) {
    private val lock = Any()
    private val _state = MutableStateFlow(NativeHomeUiState(isLocked = initialLocked))

    val state: StateFlow<NativeHomeUiState> = _state.asStateFlow()
    val currentState: NativeHomeUiState get() = _state.value

    @Volatile
    var onUnauthorized: (() -> Unit)? = null

    /** True while a periodic foreground poll job owned by this store is active. */
    val isPollingActive: Boolean
        get() = synchronized(lock) { activePollJob?.isActive == true }

    private var lastProfileId: String? = null
    private var stateGeneration: Long = 0L
    private var activeRefreshToken: Long = 0L
    private var mutationVersion: Long = 0L
    private var lastRefreshAttemptAtMs: Long? = null
    private var inFlightRefresh: InFlightRefresh? = null
    private var pollToken: Long = 0L
    private var activePollJob: Job? = null

    fun updateSearchQuery(query: String) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        _state.value = cur.copy(searchQuery = query)
    }

    fun stopPolling() {
        val jobToCancel = synchronized(lock) {
            pollToken += 1
            val job = activePollJob
            activePollJob = null
            job
        }
        jobToCancel?.cancel()
    }

    private fun cancelActiveWorkLocked(): Pair<Job?, InFlightRefresh?> {
        pollToken += 1
        val poll = activePollJob
        activePollJob = null
        val existingRefresh = inFlightRefresh
        inFlightRefresh = null
        lastRefreshAttemptAtMs = null
        return poll to existingRefresh
    }

    private fun finalizeCancelledWork(cancelled: Pair<Job?, InFlightRefresh?>) {
        cancelled.first?.cancel()
        cancelled.second?.let { rec ->
            rec.fetchJob?.cancel()
            rec.completion.complete(Unit)
        }
    }

    fun clearAll() {
        val cancelled = synchronized(lock) {
            stateGeneration += 1
            activeRefreshToken += 1
            mutationVersion += 1
            val work = cancelActiveWorkLocked()
            _state.value = NativeHomeUiState(isLocked = _state.value.isLocked)
            work
        }
        finalizeCancelledWork(cancelled)
    }

    fun setLocked(locked: Boolean) {
        val cancelled = synchronized(lock) {
            if (locked) {
                stateGeneration += 1
                activeRefreshToken += 1
                mutationVersion += 1
                val work = cancelActiveWorkLocked()
                _state.value = NativeHomeUiState(isLocked = true)
                work
            } else {
                _state.value = _state.value.copy(isLocked = false)
                null
            }
        }
        if (cancelled != null) {
            finalizeCancelledWork(cancelled)
        }
    }

    fun setAuthenticated(authenticated: Boolean, serverId: String? = null) {
        val cancelled = synchronized(lock) {
            if (!authenticated) {
                val targetId = serverId ?: lastProfileId
                if (targetId != null) {
                    lastUsedHostStore.clearHostId(targetId)
                }
                if (serverId == null || serverId == lastProfileId) {
                    lastProfileId = null
                }
                stateGeneration += 1
                activeRefreshToken += 1
                mutationVersion += 1
                val work = cancelActiveWorkLocked()
                _state.value = NativeHomeUiState(
                    isLocked = _state.value.isLocked,
                    requiresWebLogin = true,
                )
                work
            } else {
                _state.value = _state.value.copy(requiresWebLogin = false)
                null
            }
        }
        if (cancelled != null) {
            finalizeCancelledWork(cancelled)
        }
    }

    fun handleServerSwitched() {
        val cancelled = synchronized(lock) {
            lastProfileId = null
            stateGeneration += 1
            activeRefreshToken += 1
            mutationVersion += 1
            val work = cancelActiveWorkLocked()
            _state.value = NativeHomeUiState(isLocked = _state.value.isLocked)
            work
        }
        finalizeCancelledWork(cancelled)
    }

    fun handleServerDeleted(serverId: String? = null) {
        val cancelled = synchronized(lock) {
            val targetId = serverId ?: lastProfileId
            if (targetId != null) {
                lastUsedHostStore.clearHostId(targetId)
            }
            if (serverId == null || serverId == lastProfileId) {
                lastProfileId = null
            }
            stateGeneration += 1
            activeRefreshToken += 1
            mutationVersion += 1
            val work = cancelActiveWorkLocked()
            _state.value = NativeHomeUiState(isLocked = _state.value.isLocked)
            work
        }
        finalizeCancelledWork(cancelled)
    }

    /**
     * Removes the persisted last-used Hub host preference for a specific server profile without
     * wiping unrelated active in-memory state (e.g. non-active server removal or origin edit).
     */
    fun clearPersistedHost(serverId: String) = synchronized(lock) {
        lastUsedHostStore.clearHostId(serverId)
    }

    /** Removes all persisted last-used Hub host preferences (e.g. full sign-out or last server deleted). */
    fun clearAllPersistedHosts() = synchronized(lock) {
        lastUsedHostStore.clearAll()
    }

    /**
     * Refreshes the native fleet snapshot.
     *
     * When [silent] is `true`, never toggles `isLoading = true` and preserves existing list
     * data and error state cleanly on transient errors (HTTP `401` still wipes & invokes
     * [onUnauthorized]). Overlapping silent refreshes coalesce with any in-flight refresh for
     * the same profile; manual refreshes supersede in-flight silent refreshes or host changes.
     */
    suspend fun refresh(
        profile: ServerProfile?,
        hostIdOverride: String? = null,
        silent: Boolean = false,
    ) {
        val resolvedProfile = profile ?: run {
            synchronized(lock) { lastProfileId = null }
            clearAll()
            return
        }

        var coalesceTarget: InFlightRefresh? = null
        var supersededRefresh: InFlightRefresh? = null
        var lockedCancel: Pair<Job?, InFlightRefresh?>? = null
        var ticket: RefreshTicket? = null
        var record: InFlightRefresh? = null

        synchronized(lock) {
            var cur = _state.value
            if (!AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
                !AppLockPolicy.allowsFastPathPresentation(isLocked = cur.isLocked)
            ) {
                stateGeneration += 1
                activeRefreshToken += 1
                mutationVersion += 1
                lockedCancel = cancelActiveWorkLocked()
                _state.value = NativeHomeUiState(isLocked = cur.isLocked)
                return@synchronized
            }

            val isSameProfile = (lastProfileId == resolvedProfile.id)
            if (!isSameProfile) {
                // Never leak a previous server profile's in-memory selectedHostId if a caller
                // switches profiles directly without an intervening handleServerSwitched().
                lastProfileId = resolvedProfile.id
                if (cur.selectedHostId != null) {
                    cur = cur.copy(selectedHostId = null)
                    _state.value = cur
                }
            }

            val effectiveHost = if (resolvedProfile.kind == ServerKind.STANDALONE) {
                null
            } else {
                when {
                    hostIdOverride != null -> LastUsedHostValidator.sanitizeHostId(hostIdOverride)
                    isSameProfile && cur.selectedHostId != null -> cur.selectedHostId
                    else -> lastUsedHostStore.loadHostId(resolvedProfile.id)
                }
            }
            val existing = inFlightRefresh
            if (existing != null && !existing.completion.isCompleted && existing.generation == stateGeneration) {
                if (silent) {
                    if (existing.profileId == resolvedProfile.id) {
                        coalesceTarget = existing
                        return@synchronized
                    }
                } else if (!existing.silent &&
                    existing.profileId == resolvedProfile.id &&
                    existing.hostId == effectiveHost
                ) {
                    coalesceTarget = existing
                    return@synchronized
                }
                supersededRefresh = existing
                inFlightRefresh = null
            }

            activeRefreshToken += 1
            val token = activeRefreshToken
            lastRefreshAttemptAtMs = clockMs()
            if (!silent) {
                _state.value = cur.copy(
                    isLoading = true,
                    errorMessage = null,
                    requiresWebLogin = false,
                )
            }
            val newRecord = InFlightRefresh(
                generation = stateGeneration,
                token = token,
                profileId = resolvedProfile.id,
                hostId = effectiveHost,
                silent = silent,
            )
            inFlightRefresh = newRecord
            record = newRecord
            ticket = RefreshTicket(stateGeneration, token, mutationVersion, effectiveHost)
        }

        lockedCancel?.let {
            finalizeCancelledWork(it)
            return
        }
        coalesceTarget?.let { existing ->
            existing.completion.await()
            return
        }
        supersededRefresh?.let { old ->
            old.fetchJob?.cancel()
            old.completion.complete(Unit)
        }

        val myTicket = ticket ?: return
        val myRecord = record ?: return
        val (startGen, myToken, startMut, effectiveHost) = myTicket

        try {
            coroutineScope {
                val job = launch {
                    try {
                        val snapshot = service.fetchHomeSnapshot(
                            profile = resolvedProfile,
                            selectedHostId = effectiveHost,
                        )
                        synchronized(lock) {
                            val cur = _state.value
                            if (cur.isLocked || stateGeneration != startGen) return@synchronized
                            if (activeRefreshToken == myToken) {
                                if (mutationVersion != startMut) {
                                    if (!silent && cur.isLoading) {
                                        _state.value = cur.copy(isLoading = false)
                                    }
                                    return@synchronized
                                }
                                val resolvedHostId = if (resolvedProfile.kind == ServerKind.STANDALONE) {
                                    null
                                } else {
                                    snapshot.selectedHostId
                                }
                                _state.value = cur.copy(
                                    hosts = snapshot.hosts,
                                    selectedHostId = resolvedHostId,
                                    pendingApprovals = snapshot.pendingApprovals,
                                    sessions = snapshot.sessions,
                                    shells = snapshot.shells,
                                    plannerChats = snapshot.plannerChats,
                                    projects = snapshot.projects,
                                    vaults = snapshot.vaults,
                                    browsers = snapshot.browsers,
                                    partialWarnings = snapshot.partialWarnings,
                                    isLoading = if (silent) cur.isLoading else false,
                                    hasLoadedOnce = true,
                                    errorMessage = null,
                                    requiresWebLogin = false,
                                    lastRefreshedAtMs = clockMs(),
                                )
                                if (resolvedProfile.kind != ServerKind.STANDALONE) {
                                    val persistedHost = LastUsedHostValidator.sanitizeHostId(resolvedHostId)
                                    if (persistedHost != null) {
                                        lastUsedHostStore.saveHostId(persistedHost, resolvedProfile.id)
                                    }
                                }
                            }
                        }
                    } catch (ce: CancellationException) {
                        synchronized(lock) {
                            val cur = _state.value
                            if (!silent && stateGeneration == startGen && activeRefreshToken == myToken && cur.isLoading) {
                                _state.value = cur.copy(isLoading = false)
                            }
                        }
                        throw ce
                    } catch (err: NativeFleetError) {
                        var unauthCancel: Pair<Job?, InFlightRefresh?>? = null
                        val notifyUnauthorized = synchronized(lock) {
                            val cur = _state.value
                            if (cur.isLocked || stateGeneration != startGen || activeRefreshToken != myToken) {
                                return@synchronized false
                            }
                            if (err == NativeFleetError.Unauthorized) {
                                stateGeneration += 1
                                activeRefreshToken += 1
                                mutationVersion += 1
                                unauthCancel = cancelActiveWorkLocked()
                                _state.value = NativeHomeUiState(
                                    isLocked = cur.isLocked,
                                    requiresWebLogin = true,
                                    errorMessage = err.userMessage,
                                )
                                true
                            } else {
                                if (!silent) {
                                    _state.value = cur.copy(
                                        isLoading = false,
                                        errorMessage = err.userMessage,
                                    )
                                }
                                false
                            }
                        }
                        unauthCancel?.let { finalizeCancelledWork(it) }
                        if (notifyUnauthorized) {
                            onUnauthorized?.invoke()
                        }
                    } catch (err: Exception) {
                        synchronized(lock) {
                            val cur = _state.value
                            if (cur.isLocked || stateGeneration != startGen || activeRefreshToken != myToken) {
                                return@synchronized
                            }
                            if (!silent) {
                                _state.value = cur.copy(
                                    isLoading = false,
                                    errorMessage = err.message ?: "Failed to refresh fleet.",
                                )
                            }
                        }
                    }
                }
                val alreadySuperseded = synchronized(lock) {
                    myRecord.fetchJob = job
                    inFlightRefresh !== myRecord
                }
                if (alreadySuperseded) {
                    job.cancel()
                }
                job.join()
            }
        } finally {
            synchronized(lock) {
                if (inFlightRefresh === myRecord) {
                    inFlightRefresh = null
                }
                val cur = _state.value
                if (!silent && stateGeneration == startGen && activeRefreshToken == myToken && cur.isLoading) {
                    _state.value = cur.copy(isLoading = false)
                }
            }
            myRecord.completion.complete(Unit)
        }
    }

    /**
     * Triggers a silent refresh only when no refresh is already in flight and the elapsed
     * time since the last refresh (or attempt) meets [minAgeMs].
     */
    suspend fun refreshIfStale(
        profile: ServerProfile?,
        minAgeMs: Long,
    ): Boolean {
        val resolvedProfile = profile ?: return false
        val shouldRefresh = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
                !AppLockPolicy.allowsFastPathPresentation(isLocked = cur.isLocked)
            ) {
                return@synchronized false
            }
            val existing = inFlightRefresh
            if (existing != null &&
                !existing.completion.isCompleted &&
                existing.generation == stateGeneration &&
                existing.profileId == resolvedProfile.id
            ) {
                return@synchronized false
            }
            val refMs = cur.lastRefreshedAtMs ?: lastRefreshAttemptAtMs
            if (refMs != null) {
                val elapsed = clockMs() - refMs
                if (elapsed in 0L until minAgeMs) {
                    return@synchronized false
                }
            }
            true
        }
        if (!shouldRefresh) return false
        refresh(profile = resolvedProfile, silent = true)
        return true
    }

    /**
     * Launches periodic silent polling in [scope]. Immediately refuses while locked, skips
     * ticks while offline, and cancels automatically on [stopPolling], [clearAll],
     * `setLocked(true)`, `setAuthenticated(false)`, [handleServerSwitched], or
     * [handleServerDeleted].
     */
    fun startPolling(
        scope: CoroutineScope,
        intervalMs: Long = NativeHomeAutoRefreshPolicy.MOBILE_POLL_INTERVAL_MS,
        profileProvider: () -> ServerProfile?,
        isOnlineProvider: () -> Boolean = { true },
        onPollCycleCompleted: (suspend (Int) -> Unit)? = null,
    ): Job? {
        val clampedIntervalMs = intervalMs.coerceAtLeast(10L)
        val (prevJob, startGen, myPollToken) = synchronized(lock) {
            val cur = _state.value
            val prev = activePollJob
            activePollJob = null
            pollToken += 1
            if (!AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
                !AppLockPolicy.allowsFastPathPresentation(isLocked = cur.isLocked)
            ) {
                Triple(prev, -1L, -1L)
            } else {
                Triple(prev, stateGeneration, pollToken)
            }
        }
        prevJob?.cancel()
        if (startGen < 0L) return null

        val job = scope.launch {
            try {
                executePollingLoop(
                    startGen = startGen,
                    myPollToken = myPollToken,
                    intervalMs = clampedIntervalMs,
                    profileProvider = profileProvider,
                    isOnlineProvider = isOnlineProvider,
                    onPollCycleCompleted = onPollCycleCompleted,
                )
            } finally {
                synchronized(lock) {
                    if (pollToken == myPollToken && activePollJob?.isCompleted != false) {
                        activePollJob = null
                    }
                }
            }
        }
        val shouldCancelImmediately = synchronized(lock) {
            if (pollToken == myPollToken && stateGeneration == startGen && !_state.value.isLocked) {
                activePollJob = job
                false
            } else {
                true
            }
        }
        if (shouldCancelImmediately) {
            job.cancel()
            return null
        }
        return job
    }

    /**
     * Structured-concurrency polling loop designed for `repeatOnLifecycle(Lifecycle.State.STARTED)`.
     * Cancels immediately both when the enclosing coroutine cancels AND when [stopPolling] /
     * [clearAll] / `setLocked(true)` / server switch runs synchronously on the store.
     */
    suspend fun runPolling(
        intervalMs: Long = NativeHomeAutoRefreshPolicy.MOBILE_POLL_INTERVAL_MS,
        profileProvider: () -> ServerProfile?,
        isOnlineProvider: () -> Boolean = { true },
        onPollCycleCompleted: (suspend (Int) -> Unit)? = null,
    ) {
        val clampedIntervalMs = intervalMs.coerceAtLeast(10L)
        val (prevJob, startGen, myPollToken) = synchronized(lock) {
            val cur = _state.value
            val prev = activePollJob
            activePollJob = null
            pollToken += 1
            if (!AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
                !AppLockPolicy.allowsFastPathPresentation(isLocked = cur.isLocked)
            ) {
                Triple(prev, -1L, -1L)
            } else {
                Triple(prev, stateGeneration, pollToken)
            }
        }
        prevJob?.cancel()
        if (startGen < 0L) return

        coroutineScope {
            val job = launch {
                executePollingLoop(
                    startGen = startGen,
                    myPollToken = myPollToken,
                    intervalMs = clampedIntervalMs,
                    profileProvider = profileProvider,
                    isOnlineProvider = isOnlineProvider,
                    onPollCycleCompleted = onPollCycleCompleted,
                )
            }
            val alreadyCancelled = synchronized(lock) {
                if (pollToken == myPollToken && stateGeneration == startGen && !_state.value.isLocked) {
                    activePollJob = job
                    false
                } else {
                    true
                }
            }
            if (alreadyCancelled) {
                job.cancel()
            }
            try {
                job.join()
            } finally {
                synchronized(lock) {
                    if (activePollJob === job) {
                        activePollJob = null
                    }
                }
            }
        }
    }

    private suspend fun executePollingLoop(
        startGen: Long,
        myPollToken: Long,
        intervalMs: Long,
        profileProvider: () -> ServerProfile?,
        isOnlineProvider: () -> Boolean,
        onPollCycleCompleted: (suspend (Int) -> Unit)?,
    ) {
        var cycle = 0
        while (true) {
            delay(intervalMs)
            val stillValid = synchronized(lock) {
                val cur = _state.value
                pollToken == myPollToken &&
                    stateGeneration == startGen &&
                    !cur.isLocked &&
                    AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) &&
                    AppLockPolicy.allowsFastPathPresentation(isLocked = cur.isLocked) &&
                    !cur.requiresWebLogin
            }
            if (!stillValid) break
            val profile = if (isOnlineProvider()) profileProvider() else null
            if (profile == null) continue

            refresh(profile = profile, silent = true)

            val continueAfterRefresh = synchronized(lock) {
                val cur = _state.value
                pollToken == myPollToken &&
                    stateGeneration == startGen &&
                    !cur.isLocked &&
                    !cur.requiresWebLogin
            }
            if (!continueAfterRefresh) break

            cycle += 1
            onPollCycleCompleted?.invoke(cycle)
        }
    }

    suspend fun selectHost(hostId: String, profile: ServerProfile?) {
        val (allowed, effectiveHost) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || !AppLockPolicy.allowsFastPathPresentation(isLocked = cur.isLocked)) {
                false to null
            } else if (profile?.kind == ServerKind.STANDALONE) {
                lastProfileId = profile.id
                _state.value = cur.copy(selectedHostId = null)
                true to null
            } else {
                val sanitized = LastUsedHostValidator.sanitizeHostId(hostId)
                if (profile != null) {
                    lastProfileId = profile.id
                    if (sanitized != null) {
                        lastUsedHostStore.saveHostId(sanitized, profile.id)
                    }
                }
                _state.value = cur.copy(selectedHostId = sanitized)
                true to sanitized
            }
        }
        if (allowed) {
            refresh(profile = profile, hostIdOverride = effectiveHost)
        }
    }

    suspend fun togglePinSession(item: FleetSessionItem, profile: ServerProfile?) {
        val startGen = beginInFlight(item.id, profile) ?: return
        val targetPinned = !item.pinned
        try {
            val confirmed = service.setPinned(
                profile = profile!!,
                hostId = item.hostId,
                kind = NativeFleetPinKind.SESSION,
                id = item.sessionId,
                pinned = targetPinned,
                sessionId = item.sessionId,
                conversationId = item.conversationId,
            )
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return
                mutationVersion += 1
                val updatedSessions = NativeFleetClient.sortSessions(
                    cur.sessions.map { if (it.id == item.id) it.copy(pinned = confirmed) else it },
                )
                val updatedShells = NativeFleetClient.sortSessions(
                    cur.shells.map { if (it.id == item.id) it.copy(pinned = confirmed) else it },
                )
                _state.value = cur.copy(
                    sessions = updatedSessions,
                    shells = updatedShells,
                    inFlightActionIds = cur.inFlightActionIds - item.id,
                )
            }
        } catch (ce: CancellationException) {
            endInFlight(item.id, startGen)
            throw ce
        } catch (err: NativeFleetError) {
            handleMutationError(item.id, startGen, err)
        } catch (err: Exception) {
            handleMutationException(item.id, startGen, err)
        }
    }

    suspend fun togglePinPlannerChat(item: FleetPlannerChatItem, profile: ServerProfile?) {
        val startGen = beginInFlight(item.id, profile) ?: return
        val targetPinned = !item.pinned
        try {
            val confirmed = service.setPinned(
                profile = profile!!,
                hostId = item.hostId,
                kind = NativeFleetPinKind.PLANNER,
                id = item.chatId,
                pinned = targetPinned,
            )
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return
                mutationVersion += 1
                val updated = NativeFleetClient.sortPlannerChats(
                    cur.plannerChats.map { if (it.id == item.id) it.copy(pinned = confirmed) else it },
                )
                _state.value = cur.copy(
                    plannerChats = updated,
                    inFlightActionIds = cur.inFlightActionIds - item.id,
                )
            }
        } catch (ce: CancellationException) {
            endInFlight(item.id, startGen)
            throw ce
        } catch (err: NativeFleetError) {
            handleMutationError(item.id, startGen, err)
        } catch (err: Exception) {
            handleMutationException(item.id, startGen, err)
        }
    }

    /** Stops a live session strictly after explicit human confirmation in the UI. */
    suspend fun stopSession(item: FleetSessionItem, profile: ServerProfile?): Boolean {
        val startGen = beginInFlight(item.id, profile) ?: return false
        return try {
            service.stopSession(
                profile = profile!!,
                hostId = item.hostId,
                sessionId = item.sessionId,
            )
            val hostToRefresh = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return false
                mutationVersion += 1
                _state.value = cur.copy(inFlightActionIds = cur.inFlightActionIds - item.id)
                cur.selectedHostId
            }
            refresh(profile = profile, hostIdOverride = hostToRefresh)
            true
        } catch (ce: CancellationException) {
            endInFlight(item.id, startGen)
            throw ce
        } catch (err: NativeFleetError) {
            handleMutationError(item.id, startGen, err)
            false
        } catch (err: Exception) {
            handleMutationException(item.id, startGen, err)
            false
        }
    }

    /** Outcome of attempting to re-attach an adopted tmux shell session from Home / Sidebar. */
    sealed class FleetReattachOutcome {
        data class Attached(val session: FleetReattachSessionResult) : FleetReattachOutcome()
        data class MissingTarget(val prompt: AdoptedTmuxRecreatePrompt) : FleetReattachOutcome()
        data class Failed(val message: String) : FleetReattachOutcome()
        data object Unauthorized : FleetReattachOutcome()
        data object Blocked : FleetReattachOutcome()
    }

    suspend fun reattachAdoptedSession(
        item: FleetSessionItem,
        profile: ServerProfile?,
    ): FleetReattachOutcome {
        val targetId = item.adoptTargetId?.takeIf { it.isNotBlank() } ?: return FleetReattachOutcome.Blocked
        val startGen = beginInFlight(item.id, profile) ?: return FleetReattachOutcome.Blocked
        return try {
            val created = service.reattachAdoptedSession(
                profile = profile!!,
                hostId = item.hostId,
                agent = item.agent.ifBlank { "shell" },
                cwd = item.cwd,
                cols = 80,
                rows = 24,
                adoptTargetId = targetId,
            )
            val hostToRefresh = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return FleetReattachOutcome.Blocked
                mutationVersion += 1
                _state.value = cur.copy(inFlightActionIds = cur.inFlightActionIds - item.id)
                cur.selectedHostId
            }
            refresh(profile = profile, hostIdOverride = hostToRefresh)
            FleetReattachOutcome.Attached(created)
        } catch (ce: CancellationException) {
            endInFlight(item.id, startGen)
            throw ce
        } catch (err: NativeFleetError.MissingAdoptTarget) {
            endInFlight(item.id, startGen)
            val name = AdoptedTmuxSessionHelper.extractSessionName(
                adoptSessionName = item.adoptSessionName,
                title = item.displayTitle,
            )
            FleetReattachOutcome.MissingTarget(
                AdoptedTmuxRecreatePrompt(
                    sessionName = name,
                    cwd = item.cwd,
                    cwdLabel = item.workspaceLabel.ifBlank { null },
                ),
            )
        } catch (err: NativeFleetError) {
            handleMutationError(item.id, startGen, err)
            if (err == NativeFleetError.Unauthorized) {
                FleetReattachOutcome.Unauthorized
            } else {
                FleetReattachOutcome.Failed(err.userMessage)
            }
        } catch (err: Exception) {
            handleMutationException(item.id, startGen, err)
            FleetReattachOutcome.Failed(err.message.orEmpty().ifBlank { "Could not re-attach tmux session." })
        }
    }

    suspend fun recreateAndAttachAdoptedSession(
        item: FleetSessionItem,
        prompt: AdoptedTmuxRecreatePrompt,
        profile: ServerProfile?,
    ): FleetReattachOutcome {
        val startGen = beginInFlight(item.id, profile) ?: return FleetReattachOutcome.Blocked
        return try {
            val created = service.recreateAndAttachAdoptedSession(
                profile = profile!!,
                hostId = item.hostId,
                sessionName = prompt.sessionName,
                cwd = prompt.cwd,
            )
            val hostToRefresh = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return FleetReattachOutcome.Blocked
                mutationVersion += 1
                _state.value = cur.copy(inFlightActionIds = cur.inFlightActionIds - item.id)
                cur.selectedHostId
            }
            refresh(profile = profile, hostIdOverride = hostToRefresh)
            FleetReattachOutcome.Attached(created)
        } catch (ce: CancellationException) {
            endInFlight(item.id, startGen)
            throw ce
        } catch (err: NativeFleetError) {
            handleMutationError(item.id, startGen, err)
            if (err == NativeFleetError.Unauthorized) {
                FleetReattachOutcome.Unauthorized
            } else {
                FleetReattachOutcome.Failed(err.userMessage)
            }
        } catch (err: Exception) {
            handleMutationException(item.id, startGen, err)
            FleetReattachOutcome.Failed(err.message.orEmpty().ifBlank { "Could not recreate tmux session." })
        }
    }

    /**
     * Resolves a pending approval strictly on explicit human action (never auto-approving,
     * zero timers, fail-closed on un-enriched / truncated / multi-question rows).
     */
    suspend fun resolveApproval(
        itemId: String,
        allow: Boolean,
        explicitUserAction: Boolean,
        profile: ServerProfile?,
    ): AttentionApprovalActionOutcome {
        if (!explicitUserAction) return AttentionApprovalActionOutcome.RequiresExplicitUserAction
        val (item, startGen) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || !AppLockPolicy.allowsFastPathApprovalDecision(isLocked = cur.isLocked)) {
                return AttentionApprovalActionOutcome.DeniedWhileLocked
            }
            if (profile == null) {
                return AttentionApprovalActionOutcome.Failed("No active server configured.")
            }
            val found = cur.pendingApprovals.firstOrNull { it.id == itemId }
                ?: return AttentionApprovalActionOutcome.NotPending
            if (allow) {
                if (!found.allowsInlineApproval) {
                    return AttentionApprovalActionOutcome.RequiresInApp(found.route)
                }
            } else {
                if (!found.canDecideDirectly) {
                    return AttentionApprovalActionOutcome.RequiresInApp(found.route)
                }
            }
            if (itemId in cur.inFlightActionIds) {
                return AttentionApprovalActionOutcome.Failed("Approval decision already in progress.")
            }
            _state.value = cur.copy(inFlightActionIds = cur.inFlightActionIds + itemId)
            found to stateGeneration
        }

        val outcome = try {
            service.resolvePendingApproval(profile = profile!!, item = item, allow = allow)
        } catch (ce: CancellationException) {
            endInFlight(itemId, startGen)
            throw ce
        }

        var notifyUnauthorized = false
        val finalOutcome = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || stateGeneration != startGen) {
                return@synchronized AttentionApprovalActionOutcome.StaleGeneration
            }
            when (outcome) {
                is AttentionApprovalActionOutcome.Resolved,
                is AttentionApprovalActionOutcome.AlreadyResolved,
                -> {
                    mutationVersion += 1
                    _state.value = cur.copy(
                        pendingApprovals = cur.pendingApprovals.filterNot { it.id == itemId },
                        inFlightActionIds = cur.inFlightActionIds - itemId,
                    )
                }

                AttentionApprovalActionOutcome.NeedsReauth -> {
                    stateGeneration += 1
                    activeRefreshToken += 1
                    mutationVersion += 1
                    _state.value = NativeHomeUiState(
                        isLocked = cur.isLocked,
                        requiresWebLogin = true,
                    )
                    notifyUnauthorized = true
                }

                else -> {
                    _state.value = cur.copy(inFlightActionIds = cur.inFlightActionIds - itemId)
                }
            }
            outcome
        }
        if (notifyUnauthorized) {
            onUnauthorized?.invoke()
        }
        return finalOutcome
    }

    private fun beginInFlight(actionId: String, profile: ServerProfile?): Long? = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked ||
            !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
            profile == null ||
            actionId in cur.inFlightActionIds
        ) {
            return@synchronized null
        }
        _state.value = cur.copy(inFlightActionIds = cur.inFlightActionIds + actionId)
        stateGeneration
    }

    private fun endInFlight(actionId: String, expectedGen: Long) = synchronized(lock) {
        val cur = _state.value
        if (stateGeneration == expectedGen) {
            _state.value = cur.copy(inFlightActionIds = cur.inFlightActionIds - actionId)
        }
    }

    private fun handleMutationError(actionId: String, expectedGen: Long, err: NativeFleetError) {
        val notifyUnauthorized = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || stateGeneration != expectedGen) return
            if (err == NativeFleetError.Unauthorized) {
                stateGeneration += 1
                activeRefreshToken += 1
                mutationVersion += 1
                _state.value = NativeHomeUiState(
                    isLocked = cur.isLocked,
                    requiresWebLogin = true,
                )
                true
            } else {
                _state.value = cur.copy(
                    errorMessage = err.userMessage,
                    inFlightActionIds = cur.inFlightActionIds - actionId,
                )
                false
            }
        }
        if (notifyUnauthorized) {
            onUnauthorized?.invoke()
        }
    }

    private fun handleMutationException(actionId: String, expectedGen: Long, err: Exception) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || stateGeneration != expectedGen) return@synchronized
        _state.value = cur.copy(
            errorMessage = err.message ?: "Action failed.",
            inFlightActionIds = cur.inFlightActionIds - actionId,
        )
    }

    private class InFlightRefresh(
        val generation: Long,
        val token: Long,
        val profileId: String,
        val hostId: String?,
        val silent: Boolean,
        val completion: CompletableDeferred<Unit> = CompletableDeferred(),
        @Volatile var fetchJob: Job? = null,
    )

    private data class RefreshTicket(
        val generation: Long,
        val token: Long,
        val mutationVersion: Long,
        val hostId: String?,
    )
}
