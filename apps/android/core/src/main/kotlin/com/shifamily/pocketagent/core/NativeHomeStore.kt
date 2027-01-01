package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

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
 * Strictly memory-only observable store driving `NativeHomeScreen` (`PA-387`).
 *
 * Security & privacy invariants:
 * - **Memory-only**: never writes hosts, sessions, Pocket Agent chats, projects,
 *   approvals, or search queries to disk, SharedPreferences, AppSearch, or logs.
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
) {
    private val lock = Any()
    private val _state = MutableStateFlow(NativeHomeUiState(isLocked = initialLocked))

    val state: StateFlow<NativeHomeUiState> = _state.asStateFlow()
    val currentState: NativeHomeUiState get() = _state.value

    @Volatile
    var onUnauthorized: (() -> Unit)? = null

    private var stateGeneration: Long = 0L
    private var activeRefreshToken: Long = 0L
    private var mutationVersion: Long = 0L

    fun updateSearchQuery(query: String) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        _state.value = cur.copy(searchQuery = query)
    }

    fun clearAll() = synchronized(lock) {
        stateGeneration += 1
        activeRefreshToken += 1
        mutationVersion += 1
        _state.value = NativeHomeUiState(isLocked = _state.value.isLocked)
    }

    fun setLocked(locked: Boolean) = synchronized(lock) {
        if (locked) {
            stateGeneration += 1
            activeRefreshToken += 1
            mutationVersion += 1
            _state.value = NativeHomeUiState(isLocked = true)
        } else {
            _state.value = _state.value.copy(isLocked = false)
        }
    }

    fun setAuthenticated(authenticated: Boolean) = synchronized(lock) {
        if (!authenticated) {
            stateGeneration += 1
            activeRefreshToken += 1
            mutationVersion += 1
            _state.value = NativeHomeUiState(
                isLocked = _state.value.isLocked,
                requiresWebLogin = true,
            )
        } else {
            _state.value = _state.value.copy(requiresWebLogin = false)
        }
    }

    fun handleServerSwitched() = clearAll()

    fun handleServerDeleted() = clearAll()

    suspend fun refresh(
        profile: ServerProfile?,
        hostIdOverride: String? = null,
    ) {
        val resolvedProfile = profile ?: run {
            synchronized(lock) {
                val cur = _state.value
                stateGeneration += 1
                activeRefreshToken += 1
                mutationVersion += 1
                _state.value = NativeHomeUiState(isLocked = cur.isLocked)
            }
            return
        }
        val (startGen, myToken, startMut, targetHost) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
                !AppLockPolicy.allowsFastPathPresentation(isLocked = cur.isLocked)
            ) {
                stateGeneration += 1
                activeRefreshToken += 1
                mutationVersion += 1
                _state.value = NativeHomeUiState(isLocked = cur.isLocked)
                return
            }
            val resolvedHost = hostIdOverride ?: cur.selectedHostId
            activeRefreshToken += 1
            val token = activeRefreshToken
            _state.value = cur.copy(
                isLoading = true,
                errorMessage = null,
                requiresWebLogin = false,
            )
            RefreshTicket(stateGeneration, token, mutationVersion, resolvedHost)
        }

        try {
            val snapshot = service.fetchHomeSnapshot(
                profile = resolvedProfile,
                selectedHostId = if (resolvedProfile.kind != ServerKind.STANDALONE) targetHost else null,
            )
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen) return
                if (activeRefreshToken == myToken) {
                    if (mutationVersion != startMut) {
                        _state.value = cur.copy(isLoading = false)
                        return
                    }
                    _state.value = cur.copy(
                        hosts = snapshot.hosts,
                        selectedHostId = snapshot.selectedHostId,
                        pendingApprovals = snapshot.pendingApprovals,
                        sessions = snapshot.sessions,
                        shells = snapshot.shells,
                        plannerChats = snapshot.plannerChats,
                        projects = snapshot.projects,
                        vaults = snapshot.vaults,
                        browsers = snapshot.browsers,
                        partialWarnings = snapshot.partialWarnings,
                        isLoading = false,
                        hasLoadedOnce = true,
                        errorMessage = null,
                        requiresWebLogin = false,
                        lastRefreshedAtMs = clockMs(),
                    )
                }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeFleetError) {
            val notifyUnauthorized = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen || activeRefreshToken != myToken) {
                    return
                }
                if (err == NativeFleetError.Unauthorized) {
                    stateGeneration += 1
                    activeRefreshToken += 1
                    mutationVersion += 1
                    _state.value = NativeHomeUiState(
                        isLocked = cur.isLocked,
                        requiresWebLogin = true,
                        errorMessage = err.userMessage,
                    )
                    true
                } else {
                    _state.value = cur.copy(
                        isLoading = false,
                        errorMessage = err.userMessage,
                    )
                    false
                }
            }
            if (notifyUnauthorized) {
                onUnauthorized?.invoke()
            }
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen || activeRefreshToken != myToken) return
                _state.value = cur.copy(
                    isLoading = false,
                    errorMessage = err.message ?: "Failed to refresh fleet.",
                )
            }
        }
    }

    suspend fun selectHost(hostId: String, profile: ServerProfile?) {
        val allowed = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || !AppLockPolicy.allowsFastPathPresentation(isLocked = cur.isLocked)) {
                false
            } else {
                _state.value = cur.copy(selectedHostId = hostId)
                true
            }
        }
        if (allowed) {
            refresh(profile = profile, hostIdOverride = hostId)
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

    private data class RefreshTicket(
        val generation: Long,
        val token: Long,
        val mutationVersion: Long,
        val hostId: String?,
    )
}
