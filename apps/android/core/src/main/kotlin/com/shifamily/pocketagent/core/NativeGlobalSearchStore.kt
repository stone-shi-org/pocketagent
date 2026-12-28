package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

// ---- Strictly Memory-Only Unified Global Search Store (PA-411, mirrors iOS PA-399) ----

/** Immutable, strictly memory-only snapshot published by [NativeGlobalSearchStore]. */
data class NativeGlobalSearchUiState(
    // Query & structured filter chips
    val query: String = "",
    val scope: NativeGlobalSearchScope = NativeGlobalSearchScope.ALL,
    val selectedHostId: String? = null,
    val agentFilter: NativeGlobalSearchAgentFilter = NativeGlobalSearchAgentFilter.ALL,
    val vaultFilter: String? = null,
    val dateWindow: NativeGlobalSearchDateWindow = NativeGlobalSearchDateWindow.ANY,
    val sort: NativeGlobalSearchSort = NativeGlobalSearchSort.RELEVANCE,

    // Results & index health
    val transcriptHits: List<NativeGlobalSearchTranscriptHit> = emptyList(),
    val noteHits: List<NativeGlobalSearchNoteHit> = emptyList(),
    val transcriptStatus: NativeTranscriptSearchStatus? = null,
    val transcriptMode: NativeTranscriptSearchExecutionMode? = null,
    val transcriptDegradedReason: String? = null,
    val notesDegradedReason: String? = null,
    val hostIssues: List<NativeGlobalSearchHostIssue> = emptyList(),
    val sourceWarnings: List<String> = emptyList(),
    val discoveredVaultNames: List<String> = emptyList(),

    // Request lifecycle
    val isSearching: Boolean = false,
    val hasExecutedSearch: Boolean = false,
    val errorMessage: String? = null,
    val requiresWebLogin: Boolean = false,
    val isLocked: Boolean = false,
) {
    val currentOptions: NativeGlobalSearchQueryOptions
        get() = NativeGlobalSearchQueryOptions(
            scope = scope,
            hostId = selectedHostId,
            agentFilter = agentFilter,
            vaultFilter = vaultFilter,
            dateWindow = dateWindow,
            sort = sort,
        )

    val trimmedQuery: String
        get() = query.trim()

    val totalHitCount: Int
        get() = transcriptHits.size + noteHits.size

    val hasAnyResults: Boolean
        get() = transcriptHits.isNotEmpty() || noteHits.isNotEmpty()

    /** Deduplicated, sorted list of offline/error host notices (never hides healthy hits). */
    val hostErrorIssues: List<NativeGlobalSearchHostIssue>
        get() = hostIssues.filter { it.kind == NativeGlobalSearchHostIssue.Kind.ERROR }

    /** Deduplicated, sorted list of older unsupported host notices. */
    val hostUnsupportedIssues: List<NativeGlobalSearchHostIssue>
        get() = hostIssues.filter { it.kind == NativeGlobalSearchHostIssue.Kind.UNSUPPORTED }
}

/**
 * Thread-safe, strictly memory-only `StateFlow` store powering `NativeGlobalSearchScreen` (`PA-411`).
 *
 * Privacy & resilience invariants:
 * - **Strictly memory-only**: NEVER persists queries, filters, or result snippets to
 *   SharedPreferences, disk, AppSearch, or logs.
 * - **Immediate wipe**: [clearAll] runs on dismiss, App Lock (`setLocked(true)`), logout
 *   (`setAuthenticated(false)`), server switch, and server delete, bumping monotonic
 *   `stateGeneration` and cancelling all in-flight search & status jobs.
 * - **200 ms debounce + cancellation**: typing cancels any pending/in-flight search and
 *   dispatches Transcripts and Notes searches in parallel after [debounceMs].
 * - **Partial-host & partial-source resilience**: an offline/error/unsupported host in Hub
 *   mode or a single failing search domain never discards healthy results.
 */
class NativeGlobalSearchStore(
    private val service: NativeGlobalSearchService,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
    private val debounceMs: Long = DEFAULT_DEBOUNCE_MS,
    initialLocked: Boolean = false,
) {
    private val lock = Any()
    private val _state = MutableStateFlow(NativeGlobalSearchUiState(isLocked = initialLocked))
    val state: StateFlow<NativeGlobalSearchUiState> = _state.asStateFlow()
    val currentState: NativeGlobalSearchUiState get() = _state.value

    @Volatile
    var onUnauthorized: (() -> Unit)? = null

    private var stateGeneration: Long = 0L
    private var searchGeneration: Long = 0L
    private var searchJob: Job? = null
    private var statusJob: Job? = null

    // ---- Query & Filter Mutations ----

    /** Updates the in-memory query text without scheduling a network search (used for initial prefill). */
    fun setQuery(query: String) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || !AppLockPolicy.allowsGlobalSearchPresentation(isLocked = cur.isLocked)) {
            clearAllLocked(locked = cur.isLocked)
            return@synchronized
        }
        _state.value = cur.copy(query = query)
    }

    /** Updates the query and schedules a debounced search (cancelling any prior search). */
    fun updateQuery(query: String, profile: ServerProfile?) {
        val shouldSchedule = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || !AppLockPolicy.allowsGlobalSearchPresentation(isLocked = cur.isLocked)) {
                clearAllLocked(locked = cur.isLocked)
                false
            } else {
                _state.value = cur.copy(query = query)
                true
            }
        }
        if (shouldSchedule) {
            scheduleSearch(profile)
        }
    }

    fun setScope(newScope: NativeGlobalSearchScope, profile: ServerProfile? = null) {
        updateFilterAndRefresh(profile) { it.copy(scope = newScope) }
    }

    fun setSelectedHostId(hostId: String?, profile: ServerProfile? = null) {
        updateFilterAndRefresh(profile) { it.copy(selectedHostId = hostId?.trim()?.ifEmpty { null }) }
    }

    fun setAgentFilter(agentFilter: NativeGlobalSearchAgentFilter, profile: ServerProfile? = null) {
        updateFilterAndRefresh(profile) { it.copy(agentFilter = agentFilter) }
    }

    fun setVaultFilter(vaultFilter: String?, profile: ServerProfile? = null) {
        updateFilterAndRefresh(profile) { it.copy(vaultFilter = vaultFilter?.trim()?.ifEmpty { null }) }
    }

    fun setDateWindow(dateWindow: NativeGlobalSearchDateWindow, profile: ServerProfile? = null) {
        updateFilterAndRefresh(profile) { it.copy(dateWindow = dateWindow) }
    }

    fun setSort(sort: NativeGlobalSearchSort, profile: ServerProfile? = null) {
        updateFilterAndRefresh(profile) { it.copy(sort = sort) }
    }

    fun resetFilters(profile: ServerProfile? = null) {
        updateFilterAndRefresh(profile) {
            it.copy(
                scope = NativeGlobalSearchScope.ALL,
                selectedHostId = null,
                agentFilter = NativeGlobalSearchAgentFilter.ALL,
                vaultFilter = null,
                dateWindow = NativeGlobalSearchDateWindow.ANY,
                sort = NativeGlobalSearchSort.RELEVANCE,
            )
        }
    }

    /**
     * Seeds known vault labels strictly in memory (e.g. from `NativeHomeStore.state.vaults`)
     * so the Vault filter chip row is populated before the first search completes.
     */
    fun seedKnownVaultNames(names: List<String>) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || names.isEmpty()) return@synchronized
        val merged = mergeVaultNames(cur.discoveredVaultNames, names)
        if (merged != cur.discoveredVaultNames) {
            _state.value = cur.copy(discoveredVaultNames = merged)
        }
    }

    private fun updateFilterAndRefresh(
        profile: ServerProfile?,
        transform: (NativeGlobalSearchUiState) -> NativeGlobalSearchUiState,
    ) {
        val shouldRun = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked) return@synchronized false
            val next = transform(cur)
            if (next == cur) return@synchronized false
            _state.value = next
            next.trimmedQuery.isNotEmpty() && profile != null
        }
        if (shouldRun && profile != null) {
            scope.launch { searchImmediately(profile) }
        }
    }

    // ---- Lifecycle & Strictly Memory-Only Wipes ----

    fun clearAll() = synchronized(lock) {
        clearAllLocked(locked = _state.value.isLocked)
    }

    fun setLocked(locked: Boolean) = synchronized(lock) {
        if (locked) {
            clearAllLocked(locked = true)
        } else {
            _state.value = _state.value.copy(isLocked = false)
        }
    }

    fun setAuthenticated(authenticated: Boolean) = synchronized(lock) {
        if (!authenticated) {
            clearAllLocked(locked = _state.value.isLocked, requiresWebLogin = true)
        } else {
            _state.value = _state.value.copy(requiresWebLogin = false)
        }
    }

    fun handleServerSwitched() = clearAll()

    fun handleServerDeleted() = clearAll()

    private fun clearAllLocked(
        locked: Boolean,
        requiresWebLogin: Boolean = false,
        errorMessage: String? = null,
    ) {
        stateGeneration += 1L
        searchGeneration += 1L
        searchJob?.cancel()
        searchJob = null
        statusJob?.cancel()
        statusJob = null
        _state.value = NativeGlobalSearchUiState(
            isLocked = locked,
            requiresWebLogin = requiresWebLogin,
            errorMessage = errorMessage,
        )
    }

    private fun clearResultsOnlyLocked() {
        val cur = _state.value
        _state.value = cur.copy(
            transcriptHits = emptyList(),
            noteHits = emptyList(),
            transcriptMode = null,
            transcriptDegradedReason = null,
            notesDegradedReason = null,
            hostIssues = emptyList(),
            sourceWarnings = emptyList(),
            isSearching = false,
            hasExecutedSearch = false,
            errorMessage = null,
        )
    }

    // ---- Transcript Index Status ----

    suspend fun refreshTranscriptStatus(
        profile: ServerProfile?,
        hostId: String? = null,
    ) {
        val dispatch = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsGlobalSearchPresentation(isLocked = cur.isLocked) ||
                !AppLockPolicy.allowsGlobalSearchNetworkActivity(isLocked = cur.isLocked)
            ) {
                clearAllLocked(locked = cur.isLocked)
                return
            }
            if (profile == null) return

            // In Hub mode, status is per-host via `/h/<hostId>/api/transcripts/search/status`.
            val effectiveHostId: String? = if (profile.kind == ServerKind.HUB) {
                val chosen = (hostId ?: cur.selectedHostId)?.trim()?.ifEmpty { null }
                if (chosen == null) {
                    statusJob?.cancel()
                    statusJob = null
                    _state.value = cur.copy(transcriptStatus = null)
                    return
                }
                chosen
            } else {
                null
            }

            statusJob?.cancel()
            val capturedStateGen = stateGeneration
            val job = scope.launch {
                try {
                    val status = service.fetchTranscriptStatus(profile = profile, hostId = effectiveHostId)
                    if (!isActive) return@launch
                    synchronized(lock) {
                        val latest = _state.value
                        if (latest.isLocked || stateGeneration != capturedStateGen) return@synchronized
                        _state.value = latest.copy(transcriptStatus = status)
                    }
                } catch (ce: CancellationException) {
                    throw ce
                } catch (_: NativeGlobalSearchError.Unauthorized) {
                    val notify = synchronized(lock) {
                        val latest = _state.value
                        if (latest.isLocked || stateGeneration != capturedStateGen) return@synchronized false
                        clearAllLocked(locked = false, requiresWebLogin = true)
                        true
                    }
                    if (notify) onUnauthorized?.invoke()
                } catch (_: Exception) {
                    // Status probe is purely informational; ignore 404 / transient errors cleanly.
                }
            }
            statusJob = job
            job
        }
        dispatch.join()
    }

    // ---- Debounced & Immediate Parallel Search ----

    /**
     * Schedules a [debounceMs] (default 200 ms) debounced unified search, cancelling any
     * previous pending or in-flight search immediately.
     */
    fun scheduleSearch(profile: ServerProfile?): Job? {
        return synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsGlobalSearchPresentation(isLocked = cur.isLocked) ||
                !AppLockPolicy.allowsGlobalSearchNetworkActivity(isLocked = cur.isLocked)
            ) {
                clearAllLocked(locked = cur.isLocked)
                return@synchronized null
            }

            searchJob?.cancel()
            searchJob = null
            searchGeneration += 1L
            val capturedSearchGen = searchGeneration
            val capturedStateGen = stateGeneration

            val q = cur.trimmedQuery
            if (q.isEmpty() || profile == null) {
                clearResultsOnlyLocked()
                return@synchronized null
            }

            val options = cur.currentOptions
            val delayDuration = debounceMs
            _state.value = cur.copy(isSearching = true, errorMessage = null)

            val job = scope.launch {
                if (delayDuration > 0L) {
                    delay(delayDuration)
                }
                if (!isActive || !isStillCurrent(capturedStateGen, capturedSearchGen)) return@launch
                performParallelSearch(
                    profile = profile,
                    query = q,
                    options = options,
                    stateGen = capturedStateGen,
                    searchGen = capturedSearchGen,
                )
            }
            searchJob = job
            job
        }
    }

    /** Cancels any pending debounce timer and executes the unified search immediately. */
    suspend fun searchImmediately(profile: ServerProfile?) {
        val job = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsGlobalSearchPresentation(isLocked = cur.isLocked) ||
                !AppLockPolicy.allowsGlobalSearchNetworkActivity(isLocked = cur.isLocked)
            ) {
                clearAllLocked(locked = cur.isLocked)
                return
            }

            searchJob?.cancel()
            searchJob = null
            searchGeneration += 1L
            val capturedSearchGen = searchGeneration
            val capturedStateGen = stateGeneration

            val q = cur.trimmedQuery
            if (q.isEmpty() || profile == null) {
                clearResultsOnlyLocked()
                return
            }

            val options = cur.currentOptions
            _state.value = cur.copy(isSearching = true, errorMessage = null)

            val created = scope.launch {
                performParallelSearch(
                    profile = profile,
                    query = q,
                    options = options,
                    stateGen = capturedStateGen,
                    searchGen = capturedSearchGen,
                )
            }
            searchJob = created
            created
        }
        job.join()
    }

    private fun isStillCurrent(stateGen: Long, searchGen: Long): Boolean = synchronized(lock) {
        val cur = _state.value
        !cur.isLocked &&
            AppLockPolicy.allowsGlobalSearchPresentation(isLocked = cur.isLocked) &&
            stateGeneration == stateGen &&
            searchGeneration == searchGen
    }

    private suspend fun performParallelSearch(
        profile: ServerProfile,
        query: String,
        options: NativeGlobalSearchQueryOptions,
        stateGen: Long,
        searchGen: Long,
    ) {
        val runTranscripts = options.scope.includesTranscripts
        val runNotes = options.scope.includesNotes

        val (txResult, notesResult) = coroutineScope {
            val txDeferred = if (runTranscripts) {
                async { runBranch { service.searchTranscripts(profile, query, options) } }
            } else {
                null
            }
            val notesDeferred = if (runNotes) {
                async { runBranch { service.searchNotes(profile, query, options) } }
            } else {
                null
            }
            txDeferred?.await() to notesDeferred?.await()
        }

        val notifyUnauthorized = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked ||
                !AppLockPolicy.allowsGlobalSearchPresentation(isLocked = cur.isLocked) ||
                stateGeneration != stateGen ||
                searchGeneration != searchGen
            ) {
                return@synchronized false
            }

            if (isUnauthorized(txResult) || isUnauthorized(notesResult)) {
                clearAllLocked(
                    locked = false,
                    requiresWebLogin = true,
                    errorMessage = NativeGlobalSearchError.Unauthorized.userMessage,
                )
                return@synchronized true
            }

            var nextTranscriptHits: List<NativeGlobalSearchTranscriptHit> = emptyList()
            var nextNoteHits: List<NativeGlobalSearchNoteHit> = emptyList()
            val nextHostIssues = ArrayList<NativeGlobalSearchHostIssue>()
            val nextWarnings = ArrayList<String>()
            var nextTxMode: NativeTranscriptSearchExecutionMode? = null
            var nextTxDegraded: String? = null
            var nextTxStatus: NativeTranscriptSearchStatus? = cur.transcriptStatus
            var nextNotesDegraded: String? = null
            var nextVaultNames = cur.discoveredVaultNames
            var succeededBranches = 0
            val failedMessages = ArrayList<String>()

            if (txResult != null) {
                txResult.fold(
                    onSuccess = { response ->
                        succeededBranches += 1
                        nextTranscriptHits = response.hits
                        nextTxMode = response.mode
                        nextTxDegraded = response.degradedReason
                        if (response.status != null) {
                            nextTxStatus = response.status
                        }
                        nextHostIssues.addAll(response.hostIssues)
                    },
                    onFailure = { error ->
                        val msg = userErrorMessage(error)
                        failedMessages.add(msg)
                        nextWarnings.add("Chat search unavailable: $msg")
                    },
                )
            }

            if (notesResult != null) {
                notesResult.fold(
                    onSuccess = { response ->
                        succeededBranches += 1
                        nextNoteHits = response.hits
                        nextNotesDegraded = response.degradedReason
                        nextHostIssues.addAll(response.hostIssues)
                        nextVaultNames = mergeVaultNames(
                            existing = nextVaultNames,
                            incoming = response.vaultNamesSearched + response.hits.map { it.vaultName },
                        )
                    },
                    onFailure = { error ->
                        val msg = userErrorMessage(error)
                        failedMessages.add(msg)
                        nextWarnings.add("Notes search unavailable: $msg")
                    },
                )
            }

            val finalError = if (succeededBranches == 0 && failedMessages.isNotEmpty()) {
                failedMessages.first()
            } else {
                null
            }
            val finalWarnings = if (finalError != null) emptyList() else nextWarnings

            _state.value = cur.copy(
                transcriptHits = nextTranscriptHits,
                noteHits = nextNoteHits,
                transcriptStatus = nextTxStatus,
                transcriptMode = nextTxMode,
                transcriptDegradedReason = nextTxDegraded,
                notesDegradedReason = nextNotesDegraded,
                hostIssues = deduplicateHostIssues(nextHostIssues),
                sourceWarnings = finalWarnings,
                discoveredVaultNames = nextVaultNames,
                isSearching = false,
                hasExecutedSearch = true,
                errorMessage = finalError,
            )
            false
        }

        if (notifyUnauthorized) {
            onUnauthorized?.invoke()
        }
    }

    private suspend inline fun <T> runBranch(crossinline block: suspend () -> T): Result<T> =
        try {
            Result.success(block())
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            Result.failure(err)
        }

    private fun isUnauthorized(result: Result<*>?): Boolean =
        result?.exceptionOrNull() is NativeGlobalSearchError.Unauthorized

    private fun userErrorMessage(error: Throwable): String = when (error) {
        is NativeGlobalSearchError -> error.userMessage
        else -> error.message?.takeIf { it.isNotBlank() } ?: "Search request failed."
    }

    companion object {
        const val DEFAULT_DEBOUNCE_MS: Long = 200L

        internal fun mergeVaultNames(existing: List<String>, incoming: List<String>): List<String> {
            val seenLower = HashSet<String>(existing.size + incoming.size)
            val updated = ArrayList<String>(existing.size + incoming.size)
            for (name in existing) {
                if (seenLower.add(name.lowercase())) {
                    updated.add(name)
                }
            }
            for (raw in incoming) {
                val trimmed = raw.trim()
                if (trimmed.isNotEmpty() && seenLower.add(trimmed.lowercase())) {
                    updated.add(trimmed)
                }
            }
            updated.sortWith(String.CASE_INSENSITIVE_ORDER)
            return updated
        }

        internal fun deduplicateHostIssues(
            issues: List<NativeGlobalSearchHostIssue>,
        ): List<NativeGlobalSearchHostIssue> {
            val seen = HashSet<String>(issues.size)
            val out = ArrayList<NativeGlobalSearchHostIssue>(issues.size)
            for (issue in issues) {
                if (seen.add(issue.id)) {
                    out.add(issue)
                }
            }
            out.sortWith(
                compareBy<NativeGlobalSearchHostIssue> {
                    if (it.kind == NativeGlobalSearchHostIssue.Kind.ERROR) 0 else 1
                }
                    .thenBy(String.CASE_INSENSITIVE_ORDER) { it.effectiveHostLabel }
                    .thenBy { it.source.wireValue },
            )
            return out
        }
    }
}
