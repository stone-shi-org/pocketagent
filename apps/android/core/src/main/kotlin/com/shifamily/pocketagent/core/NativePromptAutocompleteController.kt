package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

// ---- Shared RAM-Only Autocomplete Cache & Single-Flight Model Controller (PA-460) ----

class NativePromptAutocompleteSharedCache {
    private data class HostKey(val profileId: String, val hostId: String)
    private data class ScopeKey(val profileId: String, val hostId: String, val scopeCacheKey: String)

    private val lock = Any()
    private val historyByScope = HashMap<ScopeKey, List<NativePromptHistoryEntry>>()
    private val vocabularyByScope = HashMap<ScopeKey, NativePromptVocabularyResponse>()
    private val settingsByHost = HashMap<HostKey, NativePlannerAutocompleteSettings>()
    private val metricsCollectorsByHost = HashMap<HostKey, NativeAutocompleteMetricsCollector>()

    private fun normalizedHost(hostId: String?): String =
        hostId?.trim()?.takeIf { it.isNotEmpty() } ?: "local"

    fun history(profileId: String, hostId: String?, scopeCacheKey: String): List<NativePromptHistoryEntry>? =
        synchronized(lock) { historyByScope[ScopeKey(profileId, normalizedHost(hostId), scopeCacheKey)] }

    fun setHistory(
        entries: List<NativePromptHistoryEntry>,
        profileId: String,
        hostId: String?,
        scopeCacheKey: String,
    ) = synchronized(lock) {
        val bounded = if (entries.size > NativePromptHistoryScope.MAX_ENTRIES) {
            entries.take(NativePromptHistoryScope.MAX_ENTRIES)
        } else {
            entries
        }
        historyByScope[ScopeKey(profileId, normalizedHost(hostId), scopeCacheKey)] = bounded
    }

    fun optimisticRecord(
        text: String,
        profileId: String,
        hostId: String?,
        scopeCacheKey: String,
        nowMs: Long = System.currentTimeMillis(),
    ): List<NativePromptHistoryEntry> = synchronized(lock) {
        val trimmed = text.trim()
        val key = ScopeKey(profileId, normalizedHost(hostId), scopeCacheKey)
        val current = historyByScope[key].orEmpty()
        if (trimmed.isEmpty()) return@synchronized current
        val existing = current.firstOrNull { it.text == trimmed }
        val updatedEntry = if (existing != null) {
            existing.copy(lastUsedAtMs = nowMs, useCount = existing.useCount + 1)
        } else {
            NativePromptHistoryEntry(
                serverId = null,
                text = trimmed,
                createdAtMs = nowMs,
                lastUsedAtMs = nowMs,
                useCount = 1,
            )
        }
        val next = buildList {
            add(updatedEntry)
            for (item in current) {
                if (item.text != trimmed) add(item)
                if (size >= NativePromptHistoryScope.MAX_ENTRIES) break
            }
        }
        historyByScope[key] = next
        next
    }

    fun reconcileConfirmedEntry(
        confirmed: NativePromptHistoryEntry,
        profileId: String,
        hostId: String?,
        scopeCacheKey: String,
    ): List<NativePromptHistoryEntry> = synchronized(lock) {
        val key = ScopeKey(profileId, normalizedHost(hostId), scopeCacheKey)
        val current = historyByScope[key].orEmpty()
        val idx = current.indexOfFirst { it.text == confirmed.text }
        val next = if (idx >= 0) {
            current.toMutableList().apply { this[idx] = confirmed }
        } else {
            (listOf(confirmed) + current).take(NativePromptHistoryScope.MAX_ENTRIES)
        }
        historyByScope[key] = next
        next
    }

    fun removeEntry(
        target: NativePromptHistoryEntry,
        profileId: String,
        hostId: String?,
        scopeCacheKey: String,
    ): List<NativePromptHistoryEntry> = synchronized(lock) {
        val key = ScopeKey(profileId, normalizedHost(hostId), scopeCacheKey)
        val current = historyByScope[key].orEmpty()
        val next = current.filterNot { entry ->
            if (target.serverId != null && entry.serverId != null) {
                entry.serverId == target.serverId
            } else {
                entry.text == target.text
            }
        }
        historyByScope[key] = next
        next
    }

    fun vocabulary(profileId: String, hostId: String?, scopeCacheKey: String): NativePromptVocabularyResponse? =
        synchronized(lock) { vocabularyByScope[ScopeKey(profileId, normalizedHost(hostId), scopeCacheKey)] }

    fun setVocabulary(
        vocab: NativePromptVocabularyResponse,
        profileId: String,
        hostId: String?,
        scopeCacheKey: String,
    ) = synchronized(lock) {
        vocabularyByScope[ScopeKey(profileId, normalizedHost(hostId), scopeCacheKey)] = vocab
    }

    fun settings(profileId: String, hostId: String?): NativePlannerAutocompleteSettings? =
        synchronized(lock) { settingsByHost[HostKey(profileId, normalizedHost(hostId))] }

    fun setSettings(
        settings: NativePlannerAutocompleteSettings,
        profileId: String,
        hostId: String?,
    ) = synchronized(lock) {
        settingsByHost[HostKey(profileId, normalizedHost(hostId))] = settings
    }

    fun updateContextLevel(
        level: NativeAutocompleteContextLevel,
        profileId: String,
        hostId: String?,
    ) = synchronized(lock) {
        val key = HostKey(profileId, normalizedHost(hostId))
        val existing = settingsByHost[key] ?: NativePlannerAutocompleteSettings.DISABLED
        if (existing.autocompleteContextLevel != level) {
            settingsByHost[key] = existing.copy(autocompleteContextLevel = level)
        }
    }

    fun metricsCollector(
        profileId: String,
        hostId: String?,
        scope: CoroutineScope,
        isLockedProvider: () -> Boolean,
        sender: suspend (List<NativeAutocompleteMetricEventInput>) -> Unit,
    ): NativeAutocompleteMetricsCollector = synchronized(lock) {
        val key = HostKey(profileId, normalizedHost(hostId))
        metricsCollectorsByHost[key]?.let { existing ->
            existing.updateSender(sender)
            return@synchronized existing
        }
        val created = NativeAutocompleteMetricsCollector(
            scope = scope,
            isLockedProvider = isLockedProvider,
            send = sender,
        )
        metricsCollectorsByHost[key] = created
        created
    }

    fun clearAll() = synchronized(lock) {
        historyByScope.clear()
        vocabularyByScope.clear()
        settingsByHost.clear()
        metricsCollectorsByHost.values.forEach { it.dispose() }
        metricsCollectorsByHost.clear()
    }

    companion object {
        val shared = NativePromptAutocompleteSharedCache()
    }
}

class NativeModelCompletionController(
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
    private val nowMs: () -> Long = { System.currentTimeMillis() },
) {
    private enum class RequestKind { WARMUP, COMPLETION }

    private val lock = Any()
    private var activeJob: Job? = null
    private var activeKind: RequestKind? = null
    private var seq: Long = 0L
    private var lastWarmupAtMs: Long = 0L
    private var latestText: String = ""

    val hasInFlightRequest: Boolean
        get() = synchronized(lock) { activeJob?.isActive == true }

    fun setLatestText(text: String) = synchronized(lock) {
        latestText = text
    }

    fun resetSession() {
        synchronized(lock) {
            lastWarmupAtMs = 0L
        }
        cancel(includeWarmup = true)
    }

    fun cancel(includeWarmup: Boolean = false) = synchronized(lock) {
        if (activeJob != null && (includeWarmup || activeKind != RequestKind.WARMUP)) {
            activeJob?.cancel()
            activeJob = null
            activeKind = null
        }
        seq += 1L
    }

    fun triggerWarmup(
        enabled: Boolean,
        disabled: Boolean,
        isLocked: Boolean,
        target: NativePromptHistoryScopeTarget?,
        lastAssistantReply: String?,
        recentUserPrompts: List<String>,
        touchedFiles: List<String>,
        contextLevel: NativeAutocompleteContextLevel,
        onContextLevel: (NativeAutocompleteContextLevel) -> Unit,
        completePrompt: suspend (NativePromptCompletionRequest) -> NativePromptCompletionResponse,
    ): Boolean {
        if (!enabled || disabled || isLocked ||
            !AppLockPolicy.allowsPromptAutocompleteNetworkActivity(isLocked)
        ) {
            return false
        }
        val taskSeq: Long
        synchronized(lock) {
            if (activeJob?.isActive == true) return false
            val now = nowMs()
            if (now - lastWarmupAtMs < WARMUP_COOLDOWN_MS) return false
            lastWarmupAtMs = now
            activeKind = RequestKind.WARMUP
            taskSeq = seq
        }

        val isRich = contextLevel == NativeAutocompleteContextLevel.RICH
        val request = NativePromptCompletionRequest(
            text = "",
            scope = target?.scope,
            sessionId = if (isRich) target?.sessionId else null,
            chatId = if (isRich) target?.chatId else null,
            projectPath = if (isRich) target?.projectPath else null,
            lastAssistantReply = lastAssistantReply,
            recentUserPrompts = if (isRich && recentUserPrompts.isNotEmpty()) recentUserPrompts else null,
            touchedFiles = if (isRich && touchedFiles.isNotEmpty()) touchedFiles else null,
            warmup = true,
        )

        val job = scope.launch {
            try {
                val response = completePrompt(request)
                response.contextLevel?.let { authoritative ->
                    val shouldApply = synchronized(lock) {
                        seq == taskSeq || activeKind == RequestKind.WARMUP
                    }
                    if (shouldApply) onContextLevel(authoritative)
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: Exception) {
                // Warm-up failures are silent.
            } finally {
                synchronized(lock) {
                    if (activeKind == RequestKind.WARMUP) {
                        activeJob = null
                        activeKind = null
                    }
                }
            }
        }
        synchronized(lock) { activeJob = job }
        return true
    }

    fun scheduleCompletion(
        text: String,
        debounceMs: Long = DEFAULT_DEBOUNCE_MS,
        isLockedProvider: () -> Boolean,
        target: NativePromptHistoryScopeTarget?,
        recentPrompts: List<String>,
        lastAssistantReply: String?,
        recentUserPrompts: List<String>,
        touchedFiles: List<String>,
        device: NativeAutocompleteDevice,
        contextLevel: NativeAutocompleteContextLevel,
        onContextLevel: (NativeAutocompleteContextLevel) -> Unit,
        completePrompt: suspend (NativePromptCompletionRequest) -> NativePromptCompletionResponse,
        onResult: (NativePendingModelCompletion) -> Unit,
    ) {
        cancel(includeWarmup = true)
        if (isLockedProvider() || !AppLockPolicy.allowsPromptAutocompleteNetworkActivity(isLockedProvider())) {
            return
        }

        val reqSeq = synchronized(lock) {
            activeKind = RequestKind.COMPLETION
            seq
        }
        val isRich = contextLevel == NativeAutocompleteContextLevel.RICH

        val job = scope.launch {
            if (debounceMs > 0L) delay(debounceMs)
            val stillEligible = synchronized(lock) {
                seq == reqSeq && latestText == text && !isLockedProvider() &&
                    AppLockPolicy.allowsPromptAutocompleteNetworkActivity(isLockedProvider())
            }
            if (!stillEligible) return@launch

            val request = NativePromptCompletionRequest(
                text = text,
                scope = target?.scope,
                sessionId = if (isRich) target?.sessionId else null,
                chatId = if (isRich) target?.chatId else null,
                projectPath = if (isRich) target?.projectPath else null,
                lastAssistantReply = lastAssistantReply,
                recentPrompts = recentPrompts.take(5).ifEmpty { null },
                recentUserPrompts = if (isRich && recentUserPrompts.isNotEmpty()) recentUserPrompts else null,
                touchedFiles = if (isRich && touchedFiles.isNotEmpty()) touchedFiles else null,
                warmup = null,
                device = device,
            )

            try {
                val response = completePrompt(request)
                if (isLockedProvider()) return@launch
                response.contextLevel?.let(onContextLevel)

                val candidate = synchronized(lock) {
                    if (seq != reqSeq) return@synchronized null
                    if (response.completion.isEmpty()) return@synchronized null
                    val c = NativePendingModelCompletion(
                        baseText = text,
                        remainder = response.completion,
                        requestId = response.requestId,
                        modelId = response.modelId,
                        wireMode = response.wireMode,
                        latencyMs = response.latencyMs,
                        contextLevel = response.contextLevel,
                    )
                    if (NativeInlineCompletionResolver.resolveStillContinuingModelSuffix(latestText, c) == null) {
                        null
                    } else {
                        c
                    }
                }
                if (candidate != null) {
                    onResult(candidate)
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: Exception) {
                // Slow or failing endpoints degrade silently.
            } finally {
                synchronized(lock) {
                    if (seq == reqSeq) {
                        activeJob = null
                        activeKind = null
                    }
                }
            }
        }
        synchronized(lock) { activeJob = job }
    }

    companion object {
        const val DEFAULT_DEBOUNCE_MS: Long = 300L
        const val WARMUP_COOLDOWN_MS: Long = 30_000L
    }
}
