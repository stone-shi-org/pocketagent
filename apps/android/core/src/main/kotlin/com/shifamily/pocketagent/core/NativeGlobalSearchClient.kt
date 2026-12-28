package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.io.IOException
import java.text.Normalizer

// ---- Native Global Search Models & Filters (PA-411, mirrors iOS PA-399, Strictly In-Memory) ----

/** Top-level scope chip in the unified 120 Hz Global Search screen (`PA-411`). */
enum class NativeGlobalSearchScope(
    val wireValue: String,
    val title: String,
) {
    ALL("all", "All"),
    CHATS("chats", "Chats"),
    NOTES("notes", "Notes");

    val includesTranscripts: Boolean
        get() = this == ALL || this == CHATS

    val includesNotes: Boolean
        get() = this == ALL || this == NOTES
}

/** Date window filter chip for chat transcript search (`dateFrom` epoch ms). */
enum class NativeGlobalSearchDateWindow(
    val wireValue: String,
    val title: String,
    private val days: Long?,
) {
    ANY("any", "Any time", null),
    DAYS_7("days7", "7d", 7L),
    DAYS_30("days30", "30d", 30L),
    DAYS_90("days90", "90d", 90L);

    fun dateFromEpochMs(nowMs: Long = System.currentTimeMillis()): Long? {
        val d = days ?: return null
        return maxOf(0L, nowMs - d * DAY_MS)
    }

    companion object {
        private const val DAY_MS: Long = 24L * 60L * 60L * 1_000L
    }
}

/** Sort mode for transcript search hits (`packages/protocol/src/transcript-search.ts`). */
enum class NativeGlobalSearchSort(
    val wireValue: String,
    val title: String,
) {
    RELEVANCE("relevance", "Relevance"),
    RECENT("recent", "Newest"),
}

/** Agent / source filter chip for chat transcript search. */
enum class NativeGlobalSearchAgentFilter(
    val wireValue: String,
    val title: String,
) {
    ALL("all", "All Agents"),
    CLAUDE("claude", "Claude"),
    CODEX("codex", "Codex"),
    GEMINI("gemini", "Gemini"),
    PLANNER("planner", "Pocket Agent"),
    OPENCODE("opencode", "Opencode"),
    PI("pi", "Pi");

    /** Maps this chip to `TranscriptSearchRequest.kind`. */
    val transcriptKindWireValue: String?
        get() = when (this) {
            ALL -> null
            PLANNER -> "planner"
            CLAUDE, CODEX, GEMINI, OPENCODE, PI -> "coding"
        }

    /** Maps this chip to `TranscriptSearchRequest.agents` (`null` when not applicable). */
    val transcriptAgentsWireValues: List<String>?
        get() = when (this) {
            ALL, PLANNER -> null
            CLAUDE -> listOf("claude")
            CODEX -> listOf("codex")
            // Antigravity/Gemini CLI uses `agy` in PocketAgent; include `gemini` for forward compatibility.
            GEMINI -> listOf("agy", "gemini")
            OPENCODE -> listOf("opencode")
            PI -> listOf("pi")
        }
}

/** Structured query options passed to [NativeGlobalSearchRequestBuilder] and [NativeGlobalSearchService]. */
data class NativeGlobalSearchQueryOptions(
    val scope: NativeGlobalSearchScope = NativeGlobalSearchScope.ALL,
    val hostId: String? = null,
    val agentFilter: NativeGlobalSearchAgentFilter = NativeGlobalSearchAgentFilter.ALL,
    val vaultFilter: String? = null,
    val dateWindow: NativeGlobalSearchDateWindow = NativeGlobalSearchDateWindow.ANY,
    val sort: NativeGlobalSearchSort = NativeGlobalSearchSort.RELEVANCE,
    val includeHidden: Boolean = false,
    val limit: Int = DEFAULT_LIMIT,
) {
    val clampedLimit: Int
        get() = limit.coerceIn(1, MAX_LIMIT)

    val hasActiveFilters: Boolean
        get() = scope != NativeGlobalSearchScope.ALL ||
            !hostId.isNullOrBlank() ||
            agentFilter != NativeGlobalSearchAgentFilter.ALL ||
            !vaultFilter.isNullOrBlank() ||
            dateWindow != NativeGlobalSearchDateWindow.ANY ||
            sort != NativeGlobalSearchSort.RELEVANCE ||
            includeHidden

    companion object {
        const val DEFAULT_LIMIT: Int = 30
        const val MAX_LIMIT: Int = 50
    }
}

// ---- Safe Highlighted Snippet Parser (Zero HTML Parsing) ----

/** One plain-text or highlighted segment extracted from a backend search snippet. */
data class GlobalSearchSnippetSegment(
    val text: String,
    val isHighlighted: Boolean,
)

/**
 * Safely splits `<mark>…</mark>` snippet markers into plain text segments without
 * ever interpreting HTML, scripts, or entities. When a snippet carries no `<mark>`
 * tags (such as plain Notes excerpts), optionally highlights case- and
 * diacritic-insensitive query terms safely.
 */
object GlobalSearchSnippetParser {
    private const val OPEN_TAG = "<mark>"
    private const val CLOSE_TAG = "</mark>"

    fun parse(
        snippet: String,
        fallbackHighlightQuery: String? = null,
    ): List<GlobalSearchSnippetSegment> {
        if (snippet.isEmpty()) return emptyList()

        val segments = ArrayList<GlobalSearchSnippetSegment>()
        var cursor = 0
        var foundMark = false
        val len = snippet.length

        while (cursor < len) {
            val openIdx = snippet.indexOf(OPEN_TAG, startIndex = cursor, ignoreCase = true)
            if (openIdx < 0) {
                segments.add(GlobalSearchSnippetSegment(snippet.substring(cursor), isHighlighted = false))
                break
            }
            val innerStart = openIdx + OPEN_TAG.length
            val closeIdx = snippet.indexOf(CLOSE_TAG, startIndex = innerStart, ignoreCase = true)
            if (closeIdx < 0) {
                // Unclosed `<mark>` stays plain text rather than dropping characters.
                segments.add(GlobalSearchSnippetSegment(snippet.substring(cursor), isHighlighted = false))
                break
            }
            foundMark = true
            if (openIdx > cursor) {
                segments.add(GlobalSearchSnippetSegment(snippet.substring(cursor, openIdx), isHighlighted = false))
            }
            if (closeIdx > innerStart) {
                segments.add(GlobalSearchSnippetSegment(snippet.substring(innerStart, closeIdx), isHighlighted = true))
            }
            cursor = closeIdx + CLOSE_TAG.length
        }

        if (foundMark) {
            return coalesce(segments)
        }

        if (!fallbackHighlightQuery.isNullOrBlank()) {
            return highlightFallbackTerms(snippet, fallbackHighlightQuery)
        }
        return listOf(GlobalSearchSnippetSegment(snippet, isHighlighted = false))
    }

    fun plainText(snippet: String): String =
        parse(snippet, fallbackHighlightQuery = null).joinToString(separator = "") { it.text }

    private fun highlightFallbackTerms(
        text: String,
        query: String,
    ): List<GlobalSearchSnippetSegment> {
        val terms = query
            .split(Regex("\\s+"))
            .map { token -> trimEdgePunctuation(token) }
            .filter { it.length >= 2 }
            .map { foldForMatch(it) }
            .filter { it.length >= 2 }
            .distinct()
        if (terms.isEmpty()) {
            return listOf(GlobalSearchSnippetSegment(text, isHighlighted = false))
        }

        // Build a diacritic-stripped, lowercased copy with a 1-to-1 start/end index map back to `text`.
        val foldedChars = StringBuilder(text.length)
        val origStarts = ArrayList<Int>(text.length)
        val origEnds = ArrayList<Int>(text.length)
        var i = 0
        while (i < text.length) {
            val cp = text.codePointAt(i)
            val cpLen = Character.charCount(cp)
            val rawSlice = text.substring(i, i + cpLen)
            val decomposed = Normalizer.normalize(rawSlice, Normalizer.Form.NFD)
            val stripped = stripCombiningMarks(decomposed).lowercase()
            for (ch in stripped) {
                foldedChars.append(ch)
                origStarts.add(i)
                origEnds.add(i + cpLen)
            }
            i += cpLen
        }
        val folded = foldedChars.toString()
        if (folded.isEmpty()) {
            return listOf(GlobalSearchSnippetSegment(text, isHighlighted = false))
        }

        val ranges = ArrayList<IntRange>()
        for (term in terms) {
            var searchStart = 0
            while (searchStart < folded.length) {
                val found = folded.indexOf(term, startIndex = searchStart)
                if (found < 0) break
                val endFoldedExclusive = found + term.length
                val origStart = origStarts[found]
                val origEnd = origEnds[endFoldedExclusive - 1]
                if (origEnd > origStart) {
                    ranges.add(origStart until origEnd)
                }
                searchStart = endFoldedExclusive
            }
        }
        if (ranges.isEmpty()) {
            return listOf(GlobalSearchSnippetSegment(text, isHighlighted = false))
        }

        ranges.sortWith(compareBy<IntRange> { it.first }.thenByDescending { it.last })
        val merged = ArrayList<Pair<Int, Int>>(ranges.size)
        for (range in ranges) {
            val start = range.first
            val endExclusive = range.last + 1
            val last = merged.lastOrNull()
            if (last != null && start <= last.second) {
                merged[merged.lastIndex] = last.first to maxOf(last.second, endExclusive)
            } else {
                merged.add(start to endExclusive)
            }
        }

        val out = ArrayList<GlobalSearchSnippetSegment>(merged.size * 2 + 1)
        var cursor = 0
        for ((start, endExclusive) in merged) {
            if (start > cursor) {
                out.add(GlobalSearchSnippetSegment(text.substring(cursor, start), isHighlighted = false))
            }
            out.add(GlobalSearchSnippetSegment(text.substring(start, endExclusive), isHighlighted = true))
            cursor = endExclusive
        }
        if (cursor < text.length) {
            out.add(GlobalSearchSnippetSegment(text.substring(cursor), isHighlighted = false))
        }
        return coalesce(out)
    }

    private fun trimEdgePunctuation(token: String): String {
        var start = 0
        var end = token.length
        while (start < end && isPunctuation(token[start])) start += 1
        while (end > start && isPunctuation(token[end - 1])) end -= 1
        return token.substring(start, end)
    }

    private fun isPunctuation(ch: Char): Boolean = when (Character.getType(ch).toByte()) {
        Character.CONNECTOR_PUNCTUATION,
        Character.DASH_PUNCTUATION,
        Character.START_PUNCTUATION,
        Character.END_PUNCTUATION,
        Character.INITIAL_QUOTE_PUNCTUATION,
        Character.FINAL_QUOTE_PUNCTUATION,
        Character.OTHER_PUNCTUATION,
        -> true
        else -> false
    }

    private fun foldForMatch(value: String): String {
        val decomposed = Normalizer.normalize(value, Normalizer.Form.NFD)
        return stripCombiningMarks(decomposed).lowercase()
    }

    private fun stripCombiningMarks(value: String): String {
        val sb = StringBuilder(value.length)
        for (ch in value) {
            if (Character.getType(ch).toByte() != Character.NON_SPACING_MARK) {
                sb.append(ch)
            }
        }
        return sb.toString()
    }

    private fun coalesce(segments: List<GlobalSearchSnippetSegment>): List<GlobalSearchSnippetSegment> {
        val out = ArrayList<GlobalSearchSnippetSegment>(segments.size)
        for (segment in segments) {
            if (segment.text.isEmpty()) continue
            val last = out.lastOrNull()
            if (last != null && last.isHighlighted == segment.isHighlighted) {
                out[out.lastIndex] = GlobalSearchSnippetSegment(last.text + segment.text, last.isHighlighted)
            } else {
                out.add(segment)
            }
        }
        return out
    }
}

// ---- Protocol Domain Models ----

enum class NativeTranscriptSearchIndexMode(val wireValue: String) {
    OFF("off"),
    KEYWORD("keyword"),
    EMBEDDINGS("embeddings"),
    UNKNOWN("unknown");

    companion object {
        fun fromWire(raw: String?): NativeTranscriptSearchIndexMode =
            entries.firstOrNull { it.wireValue == raw } ?: UNKNOWN
    }
}

enum class NativeTranscriptSearchState(val wireValue: String) {
    DISABLED("disabled"),
    INDEXING("indexing"),
    BACKFILLING("backfilling"),
    IDLE("idle"),
    DEGRADED("degraded"),
    UNKNOWN("unknown");

    companion object {
        fun fromWire(raw: String?): NativeTranscriptSearchState =
            entries.firstOrNull { it.wireValue == raw } ?: UNKNOWN
    }
}

enum class NativeTranscriptSearchExecutionMode(val wireValue: String) {
    DISABLED("disabled"),
    KEYWORD("keyword"),
    HYBRID("hybrid"),
    DEGRADED("degraded"),
    UNKNOWN("unknown");

    companion object {
        fun fromWire(raw: String?): NativeTranscriptSearchExecutionMode =
            entries.firstOrNull { it.wireValue == raw } ?: UNKNOWN
    }
}

enum class NativeTranscriptSearchMatchType(val wireValue: String) {
    KEYWORD("keyword"),
    SEMANTIC("semantic"),
    HYBRID("hybrid"),
    UNKNOWN("unknown");

    val badgeLabel: String?
        get() = when (this) {
            HYBRID -> "Hybrid"
            SEMANTIC -> "Semantic"
            KEYWORD -> "Keyword"
            UNKNOWN -> null
        }

    companion object {
        fun fromWire(raw: String?): NativeTranscriptSearchMatchType =
            entries.firstOrNull { it.wireValue == raw } ?: UNKNOWN
    }
}

data class NativeTranscriptSearchBackfillStatus(
    val pending: Int = 0,
    val completed: Int = 0,
    val failed: Int = 0,
    val running: Boolean = false,
    val lastError: String? = null,
)

/** Decoded `GET [/h/<hostId>]/api/transcripts/search/status` response. */
data class NativeTranscriptSearchStatus(
    val mode: NativeTranscriptSearchIndexMode,
    val state: NativeTranscriptSearchState,
    val sourceCount: Int = 0,
    val chunkCount: Int = 0,
    val embeddedCount: Int = 0,
    val pendingEmbeddings: Int = 0,
    val backfill: NativeTranscriptSearchBackfillStatus = NativeTranscriptSearchBackfillStatus(),
    val embeddingConfigured: Boolean = false,
    val embeddingProviderLabel: String? = null,
    val embeddingModelId: String? = null,
    val embeddingMaxAgeDays: Int? = null,
    val degradedError: String? = null,
) {
    val compactStatusNotice: String?
        get() = when (state) {
            NativeTranscriptSearchState.DISABLED ->
                "Chat transcript indexing is turned off on this host."
            NativeTranscriptSearchState.INDEXING,
            NativeTranscriptSearchState.BACKFILLING,
            -> if (backfill.pending > 0) {
                "Indexing chat transcripts (${backfill.completed} done, ${backfill.pending} pending)…"
            } else {
                "Indexing chat transcripts…"
            }
            NativeTranscriptSearchState.DEGRADED -> {
                val err = degradedError?.trim()
                if (!err.isNullOrEmpty()) {
                    "Transcript search degraded to keyword mode: $err"
                } else {
                    "Transcript search degraded to keyword mode."
                }
            }
            NativeTranscriptSearchState.IDLE,
            NativeTranscriptSearchState.UNKNOWN,
            -> null
        }
}

/** Calm per-host notice for Hub partial-host failure or older unsupported backends. */
data class NativeGlobalSearchHostIssue(
    val kind: Kind,
    val source: Source,
    val hostId: String,
    val hostLabel: String,
    val message: String,
) {
    enum class Kind(val wireValue: String) {
        ERROR("error"),
        UNSUPPORTED("unsupported"),
    }

    enum class Source(val wireValue: String) {
        TRANSCRIPTS("transcripts"),
        NOTES("notes"),
    }

    val id: String = "${source.wireValue}:${kind.wireValue}:$hostId"
    val effectiveHostLabel: String = hostLabel.ifBlank { hostId }
}

data class NativeGlobalSearchHostStatus(
    val hostId: String,
    val hostLabel: String,
    val status: String,
    val hitCount: Int,
    val searchMode: String? = null,
    val reason: String? = null,
) {
    val id: String = hostId
    val effectiveHostLabel: String = hostLabel.ifBlank { hostId }
}

/** One normalized chat transcript search hit (standalone or Hub). */
data class NativeGlobalSearchTranscriptHit(
    val sourceKey: String,
    val kind: String, // "coding" | "planner"
    val agent: String,
    val agentDisplayName: String,
    val title: String,
    val sessionId: String? = null,
    val conversationId: String? = null,
    val plannerChatId: String? = null,
    val plannerWorkspaceId: String? = null,
    val plannerWorkspaceName: String? = null,
    val cwd: String? = null,
    val workspaceLabel: String? = null,
    val gitBranch: String? = null,
    val isLive: Boolean = false,
    val turnIndex: Int = 0,
    val eventId: String? = null,
    val turnAtMs: Long? = null,
    val updatedAtMs: Long = 0L,
    val snippet: String,
    val toolSummary: String? = null,
    val score: Double = 0.0,
    val matchType: NativeTranscriptSearchMatchType = NativeTranscriptSearchMatchType.KEYWORD,
    val additionalMatches: Int = 0,
    val hostId: String? = null,
    val hostLabel: String? = null,
    val deepLink: String? = null,
) {
    val id: String = "tx:${hostId ?: "local"}:$sourceKey:${turnIndex.coerceAtLeast(0)}:${eventId.orEmpty()}"

    val displayTitle: String
        get() {
            val trimmed = title.trim()
            if (trimmed.isNotEmpty()) return trimmed
            if (kind == "planner") {
                return plannerWorkspaceName?.trim()?.takeIf { it.isNotEmpty() } ?: "Pocket Agent"
            }
            return agentDisplayName.trim().ifEmpty { agent }
        }

    val effectiveTimestampMs: Long
        get() = turnAtMs ?: updatedAtMs

    val isPlannerChat: Boolean
        get() = kind == "planner"

    fun snippetSegments(query: String? = null): List<GlobalSearchSnippetSegment> =
        GlobalSearchSnippetParser.parse(snippet, fallbackHighlightQuery = query)

    /**
     * Resolves the 1-tap `NativeChatScreen` destination matching `TranscriptSearch.tsx`'s
     * `resolveSearchHitRoute` precedence. Callers that already know the session/chat's
     * skip-approvals setting from `NativeHomeStore` can pass [skipApprovalsEnabled] for
     * frame-0 disclosure; `NativeChatStore.open` also verifies it from the server.
     */
    fun resolveNativeTarget(skipApprovalsEnabled: Boolean = false): FastPathTargetSelection? {
        if (kind == "planner") {
            val chatId = plannerChatId?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            return FastPathTargetSelection.PlannerChat(
                chatId = chatId,
                hostId = hostId,
                title = displayTitle,
                workspaceName = plannerWorkspaceName,
                skipToolApprovalsEnabled = skipApprovalsEnabled,
            )
        }

        val agentLower = agent.lowercase()
        val isClaudeFamily = agentLower == "claude" || agentLower.startsWith("claude-")
        val cleanSessionId = sessionId?.trim()?.takeIf { it.isNotEmpty() }
        val cleanConvId = conversationId?.trim()?.takeIf { it.isNotEmpty() }
        val resolvedAgentName = agentDisplayName.trim().ifEmpty { agent }

        if (cleanSessionId != null && (isLive || !isClaudeFamily || cleanConvId == null)) {
            return FastPathTargetSelection.CodingSession(
                sessionId = cleanSessionId,
                hostId = hostId,
                title = displayTitle,
                agentDisplayName = resolvedAgentName,
                cwd = cwd,
                isLive = isLive,
                skipPermissionsEnabled = skipApprovalsEnabled,
            )
        }

        if (cleanConvId != null) {
            return FastPathTargetSelection.Conversation(
                conversationId = cleanConvId,
                hostId = hostId,
                title = displayTitle,
                agentDisplayName = resolvedAgentName,
                cwd = cwd,
            )
        }

        if (cleanSessionId != null) {
            return FastPathTargetSelection.CodingSession(
                sessionId = cleanSessionId,
                hostId = hostId,
                title = displayTitle,
                agentDisplayName = resolvedAgentName,
                cwd = cwd,
                isLive = isLive,
                skipPermissionsEnabled = skipApprovalsEnabled,
            )
        }

        return null
    }

    /** Exact hash route for the 1-tap **Full Web View** fallback, preserving `?turn=&event=`. */
    fun fullWebHashRoute(): String {
        normalizeSafeDeepLink(deepLink)?.let { return it }
        val target = resolveNativeTarget() ?: return FastPathRouteBuilder.homeHash(hostId = hostId)
        return FastPathRouteBuilder.withJumpParams(
            baseHash = target.fullWebHashRoute,
            turnIndex = turnIndex,
            eventId = eventId,
        )
    }
}

/** Optional Ink notebook page hit metadata (`packages/protocol/src/notes.ts`). */
data class NativeGlobalSearchNoteInkMatch(
    val page: Int,
    val groupId: String? = null,
    val date: String? = null,
    val displayDate: String? = null,
    val context: String? = null,
    val matchedText: String? = null,
    val summary: String? = null,
)

/** One normalized Notes vault search hit (standalone or Hub). */
data class NativeGlobalSearchNoteHit(
    val vaultId: String,
    val vaultName: String,
    val path: String,
    val kind: String = "markdown",
    val version: String = "",
    val ordinal: Int = 0,
    val location: String = "",
    val snippet: String,
    val score: Double = 0.0,
    val matchType: String = "keyword",
    val hostId: String? = null,
    val hostLabel: String? = null,
    val deepLink: String? = null,
    val inkMatch: NativeGlobalSearchNoteInkMatch? = null,
) {
    val id: String = "note:${hostId ?: "local"}:$vaultId:$path:${ordinal.coerceAtLeast(0)}"

    val displayTitle: String
        get() {
            val base = NativeNotesPathPolicy.baseName(path)
            return if (base.lowercase().endsWith(".md") && base.length > 3) {
                base.dropLast(3)
            } else if (base.lowercase().endsWith(".markdown") && base.length > 9) {
                base.dropLast(9)
            } else {
                base.ifEmpty { path }
            }
        }

    val matchTypeBadgeLabel: String?
        get() = when (matchType.lowercase()) {
            "hybrid" -> "Hybrid"
            "semantic" -> "Semantic"
            "keyword" -> "Keyword"
            else -> null
        }

    fun snippetSegments(query: String? = null): List<GlobalSearchSnippetSegment> =
        GlobalSearchSnippetParser.parse(snippet, fallbackHighlightQuery = query)

    /** Resolves the 1-tap `NativeNoteReaderScreen` destination (refusing `.obsidian/` or unsafe paths). */
    fun resolveNativeTarget(): FastPathTargetSelection? {
        val safePath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return null
        return FastPathTargetSelection.NotesVault(
            vaultId = vaultId,
            hostId = hostId,
            name = vaultName.trim().ifEmpty { "Notes Vault" },
            initialNotePath = safePath,
        )
    }

    /** Exact hash route for the 1-tap **Full Editor** fallback. */
    fun fullWebHashRoute(): String {
        normalizeSafeDeepLink(deepLink)?.let { return it }
        val safePath = NativeNotesPathPolicy.normalizeSafeVaultPath(path)
        return if (safePath != null) {
            FastPathRouteBuilder.notesDocumentHash(
                vaultId = vaultId,
                notePath = safePath,
                hostId = hostId,
            )
        } else {
            FastPathRouteBuilder.notesVaultHash(vaultId = vaultId, hostId = hostId)
        }
    }
}

private fun normalizeSafeDeepLink(raw: String?): String? {
    val trimmed = raw?.trim() ?: return null
    if (trimmed.isEmpty() || trimmed.any { Character.isISOControl(it) }) return null
    val normalized = if (trimmed.startsWith("/#/")) trimmed.substring(1) else trimmed
    return normalized.takeIf { it.startsWith("#/") && !it.startsWith("#//") }
}

data class NativeGlobalSearchTranscriptResponse(
    val query: String,
    val mode: NativeTranscriptSearchExecutionMode? = null,
    val degradedReason: String? = null,
    val status: NativeTranscriptSearchStatus? = null,
    val hits: List<NativeGlobalSearchTranscriptHit> = emptyList(),
    val hostIssues: List<NativeGlobalSearchHostIssue> = emptyList(),
    val hostsSearched: List<NativeGlobalSearchHostStatus> = emptyList(),
)

data class NativeGlobalSearchNotesResponse(
    val query: String,
    val mode: String? = null,
    val degradedReason: String? = null,
    val vaultNamesSearched: List<String> = emptyList(),
    val hits: List<NativeGlobalSearchNoteHit> = emptyList(),
    val hostIssues: List<NativeGlobalSearchHostIssue> = emptyList(),
    val hostsSearched: List<NativeGlobalSearchHostStatus> = emptyList(),
)

// ---- Errors ----

sealed class NativeGlobalSearchError(val userMessage: String) : IOException(userMessage) {
    data object AppLocked :
        NativeGlobalSearchError("Unlock PocketAgent to search transcripts and notes.")

    data object NotConfigured :
        NativeGlobalSearchError("No PocketAgent server is configured.")

    data object Unauthorized :
        NativeGlobalSearchError("Sign in required to search.")

    data object CrossOriginRedirectRefused :
        NativeGlobalSearchError("Refused an unexpected cross-origin redirect from the server.")

    data class Unsupported(val detail: String = "") :
        NativeGlobalSearchError(detail.ifBlank { "Search is not supported by this host yet." })

    data class ServerError(val statusCode: Int, val detail: String = "") :
        NativeGlobalSearchError(detail.ifBlank { "Server returned HTTP $statusCode." })

    data class DecodingError(val detail: String = "") :
        NativeGlobalSearchError(detail.ifBlank { "Could not decode search response." })

    data class NetworkError(val detail: String = "") :
        NativeGlobalSearchError(detail.ifBlank { "Search request failed." })
}

// ---- Pure Request Builders (Zero Disk Cache, Same-Origin Cookie Auth) ----

object NativeGlobalSearchRequestBuilder {
    const val MAX_QUERY_LENGTH: Int = 2_000
    const val MAX_VAULT_FILTER_LENGTH: Int = 200

    fun transcriptSearchRequest(
        baseUrlString: String,
        serverKind: ServerKind,
        query: String,
        options: NativeGlobalSearchQueryOptions = NativeGlobalSearchQueryOptions(),
        nowMs: Long = System.currentTimeMillis(),
        cookieHeader: String,
    ): HttpRequest? {
        val trimmed = query.trim()
        if (trimmed.isEmpty()) return null
        val boundedQuery = trimmed.take(MAX_QUERY_LENGTH)

        val isHub = serverKind == ServerKind.HUB
        val safeHostId = if (isHub) sanitizeHostId(options.hostId) else null
        val dateFrom = options.dateWindow.dateFromEpochMs(nowMs = nowMs)
        val kindWire = options.agentFilter.transcriptKindWireValue
        val agentsWire = options.agentFilter.transcriptAgentsWireValues
        val path = if (isHub) "/api/hub/transcripts/search" else "/api/transcripts/search"

        // Omit absent optional fields (rather than emitting `null`) so strict Zod `.optional()`
        // schemas accept the body identically across standalone and Hub endpoints.
        val bodyJson = buildJsonObject {
            put("query", boundedQuery)
            if (safeHostId != null) {
                put("hosts", buildJsonArray { add(JsonPrimitive(safeHostId)) })
            }
            if (kindWire != null) {
                put("kind", kindWire)
            }
            if (agentsWire != null) {
                put("agents", buildJsonArray { agentsWire.forEach { add(JsonPrimitive(it)) } })
            }
            if (dateFrom != null) {
                put("dateFrom", dateFrom)
            }
            put("includeHidden", options.includeHidden)
            put("sort", options.sort.wireValue)
            put("groupByChat", true)
            put("limit", options.clampedLimit)
        }.toString()

        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = path,
            bodyJson = bodyJson,
            cookieHeader = cookieHeader,
        )
    }

    fun transcriptSearchStatusRequest(
        baseUrlString: String,
        hostId: String? = null,
        cookieHeader: String,
    ): HttpRequest? {
        val prefix = FastPathRouteBuilder.hostPrefix(sanitizeHostId(hostId))
        return makeGet(
            baseUrlString = baseUrlString,
            path = "$prefix/api/transcripts/search/status",
            cookieHeader = cookieHeader,
        )
    }

    fun notesSearchRequest(
        baseUrlString: String,
        serverKind: ServerKind,
        query: String,
        options: NativeGlobalSearchQueryOptions = NativeGlobalSearchQueryOptions(),
        cookieHeader: String,
    ): HttpRequest? {
        val trimmed = query.trim()
        if (trimmed.isEmpty()) return null
        val boundedQuery = trimmed.take(MAX_QUERY_LENGTH)

        val isHub = serverKind == ServerKind.HUB
        val safeHostId = if (isHub) sanitizeHostId(options.hostId) else null
        val trimmedVault = options.vaultFilter?.trim()?.takeIf { it.isNotEmpty() }
            ?.take(MAX_VAULT_FILTER_LENGTH)
        val path = if (isHub) "/api/hub/notes/search" else "/api/notes/search"

        val bodyJson = buildJsonObject {
            put("query", boundedQuery)
            if (safeHostId != null) {
                put("hosts", buildJsonArray { add(JsonPrimitive(safeHostId)) })
            }
            if (trimmedVault != null) {
                put("vaults", buildJsonArray { add(JsonPrimitive(trimmedVault)) })
            }
            put("limit", options.clampedLimit)
        }.toString()

        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = path,
            bodyJson = bodyJson,
            cookieHeader = cookieHeader,
        )
    }

    internal fun sanitizeHostId(raw: String?): String? {
        val trimmed = raw?.trim() ?: return null
        if (trimmed.isEmpty() || !NativeChromeValidator.isValidOpaqueId(trimmed)) return null
        return trimmed
    }

    private fun makeGet(
        baseUrlString: String,
        path: String,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: ServerURLValidationError) {
            return null
        }
        val guard = OriginGuard.fromUrlString(normalized) ?: return null
        val fullUrl = "$normalized$path"
        if (!guard.isSameOriginNavigation(fullUrl)) return null
        return HttpRequest(
            url = fullUrl,
            method = "GET",
            headers = mapOf(
                "Accept" to "application/json",
                "Cache-Control" to "no-store",
                "Cookie" to cookieHeader,
            ),
            body = null,
        )
    }

    private fun makeJsonPost(
        baseUrlString: String,
        path: String,
        bodyJson: String,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: ServerURLValidationError) {
            return null
        }
        val origin = Origin.fromUrlString(normalized) ?: return null
        val guard = OriginGuard.fromUrlString(normalized) ?: return null
        val fullUrl = "$normalized$path"
        if (!guard.isSameOriginNavigation(fullUrl)) return null
        return HttpRequest(
            url = fullUrl,
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json",
                "Accept" to "application/json",
                "Cache-Control" to "no-store",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = bodyJson.toByteArray(Charsets.UTF_8),
        )
    }
}

// ---- Wire Decoders (Unknown-Field Tolerant, Zero Logging) ----

object NativeGlobalSearchDecoder {
    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = false
    }

    fun extractErrorMessage(data: ByteArray): String? {
        val obj = parseObjectOrNull(data) ?: return null
        val errObj = obj["error"] as? JsonObject ?: return null
        return errObj.optString("message")?.trim()?.takeIf { it.isNotEmpty() }
    }

    @Throws(NativeGlobalSearchError::class)
    fun decodeTranscriptStatus(data: ByteArray): NativeTranscriptSearchStatus {
        val obj = parseObjectOrNull(data)
            ?: throw NativeGlobalSearchError.DecodingError("Invalid transcript search status payload.")
        return parseTranscriptStatus(obj)
            ?: throw NativeGlobalSearchError.DecodingError("Invalid transcript search status payload.")
    }

    @Throws(NativeGlobalSearchError::class)
    fun decodeTranscriptSearch(
        data: ByteArray,
        isHub: Boolean,
    ): NativeGlobalSearchTranscriptResponse {
        val obj = parseObjectOrNull(data)
            ?: throw NativeGlobalSearchError.DecodingError(
                if (isHub) "Invalid Hub transcript search payload." else "Invalid transcript search payload.",
            )
        val hitsArray = obj["hits"] as? JsonArray
            ?: throw NativeGlobalSearchError.DecodingError(
                if (isHub) "Invalid Hub transcript search payload." else "Invalid transcript search payload.",
            )
        val hits = hitsArray.mapNotNull { elem ->
            (elem as? JsonObject)?.let(::parseTranscriptHit)
        }
        val query = obj.optString("query").orEmpty()

        if (isHub) {
            val issues = ArrayList<NativeGlobalSearchHostIssue>()
            (obj["errors"] as? JsonArray)?.forEach { elem ->
                val e = elem as? JsonObject ?: return@forEach
                val host = e.reqString("host") ?: return@forEach
                issues.add(
                    NativeGlobalSearchHostIssue(
                        kind = NativeGlobalSearchHostIssue.Kind.ERROR,
                        source = NativeGlobalSearchHostIssue.Source.TRANSCRIPTS,
                        hostId = host,
                        hostLabel = e.optString("label")?.ifBlank { host } ?: host,
                        message = e.optString("error")?.ifBlank { null } ?: "Host unavailable.",
                    ),
                )
            }
            (obj["unsupported"] as? JsonArray)?.forEach { elem ->
                val u = elem as? JsonObject ?: return@forEach
                val host = u.reqString("host") ?: return@forEach
                issues.add(
                    NativeGlobalSearchHostIssue(
                        kind = NativeGlobalSearchHostIssue.Kind.UNSUPPORTED,
                        source = NativeGlobalSearchHostIssue.Source.TRANSCRIPTS,
                        hostId = host,
                        hostLabel = u.optString("label")?.ifBlank { host } ?: host,
                        message = u.optString("reason")?.ifBlank { null }
                            ?: "Chat transcript search unsupported on this host.",
                    ),
                )
            }
            val hostStatuses = (obj["hostsSearched"] as? JsonArray)?.mapNotNull { elem ->
                val s = elem as? JsonObject ?: return@mapNotNull null
                val host = s.reqString("host") ?: return@mapNotNull null
                NativeGlobalSearchHostStatus(
                    hostId = host,
                    hostLabel = s.optString("label")?.ifBlank { host } ?: host,
                    status = s.optString("status") ?: "ok",
                    hitCount = (s.optInt("hitCount") ?: 0).coerceAtLeast(0),
                    searchMode = s.optString("searchMode"),
                    reason = s.optString("reason"),
                )
            }.orEmpty()

            return NativeGlobalSearchTranscriptResponse(
                query = query,
                mode = null,
                degradedReason = null,
                status = null,
                hits = hits,
                hostIssues = issues,
                hostsSearched = hostStatuses,
            )
        } else {
            val statusObj = obj["status"] as? JsonObject
            return NativeGlobalSearchTranscriptResponse(
                query = query,
                mode = obj.optString("mode")?.let(NativeTranscriptSearchExecutionMode::fromWire),
                degradedReason = obj.optString("degradedReason"),
                status = statusObj?.let(::parseTranscriptStatus),
                hits = hits,
                hostIssues = emptyList(),
                hostsSearched = emptyList(),
            )
        }
    }

    @Throws(NativeGlobalSearchError::class)
    fun decodeNotesSearch(
        data: ByteArray,
        isHub: Boolean,
    ): NativeGlobalSearchNotesResponse {
        val obj = parseObjectOrNull(data)
            ?: throw NativeGlobalSearchError.DecodingError(
                if (isHub) "Invalid Hub notes search payload." else "Invalid notes search payload.",
            )
        val resultsArray = obj["results"] as? JsonArray
            ?: throw NativeGlobalSearchError.DecodingError(
                if (isHub) "Invalid Hub notes search payload." else "Invalid notes search payload.",
            )
        val hits = resultsArray.mapNotNull { elem ->
            (elem as? JsonObject)?.let(::parseNoteHit)
        }
        val query = obj.optString("query").orEmpty()

        if (isHub) {
            val issues = ArrayList<NativeGlobalSearchHostIssue>()
            (obj["errors"] as? JsonArray)?.forEach { elem ->
                val e = elem as? JsonObject ?: return@forEach
                val host = e.reqString("host") ?: return@forEach
                issues.add(
                    NativeGlobalSearchHostIssue(
                        kind = NativeGlobalSearchHostIssue.Kind.ERROR,
                        source = NativeGlobalSearchHostIssue.Source.NOTES,
                        hostId = host,
                        hostLabel = e.optString("label")?.ifBlank { host } ?: host,
                        message = e.optString("error")?.ifBlank { null } ?: "Host unavailable.",
                    ),
                )
            }
            (obj["unsupported"] as? JsonArray)?.forEach { elem ->
                val u = elem as? JsonObject ?: return@forEach
                val host = u.reqString("host") ?: return@forEach
                issues.add(
                    NativeGlobalSearchHostIssue(
                        kind = NativeGlobalSearchHostIssue.Kind.UNSUPPORTED,
                        source = NativeGlobalSearchHostIssue.Source.NOTES,
                        hostId = host,
                        hostLabel = u.optString("label")?.ifBlank { host } ?: host,
                        message = u.optString("reason")?.ifBlank { null }
                            ?: "Notes search unsupported on this host.",
                    ),
                )
            }
            val vaultNames = ArrayList<String>()
            val seenVaults = HashSet<String>()
            val hostStatuses = (obj["hostsSearched"] as? JsonArray)?.mapNotNull { elem ->
                val entry = elem as? JsonObject ?: return@mapNotNull null
                val host = entry.reqString("host") ?: return@mapNotNull null
                (entry["vaultsSearched"] as? JsonArray)?.forEach { vElem ->
                    val vName = (vElem as? JsonObject)?.optString("name")?.trim()
                    if (!vName.isNullOrEmpty() && seenVaults.add(vName.lowercase())) {
                        vaultNames.add(vName)
                    }
                }
                NativeGlobalSearchHostStatus(
                    hostId = host,
                    hostLabel = entry.optString("label")?.ifBlank { host } ?: host,
                    status = entry.optString("status") ?: "ok",
                    hitCount = (entry.optInt("hitCount") ?: 0).coerceAtLeast(0),
                    searchMode = null,
                    reason = entry.optString("reason"),
                )
            }.orEmpty()

            return NativeGlobalSearchNotesResponse(
                query = query,
                mode = null,
                degradedReason = null,
                vaultNamesSearched = vaultNames,
                hits = hits,
                hostIssues = issues,
                hostsSearched = hostStatuses,
            )
        } else {
            val vaultNames = (obj["vaultsSearched"] as? JsonArray)?.mapNotNull { vElem ->
                (vElem as? JsonObject)?.optString("name")?.trim()?.takeIf { it.isNotEmpty() }
            }.orEmpty()
            return NativeGlobalSearchNotesResponse(
                query = query,
                mode = obj.optString("mode"),
                degradedReason = obj.optString("degradedReason"),
                vaultNamesSearched = vaultNames,
                hits = hits,
                hostIssues = emptyList(),
                hostsSearched = emptyList(),
            )
        }
    }

    private fun parseTranscriptStatus(obj: JsonObject): NativeTranscriptSearchStatus? {
        val modeRaw = obj.optString("mode") ?: return null
        val stateRaw = obj.optString("state") ?: return null
        val bfObj = obj["backfill"] as? JsonObject
        val backfill = NativeTranscriptSearchBackfillStatus(
            pending = (bfObj?.optInt("pending") ?: 0).coerceAtLeast(0),
            completed = (bfObj?.optInt("completed") ?: 0).coerceAtLeast(0),
            failed = (bfObj?.optInt("failed") ?: 0).coerceAtLeast(0),
            running = bfObj?.optBoolean("running") ?: false,
            lastError = bfObj?.optString("lastError"),
        )
        return NativeTranscriptSearchStatus(
            mode = NativeTranscriptSearchIndexMode.fromWire(modeRaw),
            state = NativeTranscriptSearchState.fromWire(stateRaw),
            sourceCount = (obj.optInt("sourceCount") ?: 0).coerceAtLeast(0),
            chunkCount = (obj.optInt("chunkCount") ?: 0).coerceAtLeast(0),
            embeddedCount = (obj.optInt("embeddedCount") ?: 0).coerceAtLeast(0),
            pendingEmbeddings = (obj.optInt("pendingEmbeddings") ?: 0).coerceAtLeast(0),
            backfill = backfill,
            embeddingConfigured = obj.optBoolean("embeddingConfigured") ?: false,
            embeddingProviderLabel = obj.optString("embeddingProviderLabel"),
            embeddingModelId = obj.optString("embeddingModelId"),
            embeddingMaxAgeDays = obj.optInt("embeddingMaxAgeDays"),
            degradedError = obj.optString("degradedError"),
        )
    }

    private fun parseTranscriptHit(obj: JsonObject): NativeGlobalSearchTranscriptHit? {
        val sourceKey = obj.reqString("sourceKey") ?: return null
        val kind = obj.reqString("kind") ?: return null
        val agent = obj.reqString("agent") ?: return null
        return NativeGlobalSearchTranscriptHit(
            sourceKey = sourceKey,
            kind = kind,
            agent = agent,
            agentDisplayName = obj.optString("agentDisplayName") ?: agent,
            title = obj.optString("title").orEmpty(),
            sessionId = obj.optString("sessionId"),
            conversationId = obj.optString("conversationId"),
            plannerChatId = obj.optString("plannerChatId"),
            plannerWorkspaceId = obj.optString("plannerWorkspaceId"),
            plannerWorkspaceName = obj.optString("plannerWorkspaceName"),
            cwd = obj.optString("cwd"),
            workspaceLabel = obj.optString("workspaceLabel"),
            gitBranch = obj.optString("gitBranch"),
            isLive = obj.optBoolean("live") ?: false,
            turnIndex = (obj.optInt("turnIndex") ?: 0).coerceAtLeast(0),
            eventId = obj.optString("eventId"),
            turnAtMs = obj.optLong("turnAt"),
            updatedAtMs = obj.optLong("updatedAt") ?: 0L,
            snippet = obj.optString("snippet").orEmpty(),
            toolSummary = obj.optString("toolSummary"),
            score = obj.optDouble("score")?.takeIf { it.isFinite() } ?: 0.0,
            matchType = obj.optString("matchType")
                ?.let(NativeTranscriptSearchMatchType::fromWire)
                ?: NativeTranscriptSearchMatchType.KEYWORD,
            additionalMatches = (obj.optInt("additionalMatches") ?: 0).coerceAtLeast(0),
            hostId = obj.optString("host")?.takeIf { it.isNotBlank() },
            hostLabel = obj.optString("hostLabel")?.takeIf { it.isNotBlank() },
            deepLink = obj.optString("deepLink")?.takeIf { it.isNotBlank() },
        )
    }

    private fun parseNoteHit(obj: JsonObject): NativeGlobalSearchNoteHit? {
        val vaultId = obj.reqString("vaultId") ?: return null
        val rawPath = obj.reqString("path") ?: return null
        // Strictly reject `.obsidian/`, `.git/`, traversal, or unsafe paths.
        val safePath = NativeNotesPathPolicy.normalizeSafeVaultPath(rawPath) ?: return null
        val inkObj = obj["inkMatch"] as? JsonObject
        val inkMatch = inkObj?.let { ink ->
            NativeGlobalSearchNoteInkMatch(
                page = (ink.optInt("page") ?: 1).coerceAtLeast(1),
                groupId = ink.optString("groupId"),
                date = ink.optString("date"),
                displayDate = ink.optString("displayDate"),
                context = ink.optString("context"),
                matchedText = ink.optString("matchedText"),
                summary = ink.optString("summary"),
            )
        }
        return NativeGlobalSearchNoteHit(
            vaultId = vaultId,
            vaultName = obj.optString("vault")?.ifBlank { vaultId } ?: vaultId,
            path = safePath,
            kind = obj.optString("kind") ?: "markdown",
            version = obj.optString("version").orEmpty(),
            ordinal = (obj.optInt("ordinal") ?: 0).coerceAtLeast(0),
            location = obj.optString("location").orEmpty(),
            snippet = obj.optString("snippet").orEmpty(),
            score = obj.optDouble("score")?.takeIf { it.isFinite() } ?: 0.0,
            matchType = obj.optString("matchType") ?: "keyword",
            hostId = obj.optString("host")?.takeIf { it.isNotBlank() },
            hostLabel = obj.optString("hostLabel")?.takeIf { it.isNotBlank() },
            deepLink = obj.optString("deepLink")?.takeIf { it.isNotBlank() },
            inkMatch = inkMatch,
        )
    }

    private fun parseObjectOrNull(data: ByteArray): JsonObject? {
        if (data.isEmpty()) return null
        return try {
            val elem: JsonElement = json.parseToJsonElement(data.toString(Charsets.UTF_8))
            elem as? JsonObject
        } catch (_: Exception) {
            null
        }
    }

    private fun JsonObject.optString(key: String): String? {
        val prim = this[key] as? JsonPrimitive ?: return null
        if (prim is JsonNull || !prim.isString) return null
        return prim.contentOrNull
    }

    private fun JsonObject.reqString(key: String): String? =
        optString(key)?.takeIf { it.isNotEmpty() }

    private fun JsonObject.optInt(key: String): Int? =
        (this[key] as? JsonPrimitive)?.intOrNull

    private fun JsonObject.optLong(key: String): Long? =
        (this[key] as? JsonPrimitive)?.longOrNull

    private fun JsonObject.optDouble(key: String): Double? =
        (this[key] as? JsonPrimitive)?.doubleOrNull

    private fun JsonObject.optBoolean(key: String): Boolean? =
        (this[key] as? JsonPrimitive)?.booleanOrNull
}

// ---- Service Interface & Authenticated Client ----

interface NativeGlobalSearchService {
    suspend fun searchTranscripts(
        profile: ServerProfile,
        query: String,
        options: NativeGlobalSearchQueryOptions = NativeGlobalSearchQueryOptions(),
    ): NativeGlobalSearchTranscriptResponse

    suspend fun fetchTranscriptStatus(
        profile: ServerProfile,
        hostId: String? = null,
    ): NativeTranscriptSearchStatus

    suspend fun searchNotes(
        profile: ServerProfile,
        query: String,
        options: NativeGlobalSearchQueryOptions = NativeGlobalSearchQueryOptions(),
    ): NativeGlobalSearchNotesResponse
}

/**
 * Authenticated cookie/Hub global search client (`PA-411`, mirroring iOS `PA-399`) backed by
 * [HeadlessHttpTransport], [OriginGuard], and [SameOriginRedirectPolicy].
 *
 * Privacy invariants:
 * - No disk HTTP cache (`Cache-Control: no-store`, `CookieJar.NO_COOKIES`, `followRedirects(false)`).
 * - Never logs raw search queries, filters, or result snippets.
 * - Never writes search queries or results to disk, AppSearch, or SharedPreferences.
 */
class NativeGlobalSearchClient(
    private val transport: HeadlessHttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) : NativeGlobalSearchService {

    override suspend fun searchTranscripts(
        profile: ServerProfile,
        query: String,
        options: NativeGlobalSearchQueryOptions,
    ): NativeGlobalSearchTranscriptResponse {
        val (normalized, guard, cookie) = authenticatedContext(profile)
        val req = NativeGlobalSearchRequestBuilder.transcriptSearchRequest(
            baseUrlString = normalized,
            serverKind = profile.kind,
            query = query,
            options = options,
            nowMs = clockMs(),
            cookieHeader = cookie,
        ) ?: throw NativeGlobalSearchError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp.statusCode, resp.body, "Chat transcript search")
        return NativeGlobalSearchDecoder.decodeTranscriptSearch(
            data = resp.body,
            isHub = profile.kind == ServerKind.HUB,
        )
    }

    override suspend fun fetchTranscriptStatus(
        profile: ServerProfile,
        hostId: String?,
    ): NativeTranscriptSearchStatus {
        val (normalized, guard, cookie) = authenticatedContext(profile)
        val req = NativeGlobalSearchRequestBuilder.transcriptSearchStatusRequest(
            baseUrlString = normalized,
            hostId = if (profile.kind == ServerKind.HUB) hostId else null,
            cookieHeader = cookie,
        ) ?: throw NativeGlobalSearchError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp.statusCode, resp.body, "Chat transcript search status")
        return NativeGlobalSearchDecoder.decodeTranscriptStatus(resp.body)
    }

    override suspend fun searchNotes(
        profile: ServerProfile,
        query: String,
        options: NativeGlobalSearchQueryOptions,
    ): NativeGlobalSearchNotesResponse {
        val (normalized, guard, cookie) = authenticatedContext(profile)
        val req = NativeGlobalSearchRequestBuilder.notesSearchRequest(
            baseUrlString = normalized,
            serverKind = profile.kind,
            query = query,
            options = options,
            cookieHeader = cookie,
        ) ?: throw NativeGlobalSearchError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp.statusCode, resp.body, "Notes search")
        return NativeGlobalSearchDecoder.decodeNotesSearch(
            data = resp.body,
            isHub = profile.kind == ServerKind.HUB,
        )
    }

    private fun authenticatedContext(profile: ServerProfile): Triple<String, OriginGuard, String> {
        val normalized = try {
            ServerURLNormalizer.normalize(profile.urlString)
        } catch (_: ServerURLValidationError) {
            throw NativeGlobalSearchError.NotConfigured
        }
        val origin = Origin.fromUrlString(normalized) ?: throw NativeGlobalSearchError.NotConfigured
        val guard = OriginGuard.fromUrlString(normalized) ?: throw NativeGlobalSearchError.NotConfigured
        val cookie = cookieHeaderProvider(origin)?.trim()?.takeIf { it.isNotEmpty() }
            ?: throw NativeGlobalSearchError.Unauthorized
        return Triple(normalized, guard, cookie)
    }

    private suspend fun perform(request: HttpRequest, originGuard: OriginGuard): HttpResponse {
        if (!originGuard.isSameOriginNavigation(request.url)) {
            throw NativeGlobalSearchError.CrossOriginRedirectRefused
        }
        return try {
            transport.execute(request, originGuard)
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: SameOriginRedirectException) {
            throw NativeGlobalSearchError.CrossOriginRedirectRefused
        } catch (err: HeadlessClientError) {
            when (err) {
                is HeadlessClientError.AppLocked -> throw NativeGlobalSearchError.AppLocked
                is HeadlessClientError.SignedOut -> throw NativeGlobalSearchError.Unauthorized
                is HeadlessClientError.CrossOriginRedirectRefused ->
                    throw NativeGlobalSearchError.CrossOriginRedirectRefused
                is HeadlessClientError.NotConfigured,
                is HeadlessClientError.InvalidServerUrl,
                -> throw NativeGlobalSearchError.NotConfigured
                else -> throw NativeGlobalSearchError.NetworkError(err.userMessage)
            }
        } catch (err: Exception) {
            throw NativeGlobalSearchError.NetworkError(err.message.orEmpty())
        }
    }

    private fun checkStatus(statusCode: Int, data: ByteArray, featureName: String) {
        if (statusCode in 200..299) return
        val message = NativeGlobalSearchDecoder.extractErrorMessage(data).orEmpty()
        when (statusCode) {
            401 -> throw NativeGlobalSearchError.Unauthorized
            404 -> throw NativeGlobalSearchError.Unsupported(
                message.ifEmpty { "$featureName is not supported on this host." },
            )
            else -> throw NativeGlobalSearchError.ServerError(statusCode = statusCode, detail = message)
        }
    }
}
