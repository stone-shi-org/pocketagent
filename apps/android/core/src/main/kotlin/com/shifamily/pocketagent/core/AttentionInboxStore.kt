package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/** Strictly memory-only immutable UI snapshot emitted by [AttentionInboxStore]. */
data class AttentionInboxUiState(
    val approvals: List<AttentionApprovalItem> = emptyList(),
    val browserHelps: List<AttentionBrowserHelpItem> = emptyList(),
    val ciFailures: List<AttentionCIFailureItem> = emptyList(),
    val dueReviews: List<AttentionDueReviewItem> = emptyList(),
    val digest: AttentionDigestDocument? = null,
    val isLoading: Boolean = false,
    val errorMessage: String? = null,
    val partialWarnings: List<String> = emptyList(),
    val lastRefreshedAtEpochMs: Long? = null,
    val isLocked: Boolean = false,
    val isAuthenticated: Boolean = true,
    val inFlightApprovalIds: Set<String> = emptySet(),
    val inFlightDigestLines: Set<Int> = emptySet(),
    val inFlightDismissCIIds: Set<String> = emptySet(),
    val isClearingAllCIFailures: Boolean = false,
) {
    val totalBadgeCount: Int
        get() = if (isLocked) {
            0
        } else {
            approvals.size + browserHelps.size + ciFailures.size + dueReviews.size + (digest?.uncheckedCount ?: 0)
        }

    val isEmpty: Boolean
        get() = approvals.isEmpty() &&
            browserHelps.isEmpty() &&
            ciFailures.isEmpty() &&
            dueReviews.isEmpty() &&
            (digest?.items?.isEmpty() != false)
}

/**
 * Strictly memory-only observable store driving PA-384's 120 Hz native Compose
 * Attention & Triage Inbox (`AttentionInboxScreen`).
 *
 * Security & privacy invariants:
 * - **Memory-only**: never persists approvals, CI failures, due reviews, or
 *   digest items to disk, SharedPreferences, Room, DataStore, or backups.
 * - **Immediate wipe**: cleared on App Lock, logout (`setAuthenticated(false)`),
 *   server switch, and server delete, with a monotonic `stateGeneration` counter
 *   discarding any stale in-flight async responses.
 * - **Never auto-approve**: [resolveApproval] requires `explicitUserAction == true`,
 *   never schedules any timer or timeout decay into Allow, and is strictly denied
 *   whenever App Lock is active.
 */
class AttentionInboxStore(
    private val service: AttentionInboxService,
    initialLocked: Boolean = false,
) {
    private val lock = Any()
    private val _state = MutableStateFlow(AttentionInboxUiState(isLocked = initialLocked))
    val state: StateFlow<AttentionInboxUiState> = _state.asStateFlow()

    var stateGeneration: Long = 0L
        private set
    private var activeRefreshToken: Long = 0L
    private var mutationVersion: Long = 0L

    val current: AttentionInboxUiState
        get() = _state.value

    // ---- Lifecycle & Privacy Wipes ----

    fun clearAll() {
        synchronized(lock) {
            stateGeneration += 1L
            activeRefreshToken += 1L
            mutationVersion += 1L
            val cur = _state.value
            _state.value = AttentionInboxUiState(
                isLocked = cur.isLocked,
                isAuthenticated = cur.isAuthenticated,
            )
        }
    }

    fun setLocked(locked: Boolean) {
        synchronized(lock) {
            if (locked) {
                stateGeneration += 1L
                activeRefreshToken += 1L
                mutationVersion += 1L
                _state.value = AttentionInboxUiState(
                    isLocked = true,
                    isAuthenticated = _state.value.isAuthenticated,
                )
            } else if (_state.value.isLocked) {
                _state.value = _state.value.copy(isLocked = false)
            }
        }
    }

    fun setAuthenticated(authenticated: Boolean) {
        synchronized(lock) {
            if (!authenticated) {
                stateGeneration += 1L
                activeRefreshToken += 1L
                mutationVersion += 1L
                _state.value = AttentionInboxUiState(
                    isLocked = _state.value.isLocked,
                    isAuthenticated = false,
                )
            } else {
                _state.value = _state.value.copy(isAuthenticated = true)
            }
        }
    }

    fun handleServerSwitched() {
        clearAll()
    }

    fun handleServerDeleted() {
        clearAll()
    }

    /** Optimistically removes a `browser_help_request` card after handoff completes in `NativeBrowserScreen`. */
    fun removeBrowserHelpLocally(helpId: String, browserId: String? = null) {
        synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked) return
            val filtered = cur.browserHelps.filterNot { item ->
                item.helpId == helpId || (item.helpId == null && browserId != null && item.browserId == browserId && item.safePendingCount <= 1)
            }
            if (filtered.size != cur.browserHelps.size) {
                mutationVersion += 1L
                _state.value = cur.copy(browserHelps = filtered)
            }
        }
    }

    // ---- Refresh (Pull-to-Refresh & Initial Open) ----

    suspend fun refresh(
        profile: ServerProfile?,
        activeHostId: String? = null,
        asOfDate: String? = null,
        nowEpochMs: Long = System.currentTimeMillis(),
    ) {
        val activeProfile: ServerProfile
        val startGeneration: Long
        val myRefreshToken: Long
        val startMutationVersion: Long

        synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || !AppLockPolicy.allowsAttentionInboxPresentation(isLocked = cur.isLocked)) {
                stateGeneration += 1L
                activeRefreshToken += 1L
                mutationVersion += 1L
                _state.value = AttentionInboxUiState(
                    isLocked = cur.isLocked,
                    isAuthenticated = cur.isAuthenticated,
                )
                return
            }
            if (profile == null) {
                stateGeneration += 1L
                activeRefreshToken += 1L
                mutationVersion += 1L
                _state.value = AttentionInboxUiState(
                    isLocked = cur.isLocked,
                    isAuthenticated = cur.isAuthenticated,
                )
                return
            }
            activeProfile = profile
            startGeneration = stateGeneration
            activeRefreshToken += 1L
            myRefreshToken = activeRefreshToken
            startMutationVersion = mutationVersion
            _state.value = cur.copy(isLoading = true, errorMessage = null)
        }

        val dateString = asOfDate ?: formatLocalISODate(nowEpochMs)
        try {
            val snapshot = service.fetchSnapshot(
                profile = activeProfile,
                activeHostId = activeHostId,
                asOfDate = dateString,
            )
            synchronized(lock) {
                val cur = _state.value
                // Post-await guard: never repopulate if locked, logged out, or switched mid-flight.
                if (cur.isLocked || stateGeneration != startGeneration) return
                if (activeRefreshToken == myRefreshToken) {
                    // Discard stale snapshots superseded by a newer refresh or local triage mutation
                    // so resolved approvals never briefly reappear.
                    if (mutationVersion != startMutationVersion) {
                        _state.value = cur.copy(isLoading = false)
                        return
                    }
                    _state.value = cur.copy(
                        approvals = snapshot.approvals,
                        browserHelps = snapshot.browserHelps,
                        ciFailures = snapshot.ciFailures,
                        dueReviews = snapshot.dueReviews,
                        digest = snapshot.digest,
                        isLoading = false,
                        errorMessage = null,
                        partialWarnings = snapshot.partialErrors,
                        lastRefreshedAtEpochMs = nowEpochMs,
                        isAuthenticated = true,
                    )
                }
            }
        } catch (ce: CancellationException) {
            synchronized(lock) {
                val cur = _state.value
                if (stateGeneration == startGeneration && activeRefreshToken == myRefreshToken) {
                    _state.value = cur.copy(isLoading = false)
                }
            }
            throw ce
        } catch (_: HeadlessClientError.SignedOut) {
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGeneration || activeRefreshToken != myRefreshToken) {
                    return
                }
                stateGeneration += 1L
                activeRefreshToken += 1L
                mutationVersion += 1L
                _state.value = AttentionInboxUiState(
                    isLocked = cur.isLocked,
                    isAuthenticated = false,
                    errorMessage = "Sign in to load your Attention Inbox.",
                )
            }
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGeneration || activeRefreshToken != myRefreshToken) {
                    return
                }
                _state.value = cur.copy(
                    isLoading = false,
                    errorMessage = err.message?.ifBlank { null } ?: "Could not refresh Attention Inbox.",
                )
            }
        }
    }

    // ---- Pending Tool Approval Triage (Never Auto-Approves) ----

    /**
     * Resolves a pending tool approval strictly in response to an explicit human
     * swipe or button tap (`explicitUserAction == true`). Refuses automatically
     * when locked, when `explicitUserAction` is false, or when the item is not
     * in the live pending list.
     */
    suspend fun resolveApproval(
        itemId: String,
        decision: AttentionApprovalDecision,
        explicitUserAction: Boolean,
        profile: ServerProfile?,
    ): AttentionApprovalActionOutcome {
        if (!explicitUserAction) {
            return AttentionApprovalActionOutcome.RequiresExplicitUserAction
        }
        val chromeAction = if (decision == AttentionApprovalDecision.ALLOW) {
            NativeChromeActionKind.APPROVAL_ALLOW
        } else {
            NativeChromeActionKind.APPROVAL_DENY
        }

        val activeProfile: ServerProfile
        val item: AttentionApprovalItem
        val startGeneration: Long

        synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || !AppLockPolicy.allows(chromeAction, isLocked = cur.isLocked)) {
                return AttentionApprovalActionOutcome.DeniedWhileLocked
            }
            if (profile == null) {
                return AttentionApprovalActionOutcome.Failed("No active server configured.")
            }
            val found = cur.approvals.firstOrNull { it.id == itemId }
                ?: return AttentionApprovalActionOutcome.NotPending
            if (!found.canSwipeDecide) {
                return AttentionApprovalActionOutcome.RequiresInApp(route = found.route)
            }
            if (itemId in cur.inFlightApprovalIds) {
                return AttentionApprovalActionOutcome.Failed("Approval decision already in progress.")
            }
            activeProfile = profile
            item = found
            startGeneration = stateGeneration
            _state.value = cur.copy(inFlightApprovalIds = cur.inFlightApprovalIds + itemId)
        }

        val outcome = try {
            service.submitApprovalDecision(
                profile = activeProfile,
                item = item,
                decision = decision,
            )
        } finally {
            synchronized(lock) {
                val cur = _state.value
                if (itemId in cur.inFlightApprovalIds) {
                    _state.value = cur.copy(inFlightApprovalIds = cur.inFlightApprovalIds - itemId)
                }
            }
        }

        synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || stateGeneration != startGeneration) {
                return AttentionApprovalActionOutcome.StaleGeneration
            }
            when (outcome) {
                is AttentionApprovalActionOutcome.Resolved,
                is AttentionApprovalActionOutcome.AlreadyResolved,
                -> {
                    mutationVersion += 1L
                    _state.value = cur.copy(
                        approvals = cur.approvals.filterNot { it.id == itemId },
                    )
                }

                AttentionApprovalActionOutcome.NeedsReauth -> {
                    _state.value = cur.copy(errorMessage = "Sign in required to respond to approvals.")
                }

                else -> Unit
            }
        }
        return outcome
    }

    // ---- Failed CI Build Actions ----

    suspend fun sendCIFailure(
        itemId: String,
        profile: ServerProfile?,
    ): AttentionCISendOutcome {
        val activeProfile: ServerProfile
        val item: AttentionCIFailureItem
        val startGeneration: Long

        synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || !AppLockPolicy.allowsAttentionInboxPresentation(isLocked = cur.isLocked)) {
                return AttentionCISendOutcome.DeniedWhileLocked
            }
            if (profile == null) {
                return AttentionCISendOutcome.Failed("No active server configured.")
            }
            val idx = cur.ciFailures.indexOfFirst { it.id == itemId }
            if (idx < 0) return AttentionCISendOutcome.NotFound
            if (cur.ciFailures[idx].sendState is AttentionCISendState.Sending) {
                return AttentionCISendOutcome.Failed("Already sending CI failure to agent.")
            }
            activeProfile = profile
            item = cur.ciFailures[idx]
            startGeneration = stateGeneration
            val updated = cur.ciFailures.toMutableList()
            updated[idx] = item.copy(sendState = AttentionCISendState.Sending)
            _state.value = cur.copy(ciFailures = updated)
        }

        val outcome = service.sendCIFailureToAgent(profile = activeProfile, item = item)

        synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || stateGeneration != startGeneration) {
                return AttentionCISendOutcome.StaleGeneration
            }
            val idx = cur.ciFailures.indexOfFirst { it.id == itemId }
            if (idx < 0) return outcome

            val updated = cur.ciFailures.toMutableList()
            when (outcome) {
                is AttentionCISendOutcome.Sent -> {
                    mutationVersion += 1L
                    updated[idx] = updated[idx].copy(
                        sendState = AttentionCISendState.Sent(
                            delivery = outcome.delivery,
                            targetRoute = outcome.targetRoute,
                        ),
                    )
                }

                AttentionCISendOutcome.NotFound -> {
                    mutationVersion += 1L
                    updated.removeAt(idx)
                }

                AttentionCISendOutcome.NeedsReauth -> {
                    updated[idx] = updated[idx].copy(
                        sendState = AttentionCISendState.Failed("Sign in required."),
                    )
                }

                is AttentionCISendOutcome.Failed -> {
                    updated[idx] = updated[idx].copy(
                        sendState = AttentionCISendState.Failed(outcome.message),
                    )
                }

                AttentionCISendOutcome.DeniedWhileLocked,
                AttentionCISendOutcome.StaleGeneration,
                -> {
                    updated[idx] = updated[idx].copy(sendState = AttentionCISendState.Idle)
                }
            }
            _state.value = cur.copy(ciFailures = updated)
        }
        return outcome
    }

    /**
     * Marks a single failed CI build as seen via `POST /api[/hub]/ci/agent-builds/seen`
     * and removes it from in-memory state once confirmed.
     */
    suspend fun dismissCIFailure(
        itemId: String,
        profile: ServerProfile?,
    ): AttentionCIMarkSeenOutcome {
        val activeProfile: ServerProfile
        val item: AttentionCIFailureItem
        val startGeneration: Long

        synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || !AppLockPolicy.allowsAttentionInboxPresentation(isLocked = cur.isLocked)) {
                return AttentionCIMarkSeenOutcome.DeniedWhileLocked
            }
            if (profile == null) {
                return AttentionCIMarkSeenOutcome.Failed("No active server configured.")
            }
            val found = cur.ciFailures.firstOrNull { it.id == itemId }
                ?: return AttentionCIMarkSeenOutcome.Marked(0)
            if (cur.isClearingAllCIFailures || itemId in cur.inFlightDismissCIIds) {
                return AttentionCIMarkSeenOutcome.Failed("CI dismiss already in progress.")
            }
            activeProfile = profile
            item = found
            startGeneration = stateGeneration
            _state.value = cur.copy(inFlightDismissCIIds = cur.inFlightDismissCIIds + itemId)
        }

        val outcome = try {
            service.markCIFailuresSeen(profile = activeProfile, items = listOf(item))
        } finally {
            synchronized(lock) {
                val cur = _state.value
                if (itemId in cur.inFlightDismissCIIds) {
                    _state.value = cur.copy(inFlightDismissCIIds = cur.inFlightDismissCIIds - itemId)
                }
            }
        }

        synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || stateGeneration != startGeneration) {
                return AttentionCIMarkSeenOutcome.StaleGeneration
            }
            when (outcome) {
                is AttentionCIMarkSeenOutcome.Marked -> {
                    mutationVersion += 1L
                    _state.value = cur.copy(
                        ciFailures = cur.ciFailures.filterNot { it.id == itemId },
                    )
                }

                AttentionCIMarkSeenOutcome.NeedsReauth -> {
                    stateGeneration += 1L
                    activeRefreshToken += 1L
                    mutationVersion += 1L
                    _state.value = AttentionInboxUiState(
                        isLocked = cur.isLocked,
                        isAuthenticated = false,
                        errorMessage = "Sign in required to dismiss CI builds.",
                    )
                }

                is AttentionCIMarkSeenOutcome.Failed -> {
                    _state.value = cur.copy(errorMessage = outcome.message)
                }

                AttentionCIMarkSeenOutcome.DeniedWhileLocked,
                AttentionCIMarkSeenOutcome.StaleGeneration,
                -> Unit
            }
        }
        return outcome
    }

    /**
     * Marks all failed CI builds as seen (`POST /api[/hub]/ci/agent-builds/seen` with `{}`)
     * and clears the in-memory failed CI list once confirmed.
     */
    suspend fun clearAllCIFailures(
        profile: ServerProfile?,
    ): AttentionCIMarkSeenOutcome {
        val activeProfile: ServerProfile
        val startGeneration: Long

        synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || !AppLockPolicy.allowsAttentionInboxPresentation(isLocked = cur.isLocked)) {
                return AttentionCIMarkSeenOutcome.DeniedWhileLocked
            }
            if (profile == null) {
                return AttentionCIMarkSeenOutcome.Failed("No active server configured.")
            }
            if (cur.ciFailures.isEmpty()) {
                return AttentionCIMarkSeenOutcome.Marked(0)
            }
            if (cur.isClearingAllCIFailures) {
                return AttentionCIMarkSeenOutcome.Failed("Clearing CI builds is already in progress.")
            }
            activeProfile = profile
            startGeneration = stateGeneration
            _state.value = cur.copy(isClearingAllCIFailures = true)
        }

        val outcome = try {
            service.markCIFailuresSeen(profile = activeProfile, items = null)
        } finally {
            synchronized(lock) {
                val cur = _state.value
                if (stateGeneration == startGeneration && cur.isClearingAllCIFailures) {
                    _state.value = cur.copy(isClearingAllCIFailures = false)
                }
            }
        }

        synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || stateGeneration != startGeneration) {
                return AttentionCIMarkSeenOutcome.StaleGeneration
            }
            when (outcome) {
                is AttentionCIMarkSeenOutcome.Marked -> {
                    mutationVersion += 1L
                    _state.value = cur.copy(
                        ciFailures = emptyList(),
                        isClearingAllCIFailures = false,
                    )
                }

                AttentionCIMarkSeenOutcome.NeedsReauth -> {
                    stateGeneration += 1L
                    activeRefreshToken += 1L
                    mutationVersion += 1L
                    _state.value = AttentionInboxUiState(
                        isLocked = cur.isLocked,
                        isAuthenticated = false,
                        errorMessage = "Sign in required to dismiss CI builds.",
                    )
                }

                is AttentionCIMarkSeenOutcome.Failed -> {
                    _state.value = cur.copy(
                        isClearingAllCIFailures = false,
                        errorMessage = outcome.message,
                    )
                }

                AttentionCIMarkSeenOutcome.DeniedWhileLocked,
                AttentionCIMarkSeenOutcome.StaleGeneration,
                -> Unit
            }
        }
        return outcome
    }

    // ---- Knowledge Studio Digest Checkbox Toggles ----

    suspend fun toggleDigestCheckbox(
        line: Int,
        profile: ServerProfile?,
        activeHostId: String? = null,
    ): AttentionDigestToggleOutcome {
        val activeProfile: ServerProfile
        val currentDigest: AttentionDigestDocument
        val startGeneration: Long

        synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || !AppLockPolicy.allowsAttentionInboxPresentation(isLocked = cur.isLocked)) {
                return AttentionDigestToggleOutcome.DeniedWhileLocked
            }
            if (profile == null) {
                return AttentionDigestToggleOutcome.Failed("No active server configured.")
            }
            val doc = cur.digest
            if (doc == null || doc.items.none { it.line == line }) {
                return AttentionDigestToggleOutcome.NoActiveDigest
            }
            if (cur.inFlightDigestLines.isNotEmpty()) {
                return AttentionDigestToggleOutcome.Failed("Another digest checkbox update is already in progress.")
            }
            activeProfile = profile
            currentDigest = doc
            startGeneration = stateGeneration
            _state.value = cur.copy(inFlightDigestLines = cur.inFlightDigestLines + line)
        }

        val outcome = try {
            service.toggleDigestCheckbox(
                profile = activeProfile,
                digest = currentDigest,
                line = line,
            )
        } finally {
            synchronized(lock) {
                val cur = _state.value
                if (line in cur.inFlightDigestLines) {
                    _state.value = cur.copy(inFlightDigestLines = cur.inFlightDigestLines - line)
                }
            }
        }

        var shouldReloadForConflict = false
        synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || stateGeneration != startGeneration) {
                return AttentionDigestToggleOutcome.StaleGeneration
            }
            when (outcome) {
                is AttentionDigestToggleOutcome.Toggled -> {
                    mutationVersion += 1L
                    val doc = cur.digest
                    if (doc != null) {
                        val updatedItems = doc.items.map { item ->
                            if (item.line == outcome.line || item.line == line) {
                                item.copy(checked = outcome.checked)
                            } else {
                                item
                            }
                        }
                        _state.value = cur.copy(
                            digest = doc.copy(version = outcome.newVersion, items = updatedItems),
                        )
                    }
                }

                AttentionDigestToggleOutcome.ConflictReloaded -> {
                    shouldReloadForConflict = true
                }

                AttentionDigestToggleOutcome.NeedsReauth -> {
                    _state.value = cur.copy(errorMessage = "Sign in required to update digest checkboxes.")
                }

                is AttentionDigestToggleOutcome.Failed -> {
                    _state.value = cur.copy(errorMessage = outcome.message)
                }

                AttentionDigestToggleOutcome.DeniedWhileLocked,
                AttentionDigestToggleOutcome.NoActiveDigest,
                AttentionDigestToggleOutcome.StaleGeneration,
                -> Unit
            }
        }

        if (shouldReloadForConflict) {
            refresh(
                profile = profile,
                activeHostId = activeHostId ?: currentDigest.hostId,
            )
        }
        return outcome
    }

    companion object {
        private val isoDateFormatter: DateTimeFormatter = DateTimeFormatter.ISO_LOCAL_DATE

        fun formatLocalISODate(
            epochMs: Long = System.currentTimeMillis(),
            zoneId: ZoneId = ZoneId.systemDefault(),
        ): String = Instant.ofEpochMilli(epochMs).atZone(zoneId).toLocalDate().format(isoDateFormatter)
    }
}
