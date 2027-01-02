package com.shifamily.pocketagent.core

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.io.BufferedReader
import java.io.InputStreamReader
import kotlin.math.abs
import kotlin.math.ln
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow

// ---- Native Prompt Box Inline Autocomplete Engine (PA-460, Web PA-241..PA-247 & PA-254 Parity) ----
//
// Pure Kotlin/JVM (`:core`, zero Android framework dependencies).
// Priority order (exact match with `apps/web/src/agent/inline-completion.ts`):
// 1. Empty-box / prefix follow-up suggestion (`promptSuggestion`, idle & not dismissed).
// 2. Frecency-ranked whole prompt-history entry (min 3 non-blank chars).
// 3. Model-free local prediction:
//    - Mid-word: project/session vocabulary -> n-gram mid-word/next-word -> optional English dictionary.
//    - Trailing horizontal space: 1-3 word n-gram prediction.
// 4. Async model continuation (`POST /api/complete`) strictly when local layers return null.

enum class NativeAutocompleteSource(val wireValue: String) {
    SUGGESTION("suggestion"),
    HISTORY("history"),
    NGRAM("ngram"),
    VOCABULARY("vocabulary"),
    DICTIONARY("dictionary"),
    MODEL("model"),
}

enum class NativeAutocompleteDevice(val wireValue: String) {
    DESKTOP("desktop"),
    TABLET("tablet"),
    PHONE("phone"),
}

enum class NativeAutocompleteContextLevel(val wireValue: String) {
    BASIC("basic"),
    RICH("rich");

    companion object {
        fun parse(raw: String?): NativeAutocompleteContextLevel =
            if (raw == "rich") RICH else BASIC
    }
}

enum class NativePromptCompletionWireMode(val wireValue: String) {
    COMPLETIONS("completions"),
    CHAT_COMPLETIONS("chat-completions"),
    GEMINI("gemini");

    companion object {
        fun parse(raw: String?): NativePromptCompletionWireMode? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

data class NativePromptHistoryEntry(
    val serverId: Long? = null,
    val text: String,
    val createdAtMs: Long = System.currentTimeMillis(),
    val lastUsedAtMs: Long = createdAtMs,
    val useCount: Int = 1,
) {
    val stableId: String
        get() = if (serverId != null) "srv:$serverId" else "local:$text"

    companion object {
        fun parse(obj: JsonObject): NativePromptHistoryEntry? {
            val text = (obj["text"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
                ?.takeIf { it.isNotEmpty() } ?: return null
            val now = System.currentTimeMillis()
            val id = (obj["id"] as? JsonPrimitive)?.longOrNull
            val createdAt = (obj["createdAt"] as? JsonPrimitive)?.longOrNull ?: now
            val lastUsedAt = (obj["lastUsedAt"] as? JsonPrimitive)?.longOrNull ?: createdAt
            val useCount = max(1, (obj["useCount"] as? JsonPrimitive)?.intOrNull ?: 1)
            return NativePromptHistoryEntry(
                serverId = id,
                text = text,
                createdAtMs = createdAt,
                lastUsedAtMs = lastUsedAt,
                useCount = useCount,
            )
        }
    }
}

data class NativePromptHistoryScopeTarget(
    val scope: String? = null,
    val sessionId: String? = null,
    val chatId: String? = null,
    val projectPath: String? = null,
) {
    val isEmpty: Boolean
        get() = scope == null && sessionId == null && chatId == null && projectPath == null

    val cacheKey: String
        get() = when {
            !scope.isNullOrEmpty() -> scope
            !projectPath.isNullOrEmpty() -> "code:${NativePromptHistoryScope.normalizeWorkspacePath(projectPath)}"
            !sessionId.isNullOrEmpty() -> "session:$sessionId"
            !chatId.isNullOrEmpty() -> "planner:$chatId"
            else -> "default"
        }
}

object NativePromptHistoryScope {
    const val MAX_ENTRIES: Int = 500
    const val PLANNER_SCOPE: String = "planner"
    const val CODE_SCOPE_PREFIX: String = "code:"

    fun normalizeWorkspacePath(dir: String): String {
        var trimmed = dir.trim()
        while (trimmed.endsWith("/") || trimmed.endsWith("\\")) {
            trimmed = trimmed.dropLast(1)
        }
        val unixIdx = trimmed.indexOf("/.worktrees/")
        if (unixIdx != -1) return trimmed.substring(0, unixIdx)
        val winIdx = trimmed.indexOf("\\.worktrees\\")
        if (winIdx != -1) return trimmed.substring(0, winIdx)
        return trimmed
    }

    fun isAbsoluteProjectPath(path: String): Boolean {
        if (path.startsWith("/")) return true
        return path.length >= 3 &&
            path[0].isLetter() &&
            path[1] == ':' &&
            (path[2] == '/' || path[2] == '\\')
    }

    fun codeScope(cwd: String?): String? {
        if (cwd.isNullOrBlank()) return null
        val normalized = normalizeWorkspacePath(cwd)
        if (normalized.isEmpty() || !isAbsoluteProjectPath(normalized)) return null
        return "$CODE_SCOPE_PREFIX$normalized"
    }

    fun resolveTarget(
        target: FastPathTargetSelection,
        resolvedCwd: String?,
    ): NativePromptHistoryScopeTarget? = when (target) {
        is FastPathTargetSelection.PlannerChat -> NativePromptHistoryScopeTarget(
            scope = PLANNER_SCOPE,
            chatId = target.chatId,
        )
        is FastPathTargetSelection.CodingSession -> {
            val effective = listOf(resolvedCwd, target.cwd)
                .mapNotNull { it?.trim()?.takeIf { s -> s.isNotEmpty() } }
                .firstOrNull()
            val normalized = effective?.let(::normalizeWorkspacePath)
            val scope = normalized?.takeIf(::isAbsoluteProjectPath)?.let { "$CODE_SCOPE_PREFIX$it" }
            NativePromptHistoryScopeTarget(
                scope = scope,
                sessionId = target.sessionId,
                projectPath = normalized,
            )
        }
        is FastPathTargetSelection.Conversation -> {
            val effective = listOf(resolvedCwd, target.cwd)
                .mapNotNull { it?.trim()?.takeIf { s -> s.isNotEmpty() } }
                .firstOrNull()
            val normalized = effective?.let(::normalizeWorkspacePath)?.takeIf { it.isNotEmpty() }
                ?: return null
            val scope = normalized.takeIf(::isAbsoluteProjectPath)?.let { "$CODE_SCOPE_PREFIX$it" }
            NativePromptHistoryScopeTarget(
                scope = scope,
                projectPath = normalized,
            )
        }
        is FastPathTargetSelection.TerminalSession,
        is FastPathTargetSelection.NotesVault,
        is FastPathTargetSelection.DocWorkspace,
        -> null
    }
}

data class NativePromptVocabularyResponse(
    val files: List<String> = emptyList(),
    val branches: List<String> = emptyList(),
) {
    companion object {
        val EMPTY = NativePromptVocabularyResponse()
        private val json = Json { ignoreUnknownKeys = true; isLenient = true }

        fun parse(rawJson: String): NativePromptVocabularyResponse {
            val obj = try {
                json.parseToJsonElement(rawJson) as? JsonObject
            } catch (_: Exception) {
                null
            } ?: return EMPTY
            val files = (obj["files"] as? JsonArray)
                ?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull }
                .orEmpty()
            val branches = (obj["branches"] as? JsonArray)
                ?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull }
                .orEmpty()
            return NativePromptVocabularyResponse(files = files, branches = branches)
        }
    }
}

data class NativePlannerAutocompleteSettings(
    val autocompleteModelId: String? = null,
    val autocompleteContextLevel: NativeAutocompleteContextLevel = NativeAutocompleteContextLevel.BASIC,
    val autocompleteLogText: Boolean = false,
) {
    val normalizedModelId: String? = autocompleteModelId?.trim()?.takeIf { it.isNotEmpty() }
    val isModelAutocompleteEnabled: Boolean get() = normalizedModelId != null

    companion object {
        val DISABLED = NativePlannerAutocompleteSettings()
        private val json = Json { ignoreUnknownKeys = true; isLenient = true }

        fun parse(rawJson: String): NativePlannerAutocompleteSettings {
            val obj = try {
                json.parseToJsonElement(rawJson) as? JsonObject
            } catch (_: Exception) {
                null
            } ?: return DISABLED
            val modelId = (obj["autocompleteModelId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
                ?.trim()?.takeIf { it.isNotEmpty() }
            val contextLevel = NativeAutocompleteContextLevel.parse(
                (obj["autocompleteContextLevel"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull,
            )
            val logText = (obj["autocompleteLogText"] as? JsonPrimitive)?.booleanOrNull ?: false
            return NativePlannerAutocompleteSettings(
                autocompleteModelId = modelId,
                autocompleteContextLevel = contextLevel,
                autocompleteLogText = logText,
            )
        }
    }
}

data class NativePromptCompletionRequest(
    val text: String,
    val scope: String? = null,
    val sessionId: String? = null,
    val chatId: String? = null,
    val projectPath: String? = null,
    val lastAssistantReply: String? = null,
    val recentPrompts: List<String>? = null,
    val recentUserPrompts: List<String>? = null,
    val touchedFiles: List<String>? = null,
    val warmup: Boolean? = null,
    val device: NativeAutocompleteDevice? = null,
) {
    fun toJsonObject(): JsonObject = buildJsonObject {
        put("text", text)
        if (!scope.isNullOrEmpty()) put("scope", scope)
        if (!sessionId.isNullOrEmpty()) put("sessionId", sessionId)
        if (!chatId.isNullOrEmpty()) put("chatId", chatId)
        if (!projectPath.isNullOrEmpty()) put("projectPath", projectPath)
        if (!lastAssistantReply.isNullOrEmpty()) put("lastAssistantReply", lastAssistantReply)
        if (!recentPrompts.isNullOrEmpty()) {
            put("recentPrompts", buildJsonArray { recentPrompts.forEach { add(JsonPrimitive(it)) } })
        }
        if (!recentUserPrompts.isNullOrEmpty()) {
            put("recentUserPrompts", buildJsonArray { recentUserPrompts.forEach { add(JsonPrimitive(it)) } })
        }
        if (!touchedFiles.isNullOrEmpty()) {
            put("touchedFiles", buildJsonArray { touchedFiles.forEach { add(JsonPrimitive(it)) } })
        }
        if (warmup == true) put("warmup", true)
        if (device != null) put("device", device.wireValue)
    }
}

data class NativePromptCompletionResponse(
    val completion: String = "",
    val latencyMs: Int? = null,
    val wireMode: NativePromptCompletionWireMode? = null,
    val requestId: String? = null,
    val modelId: String? = null,
    val contextLevel: NativeAutocompleteContextLevel? = null,
) {
    companion object {
        val EMPTY = NativePromptCompletionResponse()
        private val json = Json { ignoreUnknownKeys = true; isLenient = true }

        fun parse(rawJson: String): NativePromptCompletionResponse {
            val obj = try {
                json.parseToJsonElement(rawJson) as? JsonObject
            } catch (_: Exception) {
                null
            } ?: return EMPTY
            val completion = (obj["completion"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull.orEmpty()
            val latencyMs = (obj["latencyMs"] as? JsonPrimitive)?.intOrNull
            val wireMode = NativePromptCompletionWireMode.parse(
                (obj["wireMode"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull,
            )
            val requestId = (obj["requestId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
            val modelId = (obj["modelId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
            val contextLevel = (obj["contextLevel"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
                ?.let { NativeAutocompleteContextLevel.parse(it) }
            return NativePromptCompletionResponse(
                completion = completion,
                latencyMs = latencyMs,
                wireMode = wireMode,
                requestId = requestId,
                modelId = modelId,
                contextLevel = contextLevel,
            )
        }
    }
}

data class NativePendingModelCompletion(
    val baseText: String,
    val remainder: String,
    val requestId: String? = null,
    val modelId: String? = null,
    val wireMode: NativePromptCompletionWireMode? = null,
    val latencyMs: Int? = null,
    val contextLevel: NativeAutocompleteContextLevel? = null,
)

data class NativeInlineCompletion(
    val fullText: String,
    val remainder: String,
    val displayRemainder: String,
    val source: NativeAutocompleteSource,
    val multiline: Boolean,
    val requestId: String? = null,
    val modelId: String? = null,
    val wireMode: NativePromptCompletionWireMode? = null,
    val latencyMs: Int? = null,
    val contextLevel: NativeAutocompleteContextLevel? = null,
)

data class NativeInlineCompletionCaret(
    val selectionStart: Int,
    val selectionEnd: Int,
) {
    fun isCollapsedAtEnd(text: String): Boolean =
        selectionStart == text.length && selectionEnd == text.length

    companion object {
        fun collapsedAtEnd(text: String): NativeInlineCompletionCaret =
            NativeInlineCompletionCaret(text.length, text.length)
    }
}

data class NativeInlineCompletionOptions(
    val busy: Boolean = false,
    val disabled: Boolean = false,
    val isLocked: Boolean = false,
    val isComposing: Boolean = false,
    val pickerOpen: Boolean = false,
    val mentionOpen: Boolean = false,
    val historyPickerOpen: Boolean = false,
    val isVoiceRecording: Boolean = false,
    val isTranscribing: Boolean = false,
    val dismissed: Boolean = false,
    val suggestionDismissed: Boolean = false,
    val ngramTable: NativeNgramTable? = null,
    val vocabulary: NativeCompletionVocabulary? = null,
    val wordDictionary: NativeWordDictionary? = null,
    val modelCompletion: NativePendingModelCompletion? = null,
    val nowMs: Long? = null,
)

enum class NativeInlineCompletionKey {
    TAB,
    ARROW_RIGHT,
    ESCAPE,
    OTHER,
}

data class NativeInlineCompletionKeyEvent(
    val key: NativeInlineCompletionKey,
    val shift: Boolean = false,
    val ctrl: Boolean = false,
    val alt: Boolean = false,
    val meta: Boolean = false,
)

enum class NativeInlineCompletionKeyAction {
    ACCEPT_ALL,
    ACCEPT_WORD,
    DISMISS,
}

// ---- Layer 2: Frecency Scorer (`apps/web/src/agent/frecency.ts`) ----

object NativeFrecencyScorer {
    const val HALF_LIFE_MS: Double = 7.0 * 24.0 * 60.0 * 60.0 * 1000.0
    const val SCORE_TIE_EPSILON: Double = 1e-12
    private val LN2 = ln(2.0)

    fun score(
        useCount: Int,
        lastUsedAtMs: Long,
        nowMs: Long = System.currentTimeMillis(),
        halfLifeMs: Double = HALF_LIFE_MS,
    ): Double {
        val count = max(1, useCount).toDouble()
        val ageMs = max(0L, nowMs - lastUsedAtMs).toDouble()
        val decay = if (halfLifeMs > 0.0) 0.5.pow(ageMs / halfLifeMs) else 1.0
        return (ln(count + 1.0) / LN2) * decay
    }

    fun rankByFrecency(
        entries: List<NativePromptHistoryEntry>,
        nowMs: Long = System.currentTimeMillis(),
        halfLifeMs: Double = HALF_LIFE_MS,
    ): List<NativePromptHistoryEntry> {
        data class Decorated(val entry: NativePromptHistoryEntry, val index: Int, val score: Double)
        return entries.mapIndexed { idx, entry ->
            Decorated(entry, idx, score(entry.useCount, entry.lastUsedAtMs, nowMs, halfLifeMs))
        }.sortedWith { a, b ->
            val diff = b.score - a.score
            when {
                abs(diff) > SCORE_TIE_EPSILON -> if (diff > 0) 1 else -1
                a.entry.lastUsedAtMs != b.entry.lastUsedAtMs -> b.entry.lastUsedAtMs.compareTo(a.entry.lastUsedAtMs)
                else -> a.index.compareTo(b.index)
            }
        }.map { it.entry }
    }

    fun findBestMatch(
        history: List<NativePromptHistoryEntry>,
        typedText: String,
        nowMs: Long = System.currentTimeMillis(),
        halfLifeMs: Double = HALF_LIFE_MS,
    ): String? {
        val lowerTyped = typedText.lowercase()
        val typedLen = typedText.length

        var bestText: String? = null
        var bestScore = -1.0
        var bestLastUsed = Long.MIN_VALUE
        var bestIndex = Int.MAX_VALUE

        for (i in history.indices) {
            val entry = history[i]
            val candidate = entry.text
            if (candidate.length <= typedLen || !candidate.lowercase().startsWith(lowerTyped)) {
                continue
            }
            val s = score(entry.useCount, entry.lastUsedAtMs, nowMs, halfLifeMs)
            val betterScore = (s - bestScore) > SCORE_TIE_EPSILON
            val tiedScore = abs(s - bestScore) <= SCORE_TIE_EPSILON
            val betterRecency = tiedScore && (
                entry.lastUsedAtMs > bestLastUsed ||
                    (entry.lastUsedAtMs == bestLastUsed && i < bestIndex)
                )
            if (bestText == null || betterScore || betterRecency) {
                bestText = candidate
                bestScore = s
                bestLastUsed = entry.lastUsedAtMs
                bestIndex = i
            }
        }
        return bestText
    }

    fun filterRecentPrompts(
        entries: List<NativePromptHistoryEntry>,
        query: String,
    ): List<NativePromptHistoryEntry> {
        val needle = query.trim().lowercase()
        if (needle.isEmpty()) return entries
        return entries.filter { it.text.lowercase().contains(needle) }
    }
}

// ---- Layer 3a: N-gram Next-Word Predictor (`apps/web/src/agent/ngram.ts`) ----

data class NativeNgramBestContinuation(
    val word: String,
    val lower: String,
    val count: Int,
    val total: Int,
    val share: Double,
)

data class NativeNgramTable(
    val bigrams: Map<String, NativeNgramBestContinuation> = emptyMap(),
    val trigrams: Map<String, NativeNgramBestContinuation> = emptyMap(),
    val entryCount: Int = 0,
    val tokenCount: Int = 0,
    val minCount: Int = DEFAULT_MIN_COUNT,
    val minShare: Double = DEFAULT_MIN_SHARE,
) {
    companion object {
        const val DEFAULT_MIN_COUNT: Int = 2
        const val DEFAULT_MIN_SHARE: Double = 0.6
        const val DEFAULT_MAX_PREDICT_WORDS: Int = 3
        const val DEFAULT_MAX_TOKENS_PER_ENTRY: Int = 200
        val EMPTY = NativeNgramTable()
    }
}

object NativeNgramPredictor {
    private class WordCountBucket(
        var count: Int,
        var word: String,
        var wordWeight: Int,
    )

    fun tokenizePromptLines(
        text: String,
        maxTokens: Int = NativeNgramTable.DEFAULT_MAX_TOKENS_PER_ENTRY,
    ): List<List<String>> {
        if (text.isEmpty() || maxTokens <= 0) return emptyList()
        val lines = mutableListOf<List<String>>()
        var remaining = maxTokens
        var lineStart = 0
        val len = text.length

        for (i in 0..len) {
            if (remaining <= 0) break
            val isEnd = i == len || text[i] == '\n' || text[i] == '\r'
            if (!isEnd) continue

            if (i > lineStart) {
                val tokens = mutableListOf<String>()
                var tokStart = -1
                for (j in lineStart..i) {
                    if (remaining <= 0) break
                    val ch = if (j < i) text[j].code else 32
                    val isSpace = ch == 32 || ch == 9 || ch == 160 || ch == 12 || ch == 11
                    if (isSpace) {
                        if (tokStart != -1) {
                            tokens.add(text.substring(tokStart, j))
                            remaining -= 1
                            tokStart = -1
                        }
                    } else if (tokStart == -1) {
                        tokStart = j
                    }
                }
                if (tokens.isNotEmpty()) lines.add(tokens)
            }
            lineStart = i + 1
        }
        return lines
    }

    fun buildTable(
        entries: List<NativePromptHistoryEntry>,
        minCount: Int = NativeNgramTable.DEFAULT_MIN_COUNT,
        minShare: Double = NativeNgramTable.DEFAULT_MIN_SHARE,
        maxTokensPerEntry: Int = NativeNgramTable.DEFAULT_MAX_TOKENS_PER_ENTRY,
    ): NativeNgramTable {
        val rawBigrams = HashMap<String, HashMap<String, WordCountBucket>>()
        val rawTrigrams = HashMap<String, HashMap<String, WordCountBucket>>()
        var tokenCount = 0

        fun record(
            map: HashMap<String, HashMap<String, WordCountBucket>>,
            key: String,
            nextRaw: String,
            nextLower: String,
            weight: Int,
        ) {
            val inner = map.getOrPut(key) { HashMap() }
            val existing = inner[nextLower]
            if (existing == null) {
                inner[nextLower] = WordCountBucket(weight, nextRaw, weight)
            } else {
                existing.count += weight
                if (weight > existing.wordWeight) {
                    existing.word = nextRaw
                    existing.wordWeight = weight
                }
            }
        }

        fun finalize(raw: HashMap<String, HashMap<String, WordCountBucket>>): Map<String, NativeNgramBestContinuation> {
            val out = HashMap<String, NativeNgramBestContinuation>(raw.size)
            for ((key, inner) in raw) {
                var total = 0
                var bestLower = ""
                var bestBucket: WordCountBucket? = null
                for ((lower, bucket) in inner) {
                    total += bucket.count
                    if (bestBucket == null || bucket.count > bestBucket.count) {
                        bestBucket = bucket
                        bestLower = lower
                    }
                }
                val winner = bestBucket ?: continue
                if (total == 0 || winner.count < minCount) continue
                val share = winner.count.toDouble() / total.toDouble()
                if (share < minShare) continue
                out[key] = NativeNgramBestContinuation(
                    word = winner.word,
                    lower = bestLower,
                    count = winner.count,
                    total = total,
                    share = share,
                )
            }
            return out
        }

        for (entry in entries) {
            val weight = max(1, entry.useCount)
            val lines = tokenizePromptLines(entry.text, maxTokensPerEntry)
            for (tokens in lines) {
                val len = tokens.size
                tokenCount += len
                if (len < 3) continue
                val lowers = tokens.map { it.lowercase() }
                for (i in 2 until len) {
                    val nextRaw = tokens[i]
                    val nextLower = lowers[i]
                    record(rawBigrams, "${lowers[i - 2]}\u0000${lowers[i - 1]}", nextRaw, nextLower, weight)
                    if (i >= 3) {
                        record(
                            rawTrigrams,
                            "${lowers[i - 3]}\u0000${lowers[i - 2]}\u0000${lowers[i - 1]}",
                            nextRaw,
                            nextLower,
                            weight,
                        )
                    }
                }
            }
        }

        return NativeNgramTable(
            bigrams = finalize(rawBigrams),
            trigrams = finalize(rawTrigrams),
            entryCount = entries.size,
            tokenCount = tokenCount,
            minCount = minCount,
            minShare = minShare,
        )
    }

    fun predictNextWords(
        table: NativeNgramTable,
        contextWords: List<String>,
        maxWords: Int = NativeNgramTable.DEFAULT_MAX_PREDICT_WORDS,
        prefixFilter: String? = null,
    ): List<String>? {
        if (contextWords.size < 2) return null
        if (table.bigrams.isEmpty() && table.trigrams.isEmpty()) return null

        val boundedMax = max(1, min(maxWords, 3))
        val prefixLower = prefixFilter?.takeIf { it.isNotEmpty() }?.lowercase()

        val start = max(0, contextWords.size - 3)
        val ctx = MutableList(contextWords.size - start) { idx -> contextWords[start + idx].lowercase() }
        val predicted = mutableListOf<String>()

        for (step in 0 until boundedMax) {
            val hit = lookupBestContinuation(table, ctx) ?: break
            if (step == 0 && prefixLower != null) {
                if (!hit.lower.startsWith(prefixLower) || hit.word.length <= prefixLower.length) {
                    return null
                }
            }
            if (step > 0 && hit.lower == ctx.lastOrNull()) break
            predicted.add(hit.word)
            ctx.add(hit.lower)
        }
        return predicted.ifEmpty { null }
    }

    fun trailingLineWords(text: String): List<String> {
        val lastNl = max(text.lastIndexOf('\n'), text.lastIndexOf('\r'))
        val line = if (lastNl == -1) text else text.substring(lastNl + 1)
        val trimmed = line.trim()
        if (trimmed.isEmpty()) return emptyList()
        return trimmed.split(Regex("\\s+"))
    }

    private fun lookupBestContinuation(
        table: NativeNgramTable,
        ctx: List<String>,
    ): NativeNgramBestContinuation? {
        val len = ctx.size
        if (len >= 3) {
            table.trigrams["${ctx[len - 3]}\u0000${ctx[len - 2]}\u0000${ctx[len - 1]}"]?.let { return it }
        }
        if (len >= 2) {
            table.bigrams["${ctx[len - 2]}\u0000${ctx[len - 1]}"]?.let { return it }
        }
        return null
    }
}

// ---- Layer 3b: Project & Session Vocabulary (`apps/web/src/agent/vocabulary.ts`) ----

enum class NativeVocabularyKind(val wireValue: String) {
    SESSION_FILE("session_file"),
    PROJECT_FILE("project_file"),
    SYMBOL("symbol"),
    JIRA_KEY("jira_key"),
    BRANCH("branch"),
    COMMAND("command"),
}

data class NativeVocabularyEntry(
    val value: String,
    val lower: String,
    val kind: NativeVocabularyKind,
    val priority: Int,
)

data class NativeCompletionVocabulary(
    val entries: List<NativeVocabularyEntry> = emptyList(),
    val byPrefix2: Map<String, List<NativeVocabularyEntry>> = emptyMap(),
) {
    companion object {
        val EMPTY = NativeCompletionVocabulary()
    }
}

data class NativeVocabularySources(
    val projectFiles: List<String> = emptyList(),
    val sessionFiles: List<String> = emptyList(),
    val symbols: List<String> = emptyList(),
    val branches: List<String> = emptyList(),
    val jiraKeys: List<String> = emptyList(),
    val commands: List<NativeSlashCommandInfo> = emptyList(),
)

data class NativeExtractedTranscriptVocabulary(
    val files: List<String> = emptyList(),
    val symbols: List<String> = emptyList(),
    val jiraKeys: List<String> = emptyList(),
    val branches: List<String> = emptyList(),
) {
    companion object {
        val EMPTY = NativeExtractedTranscriptVocabulary()
    }
}

object NativeVocabularyBuilder {
    const val MIN_PREFIX_CHARS: Int = 3

    private const val PRIORITY_SESSION_BASENAME = 60
    private const val PRIORITY_JIRA_KEY = 55
    private const val PRIORITY_BRANCH = 52
    private const val PRIORITY_COMMAND = 50
    private const val PRIORITY_SYMBOL = 45
    private const val PRIORITY_PROJECT_BASENAME = 40
    private const val PRIORITY_SESSION_PATH = 35
    private const val PRIORITY_COMMAND_TERMINAL_ONLY = 30
    private const val PRIORITY_PROJECT_PATH = 25

    private const val MAX_TOOL_ITEMS_SCANNED = 60
    private const val MAX_TEXT_ITEMS_SCANNED = 40
    private const val MAX_CHARS_PER_TOOL_FIELD = 4_000
    private const val MAX_EXTRACTED_SYMBOLS = 400

    private val COMMON_ENGLISH_STOPWORDS = setOf(
        "the", "and", "for", "are", "but", "not", "you", "all", "can", "had",
        "her", "was", "one", "our", "out", "has", "his", "how", "its", "may",
        "new", "now", "old", "see", "two", "way", "who", "did", "get", "let",
        "put", "say", "she", "too", "use", "with", "this", "that", "from", "have",
        "they", "will", "what", "when", "make", "like", "just", "into", "over", "such",
        "only", "come", "than", "then", "them", "some", "also", "more", "very", "your",
        "been", "were", "does", "done", "here", "there", "where", "which", "about", "after",
        "before", "could", "would", "should", "please",
    )

    private val JIRA_KEY_RE = Regex("""\b([A-Z][A-Z0-9]{1,9}-\d{1,6})\b""")
    private val BRANCH_JIRA_RE = Regex("""(?:^|[/\-_])([a-z]{2,10}-\d{1,6})(?:$|[/\-_])""", RegexOption.IGNORE_CASE)
    private val PREFIXED_BRANCH_RE = Regex("""\b((?:epic|feat|feature|fix|bugfix|hotfix|chore|docs|refactor|release|ci|test)/[A-Za-z0-9._/-]{2,60})\b""")
    private val GIT_BRANCH_CMD_RE = Regex("""\bgit\s+(?:checkout(?:\s+-b)?|switch(?:\s+-c)?|merge|rebase|branch\s+-[dDmM])\s+([A-Za-z0-9._/-]{2,80})""")
    private val DECLARATION_SYMBOL_RE = Regex("""\b(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|var|enum|def|fn|struct|trait|impl|fun|object)\s+([A-Za-z_${'$'}][A-Za-z0-9_${'$'}]{3,64})\b""")
    private val IDENTIFIER_SYMBOL_RE = Regex("""\b([A-Za-z_${'$'}][A-Za-z0-9_${'$'}]{3,64})\b""")
    private val TRAILING_TOKEN_RE = Regex("""([^\s()\[\]{}'"`,;<>]+)$""")

    private fun basenameOf(filePath: String): String {
        val norm = filePath.replace('\\', '/').trimEnd('/')
        val idx = norm.lastIndexOf('/')
        return if (idx == -1) norm else norm.substring(idx + 1)
    }

    private fun normalizeRelativeFilePath(filePath: String, cwd: String?): String {
        var clean = filePath.trim().replace('\\', '/')
        if (clean.startsWith("./")) clean = clean.substring(2)
        if (clean.isEmpty()) return ""
        if (!cwd.isNullOrBlank()) {
            val cleanCwd = cwd.trim().replace('\\', '/').trimEnd('/')
            if (cleanCwd.isNotEmpty() && clean.startsWith("$cleanCwd/")) {
                return clean.substring(cleanCwd.length + 1)
            }
        }
        return clean
    }

    private fun isInterestingSymbol(token: String): Boolean {
        if (token.length < 4 || token.length > 64) return false
        var hasLower = false
        var hasUpper = false
        var hasUnderscore = false
        var hasLowerToUpper = false
        var upperRun = 0
        var hasMultiUpperToLower = false
        var prevWasLower = false

        for (ch in token) {
            when {
                ch in 'a'..'z' -> {
                    hasLower = true
                    if (upperRun >= 2) hasMultiUpperToLower = true
                    upperRun = 0
                    prevWasLower = true
                }
                ch in 'A'..'Z' -> {
                    hasUpper = true
                    if (prevWasLower) hasLowerToUpper = true
                    upperRun += 1
                    prevWasLower = false
                }
                else -> {
                    if (ch == '_') hasUnderscore = true
                    upperRun = 0
                    prevWasLower = false
                }
            }
        }
        if (hasUnderscore && (hasLower || hasUpper)) return true
        if (hasLower && hasUpper) return hasLowerToUpper || hasMultiUpperToLower
        return false
    }

    fun extractJiraKeys(text: String): List<String> {
        if (text.isEmpty()) return emptyList()
        val seen = LinkedHashSet<String>()
        for (m in JIRA_KEY_RE.findAll(text)) {
            seen.add(m.groupValues[1])
        }
        return seen.toList()
    }

    fun extractJiraKeysFromBranch(branch: String): List<String> {
        if (branch.isEmpty()) return emptyList()
        val seen = LinkedHashSet<String>()
        for (m in BRANCH_JIRA_RE.findAll(branch)) {
            seen.add(m.groupValues[1].uppercase())
        }
        return seen.toList()
    }

    fun extractBranchNames(text: String): List<String> {
        if (text.isEmpty()) return emptyList()
        val seen = LinkedHashSet<String>()
        for (m in GIT_BRANCH_CMD_RE.findAll(text)) {
            val branch = m.groupValues[1]
            if (!branch.startsWith("-")) seen.add(branch)
        }
        for (m in PREFIXED_BRANCH_RE.findAll(text)) {
            seen.add(m.groupValues[1])
        }
        return seen.toList()
    }

    fun extractSymbols(text: String, limit: Int = 120): List<String> {
        if (text.isEmpty() || limit <= 0) return emptyList()
        val slice = if (text.length > MAX_CHARS_PER_TOOL_FIELD) text.substring(0, MAX_CHARS_PER_TOOL_FIELD) else text
        val seen = LinkedHashSet<String>()

        for (m in DECLARATION_SYMBOL_RE.findAll(slice)) {
            seen.add(m.groupValues[1])
            if (seen.size >= limit) return seen.toList()
        }
        for (m in IDENTIFIER_SYMBOL_RE.findAll(slice)) {
            val sym = m.groupValues[1]
            if (isInterestingSymbol(sym)) {
                seen.add(sym)
                if (seen.size >= limit) return seen.toList()
            }
        }
        return seen.toList()
    }

    fun extractTranscriptVocabulary(
        timeline: List<NativeChatTimelineItem>,
        touchedFiles: List<String> = emptyList(),
        cwd: String? = null,
    ): NativeExtractedTranscriptVocabulary {
        val fileSet = LinkedHashSet<String>()
        val symbolSet = LinkedHashSet<String>()
        val jiraSet = LinkedHashSet<String>()
        val branchSet = LinkedHashSet<String>()

        fun addFile(raw: String) {
            val rel = normalizeRelativeFilePath(raw, cwd)
            if (rel.isNotEmpty()) fileSet.add(rel)
        }
        fun addJira(text: String) {
            jiraSet.addAll(extractJiraKeys(text))
        }
        fun addBranches(text: String) {
            for (b in extractBranchNames(text)) {
                branchSet.add(b)
                jiraSet.addAll(extractJiraKeysFromBranch(b))
            }
        }
        fun addSymbols(text: String, maxAdd: Int) {
            if (symbolSet.size >= MAX_EXTRACTED_SYMBOLS) return
            val remaining = min(maxAdd, MAX_EXTRACTED_SYMBOLS - symbolSet.size)
            symbolSet.addAll(extractSymbols(text, remaining))
        }

        touchedFiles.forEach(::addFile)

        var toolCount = 0
        var textCount = 0
        for (i in timeline.indices.reversed()) {
            when (val item = timeline[i]) {
                is NativeChatTimelineItem.ToolCall -> {
                    if (toolCount >= MAX_TOOL_ITEMS_SCANNED) continue
                    toolCount += 1
                    val tool = item.tool
                    tool.filePath?.takeIf { it.isNotEmpty() }?.let(::addFile)
                    if (tool.summary.isNotEmpty()) {
                        addJira(tool.summary)
                        addBranches(tool.summary)
                    }
                    tool.inputPreview?.takeIf { it.isNotEmpty() }?.let { preview ->
                        addJira(preview)
                        addBranches(preview)
                        addSymbols(preview, MAX_EXTRACTED_SYMBOLS)
                    }
                    tool.outputPreview?.takeIf { it.isNotEmpty() }?.let { output ->
                        val sample = if (output.length > MAX_CHARS_PER_TOOL_FIELD) {
                            output.substring(0, MAX_CHARS_PER_TOOL_FIELD)
                        } else {
                            output
                        }
                        addJira(sample)
                        addBranches(sample)
                        addSymbols(sample, 80)
                    }
                }
                is NativeChatTimelineItem.Message -> {
                    if (textCount >= MAX_TEXT_ITEMS_SCANNED) continue
                    textCount += 1
                    val sample = if (item.text.length > MAX_CHARS_PER_TOOL_FIELD) {
                        item.text.substring(0, MAX_CHARS_PER_TOOL_FIELD)
                    } else {
                        item.text
                    }
                    addJira(sample)
                    addBranches(sample)
                }
                is NativeChatTimelineItem.Thinking,
                is NativeChatTimelineItem.BrowserHelp,
                is NativeChatTimelineItem.Notice,
                is NativeChatTimelineItem.TurnFooter,
                -> Unit
            }
        }

        return NativeExtractedTranscriptVocabulary(
            files = fileSet.toList(),
            symbols = symbolSet.toList(),
            jiraKeys = jiraSet.toList(),
            branches = branchSet.toList(),
        )
    }

    fun build(sources: NativeVocabularySources): NativeCompletionVocabulary {
        val bestByValue = LinkedHashMap<String, NativeVocabularyEntry>()

        fun add(rawValue: String, kind: NativeVocabularyKind, priority: Int) {
            val value = rawValue.trim()
            if (value.length < MIN_PREFIX_CHARS + 1) return
            val existing = bestByValue[value]
            if (existing != null && existing.priority >= priority) return
            bestByValue[value] = NativeVocabularyEntry(
                value = value,
                lower = value.lowercase(),
                kind = kind,
                priority = priority,
            )
        }

        for (raw in sources.sessionFiles) {
            val norm = raw.trim().replace('\\', '/').removePrefix("./")
            if (norm.isEmpty()) continue
            val base = basenameOf(norm)
            if (base.isNotEmpty()) add(base, NativeVocabularyKind.SESSION_FILE, PRIORITY_SESSION_BASENAME)
            if ('/' in norm) add(norm, NativeVocabularyKind.SESSION_FILE, PRIORITY_SESSION_PATH)
        }

        for (raw in sources.projectFiles) {
            val norm = raw.trim().replace('\\', '/').removePrefix("./")
            if (norm.isEmpty()) continue
            val base = basenameOf(norm)
            if (base.isNotEmpty()) add(base, NativeVocabularyKind.PROJECT_FILE, PRIORITY_PROJECT_BASENAME)
            if ('/' in norm) add(norm, NativeVocabularyKind.PROJECT_FILE, PRIORITY_PROJECT_PATH)
        }

        sources.symbols.forEach { add(it, NativeVocabularyKind.SYMBOL, PRIORITY_SYMBOL) }
        sources.jiraKeys.forEach { add(it, NativeVocabularyKind.JIRA_KEY, PRIORITY_JIRA_KEY) }
        for (branch in sources.branches) {
            add(branch, NativeVocabularyKind.BRANCH, PRIORITY_BRANCH)
            extractJiraKeysFromBranch(branch).forEach { key ->
                add(key, NativeVocabularyKind.JIRA_KEY, PRIORITY_JIRA_KEY - 1)
            }
        }
        for (cmd in sources.commands) {
            val prio = if (cmd.isTerminalOnly) PRIORITY_COMMAND_TERMINAL_ONLY else PRIORITY_COMMAND
            add("/${cmd.name}", NativeVocabularyKind.COMMAND, prio)
            cmd.aliases.forEach { alias -> add("/$alias", NativeVocabularyKind.COMMAND, prio - 1) }
        }

        val entries = bestByValue.values.toList()
        val byPrefix2 = HashMap<String, MutableList<NativeVocabularyEntry>>()
        for (entry in entries) {
            byPrefix2.getOrPut(entry.lower.substring(0, 2)) { mutableListOf() }.add(entry)
        }
        return NativeCompletionVocabulary(entries = entries, byPrefix2 = byPrefix2)
    }

    fun extractTrailingToken(text: String): String {
        if (text.isEmpty()) return ""
        val last = text[text.length - 1].code
        if (last == 32 || last == 9 || last == 10 || last == 13) return ""
        return TRAILING_TOKEN_RE.find(text)?.groupValues?.getOrNull(1).orEmpty()
    }

    fun matchToken(token: String, vocabulary: NativeCompletionVocabulary?): NativeVocabularyEntry? {
        if (vocabulary == null || token.length < MIN_PREFIX_CHARS) return null
        if (token.startsWith("@")) return null

        val lower = token.lowercase()
        if (token == lower && lower in COMMON_ENGLISH_STOPWORDS) return null

        val bucket = vocabulary.byPrefix2[lower.substring(0, 2)] ?: return null
        if (bucket.isEmpty()) return null

        val tokenLen = token.length
        var best: NativeVocabularyEntry? = null
        var bestExactCase = false

        for (entry in bucket) {
            if (entry.value.length <= tokenLen || !entry.lower.startsWith(lower)) continue
            val exactCase = entry.value.startsWith(token)
            val current = best
            if (current == null) {
                best = entry
                bestExactCase = exactCase
                continue
            }
            if (exactCase != bestExactCase) {
                if (exactCase) {
                    best = entry
                    bestExactCase = true
                }
                continue
            }
            if (entry.priority != current.priority) {
                if (entry.priority > current.priority) {
                    best = entry
                    bestExactCase = exactCase
                }
                continue
            }
            if (entry.value.length != current.value.length) {
                if (entry.value.length < current.value.length) {
                    best = entry
                    bestExactCase = exactCase
                }
                continue
            }
            if (entry.value < current.value) {
                best = entry
                bestExactCase = exactCase
            }
        }
        return best
    }
}

// ---- Layer 4: Bundled English Word Dictionary (`apps/web/src/agent/dictionary.ts`) ----

data class NativeDictionaryEntry(
    val word: String,
    val score: Double,
    val personal: Boolean,
)

class NativeBaseWordDictionary(words: List<String>) {
    val size: Int
    val byPrefix2: Map<String, List<NativeDictionaryEntry>>
    val scoreByWord: Map<String, Double>

    init {
        val buckets = HashMap<String, MutableList<NativeDictionaryEntry>>()
        val scores = HashMap<String, Double>(words.size)
        for (i in words.indices) {
            val word = words[i].trim()
            if (word.length < NativeWordDictionaryEngine.MIN_WORD_CHARS || scores.containsKey(word)) {
                continue
            }
            val entry = NativeDictionaryEntry(word = word, score = (i + 1).toDouble(), personal = false)
            scores[word] = entry.score
            buckets.getOrPut(word.substring(0, 2)) { mutableListOf() }.add(entry)
        }
        val comparator = compareBy<NativeDictionaryEntry> { it.score }.thenBy { it.word }
        for (list in buckets.values) {
            list.sortWith(comparator)
        }
        this.size = scores.size
        this.byPrefix2 = buckets
        this.scoreByWord = scores
    }
}

class NativeWordDictionary(
    val base: NativeBaseWordDictionary,
    val personalBuckets: Map<String, List<NativeDictionaryEntry>> = emptyMap(),
    val personalScores: Map<String, Double> = emptyMap(),
    addedWords: Int = 0,
) {
    val size: Int = base.size + addedWords

    fun bucket(prefix2: String): List<NativeDictionaryEntry>? =
        personalBuckets[prefix2] ?: base.byPrefix2[prefix2]

    fun score(lower: String): Double? =
        personalScores[lower] ?: base.scoreByWord[lower]
}

object NativeWordDictionaryEngine {
    const val MIN_PREFIX_CHARS: Int = 3
    const val MIN_WORD_CHARS: Int = 4
    const val COMPLETE_WORD_RANK: Double = 2500.0
    const val MIN_SCORE_RATIO: Double = 1.5
    const val MIN_SCORE_RATIO_LONG: Double = 1.2
    const val LONG_PREFIX_CHARS: Int = 5
    const val MIN_PERSONAL_WORD_COUNT: Int = 2
    const val PERSONAL_SCORE_BASE: Double = 100.0

    private val PERSONAL_WORD_RE = Regex("""(?<![A-Za-z0-9_./@#-])([A-Za-z]{4,24})(?![A-Za-z0-9_/@-])""")
    private val EXTRACT_TOKEN_RE = Regex("""(?:^|[\s("'`])([A-Za-z]{3,})$""")

    fun countPersonalWords(texts: Iterable<String>): Map<String, Int> {
        val counts = HashMap<String, Int>()
        for (text in texts) {
            for (m in PERSONAL_WORD_RE.findAll(text)) {
                val raw = m.groupValues[1]
                if (raw.substring(1).any { it.isUpperCase() }) continue
                val word = raw.lowercase()
                counts[word] = (counts[word] ?: 0) + 1
            }
        }
        return counts
    }

    fun buildDictionary(
        base: NativeBaseWordDictionary,
        personalCounts: Map<String, Int>? = null,
    ): NativeWordDictionary {
        if (personalCounts.isNullOrEmpty()) return NativeWordDictionary(base)

        val overridesByPrefix = HashMap<String, HashMap<String, NativeDictionaryEntry>>()
        val personalScores = HashMap<String, Double>()
        var addedWords = 0

        for ((word, count) in personalCounts) {
            if (count < MIN_PERSONAL_WORD_COUNT || word.length < MIN_WORD_CHARS) continue
            val score = PERSONAL_SCORE_BASE / count.toDouble()
            val baseScore = base.scoreByWord[word]
            if (baseScore != null && baseScore <= score) continue
            if (baseScore == null) addedWords += 1
            personalScores[word] = score
            val key = word.substring(0, 2)
            overridesByPrefix.getOrPut(key) { HashMap() }[word] =
                NativeDictionaryEntry(word = word, score = score, personal = true)
        }

        if (personalScores.isEmpty()) return NativeWordDictionary(base)

        val comparator = compareBy<NativeDictionaryEntry> { it.score }.thenBy { it.word }
        val personalBuckets = HashMap<String, List<NativeDictionaryEntry>>(overridesByPrefix.size)
        for ((key, overrides) in overridesByPrefix) {
            val merged = mutableListOf<NativeDictionaryEntry>()
            base.byPrefix2[key]?.forEach { entry ->
                if (!overrides.containsKey(entry.word)) merged.add(entry)
            }
            merged.addAll(overrides.values)
            merged.sortWith(comparator)
            personalBuckets[key] = merged
        }

        return NativeWordDictionary(
            base = base,
            personalBuckets = personalBuckets,
            personalScores = personalScores,
            addedWords = addedWords,
        )
    }

    fun buildDictionary(
        words: List<String>,
        personalCounts: Map<String, Int>? = null,
    ): NativeWordDictionary = buildDictionary(NativeBaseWordDictionary(words), personalCounts)

    fun extractToken(text: String): String {
        val token = EXTRACT_TOKEN_RE.find(text)?.groupValues?.getOrNull(1).orEmpty()
        if (token.isEmpty()) return ""
        if (token.substring(1).any { it.isUpperCase() }) return ""
        return token
    }

    fun matchWord(token: String, dictionary: NativeWordDictionary?): String? {
        if (dictionary == null || token.length < MIN_PREFIX_CHARS) return null
        val lower = token.lowercase()

        val ownScore = dictionary.score(lower)
        if (ownScore != null && ownScore < COMPLETE_WORD_RANK) return null

        val bucket = dictionary.bucket(lower.substring(0, 2)) ?: return null
        if (bucket.isEmpty()) return null

        var best: NativeDictionaryEntry? = null
        var runnerUp: NativeDictionaryEntry? = null
        for (entry in bucket) {
            if (entry.word.length <= lower.length || !entry.word.startsWith(lower)) continue
            if (best == null) {
                best = entry
                continue
            }
            if (entry.word.startsWith(best.word)) continue
            runnerUp = entry
            break
        }
        val winner = best ?: return null
        val second = runnerUp ?: return winner.word
        val ratio = if (lower.length >= LONG_PREFIX_CHARS) MIN_SCORE_RATIO_LONG else MIN_SCORE_RATIO
        return if (second.score >= winner.score * ratio) winner.word else null
    }
}

/**
 * Globally shared, compiled-once lazy loader for the bundled static English dictionary
 * (`english-words.txt` packaged inside `:core` classpath resources). Safe across windows/tabs.
 */
class NativeWordDictionaryCache(
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val wordsLoader: () -> List<String>? = ::loadBundledWordList,
) {
    private val lock = Any()

    @Volatile
    private var cachedBase: NativeBaseWordDictionary? = null
    private var inFlight: Deferred<NativeBaseWordDictionary?>? = null

    fun cachedBaseDictionary(): NativeBaseWordDictionary? = cachedBase

    suspend fun loadBundledBaseDictionary(): NativeBaseWordDictionary? {
        cachedBase?.let { return it }
        val deferred = coroutineScope {
            synchronized(lock) {
                cachedBase?.let { return@synchronized null to it }
                val existing = inFlight
                if (existing != null && existing.isActive) {
                    existing to null
                } else {
                    val created = async(ioDispatcher) {
                        val words = wordsLoader() ?: return@async null
                        if (words.isEmpty()) null else NativeBaseWordDictionary(words)
                    }
                    inFlight = created
                    created to null
                }
            }
        }
        if (deferred.second != null) return deferred.second
        val built = try {
            deferred.first?.await()
        } catch (_: Exception) {
            null
        }
        synchronized(lock) {
            if (built != null) cachedBase = built
            if (inFlight === deferred.first) inFlight = null
        }
        return built
    }

    companion object {
        const val RESOURCE_PATH: String = "/com/shifamily/pocketagent/core/english-words.txt"
        val shared = NativeWordDictionaryCache()

        fun loadBundledWordList(): List<String>? {
            val stream = NativeWordDictionaryCache::class.java.getResourceAsStream(RESOURCE_PATH)
                ?: Thread.currentThread().contextClassLoader
                    ?.getResourceAsStream(RESOURCE_PATH.removePrefix("/"))
                ?: return null
            return stream.use { input ->
                BufferedReader(InputStreamReader(input, Charsets.UTF_8)).use { reader ->
                    reader.readLines().filter { it.isNotBlank() }
                }
            }
        }
    }
}

/** Non-secret device preference controlling optional English dictionary word completion (default ON). */
interface NativeWordCompletionPreferenceStore {
    fun loadEnabled(): Boolean
    fun saveEnabled(enabled: Boolean)

    companion object {
        const val PREF_KEY_WORD_COMPLETION_ENABLED: String = "word_completion_enabled_v1"
    }
}

// ---- 5-Layer Priority Inline Completion Resolver (`apps/web/src/agent/inline-completion.ts`) ----

object NativeInlineCompletionResolver {
    const val MIN_HISTORY_COMPLETION_CHARS: Int = 3
    private val NEXT_WORD_RE = Regex("""^[^\p{L}\p{N}]*[\p{L}\p{N}]+""")

    fun resolve(
        text: String,
        caret: NativeInlineCompletionCaret?,
        history: List<NativePromptHistoryEntry>,
        agentSuggestion: String?,
        options: NativeInlineCompletionOptions = NativeInlineCompletionOptions(),
    ): NativeInlineCompletion? {
        if (options.disabled ||
            options.isLocked ||
            options.isComposing ||
            options.pickerOpen ||
            options.mentionOpen ||
            options.historyPickerOpen ||
            options.isVoiceRecording ||
            options.isTranscribing ||
            options.dismissed
        ) {
            return null
        }

        if (caret != null && !caret.isCollapsedAtEnd(text)) {
            return null
        }

        val lowerTyped = text.lowercase()

        // Priority 1: PA-239 follow-up suggestion (idle, not dismissed, stays alive while typed text is a prefix).
        val trimmedSuggestion = agentSuggestion?.trim().orEmpty()
        if (!options.busy && !options.suggestionDismissed && trimmedSuggestion.isNotEmpty()) {
            if (text.isEmpty()) {
                return buildCompletion(text, trimmedSuggestion, NativeAutocompleteSource.SUGGESTION)
            }
            if (trimmedSuggestion.length > text.length && trimmedSuggestion.lowercase().startsWith(lowerTyped)) {
                return buildCompletion(text, trimmedSuggestion, NativeAutocompleteSource.SUGGESTION)
            }
        }

        // Priority 2: Whole history entry ranked by frecency (min 3 non-blank chars).
        if (text.length >= MIN_HISTORY_COMPLETION_CHARS && text.trim().isNotEmpty()) {
            val nowMs = options.nowMs ?: System.currentTimeMillis()
            val bestHistory = NativeFrecencyScorer.findBestMatch(history, text, nowMs)
            if (bestHistory != null) {
                return buildCompletion(text, bestHistory, NativeAutocompleteSource.HISTORY)
            }
        }

        // Priority 3: Local model-free prediction (vocabulary / n-gram / optional dictionary).
        if (text.trim().isEmpty()) return null

        val lastCode = text[text.length - 1].code
        val endsWithHorizontalSpace = lastCode == 32 || lastCode == 9
        val endsWithNewline = lastCode == 10 || lastCode == 13
        if (endsWithNewline) return null

        if (endsWithHorizontalSpace) {
            val ngramTable = options.ngramTable
            if (ngramTable != null) {
                val words = NativeNgramPredictor.trailingLineWords(text)
                val predicted = NativeNgramPredictor.predictNextWords(ngramTable, words)
                if (predicted != null) {
                    return buildFromRemainder(text, predicted.joinToString(" "), NativeAutocompleteSource.NGRAM)
                }
            }
        } else {
            val currentToken = NativeVocabularyBuilder.extractTrailingToken(text)
            if (currentToken.isNotEmpty() && options.vocabulary != null) {
                val hit = NativeVocabularyBuilder.matchToken(currentToken, options.vocabulary)
                if (hit != null) {
                    return buildFromRemainder(
                        text,
                        hit.value.substring(currentToken.length),
                        NativeAutocompleteSource.VOCABULARY,
                    )
                }
            }

            val ngramTable = options.ngramTable
            if (ngramTable != null) {
                val words = NativeNgramPredictor.trailingLineWords(text)
                if (words.size >= 3) {
                    val partial = words.last()
                    val preceding = words.dropLast(1)
                    val midWord = NativeNgramPredictor.predictNextWords(
                        table = ngramTable,
                        contextWords = preceding,
                        prefixFilter = partial,
                    )
                    if (midWord != null) {
                        val phrase = midWord.joinToString(" ")
                        if (phrase.length > partial.length) {
                            return buildFromRemainder(
                                text,
                                phrase.substring(partial.length),
                                NativeAutocompleteSource.NGRAM,
                            )
                        }
                    }
                }
                if (words.size >= 2) {
                    val nextWords = NativeNgramPredictor.predictNextWords(ngramTable, words)
                    if (nextWords != null) {
                        return buildFromRemainder(
                            text,
                            " ${nextWords.joinToString(" ")}",
                            NativeAutocompleteSource.NGRAM,
                        )
                    }
                }
            }

            if (options.wordDictionary != null) {
                val wordToken = NativeWordDictionaryEngine.extractToken(text)
                if (wordToken.isNotEmpty()) {
                    val word = NativeWordDictionaryEngine.matchWord(wordToken, options.wordDictionary)
                    if (word != null) {
                        return buildFromRemainder(
                            text,
                            word.substring(wordToken.length),
                            NativeAutocompleteSource.DICTIONARY,
                        )
                    }
                }
            }
        }

        // Priority 4: Async model continuation (only fills empty ghost when local layers returned null).
        val modelCandidate = options.modelCompletion
        val modelSuffix = resolveStillContinuingModelSuffix(text, modelCandidate)
        if (modelSuffix != null && modelCandidate != null) {
            return buildFromRemainder(
                text = text,
                remainder = modelSuffix,
                source = NativeAutocompleteSource.MODEL,
                requestId = modelCandidate.requestId,
                modelId = modelCandidate.modelId,
                wireMode = modelCandidate.wireMode,
                latencyMs = modelCandidate.latencyMs,
                contextLevel = modelCandidate.contextLevel,
            )
        }

        return null
    }

    fun resolveStillContinuingModelSuffix(
        currentText: String,
        candidate: NativePendingModelCompletion?,
    ): String? {
        if (candidate == null || candidate.remainder.isEmpty() || currentText.isEmpty()) return null
        if (currentText.length < candidate.baseText.length) return null
        val fullText = candidate.baseText + candidate.remainder
        if (fullText.length <= currentText.length) return null
        if (!fullText.lowercase().startsWith(currentText.lowercase())) return null
        return fullText.substring(currentText.length)
    }

    fun extractNextWord(remainder: String): String {
        if (remainder.isEmpty()) return ""
        return NEXT_WORD_RE.find(remainder)?.value ?: remainder
    }

    fun resolveKeyAction(
        event: NativeInlineCompletionKeyEvent,
        text: String,
        completion: NativeInlineCompletion?,
        pickerOpen: Boolean,
        mentionOpen: Boolean,
        historyPickerOpen: Boolean = false,
        inHistoryRecall: Boolean = false,
    ): NativeInlineCompletionKeyAction? {
        if (completion == null || pickerOpen || mentionOpen || historyPickerOpen) return null
        return when (event.key) {
            NativeInlineCompletionKey.TAB -> {
                if (event.shift || event.ctrl || event.alt || event.meta) null
                else NativeInlineCompletionKeyAction.ACCEPT_ALL
            }
            NativeInlineCompletionKey.ARROW_RIGHT -> {
                if (event.shift || event.meta) null
                else if (event.ctrl || event.alt) NativeInlineCompletionKeyAction.ACCEPT_WORD
                else if (text.isEmpty() && completion.source == NativeAutocompleteSource.SUGGESTION) {
                    NativeInlineCompletionKeyAction.ACCEPT_ALL
                } else {
                    null
                }
            }
            NativeInlineCompletionKey.ESCAPE -> {
                if (inHistoryRecall) null else NativeInlineCompletionKeyAction.DISMISS
            }
            NativeInlineCompletionKey.OTHER -> null
        }
    }

    private fun buildCompletion(
        text: String,
        candidate: String,
        source: NativeAutocompleteSource,
    ): NativeInlineCompletion = buildFromRemainder(text, candidate.substring(text.length), source)

    private fun buildFromRemainder(
        text: String,
        remainder: String,
        source: NativeAutocompleteSource,
        requestId: String? = null,
        modelId: String? = null,
        wireMode: NativePromptCompletionWireMode? = null,
        latencyMs: Int? = null,
        contextLevel: NativeAutocompleteContextLevel? = null,
    ): NativeInlineCompletion {
        val nlIdx = remainder.indexOfFirst { it == '\n' || it == '\r' }
        val multiline = nlIdx != -1
        val displayRemainder = if (multiline) "${remainder.substring(0, nlIdx)}…" else remainder
        return NativeInlineCompletion(
            fullText = text + remainder,
            remainder = remainder,
            displayRemainder = displayRemainder,
            source = source,
            multiline = multiline,
            requestId = requestId,
            modelId = modelId,
            wireMode = wireMode,
            latencyMs = latencyMs,
            contextLevel = contextLevel,
        )
    }
}

// ---- Conversation Tail Extraction (`apps/web/src/agent/prompt-autocomplete.ts`, PA-247) ----

data class NativeAutocompleteConversationTail(
    val recentUserPrompts: List<String> = emptyList(),
    val touchedFiles: List<String> = emptyList(),
    val lastAssistantReply: String? = null,
) {
    companion object {
        val EMPTY = NativeAutocompleteConversationTail()
    }
}

object NativeConversationTailExtractor {
    const val MAX_LAST_ASSISTANT_REPLY_CHARS: Int = 600
    private const val MAX_USER_PROMPT_CHARS: Int = 1_000
    private const val MAX_TOUCHED_FILES: Int = 20

    fun extract(
        timeline: List<NativeChatTimelineItem>,
        cwd: String? = null,
        maxLastAssistantReplyChars: Int = MAX_LAST_ASSISTANT_REPLY_CHARS,
    ): NativeAutocompleteConversationTail {
        val userPrompts = mutableListOf<String>()
        var lastUserIdx = -1
        var lastAssistantReply: String? = null

        for (i in timeline.indices) {
            val item = timeline[i]
            if (item is NativeChatTimelineItem.Message) {
                val trimmed = item.text.trim()
                if (item.role == NativeChatEntryRole.USER) {
                    lastUserIdx = i
                    if (trimmed.isNotEmpty()) {
                        userPrompts.add(
                            if (trimmed.length > MAX_USER_PROMPT_CHARS) {
                                trimmed.substring(0, MAX_USER_PROMPT_CHARS)
                            } else {
                                trimmed
                            },
                        )
                    }
                } else if (item.role == NativeChatEntryRole.ASSISTANT && trimmed.isNotEmpty()) {
                    lastAssistantReply = if (trimmed.length <= maxLastAssistantReplyChars) {
                        trimmed
                    } else {
                        trimmed.substring(trimmed.length - maxLastAssistantReplyChars).trimStart()
                    }
                }
            }
        }

        var turnStartIdx = lastUserIdx
        if (turnStartIdx == -1) {
            var seenTurn = false
            turnStartIdx = 0
            for (i in timeline.indices.reversed()) {
                if (timeline[i] is NativeChatTimelineItem.TurnFooter) {
                    if (!seenTurn) seenTurn = true
                    else {
                        turnStartIdx = i + 1
                        break
                    }
                }
            }
        }

        val touchedSet = LinkedHashSet<String>()
        for (i in turnStartIdx until timeline.size) {
            val item = timeline[i] as? NativeChatTimelineItem.ToolCall ?: continue
            val fp = item.tool.filePath ?: continue
            val norm = normalizeClientToolPath(fp, cwd) ?: continue
            touchedSet.add(norm)
            if (touchedSet.size >= MAX_TOUCHED_FILES) break
        }

        return NativeAutocompleteConversationTail(
            recentUserPrompts = userPrompts.takeLast(2),
            touchedFiles = touchedSet.toList(),
            lastAssistantReply = lastAssistantReply,
        )
    }

    private fun normalizeClientToolPath(raw: String, cwd: String?): String? {
        val collapsed = raw.replace(Regex("[\r\n]+"), " ").trim()
        if (collapsed.isEmpty() || collapsed.length > 260) return null
        val lower = collapsed.lowercase()
        if (lower.startsWith("http://") || lower.startsWith("https://")) return null

        var rel = collapsed.replace('\\', '/').removePrefix("./")
        if (!cwd.isNullOrBlank()) {
            val cleanCwd = cwd.trim().replace('\\', '/').trimEnd('/')
            if (cleanCwd.isNotEmpty() && rel.startsWith("$cleanCwd/")) {
                rel = rel.substring(cleanCwd.length + 1)
            }
        }
        rel = rel.trimEnd('/')
        if (rel.isEmpty() || rel == "." || rel == ".." || rel == "/") return null
        return rel
    }
}
