package com.shifamily.pocketagent.core

// ---- Strictly RAM-Only Transcript LRU Cache (PA-466) ----
//
// Security & privacy invariants:
// - Strictly memory-only: NEVER persisted to disk, SharedPreferences, AppSearch, or logs.
// - Bounded to 8 recently opened chats, 4,000 total timeline events, and 16 MiB
//   estimated RAM (evicting least-recently-used entries beyond any cap).
// - Immediately purged (`removeAll()`) on App Lock, logout / HTTP 401, server switch,
//   server URL edit, server delete, and `Application.onTrimMemory`.
// - Keyed by `(profileId, targetId)` and origin-checked against `profile.urlString` so
//   an edited server URL can never surface stale cross-origin transcript content.

data class NativeTranscriptCacheKey(
    val profileId: String,
    val targetId: String,
)

/**
 * Pure in-memory replay snapshot of a recently viewed native chat transcript (`PA-466`).
 * Deliberately omits live `pendingApprovals`, `inFlightApprovalIds`, and `isStreaming`
 * flags so frame 1 never displays stale approval buttons or frozen streaming spinners
 * before background sync / WS replay completes.
 */
data class NativeTranscriptSnapshot(
    val key: NativeTranscriptCacheKey,
    val originUrlString: String,
    val timeline: List<NativeChatTimelineItem>,
    val seenEventKeys: Set<String> = emptySet(),
    val lastStructuredSeq: Int = 0,
    val lastStructuredEpoch: String? = null,
    val hasAttachedStructuredOnce: Boolean = false,
    val sessionIsLive: Boolean = true,
    val isStreamClosedForSessionEnd: Boolean = false,
    val isHistoryWindowed: Boolean = false,
    val latestTurnSuggestions: List<String> = emptyList(),
    val promptSuggestion: String? = null,
    val touchedFiles: List<String> = emptyList(),
    val transcriptAgentSessionId: String? = null,
    val transcriptCwd: String? = null,
    val latestTurnId: String? = null,
    val sessionMetadata: NativeChatSessionMetadata? = null,
    val plannerMetadata: NativeChatPlannerMetadata? = null,
    val conversationMetadata: NativeChatConversationMetadata? = null,
    val hasLoadedSessionOrConvMetadata: Boolean = false,
    val availableModes: List<NativeAgentModeInfo> = emptyList(),
    val activeModeId: String? = null,
    val availableModels: List<NativeChatModelInfo> = emptyList(),
    val activeModelId: String? = null,
    val activeEffort: String? = null,
    val thinkingEnabled: Boolean = true,
    val contextUsage: NativeContextUsage? = null,
    val rateLimit: NativeRateLimitInfo? = null,
    val skipApprovalsEnabled: Boolean = false,
    val promptImagesByTimelineId: Map<String, NativeInlineImageData> = emptyMap(),
    val toolImagesByToolId: Map<String, NativeInlineImageData> = emptyMap(),
    val compactionDetailsById: Map<String, NativeChatCompactionDetail> = emptyMap(),
    val commandOutputIds: Set<String> = emptySet(),
    val pageDeltasById: Map<String, NativeChatPageDeltaItem> = emptyMap(),
    val turnChangedFilesByFooterId: Map<String, NativeTurnChangedFileRecord> = emptyMap(),
    val toolMutationsByToolId: Map<String, List<NativeToolFileMutation>> = emptyMap(),
    val artifactsSupported: Boolean = false,
    val artifactsTotalCount: Int = 0,
    val primaryArtifactsCount: Int = 0,
) {
    val sanitizedTimeline: List<NativeChatTimelineItem> = timeline.map { item ->
        when (item) {
            is NativeChatTimelineItem.Message -> if (item.isStreaming) item.copy(isStreaming = false) else item
            is NativeChatTimelineItem.Thinking -> if (item.isStreaming) item.copy(isStreaming = false) else item
            is NativeChatTimelineItem.ToolCall,
            is NativeChatTimelineItem.BrowserHelp,
            is NativeChatTimelineItem.Notice,
            is NativeChatTimelineItem.TurnFooter,
            -> item
        }
    }

    val safeLastStructuredSeq: Int = lastStructuredSeq.coerceAtLeast(0)

    val eventCount: Int get() = sanitizedTimeline.size

    val hasStructuredCursor: Boolean
        get() = safeLastStructuredSeq > 0 && !lastStructuredEpoch.isNullOrBlank()

    fun estimatedBytes(): Int {
        var total = 256 + originUrlString.length * 2 + key.targetId.length * 2
        for (item in sanitizedTimeline) {
            total += when (item) {
                is NativeChatTimelineItem.Message -> {
                    var sum = 64 + item.id.length * 2 + item.text.length * 2
                    for (name in item.attachmentNames) sum += name.length * 2 + 8
                    sum
                }
                is NativeChatTimelineItem.Thinking -> 48 + item.id.length * 2 + item.text.length * 2
                is NativeChatTimelineItem.ToolCall -> {
                    val t = item.tool
                    96 + t.id.length * 2 + t.name.length * 2 + t.summary.length * 2 +
                        (t.filePath?.length ?: 0) * 2 +
                        (t.inputPreview?.length ?: 0) * 2 +
                        (t.outputPreview?.length ?: 0) * 2
                }
                is NativeChatTimelineItem.BrowserHelp -> {
                    val h = item.request
                    64 + h.id.length * 2 + h.browserId.length * 2 + h.reason.length * 2 +
                        (h.resolvedOutcome?.length ?: 0) * 2
                }
                is NativeChatTimelineItem.Notice ->
                    48 + item.id.length * 2 + item.level.length * 2 + item.text.length * 2
                is NativeChatTimelineItem.TurnFooter -> 64 + item.id.length * 2
            }
        }
        for (img in promptImagesByTimelineId.values) {
            total += 48 + img.mediaType.length * 2 + img.base64Data.length
        }
        for (img in toolImagesByToolId.values) {
            total += 48 + img.mediaType.length * 2 + img.base64Data.length
        }
        for ((id, detail) in compactionDetailsById) {
            total += 48 + id.length * 2 + detail.summary.length * 2 + detail.reason.length * 2
        }
        for ((id, delta) in pageDeltasById) {
            total += 128 + id.length * 2 + delta.rawUrl.length * 2 + (delta.rawTitle?.length ?: 0) * 2
            for (b in delta.added) total += b.text.length * 2 + b.key.length * 2
            for (b in delta.updated) total += b.text.length * 2 + b.key.length * 2
        }
        total += seenEventKeys.size * 40
        total += commandOutputIds.size * 40
        for ((id, rec) in turnChangedFilesByFooterId) {
            total += 64 + id.length * 2 + (rec.turnId?.length ?: 0) * 2
            for (f in rec.docFiles) {
                total += 32 + f.relPath.length * 2 + f.summary.length * 2
            }
        }
        for ((id, muts) in toolMutationsByToolId) {
            total += 32 + id.length * 2
            for (m in muts) total += 32 + m.rawPath.length * 2
        }
        for (file in touchedFiles) total += file.length * 2 + 8
        for (s in latestTurnSuggestions) total += s.length * 2 + 8
        if (promptSuggestion != null) total += promptSuggestion.length * 2
        return total
    }
}

/**
 * Thread-safe, bounded, strictly RAM-only LRU cache storing recent parsed chat transcripts
 * so reopening a chat on single-store Android Phone (or an LRU-evicted tablet tab) renders
 * immediately on frame 1 while background sync / WS replay merges deltas (`PA-466`).
 */
class NativeTranscriptMemoryCache(
    maxEntries: Int = DEFAULT_MAX_ENTRIES,
    maxTotalEvents: Int = DEFAULT_MAX_TOTAL_EVENTS,
    maxTotalEstimatedBytes: Int = DEFAULT_MAX_TOTAL_ESTIMATED_BYTES,
) {
    val maxEntries: Int = maxEntries.coerceAtLeast(1)
    val maxTotalEvents: Int = maxTotalEvents.coerceAtLeast(1)
    val maxTotalEstimatedBytes: Int = maxTotalEstimatedBytes.coerceAtLeast(1)

    private data class Entry(
        val snapshot: NativeTranscriptSnapshot,
        val eventCount: Int,
        val estimatedBytes: Int,
    )

    private val lock = Any()
    private val entries = LinkedHashMap<NativeTranscriptCacheKey, Entry>(16, 0.75f, true)

    @Volatile
    var totalEventCount: Int = 0
        private set

    @Volatile
    var totalEstimatedBytes: Int = 0
        private set

    val count: Int
        get() = synchronized(lock) { entries.size }

    fun snapshot(
        key: NativeTranscriptCacheKey,
        originUrlString: String,
    ): NativeTranscriptSnapshot? = synchronized(lock) {
        val entry = entries[key] ?: return@synchronized null
        if (entry.snapshot.originUrlString != originUrlString) {
            removeEntryLocked(key)
            return@synchronized null
        }
        entry.snapshot
    }

    fun store(snapshot: NativeTranscriptSnapshot) = synchronized(lock) {
        val key = snapshot.key
        removeEntryLocked(key)

        val events = snapshot.eventCount
        if (events <= 0) return@synchronized
        val bytes = snapshot.estimatedBytes()
        if (events > maxTotalEvents || bytes > maxTotalEstimatedBytes) return@synchronized

        entries[key] = Entry(
            snapshot = snapshot,
            eventCount = events,
            estimatedBytes = bytes,
        )
        totalEventCount += events
        totalEstimatedBytes += bytes
        evictIfNeededLocked()
    }

    fun remove(profileId: String, targetId: String) = synchronized(lock) {
        removeEntryLocked(NativeTranscriptCacheKey(profileId = profileId, targetId = targetId))
    }

    fun removeAllForProfile(profileId: String) = synchronized(lock) {
        val toRemove = entries.keys.filter { it.profileId == profileId }
        for (key in toRemove) {
            removeEntryLocked(key)
        }
    }

    /**
     * Immediately purges 100% of cached transcripts from RAM (called on App Lock,
     * logout / HTTP 401, server switch, URL edit, server delete, and `onTrimMemory`).
     */
    fun removeAll() = synchronized(lock) {
        entries.clear()
        totalEventCount = 0
        totalEstimatedBytes = 0
    }

    private fun removeEntryLocked(key: NativeTranscriptCacheKey) {
        val removed = entries.remove(key) ?: return
        totalEventCount = (totalEventCount - removed.eventCount).coerceAtLeast(0)
        totalEstimatedBytes = (totalEstimatedBytes - removed.estimatedBytes).coerceAtLeast(0)
    }

    private fun evictIfNeededLocked() {
        val iterator = entries.entries.iterator()
        while (iterator.hasNext() && (
                entries.size > maxEntries ||
                    totalEventCount > maxTotalEvents ||
                    totalEstimatedBytes > maxTotalEstimatedBytes
                )
        ) {
            val oldest = iterator.next().value
            iterator.remove()
            totalEventCount = (totalEventCount - oldest.eventCount).coerceAtLeast(0)
            totalEstimatedBytes = (totalEstimatedBytes - oldest.estimatedBytes).coerceAtLeast(0)
        }
    }

    companion object {
        const val DEFAULT_MAX_ENTRIES: Int = 8
        const val DEFAULT_MAX_TOTAL_EVENTS: Int = 4_000
        const val DEFAULT_MAX_TOTAL_ESTIMATED_BYTES: Int = 16 * 1024 * 1024

        val shared: NativeTranscriptMemoryCache = NativeTranscriptMemoryCache()
    }
}
