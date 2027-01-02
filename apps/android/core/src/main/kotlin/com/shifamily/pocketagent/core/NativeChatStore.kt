package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.Locale
import java.util.UUID

// ---- Native Chat Timeline & Markdown / Syntax-Tinting Models (Strictly In-Memory) ----

enum class NativeChatEntryRole {
    USER,
    ASSISTANT,
    SYSTEM,
}

enum class NativeChatToolStatus(val wireValue: String) {
    RUNNING("running"),
    OK("ok"),
    ERROR("error"),
    DENIED("denied"),
}

data class NativeChatToolCallItem(
    val id: String,
    val name: String,
    val summary: String,
    val filePath: String? = null,
    val status: NativeChatToolStatus = NativeChatToolStatus.RUNNING,
    val inputPreview: String? = null,
    val outputPreview: String? = null,
    val truncated: Boolean = false,
)

data class NativeChatTurnStats(
    val durationMs: Int? = null,
    val inputTokens: Int? = null,
    val outputTokens: Int? = null,
    val costUsd: Double? = null,
    val isError: Boolean = false,
) {
    val compactLabel: String?
        get() {
            val parts = mutableListOf<String>()
            if (durationMs != null && durationMs > 0) {
                parts.add(String.format(Locale.US, "%.1fs", durationMs / 1000.0))
            }
            if (outputTokens != null && outputTokens > 0) {
                parts.add("$outputTokens tok")
            }
            if (costUsd != null && costUsd > 0.0) {
                parts.add(String.format(Locale.US, "$%.4f", costUsd))
            }
            return if (parts.isEmpty()) null else parts.joinToString(" · ")
        }
}

/**
 * An inline `browser_help_request` card surfaced inside `NativeChatScreen` when a
 * Pocket Agent pauses on a login wall, 2FA prompt, or CAPTCHA (`PA-412`, mirroring iOS PA-400).
 */
data class NativeChatBrowserHelpRequest(
    val id: String,
    val browserId: String,
    val reason: String,
    val resolvedOutcome: String? = null,
) {
    val isResolved: Boolean
        get() = resolvedOutcome != null
}

sealed class NativeChatTimelineItem {
    abstract val stableId: String

    /** Raw underlying event/tool ID without the visual row prefix (used by jump-to-turn matching). */
    val rawEventId: String
        get() = when (this) {
            is Message -> id
            is Thinking -> id
            is ToolCall -> tool.id
            is BrowserHelp -> request.id
            is Notice -> id
            is TurnFooter -> id
        }

    data class Message(
        val id: String,
        val role: NativeChatEntryRole,
        val text: String,
        val attachmentNames: List<String> = emptyList(),
        val isStreaming: Boolean = false,
        val isInterim: Boolean = false,
    ) : NativeChatTimelineItem() {
        override val stableId: String = "msg:$id"
    }

    data class Thinking(
        val id: String,
        val text: String,
        val isStreaming: Boolean = false,
    ) : NativeChatTimelineItem() {
        override val stableId: String = "think:$id"
    }

    data class ToolCall(val tool: NativeChatToolCallItem) : NativeChatTimelineItem() {
        override val stableId: String = "tool:${tool.id}"
    }

    data class BrowserHelp(val request: NativeChatBrowserHelpRequest) : NativeChatTimelineItem() {
        override val stableId: String = "browserHelp:${request.id}"
    }

    data class Notice(
        val id: String,
        val level: String,
        val text: String,
    ) : NativeChatTimelineItem() {
        override val stableId: String = "notice:$id"
    }

    data class TurnFooter(
        val id: String,
        val stats: NativeChatTurnStats,
    ) : NativeChatTimelineItem() {
        override val stableId: String = "footer:$id"
    }
}

enum class NativeChatStreamSource {
    HISTORY,
    ACTIVE_TURN,
    OBSERVER,
    STRUCTURED_WS,
    STRUCTURED_REPLAY,
}

/** Attachment staged strictly in RAM inside the native chat composer before send. */
data class NativeChatComposerAttachment(
    val id: String = UUID.randomUUID().toString(),
    val fileName: String,
    val mimeType: String,
    val bytes: ByteArray,
) {
    val safeFileName: String = FilenameSanitizer.sanitize(fileName, fallback = "attachment")
    val safeMimeType: String = FilenameSanitizer.normalizeMimeType(mimeType)

    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is NativeChatComposerAttachment) return false
        return id == other.id &&
            fileName == other.fileName &&
            mimeType == other.mimeType &&
            bytes.contentEquals(other.bytes)
    }

    override fun hashCode(): Int {
        var r = id.hashCode()
        r = 31 * r + fileName.hashCode()
        r = 31 * r + mimeType.hashCode()
        r = 31 * r + bytes.contentHashCode()
        return r
    }
}

// ---- Pure-JVM Markdown Block & Syntax-Tinting Parser (Safe at 120 Hz) ----

sealed class NativeMarkdownSegment {
    abstract val id: String

    data class Prose(override val id: String, val text: String) : NativeMarkdownSegment()
    data class CodeBlock(override val id: String, val language: String?, val code: String) : NativeMarkdownSegment()
}

data class NativeChatTurnGroup(
    val id: String,
    val promptItem: NativeChatTimelineItem?,
    val bodyItems: List<NativeChatTimelineItem>,
)

object NativeChatTurnGrouper {
    fun group(timeline: List<NativeChatTimelineItem>): List<NativeChatTurnGroup> {
        val groups = ArrayList<NativeChatTurnGroup>()
        var currentPrompt: NativeChatTimelineItem? = null
        var currentBody = ArrayList<NativeChatTimelineItem>()

        fun flush() {
            if (currentPrompt == null && currentBody.isEmpty()) return
            val id = currentPrompt?.stableId ?: "turn:preamble"
            groups.add(NativeChatTurnGroup(id = id, promptItem = currentPrompt, bodyItems = currentBody))
            currentPrompt = null
            currentBody = ArrayList()
        }

        for (item in timeline) {
            if (item is NativeChatTimelineItem.Message && item.role == NativeChatEntryRole.USER) {
                flush()
                currentPrompt = item
            } else {
                currentBody.add(item)
            }
        }
        flush()
        return groups
    }
}

object NativeMarkdownBlockParser {
    fun parse(markdown: String): List<NativeMarkdownSegment> {
        if (markdown.isEmpty()) return emptyList()
        val normalized = markdown.replace("\r\n", "\n")
        val lines = normalized.split('\n')

        val segments = mutableListOf<NativeMarkdownSegment>()
        val proseLines = mutableListOf<String>()
        val codeLines = mutableListOf<String>()
        var inFence = false
        var fenceChar = '`'
        var fenceLen = 3
        var currentLang: String? = null
        var counter = 0

        fun flushProse() {
            val joined = proseLines.joinToString("\n").trim('\n')
            proseLines.clear()
            if (joined.trim().isNotEmpty()) {
                segments.add(NativeMarkdownSegment.Prose(id = "p-$counter", text = joined))
                counter += 1
            }
        }

        fun flushCode() {
            val joined = codeLines.joinToString("\n")
            codeLines.clear()
            segments.add(
                NativeMarkdownSegment.CodeBlock(
                    id = "c-$counter",
                    language = currentLang,
                    code = joined,
                ),
            )
            counter += 1
            currentLang = null
        }

        for (line in lines) {
            val trimmed = line.trim()
            if (!inFence) {
                val open = parseFenceOpen(trimmed)
                if (open != null) {
                    flushProse()
                    inFence = true
                    fenceChar = open.first
                    fenceLen = open.second
                    currentLang = open.third
                } else {
                    proseLines.add(line)
                }
            } else {
                if (isFenceClose(trimmed, fenceChar, fenceLen)) {
                    flushCode()
                    inFence = false
                } else {
                    codeLines.add(line)
                }
            }
        }

        if (inFence) {
            flushCode()
        } else {
            flushProse()
        }
        return segments
    }

    private fun parseFenceOpen(trimmed: String): Triple<Char, Int, String?>? {
        val first = trimmed.firstOrNull() ?: return null
        if (first != '`' && first != '~') return null
        var count = 0
        for (ch in trimmed) {
            if (ch == first) count += 1 else break
        }
        if (count < 3) return null
        val rest = trimmed.drop(count).trim()
        if (first == '`' && rest.contains('`')) return null
        val lang = rest.split(' ').firstOrNull()?.takeIf { it.isNotEmpty() }
        return Triple(first, count, lang)
    }

    private fun isFenceClose(trimmed: String, char: Char, minCount: Int): Boolean {
        if (trimmed.length < minCount) return false
        return trimmed.all { it == char }
    }
}

enum class NativeCodeTokenKind {
    PLAIN,
    KEYWORD,
    STRING,
    COMMENT,
    NUMBER,
    TYPE_NAME,
}

data class NativeCodeToken(
    val kind: NativeCodeTokenKind,
    val text: String,
)

/** Lightweight O(n) syntax-tinting tokenizer for Kotlin, Swift, TS/JS, Python, Rust, Go, Bash, JSON, SQL. */
object NativeCodeHighlighter {
    private val KEYWORDS: Set<String> = setOf(
        "fun", "val", "var", "class", "object", "interface", "enum", "sealed", "data",
        "override", "suspend", "return", "if", "else", "when", "for", "while", "try",
        "catch", "throw", "import", "package", "private", "public", "internal", "companion",
        "func", "let", "struct", "protocol", "extension", "guard", "throws", "async",
        "await", "static", "final", "true", "false", "nil", "null", "undefined",
        "const", "function", "export", "from", "type", "def", "fn", "pub", "mut",
        "impl", "match", "select", "where", "switch", "case", "default",
    )

    fun tokenizeLine(line: String): List<NativeCodeToken> {
        if (line.isEmpty()) return emptyList()
        val trimmed = line.trimStart()
        if (trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("--")) {
            return listOf(NativeCodeToken(NativeCodeTokenKind.COMMENT, line))
        }

        val tokens = mutableListOf<NativeCodeToken>()
        val plainBuf = StringBuilder()
        var i = 0

        fun flushPlain() {
            if (plainBuf.isNotEmpty()) {
                tokens.add(NativeCodeToken(NativeCodeTokenKind.PLAIN, plainBuf.toString()))
                plainBuf.setLength(0)
            }
        }

        while (i < line.length) {
            val ch = line[i]
            if (ch == '/' && i + 1 < line.length && line[i + 1] == '/') {
                flushPlain()
                tokens.add(NativeCodeToken(NativeCodeTokenKind.COMMENT, line.substring(i)))
                return tokens
            }
            if (ch == '"' || ch == '\'') {
                flushPlain()
                val quote = ch
                var end = i + 1
                var escaped = false
                while (end < line.length) {
                    val c = line[end]
                    end += 1
                    if (escaped) {
                        escaped = false
                    } else if (c == '\\') {
                        escaped = true
                    } else if (c == quote) {
                        break
                    }
                }
                tokens.add(NativeCodeToken(NativeCodeTokenKind.STRING, line.substring(i, end)))
                i = end
                continue
            }
            if (ch.isLetter() || ch == '_') {
                var end = i + 1
                while (end < line.length && (line[end].isLetterOrDigit() || line[end] == '_')) {
                    end += 1
                }
                val word = line.substring(i, end)
                when {
                    word in KEYWORDS -> {
                        flushPlain()
                        tokens.add(NativeCodeToken(NativeCodeTokenKind.KEYWORD, word))
                    }
                    word.length > 1 && word[0].isUpperCase() -> {
                        flushPlain()
                        tokens.add(NativeCodeToken(NativeCodeTokenKind.TYPE_NAME, word))
                    }
                    else -> plainBuf.append(word)
                }
                i = end
                continue
            }
            if (ch.isDigit()) {
                flushPlain()
                var end = i + 1
                while (end < line.length && (line[end].isDigit() || line[end] == '.' || line[end] == '_')) {
                    end += 1
                }
                tokens.add(NativeCodeToken(NativeCodeTokenKind.NUMBER, line.substring(i, end)))
                i = end
                continue
            }
            plainBuf.append(ch)
            i += 1
        }
        flushPlain()
        return tokens
    }
}

/** Capped exponential backoff schedule for reconnecting dropped streaming chat connections. */
data class NativeChatReconnectBackoffPolicy(
    val baseDelayMs: Long = 1_000L,
    val maxDelayMs: Long = 30_000L,
) {
    fun delayMillis(attempt: Int): Long {
        if (attempt <= 1) return minOf(maxOf(1L, baseDelayMs), maxOf(1L, maxDelayMs))
        val shift = minOf(attempt - 1, 30)
        val factor = 1L shl shift
        val raw = try {
            Math.multiplyExact(maxOf(1L, baseDelayMs), factor)
        } catch (_: ArithmeticException) {
            maxDelayMs
        }
        return minOf(raw, maxOf(baseDelayMs, maxDelayMs))
    }

    companion object {
        val DEFAULT = NativeChatReconnectBackoffPolicy()
    }
}

/** Strictly memory-only pending jump-to-turn request from Global Search (`PA-411`). */
data class NativeChatJumpTarget(
    val profileId: String,
    val targetId: String,
    val turnIndex: Int?,
    val eventId: String?,
    val nonce: Long = 0L,
)

/** Strictly memory-only state published by [NativeChatStore]. */
data class NativeChatUiState(
    val target: FastPathTargetSelection? = null,
    val timeline: List<NativeChatTimelineItem> = emptyList(),
    val pendingApprovals: List<NativeChatApprovalRequest> = emptyList(),
    val pendingBrowserHelps: List<NativeChatBrowserHelpRequest> = emptyList(),
    val isLoadingHistory: Boolean = false,
    val isStreaming: Boolean = false,
    val isSending: Boolean = false,
    val isConnectedStream: Boolean = false,
    val isReconnecting: Boolean = false,
    val reconnectAttempt: Int = 0,
    val sessionIsLive: Boolean = true,
    val queuedPromptCount: Int = 0,
    val queuedPrompts: List<NativeQueuedPromptItem> = emptyList(),
    val isMutatingQueue: Boolean = false,
    val draftRecoveredBanner: Boolean = false,
    val errorMessage: String? = null,
    val requiresWebLogin: Boolean = false,
    val isLocked: Boolean = false,
    val inFlightApprovalIds: Set<String> = emptySet(),
    val draftText: String = "",
    val stagedAttachments: List<NativeChatComposerAttachment> = emptyList(),
    val streamTick: Long = 0L,
    val highlightedTimelineItemId: String? = null,
    val jumpScrollTick: Long = 0L,
    val skipApprovalsEnabled: Boolean = false,
    // ---- PA-450 Native Chat Parity State (Strictly Memory-Only) ----
    val sessionMetadata: NativeChatSessionMetadata? = null,
    val plannerMetadata: NativeChatPlannerMetadata? = null,
    val conversationMetadata: NativeChatConversationMetadata? = null,
    val hasLoadedSessionOrConvMetadata: Boolean = false,
    val transcriptAgentSessionId: String? = null,
    val transcriptCwd: String? = null,
    val availableModes: List<NativeAgentModeInfo> = emptyList(),
    val activeModeId: String? = null,
    val availableModels: List<NativeChatModelInfo> = emptyList(),
    val activeModelId: String? = null,
    val activeEffort: String? = null,
    val thinkingEnabled: Boolean = true,
    val resumeModelOverride: String? = null,
    val resumeEffortOverride: NativeNullablePatchValue<String> = NativeNullablePatchValue.Unchanged,
    val agentsCatalog: List<NativeResumeAgentInfo> = emptyList(),
    val isResumingSession: Boolean = false,
    val liveSlashCommands: List<NativeSlashCommandInfo> = emptyList(),
    val commandsLive: Boolean = false,
    val cachedAgentCommands: NativeCachedAgentCommands = NativeCachedAgentCommands.EMPTY,
    val latestTurnSuggestions: List<String> = emptyList(),
    val promptSuggestion: String? = null,
    val sentPromptHistory: List<String> = emptyList(),
    /** Cross-device synced prompt history entries (newest-first, PA-460). */
    val promptHistoryEntries: List<NativePromptHistoryEntry> = emptyList(),
    /** Active inline ghost-text completion resolved across all 5 layers (PA-460). */
    val inlineCompletion: NativeInlineCompletion? = null,
    /** Host autocomplete settings (`autocompleteModelId`, `autocompleteContextLevel`, `autocompleteLogText`). */
    val autocompleteSettings: NativePlannerAutocompleteSettings = NativePlannerAutocompleteSettings.DISABLED,
    val pendingUploadedAttachmentIds: List<String> = emptyList(),
    val mentionableWorkspaceFiles: List<String> = emptyList(),
    val isLoadingMentionFiles: Boolean = false,
    val turnChangedFilesByFooterId: Map<String, NativeTurnChangedFileRecord> = emptyMap(),
    val toolMutationsByToolId: Map<String, List<NativeToolFileMutation>> = emptyMap(),
    val undoingTurnId: String? = null,
    val pendingUndoConflict: NativePendingTurnUndoConflict? = null,
    val undoErrorByTurnId: Map<String, String> = emptyMap(),
    val contextUsage: NativeContextUsage? = null,
    val rateLimit: NativeRateLimitInfo? = null,
    val isSchedulingRateLimitContinue: Boolean = false,
    val rateLimitScheduledSuccess: Boolean = false,
    val isStoppingSession: Boolean = false,
    val promptImagesByTimelineId: Map<String, NativeInlineImageData> = emptyMap(),
    val toolImagesByToolId: Map<String, NativeInlineImageData> = emptyMap(),
    val compactionDetailsById: Map<String, NativeChatCompactionDetail> = emptyMap(),
    val commandOutputIds: Set<String> = emptySet(),
    val pageDeltasById: Map<String, NativeChatPageDeltaItem> = emptyMap(),
    val docWorkspaces: List<NativeChatAttachedDocWorkspace> = emptyList(),
    val attachedDocWorkspaceFileCount: Int = 0,
    val geminiLiveStatus: NativeChatGeminiLiveStatus = NativeChatGeminiLiveStatus.DEFAULT,
    val touchedFiles: List<String> = emptyList(),
    val plannerSubagentTasks: List<NativeChatBackgroundTaskItem> = emptyList(),
    val isCancellingWakeTimer: Boolean = false,
    val isUpdatingDocWorkspace: Boolean = false,
    val artifactsSupported: Boolean = false,
    val artifactsTotalCount: Int = 0,
    val primaryArtifactsCount: Int = 0,
    val hasPendingInitialPrompt: Boolean = false,
) {
    val connectionBadgeState: NativeChatConnectionBadgeState
        get() = when {
            isConnectedStream -> NativeChatConnectionBadgeState.CONNECTED
            isReconnecting -> NativeChatConnectionBadgeState.RECONNECTING
            isLoadingHistory -> NativeChatConnectionBadgeState.CONNECTING
            target is FastPathTargetSelection.CodingSession && sessionIsLive ->
                NativeChatConnectionBadgeState.CONNECTING
            target is FastPathTargetSelection.PlannerChat && !requiresWebLogin ->
                NativeChatConnectionBadgeState.CONNECTING
            else -> NativeChatConnectionBadgeState.DISCONNECTED
        }

    val sessionStatusBadge: NativeChatSessionStatusBadge
        get() = when (val t = target) {
            is FastPathTargetSelection.CodingSession -> when {
                sessionMetadata?.resuming == true -> NativeChatSessionStatusBadge.RESUMING
                else -> when (sessionMetadata?.status ?: if (sessionIsLive) "running" else "exited") {
                    "starting" -> NativeChatSessionStatusBadge.STARTING
                    "running" -> if (isStreaming || sessionMetadata?.busy == true) {
                        NativeChatSessionStatusBadge.RUNNING
                    } else {
                        NativeChatSessionStatusBadge.IDLE
                    }
                    "exited" -> NativeChatSessionStatusBadge.EXITED
                    "killed" -> NativeChatSessionStatusBadge.KILLED
                    "error" -> NativeChatSessionStatusBadge.ERROR
                    "interrupted" -> NativeChatSessionStatusBadge.INTERRUPTED
                    else -> if (sessionIsLive) {
                        if (isStreaming) NativeChatSessionStatusBadge.RUNNING else NativeChatSessionStatusBadge.IDLE
                    } else {
                        NativeChatSessionStatusBadge.EXITED
                    }
                }
            }
            is FastPathTargetSelection.PlannerChat ->
                if (isStreaming || plannerMetadata?.busy == true) {
                    NativeChatSessionStatusBadge.RUNNING
                } else {
                    NativeChatSessionStatusBadge.IDLE
                }
            is FastPathTargetSelection.Conversation -> NativeChatSessionStatusBadge.EXITED
            else -> NativeChatSessionStatusBadge.IDLE
        }

    val resumeState: NativeChatResumeState
        get() = NativeChatResumePolicy.resolveState(
            target = target,
            sessionIsLive = sessionIsLive,
            sessionMetadata = sessionMetadata,
            conversationMetadata = conversationMetadata,
            transcriptAgentSessionId = transcriptAgentSessionId,
            transcriptCwd = transcriptCwd,
            isLoadingHistory = isLoadingHistory,
            hasLoadedMetadata = hasLoadedSessionOrConvMetadata,
        )

    val canResumeInComposer: Boolean
        get() = !isLocked && resumeState.isResumable

    val isBootResuming: Boolean
        get() = resumeState is NativeChatResumeState.BootResuming

    val effectiveAgentId: String?
        get() = when (target) {
            is FastPathTargetSelection.CodingSession -> sessionMetadata?.agent?.trim()?.takeIf { it.isNotEmpty() }
            is FastPathTargetSelection.Conversation -> "claude"
            else -> null
        }

    val effectiveResumeModelState: NativeEffectiveResumeModelState
        get() = NativeResumeModelResolver.resolve(
            alive = sessionIsLive && target is FastPathTargetSelection.CodingSession,
            canResume = canResumeInComposer,
            sessionAgent = effectiveAgentId,
            resumeModelOverride = resumeModelOverride,
            resumeEffortOverride = resumeEffortOverride,
            agents = agentsCatalog,
            transcriptModels = availableModels,
            transcriptModel = activeModelId ?: sessionMetadata?.model,
            transcriptEffort = activeEffort,
        )

    val effectiveModels: List<NativeChatModelInfo>
        get() = when (target) {
            is FastPathTargetSelection.PlannerChat -> availableModels
            is FastPathTargetSelection.CodingSession,
            is FastPathTargetSelection.Conversation,
            -> effectiveResumeModelState.models
            else -> emptyList()
        }

    val effectiveModelId: String?
        get() = when (target) {
            is FastPathTargetSelection.PlannerChat -> activeModelId ?: plannerMetadata?.lastModelId
            is FastPathTargetSelection.CodingSession,
            is FastPathTargetSelection.Conversation,
            -> effectiveResumeModelState.model ?: activeModelId ?: sessionMetadata?.model
            else -> null
        }

    val currentModelInfo: NativeChatModelInfo?
        get() = NativeChatHeaderFormatter.resolveCurrentModel(effectiveModels, effectiveModelId)

    val effectiveEffort: String?
        get() = when (target) {
            is FastPathTargetSelection.PlannerChat -> activeEffort ?: plannerMetadata?.lastEffort
            is FastPathTargetSelection.CodingSession,
            is FastPathTargetSelection.Conversation,
            -> effectiveResumeModelState.effort
            else -> null
        }

    val effectiveThinkingEnabled: Boolean
        get() = when (target) {
            is FastPathTargetSelection.PlannerChat -> plannerMetadata?.thinkingEnabled ?: thinkingEnabled
            is FastPathTargetSelection.CodingSession,
            is FastPathTargetSelection.Conversation,
            -> !effectiveEffort.equals("off", ignoreCase = true)
            else -> true
        }

    val supportsEffortControl: Boolean
        get() = currentModelInfo?.supportsEffort == true

    val resolvedModelLabel: String?
        get() = NativeChatHeaderFormatter.modelDisplayName(effectiveModels, effectiveModelId)

    val effectiveModeId: String?
        get() = activeModeId ?: sessionMetadata?.agentMode

    val currentModeInfo: NativeAgentModeInfo?
        get() = NativeChatHeaderFormatter.resolveCurrentMode(availableModes, effectiveModeId)

    val effectiveRateLimit: NativeRateLimitInfo?
        get() = rateLimit ?: sessionMetadata?.rateLimit

    val attachedDocWorkspace: NativeChatAttachedDocWorkspace?
        get() {
            val wsId = plannerMetadata?.docWorkspaceId?.takeIf { it.isNotEmpty() } ?: return null
            docWorkspaces.firstOrNull { it.id == wsId }?.let { return it }
            val name = plannerMetadata.docWorkspaceName?.takeIf { it.isNotEmpty() } ?: return null
            return NativeChatAttachedDocWorkspace(
                id = wsId,
                name = name,
                autoApproveEdits = plannerMetadata.docWorkspaceAutoApproveEdits,
                versionStoreAvailable = true,
            )
        }

    /** Live background commands, pending wake timers, and subagents summarized for the Info inspector (`PA-453`). */
    val backgroundTasks: List<NativeChatBackgroundTaskItem>
        get() {
            if (isLocked) return emptyList()
            return when (target) {
                is FastPathTargetSelection.CodingSession -> {
                    val commands = if (sessionIsLive) sessionMetadata?.backgroundCommands.orEmpty() else emptyList()
                    commands.mapIndexed { idx, cmd ->
                        NativeChatBackgroundTaskItem.Command(
                            id = "bg-cmd-$idx-${cmd.take(24)}",
                            command = cmd,
                        )
                    }
                }
                is FastPathTargetSelection.PlannerChat -> {
                    val items = mutableListOf<NativeChatBackgroundTaskItem>()
                    plannerMetadata?.pendingWakeTimer?.let { timer ->
                        items.add(
                            NativeChatBackgroundTaskItem.WakeTimer(
                                id = "timer-${timer.dueAtMs}",
                                dueAtMs = timer.dueAtMs,
                                delaySeconds = timer.safeDelaySeconds,
                            ),
                        )
                    }
                    items.addAll(plannerSubagentTasks)
                    items
                }
                else -> emptyList()
            }
        }

    /** True while an in-place resume or pending launch/post-resume initial prompt is in flight (`PA-453`). */
    val hasInFlightResumeOrInitialPrompt: Boolean
        get() = !isLocked && (isResumingSession || hasPendingInitialPrompt)

    val effectiveSlashCommandsResolution: NativeSlashCommandResolution
        get() {
            if (isLocked || target == null) {
                return NativeSlashCommandResolution(emptyList(), isStale = false, staleNotice = null)
            }
            return when (target) {
                is FastPathTargetSelection.PlannerChat -> NativeSlashCommandResolution(
                    commands = NativeSlashCommandCatalog.plannerSlashCommands,
                    isStale = false,
                    staleNotice = null,
                )
                is FastPathTargetSelection.CodingSession -> {
                    val base = NativeSlashCommandEngine.resolveEffectiveCommands(
                        liveCommands = liveSlashCommands,
                        commandsLive = commandsLive,
                        sessionAlive = sessionIsLive || isBootResuming,
                        cached = cachedAgentCommands,
                    )
                    val merged = NativeSlashCommandEngine.mergeCommandsForAgent(
                        agentCommands = base.commands,
                        agentId = effectiveAgentId,
                        artifactsSupported = artifactsSupported,
                        hasArtifacts = artifactsTotalCount > 0,
                    )
                    NativeSlashCommandResolution(merged, base.isStale, base.staleNotice)
                }
                is FastPathTargetSelection.Conversation -> {
                    val base = NativeSlashCommandEngine.resolveEffectiveCommands(
                        liveCommands = emptyList(),
                        commandsLive = false,
                        sessionAlive = false,
                        cached = cachedAgentCommands,
                    )
                    val merged = NativeSlashCommandEngine.mergeCommandsForAgent(
                        agentCommands = base.commands,
                        agentId = "claude",
                        artifactsSupported = false,
                        hasArtifacts = false,
                    )
                    NativeSlashCommandResolution(merged, base.isStale, base.staleNotice)
                }
                else -> NativeSlashCommandResolution(emptyList(), isStale = false, staleNotice = null)
            }
        }

    val activeTurnSuggestions: List<String>
        get() {
            if (isLocked || isStreaming || pendingApprovals.isNotEmpty()) return emptyList()
            if (latestTurnSuggestions.isNotEmpty()) return latestTurnSuggestions
            val single = promptSuggestion?.trim()?.takeIf { it.isNotEmpty() }
            return if (single != null) listOf(single) else emptyList()
        }

    val lastAssistantReplyText: String?
        get() {
            if (isLocked) return null
            for (i in timeline.lastIndex downTo 0) {
                val msg = timeline[i] as? NativeChatTimelineItem.Message ?: continue
                if (msg.role == NativeChatEntryRole.ASSISTANT && msg.text.trim().isNotEmpty()) {
                    return msg.text
                }
            }
            return null
        }

    val canSendCurrentDraft: Boolean
        get() {
            if (isLocked || !AppLockPolicy.allowsFastPathPresentation(isLocked = isLocked)) return false
            val currentTarget = target ?: return false
            val hasContent = draftText.trim().isNotEmpty() ||
                stagedAttachments.isNotEmpty() ||
                pendingUploadedAttachmentIds.isNotEmpty()
            if (!hasContent || isSending || isResumingSession) return false
            return when (currentTarget) {
                is FastPathTargetSelection.PlannerChat -> true
                is FastPathTargetSelection.CodingSession ->
                    (sessionIsLive && isConnectedStream) || canResumeInComposer
                is FastPathTargetSelection.Conversation -> canResumeInComposer
                is FastPathTargetSelection.NotesVault,
                is FastPathTargetSelection.DocWorkspace,
                is FastPathTargetSelection.TerminalSession,
                -> false
            }
        }

    /** True when the composer should be shown (live chats plus resumable ended sessions/conversations). */
    val showsComposer: Boolean
        get() = !isLocked && when (target) {
            is FastPathTargetSelection.PlannerChat -> true
            is FastPathTargetSelection.CodingSession -> sessionIsLive || isBootResuming || canResumeInComposer || hasLoadedSessionOrConvMetadata
            is FastPathTargetSelection.Conversation -> true
            else -> false
        }

    /** Strictly memory-only sum of cost and tokens observed in the active chat timeline (`PA-406`). */
    val observedSessionSpend: NativeUsageSpendBreakdown?
        get() {
            if (isLocked) return null
            var totalCost = 0.0
            var hasCost = false
            var totalIn = 0L
            var hasIn = false
            var totalOut = 0L
            var hasOut = false
            for (item in timeline) {
                val stats = (item as? NativeChatTimelineItem.TurnFooter)?.stats ?: continue
                stats.costUsd?.takeIf { it.isFinite() && it >= 0.0 }?.let {
                    totalCost += it
                    hasCost = true
                }
                stats.inputTokens?.takeIf { it >= 0 }?.let {
                    totalIn += it.toLong()
                    hasIn = true
                }
                stats.outputTokens?.takeIf { it >= 0 }?.let {
                    totalOut += it.toLong()
                    hasOut = true
                }
            }
            if (!hasCost && !hasIn && !hasOut) return null
            return NativeUsageSpendBreakdown(
                spendUsd = if (hasCost) totalCost else null,
                inputTokens = if (hasIn) totalIn else null,
                outputTokens = if (hasOut) totalOut else null,
            ).takeIf { it.hasAnyMetric }
        }
}

/**
 * Strictly memory-only observable streaming chat store driving `NativeChatScreen` (`PA-387`).
 *
 * Security & privacy invariants:
 * - **Memory-only**: never writes messages, tool outputs, drafts, approvals, or staged
 *   attachments to disk, SharedPreferences, AppSearch, or logs.
 * - **Immediate wipe**: cleared on App Lock, logout, server switch, or server delete with
 *   a monotonic `stateGeneration` guard cancelling active SSE/WS streams and reconnect timers.
 * - **Never auto-approve**: [resolveApproval] strictly requires `explicitUserAction == true`
 *   and unlocked state; zero timers or decay into Allow.
 * - **Never auto-send**: [appendCapturedText] / [prefillAskAgent] only populate `draftText`.
 */
class NativeChatStore(
    private val service: NativeChatService,
    initialLocked: Boolean = false,
    val promptQueueStore: NativePromptQueueStore = NativePromptQueueStore(initialLocked = initialLocked),
    private val reconnectBackoff: NativeChatReconnectBackoffPolicy = NativeChatReconnectBackoffPolicy.DEFAULT,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
    private val jumpHighlightDurationMs: Long = DEFAULT_JUMP_HIGHLIGHT_DURATION_MS,
    private val autocompleteCache: NativePromptAutocompleteSharedCache = NativePromptAutocompleteSharedCache.shared,
    private val dictionaryCache: NativeWordDictionaryCache = NativeWordDictionaryCache.shared,
    val transcriptCache: NativeTranscriptMemoryCache = NativeTranscriptMemoryCache(),
) {
    private val lock = Any()
    private val _state = MutableStateFlow(NativeChatUiState(isLocked = initialLocked))

    val state: StateFlow<NativeChatUiState> = _state.asStateFlow()
    val currentState: NativeChatUiState get() = _state.value

    @Volatile
    var onUnauthorized: (() -> Unit)? = null

    /**
     * Strictly memory-only visible note/selection context attached by Embedded Native Vault
     * Chat (`PA-459`). Appended to outgoing prompt text on the wire without mutating composer
     * draft/history, and wiped immediately on `clearLocked`.
     */
    @Volatile
    var activeNotePromptContext: NativeNotePromptContext? = null

    /** Fired when a prompt is sent with [activeNotePromptContext] attached so one-shot selection chips clear. */
    @Volatile
    var onDidSendWithNoteContext: (() -> Unit)? = null

    @Volatile
    var onRequiresFullView: ((hashRoute: String) -> Unit)? = null

    @Volatile
    var onApprovalHaptic: ((NativeHapticStyle) -> Unit)? = null

    /** Called when continuing an ended coding session or saved conversation creates a live session. */
    @Volatile
    var onSessionResumed: ((
        oldTargetId: String,
        newTarget: FastPathTargetSelection,
        pendingPrompt: String,
        pendingAttachmentIds: List<String>,
    ) -> Unit)? = null

    private var activeProfile: ServerProfile? = null
    private var stateGeneration: Long = 0L
    private var activeConnectionId: Long = 0L
    private val seenEventKeys = mutableSetOf<String>()
    private var activePlannerPostStreams: Int = 0
    private var observerJob: Job? = null
    private var activeTurnJob: Job? = null
    private var reconnectJob: Job? = null
    private var metadataRefreshJob: Job? = null
    private var mentionFilesJob: Job? = null
    private var mentionFilesRequestToken: Long = 0L
    private var hasLoadedMentionFiles: Boolean = false
    private val resumeFlightGuard = NativeResumeSingleFlightGuard()
    private val undoFlightGuard = NativeTurnUndoSingleFlightGuard()
    private var latestTurnId: String? = null
    private var structuredSocket: NativeStructuredSessionSocket? = null
    private var lastStructuredSeq: Int = 0
    private var lastStructuredEpoch: String? = null
    private var hasAttachedStructuredOnce: Boolean = false
    /** Per-connection attach tracking so reconnect NEVER flushes follow-ups before `.Attached` arrives. */
    private var attachedStructuredConnectionId: Long? = null
    private var pendingIdleFlushConnectionId: Long? = null
    /** Prevents concurrent local follow-up flushes while a WS `sendPrompt` is in flight. */
    private var isFlushingLocalFollowUp: Boolean = false
    /** Tracks an active SessionServer edit socket so App Lock or navigation can defer close until completion/restore. */
    private var inFlightSessionServerEditSocket: NativeStructuredSessionSocket? = null
    private var inFlightSessionServerEditProfileId: String? = null
    private var deferredCloseAfterLockRestoreSocket: NativeStructuredSessionSocket? = null
    private var isNetworkOnline: Boolean = true
    private var isStreamClosedForSessionEnd: Boolean = false
    private var pendingAskAgentPrefill: PendingAskAgentPrefill? = null
    private var pendingLaunchInitialPrompt: PendingLaunchInitialPrompt? = null
    private var inFlightLaunchOpenJob: Job? = null
    private var inFlightLaunchOpenKey: NativePromptSessionKey? = null
    private var pendingJumpTarget: NativeChatJumpTarget? = null
    private var jumpNonceCounter: Long = 0L
    private var isHistoryWindowed: Boolean = false
    private var jumpHighlightClearJob: Job? = null
    private var jumpRefetchJob: Job? = null
    /**
     * True strictly while a live `NativeChatScreen` is attached to this store (set in [open]
     * and cleared in [disconnectStreamsForDisappear], [closeActiveTarget], and [clearLocked]).
     */
    private var isViewAttached: Boolean = false

    // ---- Autocomplete Engine State (PA-460, Strictly In-Memory) ----
    private val modelCompletionController = NativeModelCompletionController(scope = scope)
    private var autocompleteImpressionTracker: NativeAutocompleteImpressionTracker? = null
    private var autocompleteMetricsCollector: NativeAutocompleteMetricsCollector? = null
    private var autocompleteSyncJob: Job? = null
    private var autocompleteDictionaryJob: Job? = null
    private var autocompleteDevice: NativeAutocompleteDevice = NativeAutocompleteDevice.PHONE
    private var autocompleteWordCompletionEnabled: Boolean = true
    private var autocompleteModelDebounceMs: Long = NativeModelCompletionController.DEFAULT_DEBOUNCE_MS
    private var autocompleteNgramTable: NativeNgramTable = NativeNgramTable.EMPTY
    private var autocompleteProjectVocabulary: NativePromptVocabularyResponse = NativePromptVocabularyResponse.EMPTY
    private var autocompleteTranscriptVocabulary: NativeExtractedTranscriptVocabulary =
        NativeExtractedTranscriptVocabulary.EMPTY
    private var autocompleteCompletionVocabulary: NativeCompletionVocabulary = NativeCompletionVocabulary.EMPTY
    private var autocompleteWordDictionary: NativeWordDictionary? = null
    private var autocompletePendingModelCompletion: NativePendingModelCompletion? = null
    private var autocompleteCaret: NativeInlineCompletionCaret? = null
    private var autocompleteIsComposing: Boolean = false
    private var autocompleteComposerDisabled: Boolean = false
    private var autocompleteSlashPickerOpen: Boolean = false
    private var autocompleteMentionPickerOpen: Boolean = false
    private var autocompleteHistoryPickerOpen: Boolean = false
    private var autocompleteIsVoiceRecording: Boolean = false
    private var autocompleteIsTranscribing: Boolean = false
    private var autocompleteDismissedForText: String? = null
    private var autocompleteSuggestionDismissed: Boolean = false
    private var autocompleteSuppressDismissResetOnce: Boolean = false
    private var autocompleteVocabularyDirtyWhileStreaming: Boolean = false

    val activeSessionKey: NativePromptSessionKey?
        get() = synchronized(lock) { activeSessionKeyLocked() }

    private fun activeSessionKeyLocked(): NativePromptSessionKey? {
        val profile = activeProfile ?: return null
        val target = _state.value.target ?: return null
        return NativePromptSessionKey(profileId = profile.id, targetId = target.id)
    }

    private fun persistActiveDraftInMemoryLocked() {
        val cur = _state.value
        if (cur.isLocked) return
        val key = activeSessionKeyLocked() ?: return
        promptQueueStore.saveDraft(cur.draftText, key)
    }

    private fun persistActiveStagedAttachmentsInMemoryLocked() {
        val cur = _state.value
        if (cur.isLocked) return
        val key = activeSessionKeyLocked() ?: return
        promptQueueStore.saveStagedAttachments(cur.stagedAttachments, key)
    }

    private fun persistActiveUploadedAttachmentIdsInMemoryLocked() {
        val cur = _state.value
        if (cur.isLocked) return
        val key = activeSessionKeyLocked() ?: return
        promptQueueStore.saveUploadedAttachmentIds(cur.pendingUploadedAttachmentIds, key)
    }

    private fun syncPublishedQueueFromStoreLocked() {
        val cur = _state.value
        val key = activeSessionKeyLocked()
        if (cur.isLocked || key == null) {
            _state.value = cur.copy(
                queuedPrompts = emptyList(),
                queuedPromptCount = 0,
                isMutatingQueue = false,
            )
            return
        }
        val items = promptQueueStore.queuedPrompts(key)
        _state.value = cur.copy(
            queuedPrompts = items,
            queuedPromptCount = items.size,
            isMutatingQueue = promptQueueStore.isMutatingQueue,
        )
    }

    // ---- Draft & Staged Attachments (Strictly RAM, Never Auto-Sending) ----

    fun reportTransientError(message: String) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || message.isBlank()) return@synchronized
        _state.value = cur.copy(errorMessage = message)
    }

    fun clearErrorMessage() = synchronized(lock) {
        if (_state.value.errorMessage != null) {
            _state.value = _state.value.copy(errorMessage = null)
        }
    }

    fun updateDraftText(text: String) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        val prevText = cur.draftText
        _state.value = cur.copy(draftText = text)
        persistActiveDraftInMemoryLocked()
        if (text != prevText) {
            handleDraftTextDidChangeForAutocompleteLocked(previousText = prevText, newText = text)
        }
    }

    fun dismissRecoveredDraftBanner() = synchronized(lock) {
        _state.value = _state.value.copy(draftRecoveredBanner = false)
    }

    fun discardCurrentDraft() = synchronized(lock) {
        val prev = _state.value.draftText
        activeSessionKeyLocked()?.let { promptQueueStore.clearDraft(it) }
        _state.value = _state.value.copy(draftText = "", draftRecoveredBanner = false)
        if (prev.isNotEmpty()) {
            handleDraftTextDidChangeForAutocompleteLocked(previousText = prev, newText = "")
        }
    }

    /** Appends dictated / OCR / Ask Agent prompt text into the composer without EVER auto-sending. */
    fun appendCapturedText(text: String) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return@synchronized
        val next = if (cur.draftText.trim().isEmpty()) trimmed else "${cur.draftText}\n$trimmed"
        _state.value = cur.copy(draftText = next)
        persistActiveDraftInMemoryLocked()
    }

    /**
     * Applies a tapped follow-up suggestion chip to the composer strictly in memory without
     * EVER auto-sending, overwriting a non-empty draft, or touching staged/uploaded attachments
     * (`PA-450`).
     */
    fun applyFollowUpSuggestion(suggestion: String): NativeFollowUpSuggestionResult = synchronized(lock) {
        val cur = _state.value
        val result = NativeFollowUpSuggestionPolicy.resolve(
            currentDraft = cur.draftText,
            suggestion = suggestion,
            isLocked = cur.isLocked,
        )
        when (result) {
            is NativeFollowUpSuggestionResult.FilledEmptyDraft -> {
                _state.value = cur.copy(draftText = result.nextDraft)
                persistActiveDraftInMemoryLocked()
            }
            is NativeFollowUpSuggestionResult.AppendedToNonEmptyDraft -> {
                _state.value = cur.copy(draftText = result.nextDraft)
                persistActiveDraftInMemoryLocked()
            }
            NativeFollowUpSuggestionResult.Ignored -> Unit
        }
        result
    }

    /**
     * Pre-fills the strictly memory-only draft for `(profileId, targetId)` without EVER
     * auto-sending (used by PA-414 1-tap "Ask Vault AI" on personal note annotations).
     * Updates the live composer immediately if that exact target is already active;
     * otherwise stores it in `promptQueueStore` (wiped on App Lock, logout, switch, or delete)
     * so opening that target hydrates it into the composer.
     */
    fun prefillDraftInMemory(
        text: String,
        profileId: String,
        targetId: String,
    ): Boolean = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || !AppLockPolicy.allowsFastPathPresentation(isLocked = cur.isLocked)) {
            return@synchronized false
        }
        val trimmed = text.trim()
        if (trimmed.isEmpty() || profileId.isBlank() || targetId.isBlank()) {
            return@synchronized false
        }
        val key = NativePromptSessionKey(profileId = profileId, targetId = targetId)
        val existing = if (activeProfile?.id == profileId && cur.target?.id == targetId) {
            cur.draftText
        } else {
            promptQueueStore.draft(key)
        }
        val combined = if (existing.trim().isEmpty()) trimmed else "$existing\n$trimmed"
        promptQueueStore.saveDraft(combined, key)
        if (activeProfile?.id == profileId && cur.target?.id == targetId) {
            _state.value = cur.copy(draftText = combined)
        }
        true
    }

    /**
     * Pre-fills the active native composer ONLY when the open target's `(sessionId, hostId, kind)`
     * strictly matches [payload]. Never modifies a different chat's draft and never auto-sends.
     */
    fun prefillAskAgentForMatchingTarget(payload: DiffViewerAskAgentPayload): Boolean = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || !AppLockPolicy.allowsDiffViewerPresentation(isLocked = cur.isLocked)) {
            return@synchronized false
        }
        val activeTarget = cur.target ?: return@synchronized false
        if (!activeTarget.matchesDiffAskAgentPayload(payload)) {
            return@synchronized false
        }
        val trimmed = payload.promptText.trim()
        if (trimmed.isEmpty()) return@synchronized false
        val next = if (cur.draftText.trim().isEmpty()) trimmed else "${cur.draftText}\n$trimmed"
        _state.value = cur.copy(draftText = next)
        persistActiveDraftInMemoryLocked()
        true
    }

    /**
     * Stages a strictly memory-only, single-use Ask Agent pre-fill bound to `(profileId, target.id)`
     * so opening [target] pre-fills ONLY that matching chat's composer (never auto-sending).
     * Wiped immediately on App Lock, logout, server switch, or server delete.
     */
    fun stageAskAgentPrefillForTarget(
        profileId: String,
        target: FastPathTargetSelection,
        payload: DiffViewerAskAgentPayload,
    ): Boolean = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || !AppLockPolicy.allowsDiffViewerPresentation(isLocked = cur.isLocked)) {
            return@synchronized false
        }
        if (!target.matchesDiffAskAgentPayload(payload)) {
            return@synchronized false
        }
        val trimmed = payload.promptText.trim()
        if (trimmed.isEmpty()) return@synchronized false
        pendingAskAgentPrefill = PendingAskAgentPrefill(
            profileId = profileId,
            targetId = target.id,
            payload = payload,
        )
        true
    }

    /**
     * Stages a strictly memory-only initial prompt entered in `NativeNewSessionSheet` (`PA-406`)
     * bound to `(profileId, targetId)`. Delivered automatically when [open] finishes connecting
     * to the matching structured session or Pocket Agent chat; preserved in the composer draft
     * if delivery fails; wiped immediately on App Lock, logout, server switch, or server delete.
     */
    fun queueInitialPromptForLaunch(
        prompt: String,
        profileId: String,
        targetId: String,
        attachmentIds: List<String> = emptyList(),
    ): Boolean = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || !AppLockPolicy.allowsFastPathPresentation(isLocked = cur.isLocked)) {
            return@synchronized false
        }
        val trimmed = prompt.trim()
        if ((trimmed.isEmpty() && attachmentIds.isEmpty()) || profileId.isBlank() || targetId.isBlank()) {
            return@synchronized false
        }
        pendingLaunchInitialPrompt = PendingLaunchInitialPrompt(
            profileId = profileId,
            targetId = targetId,
            text = trimmed,
            attachmentIds = attachmentIds,
        )
        _state.value = cur.copy(hasPendingInitialPrompt = true)
        true
    }

    /** Pre-fills strictly memory-only staged attachments for `(profileId, targetId)`. */
    fun prefillStagedAttachmentsInMemory(
        attachments: List<NativeChatComposerAttachment>,
        profileId: String,
        targetId: String,
    ) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || attachments.isEmpty() || profileId.isBlank() || targetId.isBlank()) return@synchronized
        val key = NativePromptSessionKey(profileId = profileId, targetId = targetId)
        val merged = promptQueueStore.stagedAttachments(key).toMutableList()
        for (att in attachments) {
            if (merged.none { it.id == att.id } && merged.size < SharePayloadExtractor.MAX_ATTACHMENTS) {
                merged.add(att)
            }
        }
        promptQueueStore.saveStagedAttachments(merged, key)
        if (activeProfile?.id == profileId && cur.target?.id == targetId) {
            _state.value = cur.copy(stagedAttachments = merged)
        }
    }

    /** Pre-fills strictly memory-only uploaded attachment IDs for `(profileId, targetId)`. */
    fun prefillUploadedAttachmentIdsInMemory(
        ids: List<String>,
        profileId: String,
        targetId: String,
    ) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || ids.isEmpty() || profileId.isBlank() || targetId.isBlank()) return@synchronized
        val key = NativePromptSessionKey(profileId = profileId, targetId = targetId)
        val merged = promptQueueStore.uploadedAttachmentIds(key).toMutableList()
        for (raw in ids) {
            val cleaned = raw.trim()
            if (cleaned.isNotEmpty() && cleaned !in merged) merged.add(cleaned)
        }
        promptQueueStore.saveUploadedAttachmentIds(merged, key)
        if (activeProfile?.id == profileId && cur.target?.id == targetId) {
            _state.value = cur.copy(pendingUploadedAttachmentIds = merged)
        }
    }

    fun addAttachment(attachment: NativeChatComposerAttachment) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        if (cur.stagedAttachments.size >= SharePayloadExtractor.MAX_ATTACHMENTS) {
            _state.value = cur.copy(
                errorMessage = "At most ${SharePayloadExtractor.MAX_ATTACHMENTS} attachments per message.",
            )
            return@synchronized
        }
        if (attachment.bytes.size > SharePayloadExtractor.MAX_ATTACHMENT_BYTES) {
            _state.value = cur.copy(
                errorMessage = "\"${attachment.safeFileName}\" exceeds the upload limit.",
            )
            return@synchronized
        }
        _state.value = cur.copy(
            stagedAttachments = cur.stagedAttachments + attachment,
            errorMessage = null,
        )
        persistActiveStagedAttachmentsInMemoryLocked()
    }

    fun removeAttachment(id: String) = synchronized(lock) {
        val cur = _state.value
        _state.value = cur.copy(stagedAttachments = cur.stagedAttachments.filterNot { it.id == id })
        persistActiveStagedAttachmentsInMemoryLocked()
    }

    // ---- Lifecycle & Memory-Only Wipes ----

    fun clearAll() = synchronized(lock) {
        clearLocked(
            locked = _state.value.isLocked,
            clearPromptQueueStore = true,
            deferSessionEditSocketClose = false,
        )
    }

    /**
     * Optimistically marks a `browser_help_request` resolved in this chat timeline
     * right after the user taps "Done — Hand Back to Agent" (or Cancel) in `NativeBrowserScreen`.
     */
    fun markBrowserHelpResolvedLocally(helpId: String, outcome: NativeBrowserHelpOutcome) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        val remaining = cur.pendingBrowserHelps.filterNot { it.id == helpId }
        val updatedTimeline = cur.timeline.map { item ->
            if (item is NativeChatTimelineItem.BrowserHelp && item.request.id == helpId) {
                item.copy(request = item.request.copy(resolvedOutcome = outcome.wireValue))
            } else {
                item
            }
        }
        if (remaining.size != cur.pendingBrowserHelps.size || updatedTimeline != cur.timeline) {
            _state.value = cur.copy(
                timeline = updatedTimeline,
                pendingBrowserHelps = remaining,
                streamTick = cur.streamTick + 1L,
            )
        }
    }

    fun setLocked(locked: Boolean) = synchronized(lock) {
        promptQueueStore.setLocked(locked)
        if (locked) {
            // Do NOT call `promptQueueStore.clearAll()` a second time here: `setLocked(true)`
            // already wiped with `APP_LOCK` reason so an in-flight server rewrite can finish
            // best-effort server-side restore without retaining any local state.
            autocompleteImpressionTracker?.clearWithoutReporting()
            autocompleteCache.clearAll()
            clearLocked(
                locked = true,
                clearPromptQueueStore = false,
                clearTranscriptCache = true,
                deferSessionEditSocketClose = true,
            )
        } else {
            _state.value = _state.value.copy(isLocked = false)
        }
    }

    /** Immediately purges all RAM-only cached transcripts on OS memory pressure (`PA-466`). */
    fun handleMemoryWarning() {
        transcriptCache.removeAll()
    }

    fun setAuthenticated(authenticated: Boolean) = synchronized(lock) {
        promptQueueStore.setAuthenticated(authenticated)
        if (!authenticated) {
            autocompleteImpressionTracker?.clearWithoutReporting()
            autocompleteCache.clearAll()
            clearLocked(
                locked = _state.value.isLocked,
                requiresWebLogin = true,
                clearPromptQueueStore = false,
                clearTranscriptCache = true,
                deferSessionEditSocketClose = false,
            )
        } else {
            _state.value = _state.value.copy(requiresWebLogin = false)
        }
    }

    fun handleServerSwitched() = synchronized(lock) {
        promptQueueStore.handleServerSwitched()
        autocompleteImpressionTracker?.clearWithoutReporting()
        autocompleteCache.clearAll()
        clearLocked(
            locked = _state.value.isLocked,
            clearPromptQueueStore = false,
            clearTranscriptCache = true,
            deferSessionEditSocketClose = false,
        )
    }

    fun handleServerDeleted() = synchronized(lock) {
        promptQueueStore.handleServerDeleted()
        autocompleteImpressionTracker?.clearWithoutReporting()
        autocompleteCache.clearAll()
        clearLocked(
            locked = _state.value.isLocked,
            clearPromptQueueStore = false,
            clearTranscriptCache = true,
            deferSessionEditSocketClose = false,
        )
    }

    /**
     * Tears down live streams and clears the active native chat [target] when leaving or
     * disposing the chat screen, while retaining any unsent draft, attachments, and parsed
     * transcript snapshot strictly in RAM (if unlocked) so reopening feels instant (`PA-397`, `PA-466`).
     */
    fun disconnectStreamsForDisappear(targetId: String) = synchronized(lock) {
        if (_state.value.target?.id != targetId) return@synchronized
        if (!_state.value.isLocked) {
            saveActiveTranscriptToCacheIfEligibleLocked()
            persistActiveDraftInMemoryLocked()
            persistActiveStagedAttachmentsInMemoryLocked()
            persistActiveUploadedAttachmentIdsInMemoryLocked()
            autocompleteImpressionTracker?.reset()
            flushAutocompleteMetricsLocked()
        } else {
            autocompleteImpressionTracker?.clearWithoutReporting()
        }
        val preservedPrefill = pendingAskAgentPrefill?.takeIf { it.targetId != targetId }
        val preservedJump = pendingJumpTarget?.takeIf { !_state.value.isLocked && it.targetId != targetId }
        clearLocked(
            locked = _state.value.isLocked,
            clearPromptQueueStore = false,
            clearTranscriptCache = false,
            deferSessionEditSocketClose = true,
        )
        pendingAskAgentPrefill = preservedPrefill
        pendingJumpTarget = preservedJump
    }

    /**
     * Disconnects and wipes this store's timeline and streams without clearing sibling tabs'
     * drafts inside the shared [promptQueueStore] (used by [SessionTabStore] on LRU eviction
     * or single-tab close, `PA-453`).
     */
    fun disconnectAndWipePreservingSharedDraftStore(saveActiveDraftFirst: Boolean) = synchronized(lock) {
        if (saveActiveDraftFirst && !_state.value.isLocked) {
            saveActiveTranscriptToCacheIfEligibleLocked()
            persistActiveDraftInMemoryLocked()
            persistActiveStagedAttachmentsInMemoryLocked()
            persistActiveUploadedAttachmentIdsInMemoryLocked()
        }
        clearLocked(
            locked = _state.value.isLocked,
            clearPromptQueueStore = false,
            clearTranscriptCache = false,
            deferSessionEditSocketClose = false,
        )
    }

    /**
     * Detaches the Compose view when switching to another connected tablet session tab while
     * keeping this tab's live SSE/WS stream, timeline, draft, and staged attachments warm in RAM (`PA-453`).
     */
    fun detachViewKeepingStreamWarm(targetId: String) = synchronized(lock) {
        val cur = _state.value
        if (cur.target?.id != targetId) return@synchronized
        if (!cur.isLocked) {
            persistActiveDraftInMemoryLocked()
            persistActiveStagedAttachmentsInMemoryLocked()
            persistActiveUploadedAttachmentIdsInMemoryLocked()
        }
        isViewAttached = false
        if (cur.highlightedTimelineItemId != null) {
            _state.value = cur.copy(highlightedTimelineItemId = null)
        }
    }

    /**
     * Re-attaches a Compose view to an already-warm pooled [NativeChatStore] for `(profile.id, target.id)`
     * without tearing down live streams or refetching history (`PA-453`).
     * Returns `true` if the warm session was re-attached, or `false` if [open] should run.
     */
    fun reattachViewIfWarm(
        target: FastPathTargetSelection,
        profile: ServerProfile?,
    ): Boolean = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || profile == null) return@synchronized false
        if (activeProfile?.id != profile.id || cur.target?.id != target.id) return@synchronized false
        val isWarm = cur.isConnectedStream ||
            cur.isLoadingHistory ||
            cur.isStreaming ||
            cur.timeline.isNotEmpty() ||
            cur.hasLoadedSessionOrConvMetadata
        if (!isWarm) return@synchronized false
        isViewAttached = true
        applyPendingJumpTargetIfMatchingLocked(
            profileId = profile.id,
            targetId = target.id,
            keepIfUnmatched = false,
        )
        true
    }

    /**
     * Starts [open] inside this store's coroutine scope when a launch or post-resume initial prompt
     * is staged for `(profile.id, target.id)` so switching tabs never cancels first-prompt delivery (`PA-453`).
     */
    fun ensureOpenForPendingInitialPrompt(
        target: FastPathTargetSelection,
        profile: ServerProfile,
        attachView: Boolean = false,
    ): Boolean {
        val shouldStart = synchronized(lock) {
            val cur = _state.value
            val pending = pendingLaunchInitialPrompt
            if (cur.isLocked ||
                !AppLockPolicy.allowsFastPathPresentation(isLocked = cur.isLocked) ||
                !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
                pending == null ||
                pending.profileId != profile.id ||
                pending.targetId != target.id
            ) {
                false
            } else {
                val key = NativePromptSessionKey(profile.id, target.id)
                if (inFlightLaunchOpenKey == key && inFlightLaunchOpenJob?.isActive == true) {
                    if (attachView) isViewAttached = true
                    return true
                }
                inFlightLaunchOpenKey = key
                true
            }
        }
        if (!shouldStart) return false
        val job = scope.launch {
            try {
                open(target = target, profile = profile)
            } finally {
                synchronized(lock) {
                    if (!attachView) {
                        isViewAttached = false
                    }
                    if (inFlightLaunchOpenKey == NativePromptSessionKey(profile.id, target.id)) {
                        inFlightLaunchOpenKey = null
                        inFlightLaunchOpenJob = null
                    }
                }
            }
        }
        synchronized(lock) {
            inFlightLaunchOpenJob = job
        }
        return true
    }

    // ---- Jump-to-Turn Navigation from Global Search (PA-411, Strictly Memory-Only) ----

    /**
     * Queues a jump-to-turn request for `(profileId, targetId)`. Only consumes immediately
     * when a live `NativeChatScreen` is currently attached to that exact target and history
     * has finished loading; otherwise retains it so the upcoming [open] resolves and highlights
     * the matched turn once the reopened view mounts.
     */
    fun requestJumpToTurn(
        profileId: String,
        targetId: String,
        turnIndex: Int?,
        eventId: String?,
    ) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || !AppLockPolicy.allowsGlobalSearchPresentation(isLocked = cur.isLocked)) {
            pendingJumpTarget = null
            return@synchronized
        }
        jumpNonceCounter += 1L
        val jump = NativeChatJumpTarget(
            profileId = profileId,
            targetId = targetId,
            turnIndex = turnIndex?.takeIf { it >= 0 },
            eventId = eventId?.trim()?.takeIf { it.isNotEmpty() },
            nonce = jumpNonceCounter,
        )
        pendingJumpTarget = jump
        val activeProf = activeProfile
        val currentTarget = cur.target
        if (isViewAttached &&
            activeProf != null &&
            activeProf.id == profileId &&
            currentTarget != null &&
            currentTarget.id == targetId &&
            !cur.isLoadingHistory
        ) {
            val directMatch = when {
                jump.eventId != null -> resolveJumpTargetTimelineItemId(
                    timeline = cur.timeline,
                    target = jump,
                    isTimelineWindowed = true,
                )
                !isHistoryWindowed -> resolveJumpTargetTimelineItemId(
                    timeline = cur.timeline,
                    target = jump,
                    isTimelineWindowed = false,
                )
                else -> null
            }
            if (directMatch != null) {
                pendingJumpTarget = null
                jumpRefetchJob?.cancel()
                jumpRefetchJob = null
                val nextTick = cur.jumpScrollTick + 1L
                _state.value = cur.copy(
                    highlightedTimelineItemId = directMatch,
                    jumpScrollTick = nextTick,
                )
                scheduleJumpHighlightAutoClearLocked(
                    matchedId = directMatch,
                    capturedGen = stateGeneration,
                    capturedTick = nextTick,
                )
            } else if (currentTarget is FastPathTargetSelection.CodingSession ||
                currentTarget is FastPathTargetSelection.Conversation
            ) {
                refetchWindowedHistoryForJumpLocked(
                    profile = activeProf,
                    target = currentTarget,
                    jump = jump,
                )
            } else {
                pendingJumpTarget = null
            }
        }
    }

    fun clearJumpHighlight() = synchronized(lock) {
        jumpHighlightClearJob?.cancel()
        jumpHighlightClearJob = null
        val cur = _state.value
        if (cur.highlightedTimelineItemId != null) {
            _state.value = cur.copy(highlightedTimelineItemId = null)
        }
    }

    private fun scheduleJumpHighlightAutoClearLocked(
        matchedId: String,
        capturedGen: Long,
        capturedTick: Long,
    ) {
        jumpHighlightClearJob?.cancel()
        jumpHighlightClearJob = null
        val duration = jumpHighlightDurationMs
        if (duration <= 0L) return
        jumpHighlightClearJob = scope.launch {
            delay(duration)
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked &&
                    stateGeneration == capturedGen &&
                    cur.jumpScrollTick == capturedTick &&
                    cur.highlightedTimelineItemId == matchedId
                ) {
                    _state.value = cur.copy(highlightedTimelineItemId = null)
                }
            }
        }
    }

    private fun refetchWindowedHistoryForJumpLocked(
        profile: ServerProfile,
        target: FastPathTargetSelection,
        jump: NativeChatJumpTarget,
    ) {
        val window = NativeChatHistoryWindow(
            aroundEventId = jump.eventId,
            aroundTurnIndex = jump.turnIndex,
        ).takeIf { it.hasParams } ?: run {
            pendingJumpTarget = null
            return
        }
        jumpRefetchJob?.cancel()
        val capturedGen = stateGeneration
        jumpRefetchJob = scope.launch {
            try {
                val refetched = service.fetchHistory(
                    profile = profile,
                    target = target,
                    historyWindow = window,
                )
                synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != capturedGen || pendingJumpTarget?.nonce != jump.nonce) {
                        return@synchronized
                    }
                    pendingJumpTarget = null
                    if (refetched.isEmpty()) {
                        return@synchronized
                    }
                    val prevState = cur
                    val prevSeenKeys = seenEventKeys.toSet()
                    val prevWindowed = isHistoryWindowed

                    seenEventKeys.clear()
                    _state.value = cur.copy(
                        timeline = emptyList(),
                        highlightedTimelineItemId = null,
                    )
                    for (ev in refetched) {
                        applyEventLocked(ev, NativeChatStreamSource.HISTORY)
                    }
                    val refetchedWindowed = target !is FastPathTargetSelection.PlannerChat &&
                        refetched.size >= SERVER_DEFAULT_HISTORY_WINDOW_EVENTS
                    val matchedId = resolveJumpTargetTimelineItemId(
                        timeline = _state.value.timeline,
                        target = jump,
                        isTimelineWindowed = refetchedWindowed || jump.eventId != null,
                    )
                    if (matchedId != null) {
                        isHistoryWindowed = refetchedWindowed
                        val nextTick = _state.value.jumpScrollTick + 1L
                        _state.value = _state.value.copy(
                            pendingApprovals = prevState.pendingApprovals,
                            pendingBrowserHelps = prevState.pendingBrowserHelps,
                            highlightedTimelineItemId = matchedId,
                            jumpScrollTick = nextTick,
                        )
                        scheduleJumpHighlightAutoClearLocked(
                            matchedId = matchedId,
                            capturedGen = capturedGen,
                            capturedTick = nextTick,
                        )
                    } else if (jump.eventId == null) {
                        // Show the server's centered window around turnIndex without highlighting a wrong turn.
                        isHistoryWindowed = refetchedWindowed
                        _state.value = _state.value.copy(
                            pendingApprovals = prevState.pendingApprovals,
                            pendingBrowserHelps = prevState.pendingBrowserHelps,
                        )
                    } else {
                        // Event still absent even in refetched window; keep prior timeline intact.
                        seenEventKeys.clear()
                        seenEventKeys.addAll(prevSeenKeys)
                        isHistoryWindowed = prevWindowed
                        _state.value = prevState
                    }
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: NativeChatError) {
                var notifyUnauth = false
                synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != capturedGen) return@synchronized
                    if (pendingJumpTarget?.nonce == jump.nonce) {
                        pendingJumpTarget = null
                    }
                    if (err == NativeChatError.Unauthorized) {
                        clearLocked(cur.isLocked, requiresWebLogin = true, errorMessage = err.userMessage)
                        notifyUnauth = true
                    }
                }
                if (notifyUnauth) onUnauthorized?.invoke()
            } catch (_: Exception) {
                synchronized(lock) {
                    if (stateGeneration == capturedGen && pendingJumpTarget?.nonce == jump.nonce) {
                        pendingJumpTarget = null
                    }
                }
            }
        }
    }

    private fun applyPendingJumpTargetIfMatchingLocked(
        profileId: String,
        targetId: String,
        keepIfUnmatched: Boolean = false,
    ) {
        val cur = _state.value
        val pending = pendingJumpTarget ?: return
        if (cur.isLocked || pending.profileId != profileId || pending.targetId != targetId) {
            return
        }
        if (cur.timeline.isEmpty() && keepIfUnmatched) {
            return
        }
        val requireStrictWindow = isHistoryWindowed || (keepIfUnmatched && pending.eventId != null)
        val matchedId = resolveJumpTargetTimelineItemId(
            timeline = cur.timeline,
            target = pending,
            isTimelineWindowed = requireStrictWindow,
        )
        if (matchedId == null && keepIfUnmatched) {
            return
        }
        pendingJumpTarget = null
        if (matchedId != null) {
            val nextTick = cur.jumpScrollTick + 1L
            _state.value = cur.copy(
                highlightedTimelineItemId = matchedId,
                jumpScrollTick = nextTick,
            )
            scheduleJumpHighlightAutoClearLocked(
                matchedId = matchedId,
                capturedGen = stateGeneration,
                capturedTick = nextTick,
            )
        }
    }

    /** Explicitly clears the active native chat target while retaining unlocked in-memory draft recovery. */
    fun closeActiveTarget() = synchronized(lock) {
        if (_state.value.target == null && pendingAskAgentPrefill == null) return@synchronized
        if (!_state.value.isLocked) {
            persistActiveDraftInMemoryLocked()
        }
        clearLocked(
            locked = _state.value.isLocked,
            clearPromptQueueStore = false,
            deferSessionEditSocketClose = true,
        )
    }

    fun handleNetworkPathChanged(isOnline: Boolean, profile: ServerProfile?) {
        val shouldReconnect = synchronized(lock) {
            isNetworkOnline = isOnline
            val cur = _state.value
            if (cur.isLocked || !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked)) {
                reconnectJob?.cancel()
                reconnectJob = null
                _state.value = cur.copy(isReconnecting = false)
                return
            }
            if (!isOnline) {
                reconnectJob?.cancel()
                reconnectJob = null
                _state.value = cur.copy(isConnectedStream = false, isReconnecting = false)
                return
            }
            val currentTarget = cur.target
            val effectiveProfile = profile ?: activeProfile
            if (cur.requiresWebLogin || isStreamClosedForSessionEnd || currentTarget == null || effectiveProfile == null) {
                null
            } else when (currentTarget) {
                is FastPathTargetSelection.PlannerChat -> Triple(currentTarget, effectiveProfile, stateGeneration)
                is FastPathTargetSelection.CodingSession ->
                    if (cur.sessionIsLive) Triple(currentTarget, effectiveProfile, stateGeneration) else null
                else -> null
            }
        }
        if (shouldReconnect != null) {
            val (t, p, gen) = shouldReconnect
            triggerImmediateReconnect(t, p, gen)
        }
    }

    // ---- Open & Stream ----

    suspend fun open(
        target: FastPathTargetSelection,
        profile: ServerProfile?,
    ) {
        val resolvedProfile = profile ?: run {
            synchronized(lock) {
                val cur = _state.value
                clearLocked(cur.isLocked, errorMessage = NativeChatError.NotConfigured.userMessage)
            }
            return
        }
        val sessionKey = NativePromptSessionKey(profileId = resolvedProfile.id, targetId = target.id)
        val (capturedGen, historyWindow, cachedSnapshot, canSkipFullHistoryFetch) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsFastPathPresentation(isLocked = cur.isLocked) ||
                !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked)
            ) {
                clearLocked(cur.isLocked)
                return
            }
            val prevProfile = activeProfile
            val deferEditSocket = when {
                prevProfile != null -> prevProfile.id == resolvedProfile.id
                inFlightSessionServerEditProfileId != null -> inFlightSessionServerEditProfileId == resolvedProfile.id
                else -> false
            }
            if (!cur.isLocked &&
                prevProfile != null &&
                prevProfile.id == resolvedProfile.id &&
                prevProfile.urlString == resolvedProfile.urlString
            ) {
                saveActiveTranscriptToCacheIfEligibleLocked()
                persistActiveDraftInMemoryLocked()
                persistActiveStagedAttachmentsInMemoryLocked()
                persistActiveUploadedAttachmentIdsInMemoryLocked()
            } else if (prevProfile != null &&
                (prevProfile.id != resolvedProfile.id || prevProfile.urlString != resolvedProfile.urlString)
            ) {
                transcriptCache.removeAll()
                if (prevProfile.id != resolvedProfile.id) {
                    promptQueueStore.handleServerSwitched()
                }
            } else if (inFlightSessionServerEditProfileId != null && inFlightSessionServerEditProfileId != resolvedProfile.id) {
                transcriptCache.removeAll()
                promptQueueStore.handleServerSwitched()
            }
            teardownStreamsLocked(deferSessionEditSocketClose = deferEditSocket)
            stateGeneration += 1
            activeConnectionId += 1
            activeProfile = resolvedProfile
            seenEventKeys.clear()
            activePlannerPostStreams = 0
            lastStructuredSeq = 0
            lastStructuredEpoch = null
            hasAttachedStructuredOnce = false
            attachedStructuredConnectionId = null
            pendingIdleFlushConnectionId = null
            isFlushingLocalFollowUp = false
            isStreamClosedForSessionEnd = false
            isHistoryWindowed = false
            val live = when (target) {
                is FastPathTargetSelection.PlannerChat -> true
                is FastPathTargetSelection.CodingSession -> target.isLive
                is FastPathTargetSelection.Conversation,
                is FastPathTargetSelection.NotesVault,
                is FastPathTargetSelection.DocWorkspace,
                is FastPathTargetSelection.TerminalSession,
                -> false
            }
            val matchedPrefill = pendingAskAgentPrefill?.takeIf { pending ->
                pending.profileId == resolvedProfile.id &&
                    pending.targetId == target.id &&
                    target.matchesDiffAskAgentPayload(pending.payload)
            }
            pendingAskAgentPrefill = null
            val matchedLaunchPrompt = pendingLaunchInitialPrompt?.takeIf { pending ->
                pending.profileId == resolvedProfile.id && pending.targetId == target.id
            }
            if (matchedLaunchPrompt == null) {
                pendingLaunchInitialPrompt = null
            }
            val matchedJump = pendingJumpTarget?.takeIf { pending ->
                pending.profileId == resolvedProfile.id && pending.targetId == target.id
            }
            pendingJumpTarget = matchedJump
            val jumpWindow = if (matchedJump != null &&
                (target is FastPathTargetSelection.CodingSession || target is FastPathTargetSelection.Conversation)
            ) {
                NativeChatHistoryWindow(
                    aroundEventId = matchedJump.eventId,
                    aroundTurnIndex = matchedJump.turnIndex,
                ).takeIf { it.hasParams }
            } else {
                null
            }
            isViewAttached = true
            val restoredDraft = promptQueueStore.draft(sessionKey)
            val prefillText = matchedPrefill?.payload?.promptText?.trim().orEmpty()
            val combinedDraft = when {
                restoredDraft.trim().isEmpty() -> prefillText
                prefillText.isEmpty() -> restoredDraft
                else -> "$restoredDraft\n$prefillText"
            }
            val initialDraft = if (combinedDraft.trim().isEmpty() && matchedLaunchPrompt != null) {
                matchedLaunchPrompt.text
            } else {
                combinedDraft
            }
            val queued = promptQueueStore.queuedPrompts(sessionKey)
            val restoredStaged = promptQueueStore.stagedAttachments(sessionKey)
            val restoredUploaded = promptQueueStore.uploadedAttachmentIds(sessionKey)
            val cached = transcriptCache.snapshot(
                key = NativeTranscriptCacheKey(profileId = resolvedProfile.id, targetId = target.id),
                originUrlString = resolvedProfile.urlString,
            )
            val baseUiState = NativeChatUiState(
                target = target,
                isLoadingHistory = cached == null,
                sessionIsLive = live,
                isLocked = cur.isLocked,
                draftText = initialDraft,
                stagedAttachments = restoredStaged,
                pendingUploadedAttachmentIds = restoredUploaded,
                draftRecoveredBanner = restoredDraft.trim().isNotEmpty(),
                queuedPrompts = queued,
                queuedPromptCount = queued.size,
                isMutatingQueue = promptQueueStore.isMutatingQueue,
                skipApprovalsEnabled = target.initialSkipApprovalsEnabled(),
                hasPendingInitialPrompt = matchedLaunchPrompt != null,
            )
            if (cached != null) {
                _state.value = restoreTranscriptSnapshotLocked(baseUiState, cached)
                val awaitsStreamReplay = target is FastPathTargetSelection.CodingSession && target.isLive
                applyPendingJumpTargetIfMatchingLocked(
                    profileId = resolvedProfile.id,
                    targetId = target.id,
                    keepIfUnmatched = awaitsStreamReplay || jumpWindow != null,
                )
            } else {
                _state.value = baseUiState
            }
            if (prefillText.isNotEmpty() || matchedLaunchPrompt != null) {
                promptQueueStore.saveDraft(initialDraft, sessionKey)
            }
            resetAutocompleteForChatOpenLocked(profile = resolvedProfile, target = target)
            val skipHistory = cached != null &&
                jumpWindow == null &&
                target is FastPathTargetSelection.CodingSession &&
                target.isLive &&
                cached.sessionIsLive &&
                cached.hasStructuredCursor
            OpenHistoryPlan(stateGeneration, jumpWindow, cached, skipHistory)
        }

        if (cachedSnapshot != null) {
            scope.launch { service.markRead(resolvedProfile, target) }
            scheduleHeaderMetadataRefresh(
                profile = resolvedProfile,
                target = target,
                generation = capturedGen,
            )
            synchronized(lock) {
                if (!_state.value.isLocked && stateGeneration == capturedGen) {
                    refreshTranscriptVocabularyIfIdleLocked()
                    scheduleAutocompleteAttachSyncLocked(
                        profile = resolvedProfile,
                        target = target,
                        generation = capturedGen,
                    )
                    recomputeInlineCompletionLocked(scheduleModel = false)
                }
            }
        }

        if (!canSkipFullHistoryFetch) {
            try {
                val (parsedHistory, targetMetadata) = coroutineScope {
                    val metadataDeferred = if (target is FastPathTargetSelection.CodingSession ||
                        target is FastPathTargetSelection.PlannerChat
                    ) {
                        async {
                            try {
                                service.fetchFullTargetMetadata(profile = resolvedProfile, target = target)
                            } catch (ce: CancellationException) {
                                throw ce
                            } catch (err: NativeChatError) {
                                if (err == NativeChatError.Unauthorized ||
                                    err == NativeChatError.CrossOriginRedirectRefused
                                ) {
                                    throw err
                                }
                                null
                            } catch (_: Exception) {
                                null
                            }
                        }
                    } else {
                        null
                    }
                    val fetchedHistory = service.fetchHistoryWithMetadata(
                        profile = resolvedProfile,
                        target = target,
                        historyWindow = historyWindow,
                    )
                    val fetchedMetadata = metadataDeferred?.await()
                    fetchedHistory to fetchedMetadata
                }
                val history = parsedHistory.events
                val stillValid = synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != capturedGen) return
                    if (cachedSnapshot != null) {
                        if (target is FastPathTargetSelection.PlannerChat) {
                            applyRefetchedPlannerHistoryLocked(history)
                        } else {
                            applySilentRefetchedHistoryLocked(history)
                        }
                    } else {
                        for (ev in history) {
                            applyEventLocked(ev, NativeChatStreamSource.HISTORY)
                        }
                    }
                    isHistoryWindowed = target !is FastPathTargetSelection.PlannerChat &&
                        history.size >= SERVER_DEFAULT_HISTORY_WINDOW_EVENTS
                    val effectiveSkip = targetMetadata?.skipApprovalsEnabled ?: _state.value.skipApprovalsEnabled
                    val updatedTarget = if (targetMetadata != null) {
                        _state.value.target?.withSkipApprovalsEnabled(targetMetadata.skipApprovalsEnabled)
                    } else {
                        _state.value.target
                    }
                    val sessMeta = targetMetadata?.sessionMetadata
                    val planMeta = targetMetadata?.plannerMetadata
                    val curAfter = _state.value
                    _state.value = curAfter.copy(
                        target = updatedTarget,
                        skipApprovalsEnabled = effectiveSkip,
                        sessionMetadata = sessMeta?.mergingGitMetadata(curAfter.sessionMetadata) ?: curAfter.sessionMetadata,
                        plannerMetadata = planMeta ?: curAfter.plannerMetadata,
                        conversationMetadata = parsedHistory.conversation ?: curAfter.conversationMetadata,
                        transcriptAgentSessionId = parsedHistory.agentSessionId ?: curAfter.transcriptAgentSessionId,
                        transcriptCwd = parsedHistory.cwd ?: curAfter.transcriptCwd,
                        hasLoadedSessionOrConvMetadata = true,
                        activeModelId = curAfter.activeModelId ?: planMeta?.lastModelId ?: sessMeta?.model,
                        activeEffort = curAfter.activeEffort ?: planMeta?.lastEffort,
                        thinkingEnabled = planMeta?.thinkingEnabled ?: curAfter.thinkingEnabled,
                        activeModeId = curAfter.activeModeId ?: sessMeta?.agentMode,
                        rateLimit = curAfter.rateLimit ?: sessMeta?.rateLimit,
                        isLoadingHistory = false,
                        highlightedTimelineItemId = if (cachedSnapshot == null) null else curAfter.highlightedTimelineItemId,
                    )
                    val awaitsStreamReplay = target is FastPathTargetSelection.CodingSession && target.isLive
                    applyPendingJumpTargetIfMatchingLocked(
                        profileId = resolvedProfile.id,
                        targetId = target.id,
                        keepIfUnmatched = awaitsStreamReplay,
                    )
                    true
                }
                if (stillValid && target is FastPathTargetSelection.PlannerChat) {
                    val initialQueued = runCatching {
                        service.fetchPlannerQueuedPrompts(
                            profile = resolvedProfile,
                            chatId = target.chatId,
                            hostId = target.hostId,
                        )
                    }.getOrNull()
                    if (initialQueued != null) {
                        synchronized(lock) {
                            if (!_state.value.isLocked && stateGeneration == capturedGen) {
                                promptQueueStore.applyPlannerQueueSnapshot(initialQueued, sessionKey)
                                syncPublishedQueueFromStoreLocked()
                            }
                        }
                    }
                }
                if (stillValid && cachedSnapshot == null) {
                    scope.launch { service.markRead(resolvedProfile, target) }
                    scheduleHeaderMetadataRefresh(
                        profile = resolvedProfile,
                        target = target,
                        generation = capturedGen,
                    )
                    synchronized(lock) {
                        if (!_state.value.isLocked && stateGeneration == capturedGen) {
                            refreshTranscriptVocabularyIfIdleLocked()
                            scheduleAutocompleteAttachSyncLocked(
                                profile = resolvedProfile,
                                target = target,
                                generation = capturedGen,
                            )
                            recomputeInlineCompletionLocked(scheduleModel = false)
                        }
                    }
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: NativeChatError) {
                val notifyUnauthorized = synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != capturedGen) return
                    when (err) {
                        NativeChatError.Unauthorized -> {
                            clearLocked(cur.isLocked, requiresWebLogin = true, errorMessage = err.userMessage)
                            true
                        }
                        is NativeChatError.NotFound -> {
                            transcriptCache.remove(profileId = resolvedProfile.id, targetId = target.id)
                            val clearedLaunchPrompt = pendingLaunchInitialPrompt?.profileId == resolvedProfile.id &&
                                pendingLaunchInitialPrompt?.targetId == target.id
                            if (clearedLaunchPrompt) {
                                pendingLaunchInitialPrompt = null
                            }
                            isStreamClosedForSessionEnd = true
                            _state.value = cur.copy(
                                isLoadingHistory = false,
                                errorMessage = err.userMessage,
                                hasPendingInitialPrompt = if (clearedLaunchPrompt) false else cur.hasPendingInitialPrompt,
                            )
                            return
                        }
                        else -> {
                            _state.value = cur.copy(isLoadingHistory = false, errorMessage = err.userMessage)
                            false
                        }
                    }
                }
                if (notifyUnauthorized) {
                    onUnauthorized?.invoke()
                    return
                }
            } catch (err: Exception) {
                synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != capturedGen) return
                    _state.value = cur.copy(
                        isLoadingHistory = false,
                        errorMessage = err.message ?: "Failed to load history.",
                    )
                }
            }
        }

        when (target) {
            is FastPathTargetSelection.PlannerChat -> {
                startPlannerObserver(
                    profile = resolvedProfile,
                    chatId = target.chatId,
                    hostId = target.hostId,
                    generation = capturedGen,
                    refetchHistoryFirst = false,
                )
                consumePendingLaunchInitialPromptIfMatching(
                    profile = resolvedProfile,
                    targetId = target.id,
                    generation = capturedGen,
                )
            }

            is FastPathTargetSelection.CodingSession -> if (target.isLive) {
                startStructuredSessionStream(
                    profile = resolvedProfile,
                    sessionId = target.sessionId,
                    hostId = target.hostId,
                    generation = capturedGen,
                )
                consumePendingLaunchInitialPromptIfMatching(
                    profile = resolvedProfile,
                    targetId = target.id,
                    generation = capturedGen,
                )
            } else {
                restoreUnconsumedLaunchPromptToDraftIfMatching(
                    profile = resolvedProfile,
                    targetId = target.id,
                    generation = capturedGen,
                )
            }

            is FastPathTargetSelection.Conversation,
            is FastPathTargetSelection.NotesVault,
            is FastPathTargetSelection.DocWorkspace,
            is FastPathTargetSelection.TerminalSession,
            -> restoreUnconsumedLaunchPromptToDraftIfMatching(
                profile = resolvedProfile,
                targetId = target.id,
                generation = capturedGen,
            )
        }
    }

    private suspend fun consumePendingLaunchInitialPromptIfMatching(
        profile: ServerProfile,
        targetId: String,
        generation: Long,
    ) {
        val pending = synchronized(lock) {
            val cur = _state.value
            val p = pendingLaunchInitialPrompt
            if (cur.isLocked ||
                !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
                stateGeneration != generation ||
                p == null ||
                p.profileId != profile.id ||
                p.targetId != targetId
            ) {
                null
            } else {
                p
            }
        } ?: return
        sendDraftInternal(profile = profile, launchPrompt = pending)
    }

    private fun restoreUnconsumedLaunchPromptToDraftIfMatching(
        profile: ServerProfile,
        targetId: String,
        generation: Long,
    ) = synchronized(lock) {
        val cur = _state.value
        val p = pendingLaunchInitialPrompt ?: return@synchronized
        if (cur.isLocked ||
            !AppLockPolicy.allowsFastPathPresentation(isLocked = cur.isLocked) ||
            stateGeneration != generation ||
            p.profileId != profile.id ||
            p.targetId != targetId
        ) {
            return@synchronized
        }
        val key = activeSessionKeyLocked() ?: NativePromptSessionKey(profileId = profile.id, targetId = targetId)
        restoreFailedDraftInMemoryLocked(text = p.text, sessionKey = key, generation = generation)
        pendingLaunchInitialPrompt = null
        _state.value = _state.value.copy(hasPendingInitialPrompt = false)
    }

    private fun clearPendingLaunchPromptIfMatchingLocked(launchPrompt: PendingLaunchInitialPrompt?) {
        val lp = launchPrompt ?: return
        val current = pendingLaunchInitialPrompt ?: return
        if (current.profileId == lp.profileId && current.targetId == lp.targetId && current.text == lp.text) {
            pendingLaunchInitialPrompt = null
            _state.value = _state.value.copy(hasPendingInitialPrompt = false)
        }
    }

    private fun restoreFailedDraftInMemoryLocked(
        text: String,
        attachments: List<NativeChatComposerAttachment> = emptyList(),
        sessionKey: NativePromptSessionKey?,
        generation: Long,
        uploadedAttachmentIds: List<String> = emptyList(),
    ) {
        val cur = _state.value
        if (cur.isLocked ||
            !AppLockPolicy.allowsFastPathPresentation(isLocked = cur.isLocked) ||
            stateGeneration != generation
        ) {
            return
        }
        if (text.trim().isNotEmpty()) {
            if (cur.draftText.trim().isEmpty()) {
                _state.value = cur.copy(draftText = text)
            }
            if (sessionKey != null && promptQueueStore.draft(sessionKey).trim().isEmpty()) {
                promptQueueStore.saveDraft(text, sessionKey)
            }
        }
        if (attachments.isNotEmpty() && _state.value.stagedAttachments.isEmpty()) {
            _state.value = _state.value.copy(stagedAttachments = attachments)
            if (sessionKey != null) {
                promptQueueStore.saveStagedAttachments(attachments, sessionKey)
            }
        }
        if (uploadedAttachmentIds.isNotEmpty()) {
            val merged = _state.value.pendingUploadedAttachmentIds.toMutableList()
            for (id in uploadedAttachmentIds) {
                if (id !in merged) merged.add(id)
            }
            _state.value = _state.value.copy(pendingUploadedAttachmentIds = merged)
            if (sessionKey != null) {
                promptQueueStore.saveUploadedAttachmentIds(merged, sessionKey)
            }
        }
    }

    private fun recordSentPromptHistoryLocked(text: String, isHumanSend: Boolean = true) {
        val cur = _state.value
        if (cur.isLocked) return
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        if (isHumanSend) {
            autocompleteImpressionTracker?.recordSend(sentText = trimmed)
        }
        val updated = buildList {
            add(trimmed)
            for (existing in cur.sentPromptHistory) {
                if (existing != trimmed) add(existing)
                if (size >= NativePromptHistoryScope.MAX_ENTRIES) break
            }
        }
        _state.value = cur.copy(sentPromptHistory = updated)
        if (isHumanSend) {
            recordHumanPromptInAutocompleteHistoryLocked(trimmed)
        }
    }

    // ---- Send Message / Prompt (Including In-Place Resume & Single-Flight Guard) ----

    suspend fun sendDraft(profile: ServerProfile?) {
        sendDraftInternal(profile = profile, launchPrompt = null)
    }

    private suspend fun sendDraftInternal(
        profile: ServerProfile?,
        launchPrompt: PendingLaunchInitialPrompt?,
    ) {
        val snapshot = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked ||
                !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
                profile == null ||
                cur.target == null
            ) {
                return
            }
            // Double-send guard for live sends and in-place resumes.
            if (launchPrompt == null && (cur.isSending || cur.isResumingSession)) {
                return
            }
            val rawText = if (launchPrompt != null && cur.draftText.trim().isEmpty()) {
                launchPrompt.text
            } else {
                cur.draftText
            }
            val trimmed = rawText.trim()
            val attachmentsToSend = if (launchPrompt == null) cur.stagedAttachments else emptyList()
            val preUploadedIds = launchPrompt?.attachmentIds ?: cur.pendingUploadedAttachmentIds
            if (trimmed.isEmpty() && attachmentsToSend.isEmpty() && preUploadedIds.isEmpty()) return

            val attachedNoteCtx = activeNotePromptContext?.takeIf { it.hasAnyActiveChip }
            val wireText = if (attachedNoteCtx != null && trimmed.isNotEmpty()) {
                NativeNotePromptContextFormatter.appendNoteContext(trimmed, attachedNoteCtx)
            } else {
                trimmed
            }

            val needsResume = when (cur.target) {
                is FastPathTargetSelection.CodingSession -> !cur.sessionIsLive
                is FastPathTargetSelection.Conversation -> true
                else -> false
            }

            var resumeDescriptor: NativeChatResumeDescriptor? = null
            if (needsResume) {
                when (val rState = cur.resumeState) {
                    is NativeChatResumeState.BootResuming -> {
                        _state.value = cur.copy(
                            errorMessage = rState.reason ?: "Session is resuming after a server restart — please wait.",
                        )
                        return
                    }
                    NativeChatResumeState.LoadingMetadata -> {
                        _state.value = cur.copy(errorMessage = "Loading session details — please wait a moment.")
                        return
                    }
                    is NativeChatResumeState.CannotResume -> {
                        _state.value = cur.copy(errorMessage = rState.reason)
                        return
                    }
                    is NativeChatResumeState.CanResume -> {
                        if (!resumeFlightGuard.tryBegin()) return
                        resumeDescriptor = rState.descriptor
                    }
                    NativeChatResumeState.Live -> Unit
                }
            }

            jumpHighlightClearJob?.cancel()
            jumpHighlightClearJob = null
            _state.value = cur.copy(
                draftText = rawText,
                isSending = true,
                isResumingSession = resumeDescriptor != null,
                errorMessage = null,
                highlightedTimelineItemId = null,
            )
            SendSnapshot(
                target = cur.target,
                text = trimmed,
                wireText = wireText,
                hadNoteContext = attachedNoteCtx != null,
                attachments = attachmentsToSend,
                preUploadedIds = preUploadedIds,
                resumeDescriptor = resumeDescriptor,
                generation = stateGeneration,
            )
        }

        val target = snapshot.target
        val text = snapshot.text
        val wireText = snapshot.wireText
        val hadNoteContext = snapshot.hadNoteContext
        val attachmentsToSend = snapshot.attachments
        val preUploadedIds = snapshot.preUploadedIds
        val resumeDescriptor = snapshot.resumeDescriptor
        val capturedGen = snapshot.generation

        fun finishResumeGuardOnFailure() {
            if (resumeDescriptor != null) {
                resumeFlightGuard.finish()
                synchronized(lock) {
                    if (stateGeneration == capturedGen) {
                        _state.value = _state.value.copy(isResumingSession = false)
                    }
                }
            }
        }

        val uploadedIds = preUploadedIds.toMutableList()
        for (att in attachmentsToSend) {
            try {
                val attId = service.uploadAttachment(
                    profile = profile!!,
                    hostId = target.hostId,
                    fileName = att.safeFileName,
                    mimeType = att.safeMimeType,
                    bytes = att.bytes,
                )
                synchronized(lock) {
                    if (_state.value.isLocked || stateGeneration != capturedGen) {
                        finishResumeGuardOnFailure()
                        return
                    }
                }
                uploadedIds.add(attId)
            } catch (ce: CancellationException) {
                finishResumeGuardOnFailure()
                throw ce
            } catch (err: NativeChatError) {
                finishResumeGuardOnFailure()
                val notifyUnauthorized = synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != capturedGen) return
                    if (err == NativeChatError.Unauthorized) {
                        clearLocked(cur.isLocked, requiresWebLogin = true)
                        true
                    } else {
                        _state.value = cur.copy(
                            isSending = false,
                            errorMessage = "Attachment upload failed: ${err.userMessage}",
                        )
                        false
                    }
                }
                if (notifyUnauthorized) onUnauthorized?.invoke()
                return
            } catch (err: Exception) {
                finishResumeGuardOnFailure()
                synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != capturedGen) return
                    _state.value = cur.copy(
                        isSending = false,
                        errorMessage = "Attachment upload failed: ${err.message.orEmpty()}",
                    )
                }
                return
            }
        }

        // In-place resume of an ended coding session or saved conversation via `POST /api/sessions`.
        if (resumeDescriptor != null) {
            val oldTargetId = target.id
            val modelState = synchronized(lock) { _state.value.effectiveResumeModelState }
            val payload = NativeChatResumePolicy.buildRequestPayload(
                descriptor = resumeDescriptor,
                model = modelState.resumeModelForRequest,
                effort = modelState.resumeEffortForRequest,
            )
            try {
                val created = service.resumeSession(
                    profile = profile!!,
                    hostId = resumeDescriptor.hostId,
                    payload = payload,
                )
                val shouldOpenInPlace = synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != capturedGen) {
                        resumeFlightGuard.finish()
                        return
                    }
                    recordSentPromptHistoryLocked(text, isHumanSend = launchPrompt == null)
                    val key = activeSessionKeyLocked()
                    key?.let {
                        promptQueueStore.clearDraft(it)
                        promptQueueStore.clearStagedAttachments(it)
                        promptQueueStore.clearUploadedAttachmentIds(it)
                    }
                    clearPendingLaunchPromptIfMatchingLocked(launchPrompt)
                    _state.value = _state.value.copy(
                        draftText = if (_state.value.draftText.trim() == text) "" else _state.value.draftText,
                        draftRecoveredBanner = false,
                        stagedAttachments = emptyList(),
                        pendingUploadedAttachmentIds = emptyList(),
                    )
                    true
                }
                if (!shouldOpenInPlace) return

                val resolvedTitle = created.title.trim().ifEmpty {
                    resumeDescriptor.title ?: resumeDescriptor.agentDisplayName
                }
                val resolvedAgentName = created.agentDisplayName.trim().ifEmpty {
                    resumeDescriptor.agentDisplayName
                }
                val resolvedCwd = created.cwd.trim().ifEmpty { resumeDescriptor.cwd }
                // Carry over exact skipPermissions from the created/original session (never silently flipped).
                val newTarget = FastPathTargetSelection.CodingSession(
                    sessionId = created.id,
                    hostId = resumeDescriptor.hostId,
                    title = resolvedTitle,
                    agentDisplayName = resolvedAgentName,
                    cwd = resolvedCwd,
                    isLive = true,
                    skipPermissionsEnabled = created.skipPermissionsEnabled,
                )
                val resumedCb = onSessionResumed
                if (resumedCb != null) {
                    resumedCb(oldTargetId, newTarget, wireText, uploadedIds)
                    if (hadNoteContext) onDidSendWithNoteContext?.invoke()
                    resumeFlightGuard.finish()
                    synchronized(lock) {
                        if (stateGeneration == capturedGen) {
                            _state.value = _state.value.copy(isResumingSession = false, isSending = false)
                        }
                    }
                } else {
                    queueInitialPromptForLaunch(
                        prompt = wireText,
                        profileId = profile.id,
                        targetId = newTarget.id,
                        attachmentIds = uploadedIds,
                    )
                    if (hadNoteContext) onDidSendWithNoteContext?.invoke()
                    resumeFlightGuard.finish()
                    synchronized(lock) {
                        if (stateGeneration == capturedGen) {
                            _state.value = _state.value.copy(isResumingSession = false, isSending = false)
                        }
                    }
                    open(target = newTarget, profile = profile)
                }
            } catch (ce: CancellationException) {
                resumeFlightGuard.finish()
                throw ce
            } catch (err: NativeChatError) {
                resumeFlightGuard.finish()
                val notifyUnauth = synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != capturedGen) return
                    if (err == NativeChatError.Unauthorized) {
                        clearLocked(cur.isLocked, requiresWebLogin = true)
                        true
                    } else {
                        restoreFailedDraftInMemoryLocked(
                            text = text,
                            attachments = attachmentsToSend,
                            uploadedAttachmentIds = preUploadedIds,
                            sessionKey = activeSessionKeyLocked(),
                            generation = capturedGen,
                        )
                        clearPendingLaunchPromptIfMatchingLocked(launchPrompt)
                        _state.value = _state.value.copy(
                            isResumingSession = false,
                            isSending = false,
                            errorMessage = err.userMessage,
                        )
                        false
                    }
                }
                if (notifyUnauth) onUnauthorized?.invoke()
            } catch (err: Exception) {
                resumeFlightGuard.finish()
                synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != capturedGen) return
                    restoreFailedDraftInMemoryLocked(
                        text = text,
                        attachments = attachmentsToSend,
                        uploadedAttachmentIds = preUploadedIds,
                        sessionKey = activeSessionKeyLocked(),
                        generation = capturedGen,
                    )
                    clearPendingLaunchPromptIfMatchingLocked(launchPrompt)
                    _state.value = _state.value.copy(
                        isResumingSession = false,
                        isSending = false,
                        errorMessage = err.message ?: "Failed to resume session.",
                    )
                }
            }
            return
        }

        when (target) {
            is FastPathTargetSelection.PlannerChat -> {
                val shouldQueue = synchronized(lock) {
                    val cur = _state.value
                    cur.isStreaming || cur.pendingApprovals.isNotEmpty()
                }
                if (shouldQueue) {
                    try {
                        val snapshot = service.queuePlannerMessageWithSnapshot(
                            profile = profile!!,
                            chatId = target.chatId,
                            hostId = target.hostId,
                            content = wireText,
                            attachmentIds = uploadedIds,
                        )
                        if (hadNoteContext) onDidSendWithNoteContext?.invoke()
                        synchronized(lock) {
                            val cur = _state.value
                            if (cur.isLocked || stateGeneration != capturedGen) return
                            val key = activeSessionKeyLocked()
                            if (key != null) {
                                promptQueueStore.clearDraft(key)
                                promptQueueStore.clearStagedAttachments(key)
                                promptQueueStore.clearUploadedAttachmentIds(key)
                                promptQueueStore.applyPlannerQueueSnapshot(snapshot, key)
                            }
                            recordSentPromptHistoryLocked(text, isHumanSend = launchPrompt == null)
                            _state.value = _state.value.copy(
                                draftText = "",
                                draftRecoveredBanner = false,
                                stagedAttachments = emptyList(),
                                pendingUploadedAttachmentIds = emptyList(),
                                queuedPromptCount = maxOf(1, snapshot.size),
                                isSending = false,
                            )
                            clearPendingLaunchPromptIfMatchingLocked(launchPrompt)
                            if (key != null) syncPublishedQueueFromStoreLocked()
                        }
                    } catch (ce: CancellationException) {
                        throw ce
                    } catch (err: NativeChatError) {
                        val notifyUnauth = synchronized(lock) {
                            val cur = _state.value
                            if (cur.isLocked || stateGeneration != capturedGen) return
                            if (err == NativeChatError.Unauthorized) {
                                clearLocked(cur.isLocked, requiresWebLogin = true)
                                true
                            } else {
                                restoreFailedDraftInMemoryLocked(text, attachmentsToSend, activeSessionKeyLocked(), capturedGen)
                                clearPendingLaunchPromptIfMatchingLocked(launchPrompt)
                                _state.value = _state.value.copy(isSending = false, errorMessage = err.userMessage)
                                false
                            }
                        }
                        if (notifyUnauth) onUnauthorized?.invoke()
                    } catch (err: Exception) {
                        synchronized(lock) {
                            val cur = _state.value
                            if (cur.isLocked || stateGeneration != capturedGen) return
                            restoreFailedDraftInMemoryLocked(text, attachmentsToSend, activeSessionKeyLocked(), capturedGen)
                            clearPendingLaunchPromptIfMatchingLocked(launchPrompt)
                            _state.value = _state.value.copy(isSending = false, errorMessage = err.message)
                        }
                    }
                    return
                }

                synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != capturedGen) return
                    activePlannerPostStreams += 1
                    activeSessionKeyLocked()?.let { promptQueueStore.clearDraft(it) }
                    _state.value = cur.copy(
                        isStreaming = true,
                        draftRecoveredBanner = false,
                    )
                }
                activeTurnJob?.cancel()
                activeTurnJob = scope.launch {
                    var clearedComposer = false
                    var didConfirmDelivery = false
                    try {
                        service.sendPlannerMessage(
                            profile = profile!!,
                            chatId = target.chatId,
                            hostId = target.hostId,
                            content = wireText,
                            attachmentIds = uploadedIds,
                            onEvent = { ev ->
                                var notifyNoteCtx = false
                                synchronized(lock) {
                                    val cur = _state.value
                                    if (cur.isLocked || stateGeneration != capturedGen) return@synchronized
                                    didConfirmDelivery = true
                                    if (!clearedComposer) {
                                        clearedComposer = true
                                        notifyNoteCtx = hadNoteContext
                                        recordSentPromptHistoryLocked(text, isHumanSend = launchPrompt == null)
                                        activeSessionKeyLocked()?.let {
                                            promptQueueStore.clearDraft(it)
                                            promptQueueStore.clearStagedAttachments(it)
                                            promptQueueStore.clearUploadedAttachmentIds(it)
                                        }
                                        clearPendingLaunchPromptIfMatchingLocked(launchPrompt)
                                        val afterHist = _state.value
                                        _state.value = afterHist.copy(
                                            draftText = if (afterHist.draftText.trim() == text) "" else afterHist.draftText,
                                            draftRecoveredBanner = false,
                                            stagedAttachments = emptyList(),
                                            pendingUploadedAttachmentIds = emptyList(),
                                            isSending = false,
                                        )
                                    }
                                    applyEventLocked(ev, NativeChatStreamSource.ACTIVE_TURN)
                                }
                                if (notifyNoteCtx) onDidSendWithNoteContext?.invoke()
                            },
                        )
                        synchronized(lock) {
                            val cur = _state.value
                            if (cur.isLocked || stateGeneration != capturedGen) return@synchronized
                            didConfirmDelivery = true
                            if (!clearedComposer) {
                                activeSessionKeyLocked()?.let {
                                    promptQueueStore.clearDraft(it)
                                    promptQueueStore.clearStagedAttachments(it)
                                    promptQueueStore.clearUploadedAttachmentIds(it)
                                }
                                clearPendingLaunchPromptIfMatchingLocked(launchPrompt)
                                _state.value = cur.copy(
                                    draftText = if (cur.draftText.trim() == text) "" else cur.draftText,
                                    draftRecoveredBanner = false,
                                    stagedAttachments = emptyList(),
                                    pendingUploadedAttachmentIds = emptyList(),
                                )
                            }
                            finishOpenStreamingMessagesLocked()
                            if (_state.value.pendingApprovals.isEmpty()) {
                                _state.value = _state.value.copy(isStreaming = false)
                            }
                        }
                    } catch (ce: CancellationException) {
                        throw ce
                    } catch (err: NativeChatError) {
                        when (err) {
                            NativeChatError.Unauthorized -> {
                                val notify = synchronized(lock) {
                                    if (_state.value.isLocked || stateGeneration != capturedGen) false
                                    else {
                                        clearLocked(_state.value.isLocked, requiresWebLogin = true)
                                        true
                                    }
                                }
                                if (notify) onUnauthorized?.invoke()
                            }
                            is NativeChatError.Busy -> {
                                try {
                                    val snapshot = service.queuePlannerMessageWithSnapshot(
                                        profile = profile!!,
                                        chatId = target.chatId,
                                        hostId = target.hostId,
                                        content = wireText,
                                        attachmentIds = uploadedIds,
                                    )
                                    if (hadNoteContext) onDidSendWithNoteContext?.invoke()
                                    synchronized(lock) {
                                        val cur = _state.value
                                        if (!cur.isLocked && stateGeneration == capturedGen) {
                                            val key = activeSessionKeyLocked()
                                            if (key != null) {
                                                promptQueueStore.clearDraft(key)
                                                promptQueueStore.clearStagedAttachments(key)
                                                promptQueueStore.clearUploadedAttachmentIds(key)
                                                promptQueueStore.applyPlannerQueueSnapshot(snapshot, key)
                                            }
                                            _state.value = cur.copy(
                                                draftText = "",
                                                draftRecoveredBanner = false,
                                                stagedAttachments = emptyList(),
                                                pendingUploadedAttachmentIds = emptyList(),
                                                queuedPromptCount = maxOf(1, snapshot.size),
                                            )
                                            clearPendingLaunchPromptIfMatchingLocked(launchPrompt)
                                            if (key != null) syncPublishedQueueFromStoreLocked()
                                        }
                                    }
                                } catch (_: Exception) {
                                    synchronized(lock) {
                                        val cur = _state.value
                                        if (!cur.isLocked && stateGeneration == capturedGen) {
                                            restoreFailedDraftInMemoryLocked(text, attachmentsToSend, activeSessionKeyLocked(), capturedGen)
                                            clearPendingLaunchPromptIfMatchingLocked(launchPrompt)
                                            _state.value = _state.value.copy(isStreaming = false, errorMessage = err.userMessage)
                                        }
                                    }
                                }
                            }
                            else -> synchronized(lock) {
                                val cur = _state.value
                                if (!cur.isLocked && stateGeneration == capturedGen) {
                                    if (!didConfirmDelivery) {
                                        restoreFailedDraftInMemoryLocked(text, attachmentsToSend, activeSessionKeyLocked(), capturedGen)
                                    }
                                    clearPendingLaunchPromptIfMatchingLocked(launchPrompt)
                                    finishOpenStreamingMessagesLocked()
                                    _state.value = _state.value.copy(
                                        isStreaming = false,
                                        errorMessage = err.userMessage,
                                    )
                                }
                            }
                        }
                    } catch (err: Exception) {
                        synchronized(lock) {
                            val cur = _state.value
                            if (!cur.isLocked && stateGeneration == capturedGen) {
                                if (!didConfirmDelivery) {
                                    restoreFailedDraftInMemoryLocked(text, attachmentsToSend, activeSessionKeyLocked(), capturedGen)
                                }
                                clearPendingLaunchPromptIfMatchingLocked(launchPrompt)
                                finishOpenStreamingMessagesLocked()
                                _state.value = _state.value.copy(
                                    isStreaming = false,
                                    errorMessage = err.message ?: "Message failed.",
                                )
                            }
                        }
                    } finally {
                        synchronized(lock) {
                            if (stateGeneration == capturedGen) {
                                activePlannerPostStreams = maxOf(0, activePlannerPostStreams - 1)
                                _state.value = _state.value.copy(isSending = false)
                            }
                        }
                    }
                }
            }

            is FastPathTargetSelection.CodingSession -> {
                val (socket, shouldQueueLocal, sessionKey) = synchronized(lock) {
                    Triple(
                        structuredSocket,
                        _state.value.isStreaming && uploadedIds.isEmpty(),
                        activeSessionKeyLocked(),
                    )
                }
                if (socket == null) {
                    synchronized(lock) {
                        val cur = _state.value
                        if (!cur.isLocked && stateGeneration == capturedGen) {
                            restoreFailedDraftInMemoryLocked(text, attachmentsToSend, sessionKey, capturedGen)
                            clearPendingLaunchPromptIfMatchingLocked(launchPrompt)
                            _state.value = _state.value.copy(
                                isSending = false,
                                errorMessage = cur.errorMessage
                                    ?: "Session stream is not connected. Open Full View to continue.",
                            )
                        }
                    }
                    return
                }
                // When the coding session is actively mid-turn and the draft is text-only,
                // stage it in memory as an editable/reorderable follow-up delivered via
                // WS `prompt` -> `PromptQueueService` once the current turn finishes.
                if (shouldQueueLocal && sessionKey != null) {
                    val queuedLocally = synchronized(lock) {
                        val cur = _state.value
                        if (cur.isLocked || stateGeneration != capturedGen) return
                        runCatching {
                            promptQueueStore.enqueueSessionLocalFollowUp(wireText, sessionKey)
                        }.isSuccess
                    }
                    if (queuedLocally) {
                        if (hadNoteContext) onDidSendWithNoteContext?.invoke()
                        synchronized(lock) {
                            val cur = _state.value
                            if (!cur.isLocked && stateGeneration == capturedGen) {
                                recordSentPromptHistoryLocked(text, isHumanSend = launchPrompt == null)
                                promptQueueStore.clearDraft(sessionKey)
                                promptQueueStore.clearStagedAttachments(sessionKey)
                                promptQueueStore.clearUploadedAttachmentIds(sessionKey)
                                clearPendingLaunchPromptIfMatchingLocked(launchPrompt)
                                _state.value = _state.value.copy(
                                    draftText = "",
                                    draftRecoveredBanner = false,
                                    stagedAttachments = emptyList(),
                                    pendingUploadedAttachmentIds = emptyList(),
                                    isSending = false,
                                )
                                syncPublishedQueueFromStoreLocked()
                            }
                        }
                        return
                    }
                }
                try {
                    socket.sendPrompt(text = wireText, attachmentIds = uploadedIds)
                    if (hadNoteContext) onDidSendWithNoteContext?.invoke()
                    synchronized(lock) {
                        val cur = _state.value
                        if (!cur.isLocked && stateGeneration == capturedGen) {
                            recordSentPromptHistoryLocked(text, isHumanSend = launchPrompt == null)
                            sessionKey?.let {
                                promptQueueStore.clearDraft(it)
                                promptQueueStore.clearStagedAttachments(it)
                                promptQueueStore.clearUploadedAttachmentIds(it)
                            }
                            clearPendingLaunchPromptIfMatchingLocked(launchPrompt)
                            val afterHist = _state.value
                            _state.value = afterHist.copy(
                                draftText = if (afterHist.draftText.trim() == text) "" else afterHist.draftText,
                                draftRecoveredBanner = false,
                                stagedAttachments = emptyList(),
                                pendingUploadedAttachmentIds = emptyList(),
                                isStreaming = true,
                                isSending = false,
                            )
                        }
                    }
                } catch (ce: CancellationException) {
                    throw ce
                } catch (err: Exception) {
                    synchronized(lock) {
                        val cur = _state.value
                        if (!cur.isLocked && stateGeneration == capturedGen) {
                            restoreFailedDraftInMemoryLocked(text, attachmentsToSend, sessionKey, capturedGen)
                            clearPendingLaunchPromptIfMatchingLocked(launchPrompt)
                            _state.value = _state.value.copy(
                                isSending = false,
                                errorMessage = err.message ?: "Prompt send failed.",
                            )
                        }
                    }
                }
            }

            is FastPathTargetSelection.Conversation,
            is FastPathTargetSelection.NotesVault,
            is FastPathTargetSelection.DocWorkspace,
            is FastPathTargetSelection.TerminalSession,
            -> synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    restoreFailedDraftInMemoryLocked(text, attachmentsToSend, activeSessionKeyLocked(), capturedGen)
                    clearPendingLaunchPromptIfMatchingLocked(launchPrompt)
                    _state.value = _state.value.copy(
                        isSending = false,
                        errorMessage = "Finished transcript — tap Full View to resume.",
                    )
                }
            }
        }
    }

    // ---- Prompt Queue Management Actions (PA-410) ----

    fun canMoveQueuedPrompt(
        itemId: String,
        direction: NativePromptQueueMoveDirection,
    ): Boolean = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized false
        val key = activeSessionKeyLocked() ?: return@synchronized false
        promptQueueStore.canMove(itemId = itemId, direction = direction, key = key)
    }

    /** Runs [editQueuedPrompt] in this store's own scope so screen disposal or App Lock cannot cancel it. */
    fun launchEditQueuedPrompt(
        itemId: String,
        newText: String,
        profile: ServerProfile?,
    ): Job = scope.launch { editQueuedPrompt(itemId, newText, profile) }

    /** Runs [moveQueuedPrompt] in this store's own scope so screen disposal or App Lock cannot cancel it. */
    fun launchMoveQueuedPrompt(
        itemId: String,
        direction: NativePromptQueueMoveDirection,
        profile: ServerProfile?,
    ): Job = scope.launch { moveQueuedPrompt(itemId, direction, profile) }

    /** Runs [cancelQueuedPrompt] in this store's own scope so screen disposal or App Lock cannot cancel it. */
    fun launchCancelQueuedPrompt(
        itemId: String,
        profile: ServerProfile?,
    ): Job = scope.launch { cancelQueuedPrompt(itemId, profile) }

    /** Runs [forceQueuedPrompt] in this store's own scope so screen disposal cannot cancel it. */
    fun launchForceQueuedPrompt(itemId: String): Job =
        scope.launch { forceQueuedPrompt(itemId) }

    fun queuedPromptEditRejectionReason(newText: String): String? = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized null
        val target = cur.target ?: return@synchronized null
        when (target) {
            is FastPathTargetSelection.PlannerChat ->
                NativeSlashCommandEngine.validateQueuedPlannerPromptEdit(text = newText, isBusy = cur.isStreaming)
            is FastPathTargetSelection.CodingSession,
            is FastPathTargetSelection.Conversation,
            -> NativeSlashCommandEngine.validateQueuedCodingPromptEdit(
                text = newText,
                agentId = cur.effectiveAgentId,
                sessionAlive = cur.sessionIsLive,
                bootResuming = cur.isBootResuming,
                artifactsSupported = cur.artifactsSupported,
                hasArtifacts = cur.artifactsTotalCount > 0,
                effectiveCommands = cur.effectiveSlashCommandsResolution.commands,
            )
            else -> null
        }
    }

    suspend fun editQueuedPrompt(
        itemId: String,
        newText: String,
        profile: ServerProfile?,
    ) {
        currentCoroutineContext().ensureActive()
        val (target, key, capturedGen, editSocket) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked ||
                !AppLockPolicy.allowsPromptQueueMutation(isLocked = cur.isLocked) ||
                cur.isMutatingQueue ||
                promptQueueStore.isMutatingQueue ||
                profile == null ||
                cur.target == null
            ) {
                return
            }
            val rejection = queuedPromptEditRejectionReason(newText)
            if (rejection != null) {
                _state.value = cur.copy(errorMessage = rejection)
                return
            }
            val sessionKey = activeSessionKeyLocked() ?: return
            val isSessionServerEdit = cur.target is FastPathTargetSelection.CodingSession &&
                promptQueueStore.queuedPrompts(sessionKey).firstOrNull { it.id == itemId }
                    ?.origin is NativeQueuedPromptOrigin.SessionServer
            val capturedSocket = if (isSessionServerEdit) structuredSocket else null
            if (capturedSocket != null) {
                inFlightSessionServerEditSocket = capturedSocket
                inFlightSessionServerEditProfileId = profile.id
            }
            _state.value = cur.copy(errorMessage = null, isMutatingQueue = true)
            QueueEditContext(cur.target, sessionKey, stateGeneration, capturedSocket)
        }

        withContext(NonCancellable) {
            try {
                when (target) {
                    is FastPathTargetSelection.PlannerChat -> {
                        promptQueueStore.editQueuedPrompt(
                            itemId = itemId,
                            newText = newText,
                            key = key,
                            cancelServerPrompt = { promptId ->
                                service.cancelPlannerQueuedPrompt(
                                    profile = profile!!,
                                    chatId = target.chatId,
                                    hostId = target.hostId,
                                    promptId = promptId,
                                )
                            },
                            enqueueServerPrompt = { text ->
                                service.queuePlannerMessageWithSnapshot(
                                    profile = profile!!,
                                    chatId = target.chatId,
                                    hostId = target.hostId,
                                    content = text,
                                    attachmentIds = emptyList(),
                                )
                            },
                        )
                    }

                    is FastPathTargetSelection.CodingSession -> {
                        try {
                            promptQueueStore.editQueuedPrompt(
                                itemId = itemId,
                                newText = newText,
                                key = key,
                                cancelServerPrompt = { promptId ->
                                    if (editSocket == null) {
                                        throw NativeChatError.NetworkError("Session stream is not connected.")
                                    }
                                    service.cancelSessionQueuedPrompt(
                                        profile = profile!!,
                                        sessionId = target.sessionId,
                                        hostId = target.hostId,
                                        promptId = promptId,
                                    )
                                },
                                enqueueServerPrompt = { text ->
                                    val activeSocket = synchronized(lock) {
                                        when {
                                            editSocket != null && inFlightSessionServerEditSocket === editSocket -> editSocket
                                            stateGeneration == capturedGen -> structuredSocket
                                            else -> null
                                        }
                                    } ?: throw NativeChatError.NetworkError("Session stream is not connected.")
                                    activeSocket.sendPrompt(text = text, attachmentIds = emptyList())
                                    emptyList()
                                },
                            )
                        } finally {
                            val deferredToClose = synchronized(lock) {
                                if (editSocket != null && inFlightSessionServerEditSocket === editSocket) {
                                    inFlightSessionServerEditSocket = null
                                    inFlightSessionServerEditProfileId = null
                                }
                                val pendingClose = deferredCloseAfterLockRestoreSocket
                                if (editSocket != null && pendingClose === editSocket) {
                                    deferredCloseAfterLockRestoreSocket = null
                                    pendingClose
                                } else {
                                    null
                                }
                            }
                            deferredToClose?.close()
                        }
                    }

                    is FastPathTargetSelection.Conversation,
                    is FastPathTargetSelection.NotesVault,
                    is FastPathTargetSelection.DocWorkspace,
                    is FastPathTargetSelection.TerminalSession,
                    -> Unit
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: NativeChatError) {
                if (err == NativeChatError.Unauthorized) {
                    val notify = synchronized(lock) {
                        if (_state.value.isLocked || stateGeneration != capturedGen) false
                        else {
                            clearLocked(_state.value.isLocked, requiresWebLogin = true)
                            true
                        }
                    }
                    if (notify) onUnauthorized?.invoke()
                } else {
                    recoverDraftAfterQueueError(key, capturedGen, err.userMessage)
                }
            } catch (err: Exception) {
                recoverDraftAfterQueueError(key, capturedGen, err.message ?: "Failed to edit queued prompt.")
            } finally {
                synchronized(lock) {
                    syncPublishedQueueFromStoreLocked()
                }
            }
        }
    }

    suspend fun moveQueuedPrompt(
        itemId: String,
        direction: NativePromptQueueMoveDirection,
        profile: ServerProfile?,
    ) {
        currentCoroutineContext().ensureActive()
        val (target, key, capturedGen) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked ||
                !AppLockPolicy.allowsPromptQueueMutation(isLocked = cur.isLocked) ||
                cur.isMutatingQueue ||
                promptQueueStore.isMutatingQueue ||
                profile == null ||
                cur.target == null
            ) {
                return
            }
            val sessionKey = activeSessionKeyLocked() ?: return
            _state.value = cur.copy(errorMessage = null, isMutatingQueue = true)
            Triple(cur.target, sessionKey, stateGeneration)
        }

        withContext(NonCancellable) {
            try {
                when (target) {
                    is FastPathTargetSelection.PlannerChat -> {
                        promptQueueStore.moveQueuedPrompt(
                            itemId = itemId,
                            direction = direction,
                            key = key,
                            cancelServerPrompt = { promptId ->
                                service.cancelPlannerQueuedPrompt(
                                    profile = profile!!,
                                    chatId = target.chatId,
                                    hostId = target.hostId,
                                    promptId = promptId,
                                )
                            },
                            enqueueServerPrompt = { text ->
                                service.queuePlannerMessageWithSnapshot(
                                    profile = profile!!,
                                    chatId = target.chatId,
                                    hostId = target.hostId,
                                    content = text,
                                    attachmentIds = emptyList(),
                                )
                            },
                        )
                    }

                    is FastPathTargetSelection.CodingSession -> {
                        promptQueueStore.moveQueuedPrompt(
                            itemId = itemId,
                            direction = direction,
                            key = key,
                        )
                    }

                    is FastPathTargetSelection.Conversation,
                    is FastPathTargetSelection.NotesVault,
                    is FastPathTargetSelection.DocWorkspace,
                    is FastPathTargetSelection.TerminalSession,
                    -> Unit
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: NativeChatError) {
                if (err == NativeChatError.Unauthorized) {
                    val notify = synchronized(lock) {
                        if (_state.value.isLocked || stateGeneration != capturedGen) false
                        else {
                            clearLocked(_state.value.isLocked, requiresWebLogin = true)
                            true
                        }
                    }
                    if (notify) onUnauthorized?.invoke()
                } else {
                    recoverDraftAfterQueueError(key, capturedGen, err.userMessage)
                }
            } catch (err: Exception) {
                recoverDraftAfterQueueError(key, capturedGen, err.message ?: "Failed to reorder queued prompt.")
            } finally {
                synchronized(lock) {
                    syncPublishedQueueFromStoreLocked()
                }
            }
        }
    }

    suspend fun cancelQueuedPrompt(
        itemId: String,
        profile: ServerProfile?,
    ) {
        currentCoroutineContext().ensureActive()
        val (target, key, capturedGen) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked ||
                !AppLockPolicy.allowsPromptQueueMutation(isLocked = cur.isLocked) ||
                cur.isMutatingQueue ||
                promptQueueStore.isMutatingQueue ||
                profile == null ||
                cur.target == null
            ) {
                return
            }
            val sessionKey = activeSessionKeyLocked() ?: return
            _state.value = cur.copy(errorMessage = null, isMutatingQueue = true)
            Triple(cur.target, sessionKey, stateGeneration)
        }

        withContext(NonCancellable) {
            try {
                when (target) {
                    is FastPathTargetSelection.PlannerChat -> {
                        promptQueueStore.cancelQueuedPrompt(
                            itemId = itemId,
                            key = key,
                            cancelServerPrompt = { promptId ->
                                service.cancelPlannerQueuedPrompt(
                                    profile = profile!!,
                                    chatId = target.chatId,
                                    hostId = target.hostId,
                                    promptId = promptId,
                                )
                            },
                        )
                    }

                    is FastPathTargetSelection.CodingSession -> {
                        promptQueueStore.cancelQueuedPrompt(
                            itemId = itemId,
                            key = key,
                            cancelServerPrompt = { promptId ->
                                service.cancelSessionQueuedPrompt(
                                    profile = profile!!,
                                    sessionId = target.sessionId,
                                    hostId = target.hostId,
                                    promptId = promptId,
                                )
                            },
                        )
                    }

                    is FastPathTargetSelection.Conversation,
                    is FastPathTargetSelection.NotesVault,
                    is FastPathTargetSelection.DocWorkspace,
                    is FastPathTargetSelection.TerminalSession,
                    -> Unit
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: NativeChatError) {
                if (err == NativeChatError.Unauthorized) {
                    val notify = synchronized(lock) {
                        if (_state.value.isLocked || stateGeneration != capturedGen) false
                        else {
                            clearLocked(_state.value.isLocked, requiresWebLogin = true)
                            true
                        }
                    }
                    if (notify) onUnauthorized?.invoke()
                } else {
                    synchronized(lock) {
                        val cur = _state.value
                        if (!cur.isLocked && stateGeneration == capturedGen) {
                            _state.value = cur.copy(errorMessage = err.userMessage)
                        }
                    }
                }
            } catch (err: Exception) {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == capturedGen) {
                        _state.value = cur.copy(errorMessage = err.message ?: "Failed to cancel queued prompt.")
                    }
                }
            } finally {
                synchronized(lock) {
                    syncPublishedQueueFromStoreLocked()
                }
            }
        }
    }

    suspend fun forceQueuedPrompt(itemId: String) {
        currentCoroutineContext().ensureActive()
        val socket = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || !AppLockPolicy.allowsPromptQueueMutation(isLocked = cur.isLocked)) return
            val key = activeSessionKeyLocked() ?: return
            val item = promptQueueStore.queuedPrompts(key).firstOrNull { it.id == itemId } ?: return
            if (!item.canForceSend) return
            structuredSocket
        } ?: return
        withContext(NonCancellable) {
            try {
                socket.sendQueuedPromptAction(promptId = itemId, action = "force")
            } catch (err: Exception) {
                synchronized(lock) {
                    if (!_state.value.isLocked) {
                        _state.value = _state.value.copy(errorMessage = err.message ?: "Failed to send prompt.")
                    }
                }
            }
        }
    }

    private fun recoverDraftAfterQueueError(
        key: NativePromptSessionKey,
        capturedGen: Long,
        message: String,
    ) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || stateGeneration != capturedGen) return@synchronized
        val recovered = promptQueueStore.draft(key)
        val shouldShowRecovered = recovered.trim().isNotEmpty() && recovered != cur.draftText
        _state.value = cur.copy(
            draftText = if (shouldShowRecovered) recovered else cur.draftText,
            draftRecoveredBanner = if (shouldShowRecovered) true else cur.draftRecoveredBanner,
            errorMessage = message,
        )
    }

    private fun flushNextLocalFollowUpIfReadyLocked() {
        val cur = _state.value
        if (cur.isLocked ||
            !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
            isFlushingLocalFollowUp ||
            cur.pendingApprovals.isNotEmpty() ||
            !cur.sessionIsLive ||
            cur.target !is FastPathTargetSelection.CodingSession
        ) {
            return
        }
        val socket = structuredSocket ?: return
        val key = activeSessionKeyLocked() ?: return
        val popped = promptQueueStore.takeNextLocalFollowUpWithIndex(key) ?: return
        val (next, originalIndex) = popped
        val capturedGen = stateGeneration
        isFlushingLocalFollowUp = true
        _state.value = _state.value.copy(isStreaming = true)
        syncPublishedQueueFromStoreLocked()

        scope.launch {
            try {
                socket.sendPrompt(text = next.text, attachmentIds = emptyList())
            } catch (err: Exception) {
                synchronized(lock) {
                    if (!_state.value.isLocked && stateGeneration == capturedGen) {
                        promptQueueStore.restoreLocalFollowUp(next, originalIndex, key)
                        syncPublishedQueueFromStoreLocked()
                        _state.value = _state.value.copy(
                            isStreaming = false,
                            errorMessage = err.message ?: "Failed to send queued follow-up.",
                        )
                    }
                }
            } finally {
                synchronized(lock) {
                    if (stateGeneration == capturedGen) {
                        isFlushingLocalFollowUp = false
                    }
                }
            }
        }
    }

    suspend fun interrupt(profile: ServerProfile?) {
        val (target, socket) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || profile == null || cur.target == null) return
            cur.target to structuredSocket
        }
        when (target) {
            is FastPathTargetSelection.PlannerChat -> try {
                service.interruptPlannerChat(profile!!, target.chatId, target.hostId)
                synchronized(lock) {
                    finishOpenStreamingMessagesLocked()
                    _state.value = _state.value.copy(isStreaming = false)
                }
            } catch (err: Exception) {
                synchronized(lock) {
                    _state.value = _state.value.copy(errorMessage = err.message)
                }
            }

            is FastPathTargetSelection.CodingSession -> try {
                socket?.sendInterrupt()
            } catch (_: Exception) {
            }

            else -> Unit
        }
    }

    // ---- Inline Explicit-Only Approval Resolution (NEVER Auto-Approves) ----

    suspend fun resolveApproval(
        approvalId: String,
        choice: NativeChatApprovalChoice,
        explicitUserAction: Boolean,
        profile: ServerProfile?,
    ): Boolean {
        if (!explicitUserAction) return false
        val (target, capturedGen) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || !AppLockPolicy.allowsFastPathApprovalDecision(isLocked = cur.isLocked)) {
                return false
            }
            val currentTarget = cur.target ?: return false
            if (profile == null) return false
            val approval = cur.pendingApprovals.firstOrNull { it.id == approvalId } ?: return false
            if (approval.effectiveHasQuestions) {
                onRequiresFullView?.invoke(currentTarget.fullWebHashRoute)
                return false
            }
            if (choice != NativeChatApprovalChoice.DENY && !approval.allowsInlineApproval) {
                onRequiresFullView?.invoke(currentTarget.fullWebHashRoute)
                return false
            }
            if (approvalId in cur.inFlightApprovalIds) return false
            _state.value = cur.copy(inFlightApprovalIds = cur.inFlightApprovalIds + approvalId)
            currentTarget to stateGeneration
        }

        return when (target) {
            is FastPathTargetSelection.PlannerChat -> {
                synchronized(lock) {
                    activePlannerPostStreams += 1
                    _state.value = _state.value.copy(isStreaming = true)
                }
                try {
                    service.resolvePlannerApproval(
                        profile = profile!!,
                        chatId = target.chatId,
                        hostId = target.hostId,
                        approvalId = approvalId,
                        choice = choice,
                        onEvent = { ev ->
                            synchronized(lock) {
                                if (!_state.value.isLocked && stateGeneration == capturedGen) {
                                    applyEventLocked(ev, NativeChatStreamSource.ACTIVE_TURN)
                                }
                            }
                        },
                    )
                    val succeeded = synchronized(lock) {
                        val cur = _state.value
                        if (cur.isLocked || stateGeneration != capturedGen) return@synchronized false
                        val remaining = cur.pendingApprovals.filterNot { it.id == approvalId }
                        finishOpenStreamingMessagesLocked()
                        _state.value = _state.value.copy(
                            pendingApprovals = remaining,
                            isStreaming = if (remaining.isEmpty()) false else _state.value.isStreaming,
                        )
                        true
                    }
                    if (succeeded) {
                        onApprovalHaptic?.invoke(
                            if (choice == NativeChatApprovalChoice.DENY) {
                                NativeHapticStyle.WARNING
                            } else {
                                NativeHapticStyle.SUCCESS
                            },
                        )
                    }
                    succeeded
                } catch (ce: CancellationException) {
                    throw ce
                } catch (err: NativeChatError) {
                    var notifyUnauth = false
                    var fullViewRoute: String? = null
                    synchronized(lock) {
                        val cur = _state.value
                        if (!cur.isLocked && stateGeneration == capturedGen) {
                            when (err) {
                                NativeChatError.Unauthorized -> {
                                    clearLocked(cur.isLocked, requiresWebLogin = true)
                                    notifyUnauth = true
                                }
                                is NativeChatError.RequiresInApp -> {
                                    fullViewRoute = target.fullWebHashRoute
                                    _state.value = cur.copy(isStreaming = false)
                                }
                                else -> {
                                    _state.value = cur.copy(isStreaming = false, errorMessage = err.userMessage)
                                }
                            }
                        }
                    }
                    if (notifyUnauth) onUnauthorized?.invoke()
                    fullViewRoute?.let { onRequiresFullView?.invoke(it) }
                    false
                } catch (err: Exception) {
                    synchronized(lock) {
                        val cur = _state.value
                        if (!cur.isLocked && stateGeneration == capturedGen) {
                            _state.value = cur.copy(isStreaming = false, errorMessage = err.message)
                        }
                    }
                    false
                } finally {
                    synchronized(lock) {
                        if (stateGeneration == capturedGen) {
                            activePlannerPostStreams = maxOf(0, activePlannerPostStreams - 1)
                            _state.value = _state.value.copy(
                                inFlightApprovalIds = _state.value.inFlightApprovalIds - approvalId,
                            )
                        }
                    }
                }
            }

            is FastPathTargetSelection.CodingSession -> {
                try {
                    service.resolveSessionPermission(
                        profile = profile!!,
                        sessionId = target.sessionId,
                        hostId = target.hostId,
                        requestId = approvalId,
                        choice = choice,
                    )
                    val succeeded = synchronized(lock) {
                        val cur = _state.value
                        if (cur.isLocked || stateGeneration != capturedGen) return@synchronized false
                        _state.value = cur.copy(
                            pendingApprovals = cur.pendingApprovals.filterNot { it.id == approvalId },
                        )
                        true
                    }
                    if (succeeded) {
                        onApprovalHaptic?.invoke(
                            if (choice == NativeChatApprovalChoice.DENY) {
                                NativeHapticStyle.WARNING
                            } else {
                                NativeHapticStyle.SUCCESS
                            },
                        )
                    }
                    succeeded
                } catch (ce: CancellationException) {
                    throw ce
                } catch (err: NativeChatError) {
                    var notifyUnauth = false
                    var fullViewRoute: String? = null
                    synchronized(lock) {
                        val cur = _state.value
                        if (!cur.isLocked && stateGeneration == capturedGen) {
                            when (err) {
                                NativeChatError.Unauthorized -> {
                                    clearLocked(cur.isLocked, requiresWebLogin = true)
                                    notifyUnauth = true
                                }
                                is NativeChatError.RequiresInApp -> {
                                    fullViewRoute = target.fullWebHashRoute
                                }
                                else -> {
                                    _state.value = cur.copy(errorMessage = err.userMessage)
                                }
                            }
                        }
                    }
                    if (notifyUnauth) onUnauthorized?.invoke()
                    fullViewRoute?.let { onRequiresFullView?.invoke(it) }
                    false
                } catch (err: Exception) {
                    synchronized(lock) {
                        val cur = _state.value
                        if (!cur.isLocked && stateGeneration == capturedGen) {
                            _state.value = cur.copy(errorMessage = err.message)
                        }
                    }
                    false
                } finally {
                    synchronized(lock) {
                        if (stateGeneration == capturedGen) {
                            _state.value = _state.value.copy(
                                inFlightApprovalIds = _state.value.inFlightApprovalIds - approvalId,
                            )
                        }
                    }
                }
            }

            is FastPathTargetSelection.Conversation,
            is FastPathTargetSelection.NotesVault,
            is FastPathTargetSelection.DocWorkspace,
            is FastPathTargetSelection.TerminalSession,
            -> {
                synchronized(lock) {
                    _state.value = _state.value.copy(
                        inFlightApprovalIds = _state.value.inFlightApprovalIds - approvalId,
                    )
                }
                false
            }
        }
    }

    // ---- Event Folding & Streaming Delta Merging (Unit-Tested Directly) ----

    fun applyEvent(event: NativeChatEvent, source: NativeChatStreamSource) {
        val haptic = synchronized(lock) {
            applyEventLocked(event, source)
        }
        haptic?.let { onApprovalHaptic?.invoke(it) }
    }

    private fun applyEventLocked(
        event: NativeChatEvent,
        source: NativeChatStreamSource,
    ): NativeHapticStyle? {
        val cur = _state.value
        if (cur.isLocked) return null

        // Deduplicate streaming tokens when both `POST /messages` and `GET /events` are active.
        if (source == NativeChatStreamSource.OBSERVER &&
            event.isStreamingDelta &&
            activePlannerPostStreams > 0
        ) {
            return null
        }

        val dedupeKey = event.deduplicationKey
        if (dedupeKey != null) {
            if (!seenEventKeys.add(dedupeKey)) {
                return null
            }
        }

        val isReplayOrHistory = source == NativeChatStreamSource.HISTORY ||
            source == NativeChatStreamSource.STRUCTURED_REPLAY

        var hapticToEmit: NativeHapticStyle? = null
        val timeline = cur.timeline.toMutableList()
        var pendingApprovals = cur.pendingApprovals
        var pendingBrowserHelps = cur.pendingBrowserHelps
        var isStreaming = cur.isStreaming
        var queuedPromptCount = cur.queuedPromptCount
        var availableModes = cur.availableModes
        var activeModeId = cur.activeModeId
        var availableModels = cur.availableModels
        var activeModelId = cur.activeModelId
        var activeEffort = cur.activeEffort
        var liveSlashCommands = cur.liveSlashCommands
        var commandsLive = cur.commandsLive
        var latestTurnSuggestions = cur.latestTurnSuggestions
        var promptSuggestion = cur.promptSuggestion
        var contextUsage = cur.contextUsage
        var rateLimit = cur.rateLimit
        var rateLimitScheduledSuccess = cur.rateLimitScheduledSuccess
        var promptImagesByTimelineId = cur.promptImagesByTimelineId
        var toolImagesByToolId = cur.toolImagesByToolId
        var compactionDetailsById = cur.compactionDetailsById
        var commandOutputIds = cur.commandOutputIds
        var pageDeltasById = cur.pageDeltasById
        var turnChangedFilesByFooterId = cur.turnChangedFilesByFooterId
        var toolMutationsByToolId = cur.toolMutationsByToolId
        var touchedFiles = cur.touchedFiles

        when (event) {
            is NativeChatEvent.UserPrompt -> {
                finishOpenStreamingInList(timeline)
                val msg = NativeChatTimelineItem.Message(
                    id = event.id,
                    role = NativeChatEntryRole.USER,
                    text = event.text,
                    attachmentNames = event.attachmentNames,
                    isStreaming = false,
                    isInterim = false,
                )
                timeline.add(msg)
                if (event.image != null) {
                    promptImagesByTimelineId = promptImagesByTimelineId + (msg.stableId to event.image)
                }
                if (!isReplayOrHistory) {
                    isStreaming = true
                    latestTurnSuggestions = emptyList()
                    promptSuggestion = null
                }
            }

            is NativeChatEvent.TextDelta -> {
                if (event.text.isEmpty()) return null
                isStreaming = true
                val idx = timeline.indexOfLast {
                    it is NativeChatTimelineItem.Message &&
                        it.role == NativeChatEntryRole.ASSISTANT &&
                        (it.id == event.id || (it.isStreaming && (event.id == "stream" || it.id == "stream")))
                }
                if (idx >= 0) {
                    val existing = timeline[idx] as NativeChatTimelineItem.Message
                    val resolvedId = if (existing.id == "stream" && event.id != "stream") event.id else existing.id
                    timeline[idx] = existing.copy(
                        id = resolvedId,
                        text = existing.text + event.text,
                        isStreaming = true,
                    )
                } else {
                    timeline.add(
                        NativeChatTimelineItem.Message(
                            id = event.id,
                            role = NativeChatEntryRole.ASSISTANT,
                            text = event.text,
                            isStreaming = true,
                        ),
                    )
                }
            }

            is NativeChatEvent.Text -> {
                val idx = timeline.indexOfLast {
                    it is NativeChatTimelineItem.Message &&
                        it.role == NativeChatEntryRole.ASSISTANT &&
                        (it.id == event.id || it.isStreaming)
                }
                val finalized = NativeChatTimelineItem.Message(
                    id = event.id,
                    role = NativeChatEntryRole.ASSISTANT,
                    text = event.text,
                    isStreaming = false,
                    isInterim = event.interim,
                )
                if (idx >= 0) {
                    timeline[idx] = finalized
                } else {
                    timeline.add(finalized)
                }
            }

            is NativeChatEvent.ThinkingDelta -> {
                if (event.text.isEmpty()) return null
                isStreaming = true
                val idx = timeline.indexOfLast {
                    it is NativeChatTimelineItem.Thinking && (it.id == event.id || it.isStreaming)
                }
                if (idx >= 0) {
                    val existing = timeline[idx] as NativeChatTimelineItem.Thinking
                    timeline[idx] = existing.copy(text = existing.text + event.text, isStreaming = true)
                } else {
                    timeline.add(
                        NativeChatTimelineItem.Thinking(id = event.id, text = event.text, isStreaming = true),
                    )
                }
            }

            is NativeChatEvent.Thinking -> {
                val idx = timeline.indexOfLast {
                    it is NativeChatTimelineItem.Thinking && (it.id == event.id || it.isStreaming)
                }
                if (idx >= 0) {
                    timeline[idx] = NativeChatTimelineItem.Thinking(
                        id = event.id,
                        text = event.text,
                        isStreaming = false,
                    )
                } else if (event.text.trim().isNotEmpty()) {
                    timeline.add(
                        NativeChatTimelineItem.Thinking(
                            id = event.id,
                            text = event.text,
                            isStreaming = false,
                        ),
                    )
                }
            }

            is NativeChatEvent.ToolUse -> {
                finishOpenStreamingInList(timeline)
                if (event.fileMutations.isNotEmpty()) {
                    toolMutationsByToolId = toolMutationsByToolId + (event.id to event.fileMutations)
                }
                val touchedPath = event.filePath?.trim()?.takeIf { it.isNotEmpty() }
                if (touchedPath != null && touchedPath !in touchedFiles) {
                    touchedFiles = touchedFiles + touchedPath
                }
                timeline.add(
                    NativeChatTimelineItem.ToolCall(
                        NativeChatToolCallItem(
                            id = event.id,
                            name = event.name,
                            summary = event.summary,
                            filePath = event.filePath,
                            status = if (source == NativeChatStreamSource.HISTORY) {
                                NativeChatToolStatus.OK
                            } else {
                                NativeChatToolStatus.RUNNING
                            },
                            inputPreview = event.inputPreview,
                        ),
                    ),
                )
            }

            is NativeChatEvent.ToolResult -> {
                if (event.image != null && event.toolUseId.isNotEmpty()) {
                    toolImagesByToolId = toolImagesByToolId + (event.toolUseId to event.image)
                }
                val idx = timeline.indexOfLast {
                    it is NativeChatTimelineItem.ToolCall && it.tool.id == event.toolUseId
                }
                if (idx >= 0) {
                    val existing = (timeline[idx] as NativeChatTimelineItem.ToolCall).tool
                    timeline[idx] = NativeChatTimelineItem.ToolCall(
                        existing.copy(
                            status = if (event.isError) NativeChatToolStatus.ERROR else NativeChatToolStatus.OK,
                            outputPreview = event.content,
                            truncated = event.truncated,
                        ),
                    )
                }
            }

            is NativeChatEvent.PermissionRequest -> {
                finishOpenStreamingInList(timeline)
                if (pendingApprovals.none { it.id == event.request.id }) {
                    pendingApprovals = pendingApprovals + event.request
                    if (!isReplayOrHistory) {
                        hapticToEmit = NativeHapticStyle.WARNING
                    }
                }
            }

            is NativeChatEvent.PermissionResolved -> {
                pendingApprovals = pendingApprovals.filterNot { it.id == event.id }
                if (event.decision == "deny") {
                    val idx = timeline.indexOfLast {
                        it is NativeChatTimelineItem.ToolCall && it.tool.status == NativeChatToolStatus.RUNNING
                    }
                    if (idx >= 0) {
                        val existing = (timeline[idx] as NativeChatTimelineItem.ToolCall).tool
                        timeline[idx] = NativeChatTimelineItem.ToolCall(
                            existing.copy(status = NativeChatToolStatus.DENIED),
                        )
                    }
                }
            }

            is NativeChatEvent.TurnComplete -> {
                finishOpenStreamingInList(timeline)
                if (!isReplayOrHistory) {
                    isStreaming = false
                    hapticToEmit = if (event.isError) NativeHapticStyle.ERROR else NativeHapticStyle.SUCCESS
                }
                latestTurnId = event.turnId
                if (event.suggestions.isNotEmpty()) {
                    latestTurnSuggestions = event.suggestions
                }
                val stats = NativeChatTurnStats(
                    durationMs = event.durationMs,
                    inputTokens = event.inputTokens,
                    outputTokens = event.outputTokens,
                    costUsd = event.costUsd,
                    isError = event.isError,
                )
                val needsFooter = stats.compactLabel != null ||
                    event.isError ||
                    event.changedFiles.isNotEmpty() ||
                    event.turnId != null
                if (needsFooter) {
                    val footerId = UUID.randomUUID().toString()
                    timeline.add(
                        NativeChatTimelineItem.TurnFooter(
                            id = footerId,
                            stats = stats,
                        ),
                    )
                    if (event.changedFiles.isNotEmpty()) {
                        turnChangedFilesByFooterId = turnChangedFilesByFooterId + (
                            footerId to NativeTurnChangedFileRecord(
                                turnId = event.turnId,
                                docFiles = event.changedFiles,
                                undone = event.undone,
                            )
                            )
                    }
                }
            }

            is NativeChatEvent.TurnSuggestions -> {
                if (event.turnId.isEmpty() || latestTurnId == null || event.turnId == latestTurnId) {
                    latestTurnSuggestions = event.suggestions
                }
            }

            is NativeChatEvent.PromptSuggestion -> {
                promptSuggestion = event.suggestion
            }

            is NativeChatEvent.Notice -> {
                if (event.text.trim().isEmpty()) return null
                timeline.add(
                    NativeChatTimelineItem.Notice(
                        id = UUID.randomUUID().toString(),
                        level = event.level,
                        text = event.text,
                    ),
                )
            }

            is NativeChatEvent.CommandOutput -> {
                commandOutputIds = commandOutputIds + event.id
                timeline.add(
                    NativeChatTimelineItem.Notice(id = event.id, level = "info", text = event.text),
                )
            }

            is NativeChatEvent.ContextCompaction -> {
                val detail = NativeChatCompactionDetail(
                    summary = event.summary,
                    tokensBefore = event.tokensBefore,
                    tokensAfter = event.tokensAfter,
                    reason = event.reason,
                )
                compactionDetailsById = compactionDetailsById + (event.id to detail)
                timeline.add(
                    NativeChatTimelineItem.Notice(
                        id = event.id,
                        level = "info",
                        text = detail.headlineText,
                    ),
                )
            }

            is NativeChatEvent.BrowserHelpRequest -> {
                if (NativeBrowserIdValidator.isValid(event.browserId)) {
                    val req = NativeChatBrowserHelpRequest(
                        id = event.id,
                        browserId = event.browserId,
                        reason = event.reason,
                    )
                    if (timeline.none { it is NativeChatTimelineItem.BrowserHelp && it.request.id == event.id }) {
                        timeline.add(NativeChatTimelineItem.BrowserHelp(req))
                    }
                    if (pendingBrowserHelps.none { it.id == event.id }) {
                        pendingBrowserHelps = pendingBrowserHelps + req
                    }
                    if (!isReplayOrHistory) {
                        hapticToEmit = NativeHapticStyle.WARNING
                    }
                } else {
                    timeline.add(
                        NativeChatTimelineItem.Notice(
                            id = event.id,
                            level = "warn",
                            text = "Browser input needed: ${event.reason} (Open Full View)",
                        ),
                    )
                }
            }

            is NativeChatEvent.BrowserHelpResolved -> {
                pendingBrowserHelps = pendingBrowserHelps.filterNot { it.id == event.id }
                for (idx in timeline.indices) {
                    val item = timeline[idx]
                    if (item is NativeChatTimelineItem.BrowserHelp && item.request.id == event.id) {
                        timeline[idx] = item.copy(
                            request = item.request.copy(resolvedOutcome = event.outcome),
                        )
                    }
                }
            }

            is NativeChatEvent.PromptQueue -> {
                val key = activeSessionKeyLocked()
                if (key != null) {
                    promptQueueStore.applyPlannerQueueSnapshot(event.prompts, key)
                    queuedPromptCount = promptQueueStore.queuedCount(key)
                } else {
                    queuedPromptCount = event.count
                }
            }

            is NativeChatEvent.CommandsAvailable -> {
                // Replace, NEVER merge (mirrors web Transcript.tsx & iOS NativeChatStore).
                liveSlashCommands = event.commands
                commandsLive = true
            }

            is NativeChatEvent.ModelsAvailable -> {
                availableModels = event.models
            }

            is NativeChatEvent.ModelChanged -> {
                activeModelId = event.model
            }

            is NativeChatEvent.EffortChanged -> {
                activeEffort = event.effort
            }

            is NativeChatEvent.ModesAvailable -> {
                availableModes = event.modes
            }

            is NativeChatEvent.ModeChanged -> {
                activeModeId = event.mode
            }

            is NativeChatEvent.ContextUsage -> {
                contextUsage = NativeContextUsage(
                    usedTokens = event.usedTokens,
                    contextWindow = event.contextWindow,
                )
            }

            is NativeChatEvent.RateLimit -> {
                rateLimit = event.limit
                rateLimitScheduledSuccess = false
            }

            is NativeChatEvent.ConversationReset -> {
                timeline.clear()
                promptImagesByTimelineId = emptyMap()
                toolImagesByToolId = emptyMap()
                compactionDetailsById = emptyMap()
                commandOutputIds = emptySet()
                pageDeltasById = emptyMap()
                turnChangedFilesByFooterId = emptyMap()
                toolMutationsByToolId = emptyMap()
                touchedFiles = emptyList()
                latestTurnSuggestions = emptyList()
                promptSuggestion = null
                seenEventKeys.clear()
                timeline.add(
                    NativeChatTimelineItem.Notice(
                        id = "reset_${UUID.randomUUID()}",
                        level = "info",
                        text = "Conversation reset.",
                    ),
                )
            }

            is NativeChatEvent.PageDelta -> {
                pageDeltasById = pageDeltasById + (event.item.id to event.item)
                timeline.add(
                    NativeChatTimelineItem.Notice(
                        id = event.item.id,
                        level = "info",
                        text = event.item.collapsedSummaryLine,
                    ),
                )
            }

            is NativeChatEvent.Unknown -> return null
        }

        val liveKey = activeSessionKeyLocked()
        val liveQueuedItems = if (liveKey != null && !cur.isLocked) {
            promptQueueStore.queuedPrompts(liveKey)
        } else {
            cur.queuedPrompts
        }
        val effectiveQueuedCount = if (liveKey != null && !cur.isLocked) {
            liveQueuedItems.size
        } else {
            queuedPromptCount
        }

        _state.value = cur.copy(
            timeline = timeline,
            pendingApprovals = pendingApprovals,
            pendingBrowserHelps = pendingBrowserHelps,
            isStreaming = isStreaming,
            queuedPromptCount = effectiveQueuedCount,
            queuedPrompts = liveQueuedItems,
            availableModes = availableModes,
            activeModeId = activeModeId,
            availableModels = availableModels,
            activeModelId = activeModelId,
            activeEffort = activeEffort,
            liveSlashCommands = liveSlashCommands,
            commandsLive = commandsLive,
            latestTurnSuggestions = latestTurnSuggestions,
            promptSuggestion = promptSuggestion,
            contextUsage = contextUsage,
            rateLimit = rateLimit,
            rateLimitScheduledSuccess = rateLimitScheduledSuccess,
            promptImagesByTimelineId = promptImagesByTimelineId,
            toolImagesByToolId = toolImagesByToolId,
            compactionDetailsById = compactionDetailsById,
            commandOutputIds = commandOutputIds,
            pageDeltasById = pageDeltasById,
            turnChangedFilesByFooterId = turnChangedFilesByFooterId,
            toolMutationsByToolId = toolMutationsByToolId,
            touchedFiles = touchedFiles,
            streamTick = cur.streamTick + 1L,
        )
        if (event is NativeChatEvent.TurnComplete && !isReplayOrHistory) {
            if (!event.isError) {
                flushNextLocalFollowUpIfReadyLocked()
            }
            refreshTranscriptVocabularyIfIdleLocked()
            recomputeInlineCompletionLocked(scheduleModel = false)
        } else if (event is NativeChatEvent.PromptSuggestion) {
            autocompleteSuggestionDismissed = false
            recomputeInlineCompletionLocked(scheduleModel = false)
        } else if (event is NativeChatEvent.CommandsAvailable) {
            if (_state.value.isStreaming) {
                autocompleteVocabularyDirtyWhileStreaming = true
            } else {
                rebuildCompletionVocabularyLocked()
                recomputeInlineCompletionLocked(scheduleModel = false)
            }
        }
        return hapticToEmit
    }

    // ---- Structured WS Frame Folding ----

    fun applyStructuredWSFrame(frame: NativeStructuredWSFrame) {
        val currentConnId = synchronized(lock) { activeConnectionId }
        applyStructuredWSFrame(frame = frame, connectionId = currentConnId)
    }

    private fun applyStructuredWSFrame(
        frame: NativeStructuredWSFrame,
        connectionId: Long,
    ) {
        var notifyUnauth = false
        var hapticToEmit: NativeHapticStyle? = null

        synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked) return
            when (frame) {
                is NativeStructuredWSFrame.Attached -> {
                    val live = frame.status == "running" || frame.status == "starting"
                    if (!live) isStreamClosedForSessionEnd = true
                    val epochChanged = lastStructuredEpoch != null &&
                        frame.epoch != null &&
                        lastStructuredEpoch != frame.epoch
                    val needsReset = epochChanged || (frame.replayTruncated && lastStructuredSeq > 0)
                    if (needsReset) {
                        lastStructuredSeq = 0
                        seenEventKeys.clear()
                        _state.value = cur.copy(
                            timeline = emptyList(),
                            pendingApprovals = emptyList(),
                            pendingBrowserHelps = emptyList(),
                        )
                    }
                    if (frame.epoch != null) {
                        lastStructuredEpoch = frame.epoch
                    }
                    for (entry in frame.replayEvents) {
                        if (entry.seq > 0 && entry.seq <= lastStructuredSeq) continue
                        if (entry.seq > 0) lastStructuredSeq = entry.seq
                        applyEventLocked(entry.event, NativeChatStreamSource.STRUCTURED_REPLAY)
                    }
                    if (!frame.busy) {
                        finishOpenStreamingMessagesLocked()
                    }
                    val mergedPending = if (hasAttachedStructuredOnce || needsReset) {
                        frame.pendingPermissions
                    } else {
                        val existing = _state.value.pendingApprovals.toMutableList()
                        for (req in frame.pendingPermissions) {
                            if (existing.none { it.id == req.id }) existing.add(req)
                        }
                        existing
                    }
                    if (frame.replayTruncated) {
                        isHistoryWindowed = true
                    }
                    hasAttachedStructuredOnce = true
                    attachedStructuredConnectionId = connectionId
                    val effectiveSkip = frame.skipPermissionsEnabled ?: _state.value.skipApprovalsEnabled
                    val updatedTarget = if (frame.skipPermissionsEnabled != null) {
                        _state.value.target?.withSkipApprovalsEnabled(frame.skipPermissionsEnabled)
                    } else {
                        _state.value.target
                    }
                    val curAfterReplay = _state.value
                    val mergedMeta = frame.sessionMetadata?.mergingGitMetadata(curAfterReplay.sessionMetadata)
                        ?: curAfterReplay.sessionMetadata
                    _state.value = curAfterReplay.copy(
                        target = updatedTarget,
                        skipApprovalsEnabled = effectiveSkip,
                        sessionMetadata = mergedMeta,
                        hasLoadedSessionOrConvMetadata = true,
                        activeModeId = curAfterReplay.activeModeId ?: mergedMeta?.agentMode,
                        activeModelId = curAfterReplay.activeModelId ?: mergedMeta?.model,
                        rateLimit = curAfterReplay.rateLimit ?: mergedMeta?.rateLimit,
                        isConnectedStream = true,
                        isReconnecting = false,
                        reconnectAttempt = 0,
                        errorMessage = null,
                        sessionIsLive = live,
                        isStreaming = frame.busy,
                        pendingApprovals = mergedPending,
                    )
                    val attachedProfileId = activeProfile?.id
                    val attachedTargetId = _state.value.target?.id
                    if (attachedProfileId != null && attachedTargetId != null) {
                        applyPendingJumpTargetIfMatchingLocked(
                            profileId = attachedProfileId,
                            targetId = attachedTargetId,
                            keepIfUnmatched = false,
                        )
                    }
                    // Per-connection attach flush guard: after `.Attached` completes for the CURRENT
                    // connection, flush at most ONE local follow-up only if live, idle, and zero
                    // pending approvals. If `.Attached` arrived before `structuredSocket` was assigned,
                    // record `pendingIdleFlushConnectionId` so `startStructuredSessionStream` flushes
                    // once `structuredSocket` is set for this exact connection.
                    if (live && !frame.busy && mergedPending.isEmpty()) {
                        if (structuredSocket != null) {
                            pendingIdleFlushConnectionId = null
                            flushNextLocalFollowUpIfReadyLocked()
                        } else {
                            pendingIdleFlushConnectionId = connectionId
                        }
                    } else {
                        pendingIdleFlushConnectionId = null
                    }
                }

                is NativeStructuredWSFrame.AgentEvent -> {
                    if (frame.seq > 0 && frame.seq <= lastStructuredSeq) return
                    if (frame.seq > 0) lastStructuredSeq = frame.seq
                    hapticToEmit = applyEventLocked(frame.event, NativeChatStreamSource.STRUCTURED_WS)
                }

                is NativeStructuredWSFrame.Status -> {
                    val live = frame.status == "running" || frame.status == "starting"
                    val mergedMeta = frame.sessionMetadata?.mergingGitMetadata(cur.sessionMetadata)
                        ?: cur.sessionMetadata
                    _state.value = cur.copy(
                        sessionIsLive = live,
                        isStreaming = frame.busy ?: cur.isStreaming,
                        sessionMetadata = mergedMeta,
                        activeModeId = mergedMeta?.agentMode ?: cur.activeModeId,
                        activeModelId = mergedMeta?.model ?: cur.activeModelId,
                        rateLimit = mergedMeta?.rateLimit ?: cur.rateLimit,
                    )
                }

                is NativeStructuredWSFrame.Exit -> {
                    isStreamClosedForSessionEnd = true
                    reconnectJob?.cancel()
                    reconnectJob = null
                    finishOpenStreamingMessagesLocked()
                    _state.value = _state.value.copy(
                        sessionIsLive = false,
                        isStreaming = false,
                        isReconnecting = false,
                    )
                }

                is NativeStructuredWSFrame.Error -> {
                    when (frame.code) {
                        "unauthorized" -> {
                            clearLocked(cur.isLocked, requiresWebLogin = true)
                            notifyUnauth = true
                        }
                        "session_ended", "terminated", "not_found" -> {
                            isStreamClosedForSessionEnd = true
                            reconnectJob?.cancel()
                            reconnectJob = null
                            _state.value = cur.copy(
                                sessionIsLive = false,
                                isStreaming = false,
                                isReconnecting = false,
                            )
                        }
                        else -> _state.value = cur.copy(errorMessage = frame.message)
                    }
                }

                is NativeStructuredWSFrame.PromptQueued -> {
                    val key = activeSessionKeyLocked()
                    if (key != null) {
                        // Never guess text from a prior `sendPrompt`: the server's `prompt_queued`
                        // frame carries no client correlation ID and omits `text` except on failure,
                        // so attaching a cached submission could mislabel an already-running prompt,
                        // another tab's prompt, a reconnect replay, or a position update and cause
                        // editing to send the wrong text. Passing `frame.text` preserves previously
                        // known text for the same `promptId` and otherwise disables in-place edit.
                        promptQueueStore.applySessionPromptQueued(
                            promptId = frame.promptId,
                            position = frame.position,
                            treeRoot = frame.treeRoot,
                            text = frame.text,
                            waitingForResume = frame.waitingForResume,
                            failedReason = frame.failedReason,
                            key = key,
                        )
                        syncPublishedQueueFromStoreLocked()
                    } else {
                        _state.value = cur.copy(queuedPromptCount = maxOf(cur.queuedPromptCount, frame.position))
                    }
                }

                is NativeStructuredWSFrame.PromptReleased -> {
                    val key = activeSessionKeyLocked()
                    if (key != null) {
                        promptQueueStore.applySessionPromptReleased(promptId = frame.promptId, key = key)
                        syncPublishedQueueFromStoreLocked()
                    } else {
                        _state.value = cur.copy(queuedPromptCount = maxOf(0, cur.queuedPromptCount - 1))
                    }
                }

                NativeStructuredWSFrame.Pong,
                is NativeStructuredWSFrame.Unknown,
                -> Unit
            }
        }

        if (notifyUnauth) onUnauthorized?.invoke()
        hapticToEmit?.let { onApprovalHaptic?.invoke(it) }
    }

    // ---- PA-450 Parity Actions: Model, Effort, Thinking, Mode, Slash, Questions, Undo, Mentions, Rate-Limit, Export ----

    private fun scheduleHeaderMetadataRefresh(
        profile: ServerProfile,
        target: FastPathTargetSelection,
        generation: Long,
    ) {
        metadataRefreshJob?.cancel()
        metadataRefreshJob = scope.launch {
            try {
                when (target) {
                    is FastPathTargetSelection.PlannerChat -> {
                        val (workspaceId, docWorkspaceId) = synchronized(lock) {
                            val meta = _state.value.plannerMetadata
                            meta?.workspaceId to meta?.docWorkspaceId
                        }
                        val modelsDef = async {
                            runCatching { service.fetchPlannerModelsAndProviders(profile, target.hostId) }.getOrNull()
                        }
                        val docWsDef = async {
                            runCatching { service.fetchDocWorkspaces(profile, target.hostId) }.getOrNull()
                        }
                        val docWsCountDef = if (!docWorkspaceId.isNullOrBlank()) {
                            async {
                                runCatching {
                                    service.fetchDocWorkspaceFileCount(profile, docWorkspaceId, target.hostId)
                                }.getOrNull()
                            }
                        } else {
                            null
                        }
                        val geminiDef = async {
                            runCatching {
                                service.fetchGeminiLiveStatus(profile, target.hostId, workspaceId)
                            }.getOrNull()
                        }
                        val subagentsDef = async {
                            runCatching {
                                service.fetchPlannerSubagents(profile, target.chatId, target.hostId)
                            }.getOrNull()
                        }
                        val artDef = async {
                            runCatching { service.fetchArtifactsSummary(profile, target) }.getOrNull()
                        }
                        val models = modelsDef.await()
                        val docWs = docWsDef.await()
                        val docWsCount = docWsCountDef?.await()
                        val gemini = geminiDef.await()
                        val subagents = subagentsDef.await()
                        val art = artDef.await()
                        synchronized(lock) {
                            val cur = _state.value
                            if (cur.isLocked || stateGeneration != generation) return@synchronized
                            _state.value = cur.copy(
                                availableModels = models?.takeIf { it.isNotEmpty() } ?: cur.availableModels,
                                docWorkspaces = docWs ?: cur.docWorkspaces,
                                attachedDocWorkspaceFileCount = docWsCount?.second ?: cur.attachedDocWorkspaceFileCount,
                                geminiLiveStatus = gemini ?: cur.geminiLiveStatus,
                                plannerSubagentTasks = subagents ?: cur.plannerSubagentTasks,
                                artifactsSupported = art?.supported ?: cur.artifactsSupported,
                                artifactsTotalCount = art?.totalCount ?: cur.artifactsTotalCount,
                                primaryArtifactsCount = art?.primaryCount ?: cur.primaryArtifactsCount,
                            )
                        }
                    }

                    is FastPathTargetSelection.CodingSession -> {
                        val (agentId, cwd, isLiveNow) = synchronized(lock) {
                            val cur = _state.value
                            Triple(
                                cur.effectiveAgentId,
                                cur.sessionMetadata?.cwd?.takeIf { it.isNotEmpty() }
                                    ?: cur.transcriptCwd
                                    ?: target.cwd,
                                cur.sessionIsLive,
                            )
                        }
                        val commandsDef = if (!agentId.isNullOrEmpty()) {
                            async {
                                runCatching {
                                    service.fetchAgentCommands(profile, agentId, cwd, target.hostId)
                                }.getOrNull()
                            }
                        } else {
                            null
                        }
                        val agentsDef = if (!isLiveNow) {
                            async {
                                runCatching { service.fetchAgentsCatalog(profile, target.hostId) }.getOrNull()
                            }
                        } else {
                            null
                        }
                        val artDef = async {
                            runCatching { service.fetchArtifactsSummary(profile, target) }.getOrNull()
                        }
                        val cachedCmds = commandsDef?.await()
                        val agents = agentsDef?.await()
                        val art = artDef.await()
                        synchronized(lock) {
                            val cur = _state.value
                            if (cur.isLocked || stateGeneration != generation) return@synchronized
                            _state.value = cur.copy(
                                cachedAgentCommands = cachedCmds ?: cur.cachedAgentCommands,
                                agentsCatalog = agents?.takeIf { it.isNotEmpty() } ?: cur.agentsCatalog,
                                artifactsSupported = art?.supported ?: cur.artifactsSupported,
                                artifactsTotalCount = art?.totalCount ?: cur.artifactsTotalCount,
                                primaryArtifactsCount = art?.primaryCount ?: cur.primaryArtifactsCount,
                            )
                        }
                    }

                    is FastPathTargetSelection.Conversation -> {
                        val cwd = synchronized(lock) {
                            val cur = _state.value
                            cur.conversationMetadata?.cwd ?: cur.transcriptCwd ?: target.cwd
                        }
                        val agentsDef = async {
                            runCatching { service.fetchAgentsCatalog(profile, target.hostId) }.getOrNull()
                        }
                        val commandsDef = async {
                            runCatching {
                                service.fetchAgentCommands(profile, "claude", cwd, target.hostId)
                            }.getOrNull()
                        }
                        val agents = agentsDef.await()
                        val cachedCmds = commandsDef.await()
                        synchronized(lock) {
                            val cur = _state.value
                            if (cur.isLocked || stateGeneration != generation) return@synchronized
                            _state.value = cur.copy(
                                hasLoadedSessionOrConvMetadata = true,
                                agentsCatalog = agents?.takeIf { it.isNotEmpty() } ?: cur.agentsCatalog,
                                cachedAgentCommands = cachedCmds ?: cur.cachedAgentCommands,
                            )
                        }
                    }

                    else -> Unit
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: Exception) {
            }
        }
    }

    suspend fun setModel(modelValue: String, profile: ServerProfile?) {
        val trimmed = modelValue.trim()
        if (trimmed.isEmpty()) return
        val (target, capturedGen, effectiveProfile, prevModel, socket, isLive, canResume) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked)) return
            val t = cur.target ?: return
            val p = profile ?: activeProfile
            val live = cur.sessionIsLive
            val resumable = cur.canResumeInComposer
            when (t) {
                is FastPathTargetSelection.PlannerChat -> {
                    if (p == null) return
                    _state.value = cur.copy(activeModelId = trimmed)
                }
                is FastPathTargetSelection.CodingSession -> {
                    if (live && structuredSocket != null) {
                        _state.value = cur.copy(activeModelId = trimmed)
                    } else if (resumable) {
                        _state.value = cur.copy(resumeModelOverride = trimmed)
                        return
                    } else {
                        return
                    }
                }
                is FastPathTargetSelection.Conversation -> {
                    if (resumable) {
                        _state.value = cur.copy(resumeModelOverride = trimmed)
                    }
                    return
                }
                else -> return
            }
            ModelUpdateCtx(t, stateGeneration, p, cur.activeModelId, structuredSocket, live, resumable)
        }

        when (target) {
            is FastPathTargetSelection.PlannerChat -> {
                try {
                    val updated = service.updatePlannerChatSettings(
                        profile = effectiveProfile!!,
                        chatId = target.chatId,
                        hostId = target.hostId,
                        patch = NativePlannerChatSettingsPatch(modelId = trimmed),
                    )
                    synchronized(lock) {
                        val cur = _state.value
                        if (cur.isLocked || stateGeneration != capturedGen) return
                        if (updated != null) {
                            _state.value = cur.copy(
                                plannerMetadata = updated,
                                activeModelId = updated.lastModelId ?: trimmed,
                                activeEffort = updated.lastEffort,
                                thinkingEnabled = updated.thinkingEnabled,
                            )
                        }
                    }
                } catch (ce: CancellationException) {
                    throw ce
                } catch (err: NativeChatError) {
                    var notifyUnauth = false
                    synchronized(lock) {
                        val cur = _state.value
                        if (!cur.isLocked && stateGeneration == capturedGen) {
                            if (err == NativeChatError.Unauthorized) {
                                clearLocked(cur.isLocked, requiresWebLogin = true)
                                notifyUnauth = true
                            } else {
                                _state.value = cur.copy(activeModelId = prevModel, errorMessage = err.userMessage)
                            }
                        }
                    }
                    if (notifyUnauth) onUnauthorized?.invoke()
                } catch (err: Exception) {
                    synchronized(lock) {
                        val cur = _state.value
                        if (!cur.isLocked && stateGeneration == capturedGen) {
                            _state.value = cur.copy(activeModelId = prevModel, errorMessage = err.message)
                        }
                    }
                }
            }

            is FastPathTargetSelection.CodingSession -> {
                if (isLive && socket != null) {
                    try {
                        socket.sendModel(trimmed)
                    } catch (err: Exception) {
                        synchronized(lock) {
                            val cur = _state.value
                            if (!cur.isLocked && stateGeneration == capturedGen) {
                                _state.value = cur.copy(activeModelId = prevModel, errorMessage = err.message)
                            }
                        }
                    }
                }
            }

            else -> Unit
        }
    }

    suspend fun setEffort(effort: String?, profile: ServerProfile?) {
        val cleanEffort = effort?.trim()?.takeIf { it.isNotEmpty() }
        val (target, capturedGen, effectiveProfile, prevEffort, prevThinking, socket) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked)) return
            val t = cur.target ?: return
            val p = profile ?: activeProfile
            when (t) {
                is FastPathTargetSelection.PlannerChat -> {
                    if (p == null) return
                    val enableThinking = if (cleanEffort != null && !cleanEffort.equals("off", ignoreCase = true)) {
                        true
                    } else {
                        null
                    }
                    _state.value = cur.copy(
                        activeEffort = cleanEffort,
                        thinkingEnabled = enableThinking ?: cur.thinkingEnabled,
                    )
                }
                is FastPathTargetSelection.CodingSession -> {
                    if (cur.sessionIsLive && structuredSocket != null) {
                        _state.value = cur.copy(activeEffort = cleanEffort)
                    } else if (cur.canResumeInComposer) {
                        val override = if (cleanEffort != null) {
                            NativeNullablePatchValue.Value(cleanEffort)
                        } else {
                            NativeNullablePatchValue.Null
                        }
                        _state.value = cur.copy(resumeEffortOverride = override)
                        return
                    } else {
                        return
                    }
                }
                is FastPathTargetSelection.Conversation -> {
                    if (cur.canResumeInComposer) {
                        val override = if (cleanEffort != null) {
                            NativeNullablePatchValue.Value(cleanEffort)
                        } else {
                            NativeNullablePatchValue.Null
                        }
                        _state.value = cur.copy(resumeEffortOverride = override)
                    }
                    return
                }
                else -> return
            }
            EffortUpdateCtx(t, stateGeneration, p, cur.activeEffort, cur.thinkingEnabled, structuredSocket)
        }

        when (target) {
            is FastPathTargetSelection.PlannerChat -> {
                val enableThinking = if (cleanEffort != null && !cleanEffort.equals("off", ignoreCase = true)) true else null
                val patch = NativePlannerChatSettingsPatch(
                    effort = if (cleanEffort != null) NativeNullablePatchValue.Value(cleanEffort) else NativeNullablePatchValue.Null,
                    thinking = enableThinking,
                )
                try {
                    val updated = service.updatePlannerChatSettings(
                        profile = effectiveProfile!!,
                        chatId = target.chatId,
                        hostId = target.hostId,
                        patch = patch,
                    )
                    synchronized(lock) {
                        val cur = _state.value
                        if (cur.isLocked || stateGeneration != capturedGen) return
                        if (updated != null) {
                            _state.value = cur.copy(
                                plannerMetadata = updated,
                                activeEffort = updated.lastEffort,
                                thinkingEnabled = updated.thinkingEnabled,
                            )
                        }
                    }
                } catch (ce: CancellationException) {
                    throw ce
                } catch (err: NativeChatError) {
                    var notifyUnauth = false
                    synchronized(lock) {
                        val cur = _state.value
                        if (!cur.isLocked && stateGeneration == capturedGen) {
                            if (err == NativeChatError.Unauthorized) {
                                clearLocked(cur.isLocked, requiresWebLogin = true)
                                notifyUnauth = true
                            } else {
                                _state.value = cur.copy(
                                    activeEffort = prevEffort,
                                    thinkingEnabled = prevThinking,
                                    errorMessage = err.userMessage,
                                )
                            }
                        }
                    }
                    if (notifyUnauth) onUnauthorized?.invoke()
                } catch (err: Exception) {
                    synchronized(lock) {
                        val cur = _state.value
                        if (!cur.isLocked && stateGeneration == capturedGen) {
                            _state.value = cur.copy(
                                activeEffort = prevEffort,
                                thinkingEnabled = prevThinking,
                                errorMessage = err.message,
                            )
                        }
                    }
                }
            }

            is FastPathTargetSelection.CodingSession -> {
                try {
                    socket?.sendEffort(cleanEffort)
                } catch (err: Exception) {
                    synchronized(lock) {
                        val cur = _state.value
                        if (!cur.isLocked && stateGeneration == capturedGen) {
                            _state.value = cur.copy(activeEffort = prevEffort, errorMessage = err.message)
                        }
                    }
                }
            }

            else -> Unit
        }
    }

    suspend fun toggleThinking(profile: ServerProfile?) {
        var plannerTarget: FastPathTargetSelection.PlannerChat? = null
        var capturedGen = 0L
        var effectiveProfile: ServerProfile? = null
        var nextThinking = true
        var prevThinking = true
        var shouldToggleCodingEffort = false
        var nextCodingEffort: String? = null

        synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked)) return
            when (val t = cur.target) {
                is FastPathTargetSelection.PlannerChat -> {
                    val p = profile ?: activeProfile ?: return
                    val next = !cur.effectiveThinkingEnabled
                    _state.value = cur.copy(thinkingEnabled = next)
                    plannerTarget = t
                    capturedGen = stateGeneration
                    effectiveProfile = p
                    nextThinking = next
                    prevThinking = cur.thinkingEnabled
                }
                is FastPathTargetSelection.CodingSession,
                is FastPathTargetSelection.Conversation,
                -> {
                    if (!cur.supportsEffortControl) return
                    shouldToggleCodingEffort = true
                    nextCodingEffort = if (cur.effectiveEffort.equals("off", ignoreCase = true)) null else "off"
                }
                else -> return
            }
        }
        if (shouldToggleCodingEffort) {
            setEffort(nextCodingEffort, profile)
            return
        }
        val target = plannerTarget ?: return
        val prof = effectiveProfile ?: return
        try {
            val updated = service.updatePlannerChatSettings(
                profile = prof,
                chatId = target.chatId,
                hostId = target.hostId,
                patch = NativePlannerChatSettingsPatch(thinking = nextThinking),
            )
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen && updated != null) {
                    _state.value = cur.copy(
                        plannerMetadata = updated,
                        thinkingEnabled = updated.thinkingEnabled,
                        activeEffort = updated.lastEffort,
                    )
                }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeChatError) {
            var notifyUnauth = false
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    if (err == NativeChatError.Unauthorized) {
                        clearLocked(cur.isLocked, requiresWebLogin = true)
                        notifyUnauth = true
                    } else {
                        _state.value = cur.copy(thinkingEnabled = prevThinking, errorMessage = err.userMessage)
                    }
                }
            }
            if (notifyUnauth) onUnauthorized?.invoke()
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    _state.value = cur.copy(thinkingEnabled = prevThinking, errorMessage = err.message)
                }
            }
        }
    }

    suspend fun setAgentMode(modeId: String) {
        val trimmed = modeId.trim()
        if (trimmed.isEmpty()) return
        val (socket, prevMode, capturedGen) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked ||
                !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
                cur.connectionBadgeState != NativeChatConnectionBadgeState.CONNECTED ||
                !cur.sessionIsLive ||
                structuredSocket == null
            ) {
                return
            }
            val prev = cur.activeModeId
            _state.value = cur.copy(activeModeId = trimmed)
            Triple(structuredSocket!!, prev, stateGeneration)
        }
        try {
            socket.sendMode(trimmed)
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    _state.value = cur.copy(activeModeId = prevMode, errorMessage = err.message)
                }
            }
        }
    }

    suspend fun sendLocalCommand(name: String, args: String): Boolean {
        val (socket, capturedGen) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked ||
                !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
                cur.target !is FastPathTargetSelection.CodingSession ||
                !cur.sessionIsLive ||
                structuredSocket == null
            ) {
                return false
            }
            structuredSocket!! to stateGeneration
        }
        return try {
            socket.sendLocalCommand(name = name, args = args)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen) return@synchronized false
                activeSessionKeyLocked()?.let { promptQueueStore.clearDraft(it) }
                _state.value = cur.copy(draftText = "", draftRecoveredBanner = false)
                true
            }
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    _state.value = cur.copy(errorMessage = err.message ?: "Command /$name failed.")
                }
            }
            false
        }
    }

    suspend fun executePlannerClear(profile: ServerProfile?): Boolean {
        val (target, effectiveProfile, capturedGen) = synchronized(lock) {
            val cur = _state.value
            val t = cur.target as? FastPathTargetSelection.PlannerChat ?: return false
            val p = profile ?: activeProfile ?: return false
            if (cur.isLocked || !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked)) return false
            Triple(t, p, stateGeneration)
        }
        return try {
            service.clearPlannerChatHistory(effectiveProfile, target.chatId, target.hostId)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen) return@synchronized false
                activeSessionKeyLocked()?.let { promptQueueStore.clearDraft(it) }
                seenEventKeys.clear()
                undoFlightGuard.finish()
                resetMentionFilesLocked(clearFiles = true)
                _state.value = cur.copy(
                    draftText = "",
                    draftRecoveredBanner = false,
                    timeline = listOf(
                        NativeChatTimelineItem.Notice(
                            id = "reset_${UUID.randomUUID()}",
                            level = "info",
                            text = "Conversation cleared.",
                        ),
                    ),
                    promptImagesByTimelineId = emptyMap(),
                    toolImagesByToolId = emptyMap(),
                    compactionDetailsById = emptyMap(),
                    commandOutputIds = emptySet(),
                    pageDeltasById = emptyMap(),
                    turnChangedFilesByFooterId = emptyMap(),
                    toolMutationsByToolId = emptyMap(),
                    undoingTurnId = null,
                    pendingUndoConflict = null,
                    undoErrorByTurnId = emptyMap(),
                    latestTurnSuggestions = emptyList(),
                    promptSuggestion = null,
                    streamTick = cur.streamTick + 1L,
                )
                true
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeChatError) {
            var notifyUnauth = false
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    if (err == NativeChatError.Unauthorized) {
                        clearLocked(cur.isLocked, requiresWebLogin = true)
                        notifyUnauth = true
                    } else {
                        _state.value = cur.copy(errorMessage = err.userMessage)
                    }
                }
            }
            if (notifyUnauth) onUnauthorized?.invoke()
            false
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    _state.value = cur.copy(errorMessage = err.message)
                }
            }
            false
        }
    }

    suspend fun executePlannerCompact(focus: String?, profile: ServerProfile?): Boolean {
        val (target, effectiveProfile, capturedGen) = synchronized(lock) {
            val cur = _state.value
            val t = cur.target as? FastPathTargetSelection.PlannerChat ?: return false
            val p = profile ?: activeProfile ?: return false
            if (cur.isLocked || !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked)) return false
            activeSessionKeyLocked()?.let { promptQueueStore.clearDraft(it) }
            _state.value = cur.copy(
                draftText = "",
                draftRecoveredBanner = false,
                timeline = cur.timeline + NativeChatTimelineItem.Notice(
                    id = "compact_${UUID.randomUUID()}",
                    level = "info",
                    text = "Summarizing the conversation…",
                ),
                streamTick = cur.streamTick + 1L,
            )
            Triple(t, p, stateGeneration)
        }
        return try {
            val result = service.compactPlannerChat(effectiveProfile, target.chatId, target.hostId, focus)
            val refreshed = runCatching { service.fetchHistory(effectiveProfile, target) }.getOrNull()
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen) return@synchronized false
                if (refreshed != null) {
                    applyRefetchedPlannerHistoryLocked(refreshed)
                }
                if (!result.compacted) {
                    val after = _state.value
                    _state.value = after.copy(
                        timeline = after.timeline + NativeChatTimelineItem.Notice(
                            id = "compact_warn_${UUID.randomUUID()}",
                            level = "warn",
                            text = result.message,
                        ),
                        streamTick = after.streamTick + 1L,
                    )
                }
                true
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeChatError) {
            var notifyUnauth = false
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    if (err == NativeChatError.Unauthorized) {
                        clearLocked(cur.isLocked, requiresWebLogin = true)
                        notifyUnauth = true
                    } else {
                        _state.value = cur.copy(errorMessage = err.userMessage)
                    }
                }
            }
            if (notifyUnauth) onUnauthorized?.invoke()
            false
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    _state.value = cur.copy(errorMessage = err.message)
                }
            }
            false
        }
    }

    suspend fun executePlannerMcp(profile: ServerProfile?): Boolean {
        val (target, effectiveProfile, capturedGen) = synchronized(lock) {
            val cur = _state.value
            val t = cur.target as? FastPathTargetSelection.PlannerChat ?: return false
            val p = profile ?: activeProfile ?: return false
            if (cur.isLocked || !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked)) return false
            Triple(t, p, stateGeneration)
        }
        return try {
            val summary = service.fetchMcpRegistriesSummary(effectiveProfile, target.hostId)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen) return@synchronized false
                activeSessionKeyLocked()?.let { promptQueueStore.clearDraft(it) }
                val outId = "mcp_${UUID.randomUUID()}"
                _state.value = cur.copy(
                    draftText = "",
                    draftRecoveredBanner = false,
                    commandOutputIds = cur.commandOutputIds + outId,
                    timeline = cur.timeline + NativeChatTimelineItem.Notice(id = outId, level = "info", text = summary),
                    streamTick = cur.streamTick + 1L,
                )
                true
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeChatError) {
            var notifyUnauth = false
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    if (err == NativeChatError.Unauthorized) {
                        clearLocked(cur.isLocked, requiresWebLogin = true)
                        notifyUnauth = true
                    } else {
                        _state.value = cur.copy(errorMessage = err.userMessage)
                    }
                }
            }
            if (notifyUnauth) onUnauthorized?.invoke()
            false
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    _state.value = cur.copy(errorMessage = err.message)
                }
            }
            false
        }
    }

    /**
     * Submits an explicit human answer to a pending `AskUserQuestion` permission prompt over WS.
     * Never auto-answers; zero timers; strictly requires [explicitUserAction] == true and unlocked state.
     */
    suspend fun submitQuestionAnswer(
        approvalId: String,
        answer: NativeChatQuestionAnswer,
        explicitUserAction: Boolean,
    ): Boolean {
        if (!explicitUserAction) return false
        val (socket, capturedGen) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked ||
                !AppLockPolicy.allowsFastPathApprovalDecision(isLocked = cur.isLocked) ||
                cur.target !is FastPathTargetSelection.CodingSession ||
                structuredSocket == null ||
                cur.pendingApprovals.none { it.id == approvalId } ||
                approvalId in cur.inFlightApprovalIds
            ) {
                return false
            }
            _state.value = cur.copy(inFlightApprovalIds = cur.inFlightApprovalIds + approvalId)
            structuredSocket!! to stateGeneration
        }
        return try {
            socket.sendPermission(
                requestId = approvalId,
                choice = NativeChatApprovalChoice.ALLOW_ONCE,
                message = null,
                answer = answer,
            )
            val ok = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen) return@synchronized false
                _state.value = cur.copy(
                    pendingApprovals = cur.pendingApprovals.filterNot { it.id == approvalId },
                    inFlightApprovalIds = cur.inFlightApprovalIds - approvalId,
                )
                true
            }
            if (ok) onApprovalHaptic?.invoke(NativeHapticStyle.SUCCESS)
            ok
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    _state.value = cur.copy(
                        inFlightApprovalIds = cur.inFlightApprovalIds - approvalId,
                        errorMessage = err.message ?: "Failed to submit answer.",
                    )
                }
            }
            false
        }
    }

    /** Declines a pending `AskUserQuestion` prompt with an optional human-provided note. */
    suspend fun declineQuestion(
        approvalId: String,
        reason: String?,
        explicitUserAction: Boolean,
    ): Boolean {
        if (!explicitUserAction) return false
        val (socket, capturedGen) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked ||
                !AppLockPolicy.allowsFastPathApprovalDecision(isLocked = cur.isLocked) ||
                cur.target !is FastPathTargetSelection.CodingSession ||
                structuredSocket == null ||
                cur.pendingApprovals.none { it.id == approvalId } ||
                approvalId in cur.inFlightApprovalIds
            ) {
                return false
            }
            _state.value = cur.copy(inFlightApprovalIds = cur.inFlightApprovalIds + approvalId)
            structuredSocket!! to stateGeneration
        }
        return try {
            socket.sendPermission(
                requestId = approvalId,
                choice = NativeChatApprovalChoice.DENY,
                message = reason,
                answer = null,
            )
            val ok = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen) return@synchronized false
                _state.value = cur.copy(
                    pendingApprovals = cur.pendingApprovals.filterNot { it.id == approvalId },
                    inFlightApprovalIds = cur.inFlightApprovalIds - approvalId,
                )
                true
            }
            if (ok) onApprovalHaptic?.invoke(NativeHapticStyle.WARNING)
            ok
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    _state.value = cur.copy(
                        inFlightApprovalIds = cur.inFlightApprovalIds - approvalId,
                        errorMessage = err.message ?: "Failed to decline question.",
                    )
                }
            }
            false
        }
    }

    /** Computes per-turn changed files summary for one finished turn group. */
    fun changedFilesSummary(
        group: NativeChatTurnGroup,
        isTurnFinished: Boolean,
    ): NativeTurnChangedFilesSummary? = synchronized(lock) {
        val cur = _state.value
        if (!isTurnFinished || cur.isLocked) return@synchronized null

        var footerRecord: NativeTurnChangedFileRecord? = null
        val tools = mutableListOf<NativeChatToolCallItem>()
        for (item in group.bodyItems) {
            when (item) {
                is NativeChatTimelineItem.ToolCall -> tools.add(item.tool)
                is NativeChatTimelineItem.TurnFooter -> {
                    cur.turnChangedFilesByFooterId[item.id]?.let { footerRecord = it }
                }
                else -> Unit
            }
        }
        if (tools.any { it.status == NativeChatToolStatus.RUNNING }) return@synchronized null

        val roots = buildList {
            cur.sessionMetadata?.cwd?.takeIf { it.isNotEmpty() }?.let { add(it) }
            cur.conversationMetadata?.cwd?.takeIf { it.isNotEmpty() && it !in this }?.let { add(it) }
            cur.transcriptCwd?.takeIf { it.isNotEmpty() && it !in this }?.let { add(it) }
            cwdFromTarget(cur.target)?.takeIf { it.isNotEmpty() && it !in this }?.let { add(it) }
        }
        NativeTurnChangedFilesExtractor.buildTurnSummary(
            docFiles = footerRecord?.docFiles.orEmpty(),
            turnId = footerRecord?.turnId,
            undone = footerRecord?.undone ?: false,
            tools = tools,
            toolMutationsByToolId = cur.toolMutationsByToolId,
            rootPaths = roots,
        )
    }

    /** Executes `POST [/h/<hostId>]/api/planner/chats/:id/turns/:turnId/undo` with single-flight guard. */
    suspend fun undoPlannerTurn(
        turnId: String,
        confirm: Boolean = false,
        profile: ServerProfile?,
    ): Boolean {
        val trimmedTurn = turnId.trim()
        if (trimmedTurn.isEmpty()) return false
        val (target, effectiveProfile, capturedGen) = synchronized(lock) {
            val cur = _state.value
            val t = cur.target as? FastPathTargetSelection.PlannerChat ?: return false
            val p = profile ?: activeProfile ?: return false
            if (cur.isLocked ||
                !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
                cur.isStreaming
            ) {
                return false
            }
            if (!undoFlightGuard.tryBegin(trimmedTurn)) return false
            _state.value = cur.copy(
                undoingTurnId = trimmedTurn,
                undoErrorByTurnId = cur.undoErrorByTurnId - trimmedTurn,
                pendingUndoConflict = if (confirm) null else cur.pendingUndoConflict,
            )
            Triple(t, p, stateGeneration)
        }

        return try {
            val response = service.undoPlannerTurn(
                profile = effectiveProfile,
                chatId = target.chatId,
                hostId = target.hostId,
                turnId = trimmedTurn,
                confirm = confirm,
            )
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen) return@synchronized false
                if (!response.ok && response.skippedConflicts.isNotEmpty() && !confirm) {
                    _state.value = cur.copy(
                        pendingUndoConflict = NativePendingTurnUndoConflict(
                            turnId = trimmedTurn,
                            conflicts = response.skippedConflicts,
                        ),
                    )
                    return@synchronized false
                }
                if (!response.ok) {
                    val reason = response.skippedConflicts.firstOrNull()?.reason
                        ?: "Server could not undo this turn."
                    _state.value = cur.copy(
                        undoErrorByTurnId = cur.undoErrorByTurnId + (trimmedTurn to reason),
                        errorMessage = reason,
                    )
                    return@synchronized false
                }
                val updatedRecords = cur.turnChangedFilesByFooterId.mapValues { (_, rec) ->
                    if (rec.turnId == trimmedTurn) rec.copy(undone = true) else rec
                }
                _state.value = cur.copy(
                    turnChangedFilesByFooterId = updatedRecords,
                    pendingUndoConflict = null,
                    undoErrorByTurnId = cur.undoErrorByTurnId - trimmedTurn,
                    streamTick = cur.streamTick + 1L,
                )
                true
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeChatError) {
            var notifyUnauth = false
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    if (err == NativeChatError.Unauthorized) {
                        clearLocked(cur.isLocked, requiresWebLogin = true)
                        notifyUnauth = true
                    } else {
                        _state.value = cur.copy(
                            undoErrorByTurnId = cur.undoErrorByTurnId + (trimmedTurn to err.userMessage),
                            errorMessage = err.userMessage,
                        )
                    }
                }
            }
            if (notifyUnauth) onUnauthorized?.invoke()
            false
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    val msg = err.message?.takeIf { it.isNotBlank() } ?: "Could not undo turn."
                    _state.value = cur.copy(
                        undoErrorByTurnId = cur.undoErrorByTurnId + (trimmedTurn to msg),
                        errorMessage = msg,
                    )
                }
            }
            false
        } finally {
            synchronized(lock) {
                if (stateGeneration == capturedGen) {
                    undoFlightGuard.finish()
                    _state.value = _state.value.copy(undoingTurnId = null)
                }
            }
        }
    }

    fun dismissPendingUndoConflict() = synchronized(lock) {
        if (_state.value.pendingUndoConflict != null) {
            _state.value = _state.value.copy(pendingUndoConflict = null)
        }
    }

    fun clearUndoError(turnId: String) = synchronized(lock) {
        if (turnId in _state.value.undoErrorByTurnId) {
            _state.value = _state.value.copy(undoErrorByTurnId = _state.value.undoErrorByTurnId - turnId)
        }
    }

    /** Lazily loads workspace/doc-workspace file paths in RAM when the user triggers `@` mentions. */
    fun ensureMentionFilesLoaded(profile: ServerProfile?, forceRefresh: Boolean = false) {
        val params = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked)) return
            val effectiveProfile = profile ?: activeProfile ?: return
            val currentTarget = cur.target ?: return
            if (!forceRefresh && (hasLoadedMentionFiles || cur.isLoadingMentionFiles)) return
            mentionFilesRequestToken += 1L
            val token = mentionFilesRequestToken
            mentionFilesJob?.cancel()
            val cwd = cur.sessionMetadata?.cwd?.takeIf { it.isNotEmpty() }
                ?: cur.conversationMetadata?.cwd?.takeIf { it.isNotEmpty() }
                ?: cur.transcriptCwd
                ?: cwdFromTarget(currentTarget)
            val docWsId = cur.plannerMetadata?.docWorkspaceId
            _state.value = cur.copy(isLoadingMentionFiles = true)
            MentionLoadParams(effectiveProfile, currentTarget, cwd, docWsId, stateGeneration, token)
        }

        mentionFilesJob = scope.launch {
            try {
                val files = service.fetchMentionableWorkspaceFiles(
                    profile = params.profile,
                    target = params.target,
                    cwd = params.cwd,
                    docWorkspaceId = params.docWorkspaceId,
                )
                synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked ||
                        stateGeneration != params.generation ||
                        mentionFilesRequestToken != params.token
                    ) {
                        return@synchronized
                    }
                    hasLoadedMentionFiles = true
                    _state.value = cur.copy(
                        mentionableWorkspaceFiles = files,
                        isLoadingMentionFiles = false,
                    )
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: NativeChatError) {
                var notifyUnauth = false
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked &&
                        stateGeneration == params.generation &&
                        mentionFilesRequestToken == params.token
                    ) {
                        if (err == NativeChatError.Unauthorized) {
                            clearLocked(cur.isLocked, requiresWebLogin = true)
                            notifyUnauth = true
                        } else {
                            _state.value = cur.copy(isLoadingMentionFiles = false)
                        }
                    }
                }
                if (notifyUnauth) onUnauthorized?.invoke()
            } catch (_: Exception) {
                synchronized(lock) {
                    if (stateGeneration == params.generation && mentionFilesRequestToken == params.token) {
                        _state.value = _state.value.copy(isLoadingMentionFiles = false)
                    }
                }
            }
        }
    }

    suspend fun scheduleContinueAfterLimit(profile: ServerProfile?): Boolean {
        val (target, effectiveProfile, capturedGen) = synchronized(lock) {
            val cur = _state.value
            val t = cur.target as? FastPathTargetSelection.CodingSession ?: return false
            val p = profile ?: activeProfile ?: return false
            if (cur.isLocked ||
                !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
                cur.isSchedulingRateLimitContinue
            ) {
                return false
            }
            _state.value = cur.copy(isSchedulingRateLimitContinue = true)
            Triple(t, p, stateGeneration)
        }
        return try {
            service.scheduleContinueAfterLimit(effectiveProfile, target.sessionId, target.hostId)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen) return@synchronized false
                _state.value = cur.copy(
                    isSchedulingRateLimitContinue = false,
                    rateLimitScheduledSuccess = true,
                )
                true
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeChatError) {
            var notifyUnauth = false
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    if (err == NativeChatError.Unauthorized) {
                        clearLocked(cur.isLocked, requiresWebLogin = true)
                        notifyUnauth = true
                    } else {
                        _state.value = cur.copy(
                            isSchedulingRateLimitContinue = false,
                            errorMessage = err.userMessage,
                        )
                    }
                }
            }
            if (notifyUnauth) onUnauthorized?.invoke()
            false
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    _state.value = cur.copy(
                        isSchedulingRateLimitContinue = false,
                        errorMessage = err.message,
                    )
                }
            }
            false
        }
    }

    suspend fun stopActiveCodingSession(profile: ServerProfile?): Boolean {
        val (target, effectiveProfile, capturedGen) = synchronized(lock) {
            val cur = _state.value
            val t = cur.target as? FastPathTargetSelection.CodingSession ?: return false
            val p = profile ?: activeProfile ?: return false
            if (cur.isLocked ||
                !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
                cur.isStoppingSession
            ) {
                return false
            }
            _state.value = cur.copy(isStoppingSession = true)
            Triple(t, p, stateGeneration)
        }
        return try {
            service.stopSession(effectiveProfile, target.sessionId, target.hostId)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen) return@synchronized false
                isStreamClosedForSessionEnd = true
                reconnectJob?.cancel()
                reconnectJob = null
                finishOpenStreamingMessagesLocked()
                val updatedMeta = cur.sessionMetadata?.copy(
                    status = "killed",
                    busy = false,
                    resuming = false,
                    resumingReason = null,
                    backgroundCommands = emptyList(),
                )
                _state.value = _state.value.copy(
                    sessionIsLive = false,
                    isStreaming = false,
                    isStoppingSession = false,
                    sessionMetadata = updatedMeta,
                )
                true
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    _state.value = cur.copy(isStoppingSession = false, errorMessage = err.message)
                }
            }
            false
        }
    }

    /** Attaches, switches, or detaches (`docWorkspaceId == null`) a document workspace on the active Pocket Agent chat (`PA-453`). */
    suspend fun attachDocWorkspace(
        docWorkspaceId: String?,
        profile: ServerProfile?,
    ): Boolean {
        val (target, effectiveProfile, capturedGen) = synchronized(lock) {
            val cur = _state.value
            val t = cur.target as? FastPathTargetSelection.PlannerChat ?: return false
            val p = profile ?: activeProfile ?: return false
            if (cur.isLocked ||
                !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
                cur.isUpdatingDocWorkspace
            ) {
                return false
            }
            _state.value = cur.copy(isUpdatingDocWorkspace = true)
            Triple(t, p, stateGeneration)
        }
        return try {
            val updated = service.updatePlannerChatDocWorkspace(
                profile = effectiveProfile,
                chatId = target.chatId,
                hostId = target.hostId,
                docWorkspaceId = docWorkspaceId,
            )
            val fileCountPair = if (!docWorkspaceId.isNullOrBlank()) {
                runCatching {
                    service.fetchDocWorkspaceFileCount(
                        profile = effectiveProfile,
                        workspaceId = docWorkspaceId,
                        hostId = target.hostId,
                    )
                }.getOrNull()
            } else {
                null
            }
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen) return@synchronized false
                resetMentionFilesLocked(clearFiles = true)
                val updatedDocWsList = fileCountPair?.first?.let { ws ->
                    val existingIdx = cur.docWorkspaces.indexOfFirst { it.id == ws.id }
                    if (existingIdx >= 0) {
                        cur.docWorkspaces.toMutableList().also { it[existingIdx] = ws }
                    } else {
                        cur.docWorkspaces + ws
                    }
                } ?: cur.docWorkspaces
                val nextPlannerMeta = updated ?: cur.plannerMetadata?.copy(
                    docWorkspaceId = docWorkspaceId,
                    docWorkspaceName = docWorkspaceId?.let { id ->
                        updatedDocWsList.firstOrNull { it.id == id }?.name
                    },
                    docWorkspaceAutoApproveEdits = docWorkspaceId?.let { id ->
                        updatedDocWsList.firstOrNull { it.id == id }?.autoApproveEdits
                    } ?: false,
                )
                _state.value = cur.copy(
                    plannerMetadata = nextPlannerMeta,
                    docWorkspaces = updatedDocWsList,
                    attachedDocWorkspaceFileCount = if (docWorkspaceId.isNullOrBlank()) 0 else (fileCountPair?.second ?: 0),
                    isUpdatingDocWorkspace = false,
                )
                true
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeChatError) {
            var notifyUnauth = false
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    if (err == NativeChatError.Unauthorized) {
                        clearLocked(cur.isLocked, requiresWebLogin = true)
                        notifyUnauth = true
                    } else {
                        _state.value = cur.copy(
                            isUpdatingDocWorkspace = false,
                            errorMessage = err.userMessage,
                        )
                    }
                }
            }
            if (notifyUnauth) onUnauthorized?.invoke()
            false
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    _state.value = cur.copy(
                        isUpdatingDocWorkspace = false,
                        errorMessage = err.message ?: "Could not update document workspace.",
                    )
                }
            }
            false
        }
    }

    /** Cancels a pending Pocket Agent `check_back_in` wake timer (`PA-453`). */
    suspend fun cancelPlannerWakeTimer(profile: ServerProfile?): Boolean {
        val (target, effectiveProfile, capturedGen) = synchronized(lock) {
            val cur = _state.value
            val t = cur.target as? FastPathTargetSelection.PlannerChat ?: return false
            val p = profile ?: activeProfile ?: return false
            if (cur.isLocked ||
                !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
                cur.isCancellingWakeTimer
            ) {
                return false
            }
            _state.value = cur.copy(isCancellingWakeTimer = true)
            Triple(t, p, stateGeneration)
        }
        return try {
            service.interruptPlannerChat(effectiveProfile, target.chatId, target.hostId)
            val refreshed = runCatching {
                service.fetchFullTargetMetadata(effectiveProfile, target)?.plannerMetadata
            }.getOrNull()
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen) return@synchronized false
                _state.value = cur.copy(
                    plannerMetadata = refreshed ?: cur.plannerMetadata?.copy(pendingWakeTimer = null),
                    isCancellingWakeTimer = false,
                )
                true
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    _state.value = cur.copy(
                        isCancellingWakeTimer = false,
                        errorMessage = err.message ?: "Could not cancel wake timer.",
                    )
                }
            }
            false
        }
    }

    fun exportTranscriptMarkdown(titleOverride: String? = null): String = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized ""
        val title = titleOverride?.trim()?.takeIf { it.isNotEmpty() }
            ?: cur.target?.displayTitle
        NativeChatTranscriptExporter.toMarkdown(
            title = title,
            timeline = cur.timeline,
            compactionSummaries = cur.compactionDetailsById,
            commandOutputIds = cur.commandOutputIds,
            pageDeltaIds = cur.pageDeltasById.keys,
        )
    }

    private fun resetMentionFilesLocked(clearFiles: Boolean) {
        mentionFilesRequestToken += 1L
        mentionFilesJob?.cancel()
        mentionFilesJob = null
        hasLoadedMentionFiles = false
        if (clearFiles) {
            _state.value = _state.value.copy(
                mentionableWorkspaceFiles = emptyList(),
                isLoadingMentionFiles = false,
            )
        } else {
            _state.value = _state.value.copy(isLoadingMentionFiles = false)
        }
    }

    private fun cwdFromTarget(selection: FastPathTargetSelection?): String? = when (selection) {
        is FastPathTargetSelection.CodingSession -> selection.cwd
        is FastPathTargetSelection.Conversation -> selection.cwd
        is FastPathTargetSelection.TerminalSession -> selection.cwd
        else -> null
    }

    // ---- Private Stream Management & Exponential Reconnect ----

    private fun startPlannerObserver(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
        generation: Long,
        refetchHistoryFirst: Boolean,
    ) {
        val myConnId = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked ||
                !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
                stateGeneration != generation ||
                cur.requiresWebLogin ||
                isStreamClosedForSessionEnd
            ) {
                return
            }
            if (!isNetworkOnline) {
                _state.value = cur.copy(isConnectedStream = false, isReconnecting = false)
                return
            }
            activeConnectionId += 1
            observerJob?.cancel()
            activeConnectionId
        }

        observerJob = scope.launch {
            if (refetchHistoryFirst) {
                val currentTarget = synchronized(lock) { _state.value.target } ?: return@launch
                try {
                    val history = service.fetchHistory(profile, currentTarget)
                    synchronized(lock) {
                        if (!isActive || _state.value.isLocked || stateGeneration != generation || activeConnectionId != myConnId) {
                            return@launch
                        }
                        applyRefetchedPlannerHistoryLocked(history)
                    }
                } catch (ce: CancellationException) {
                    throw ce
                } catch (err: NativeChatError) {
                    var notifyUnauth = false
                    var shouldRetry = false
                    synchronized(lock) {
                        if (_state.value.isLocked || stateGeneration != generation || activeConnectionId != myConnId) {
                            return@launch
                        }
                        when (err) {
                            NativeChatError.Unauthorized -> {
                                clearLocked(_state.value.isLocked, requiresWebLogin = true)
                                notifyUnauth = true
                            }
                            is NativeChatError.NotFound -> {
                                isStreamClosedForSessionEnd = true
                                _state.value = _state.value.copy(
                                    isConnectedStream = false,
                                    isReconnecting = false,
                                    errorMessage = err.userMessage,
                                )
                            }
                            else -> {
                                _state.value = _state.value.copy(
                                    isConnectedStream = false,
                                    errorMessage = err.userMessage,
                                )
                                shouldRetry = true
                            }
                        }
                    }
                    if (notifyUnauth) onUnauthorized?.invoke()
                    if (shouldRetry) scheduleReconnect(generation)
                    return@launch
                } catch (err: Exception) {
                    synchronized(lock) {
                        if (!isActive || _state.value.isLocked || stateGeneration != generation || activeConnectionId != myConnId) {
                            return@launch
                        }
                        _state.value = _state.value.copy(
                            isConnectedStream = false,
                            errorMessage = err.message,
                        )
                    }
                    scheduleReconnect(generation)
                    return@launch
                }
            }

            synchronized(lock) {
                if (!isActive || _state.value.isLocked || stateGeneration != generation || activeConnectionId != myConnId) {
                    return@launch
                }
                _state.value = _state.value.copy(
                    isConnectedStream = true,
                    isReconnecting = false,
                    reconnectAttempt = 0,
                    errorMessage = null,
                )
            }

            try {
                service.subscribePlannerEvents(
                    profile = profile,
                    chatId = chatId,
                    hostId = hostId,
                    onEvent = { ev ->
                        val haptic = synchronized(lock) {
                            if (_state.value.isLocked || stateGeneration != generation || activeConnectionId != myConnId) {
                                null
                            } else {
                                applyEventLocked(ev, NativeChatStreamSource.OBSERVER)
                            }
                        }
                        haptic?.let { onApprovalHaptic?.invoke(it) }
                    },
                )
                val shouldRetry = synchronized(lock) {
                    if (!isActive || _state.value.isLocked || stateGeneration != generation || activeConnectionId != myConnId) {
                        false
                    } else {
                        _state.value = _state.value.copy(isConnectedStream = false)
                        true
                    }
                }
                if (shouldRetry) scheduleReconnect(generation)
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: NativeChatError) {
                var notifyUnauth = false
                var shouldRetry = false
                synchronized(lock) {
                    if (_state.value.isLocked || stateGeneration != generation || activeConnectionId != myConnId) {
                        return@launch
                    }
                    when (err) {
                        NativeChatError.Unauthorized -> {
                            clearLocked(_state.value.isLocked, requiresWebLogin = true)
                            notifyUnauth = true
                        }
                        is NativeChatError.NotFound -> {
                            isStreamClosedForSessionEnd = true
                            _state.value = _state.value.copy(
                                isConnectedStream = false,
                                isReconnecting = false,
                                errorMessage = err.userMessage,
                            )
                        }
                        else -> {
                            _state.value = _state.value.copy(isConnectedStream = false)
                            shouldRetry = true
                        }
                    }
                }
                if (notifyUnauth) onUnauthorized?.invoke()
                if (shouldRetry) scheduleReconnect(generation)
            } catch (_: Exception) {
                val shouldRetry = synchronized(lock) {
                    if (!isActive || _state.value.isLocked || stateGeneration != generation || activeConnectionId != myConnId) {
                        false
                    } else {
                        _state.value = _state.value.copy(isConnectedStream = false)
                        true
                    }
                }
                if (shouldRetry) scheduleReconnect(generation)
            }
        }
    }

    private suspend fun startStructuredSessionStream(
        profile: ServerProfile,
        sessionId: String,
        hostId: String?,
        generation: Long,
    ) {
        val (myConnId, afterSeq, epoch) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked ||
                !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
                stateGeneration != generation ||
                cur.requiresWebLogin ||
                !cur.sessionIsLive ||
                isStreamClosedForSessionEnd
            ) {
                return
            }
            if (!isNetworkOnline) {
                _state.value = cur.copy(isConnectedStream = false, isReconnecting = false)
                return
            }
            activeConnectionId += 1
            attachedStructuredConnectionId = null
            pendingIdleFlushConnectionId = null
            structuredSocket?.close()
            structuredSocket = null
            Triple(activeConnectionId, lastStructuredSeq.takeIf { it > 0 }, lastStructuredEpoch)
        }

        try {
            val socket = service.connectStructuredSession(
                profile = profile,
                sessionId = sessionId,
                hostId = hostId,
                afterSeq = afterSeq,
                epoch = epoch,
                onFrame = { frame ->
                    val matches = synchronized(lock) {
                        !_state.value.isLocked && stateGeneration == generation && activeConnectionId == myConnId
                    }
                    if (matches) applyStructuredWSFrame(frame = frame, connectionId = myConnId)
                },
                onClosed = { err ->
                    var notifyUnauth = false
                    var shouldRetry = false
                    synchronized(lock) {
                        val cur = _state.value
                        if (cur.isLocked || stateGeneration != generation || activeConnectionId != myConnId) {
                            return@synchronized
                        }
                        attachedStructuredConnectionId = null
                        pendingIdleFlushConnectionId = null
                        structuredSocket = null
                        _state.value = cur.copy(isConnectedStream = false)
                        if (err != null) {
                            if (err == NativeChatError.Unauthorized) {
                                clearLocked(cur.isLocked, requiresWebLogin = true)
                                notifyUnauth = true
                                return@synchronized
                            }
                            if (isNonRetryableStreamError(err)) {
                                isStreamClosedForSessionEnd = true
                                _state.value = _state.value.copy(
                                    isReconnecting = false,
                                    errorMessage = err.userMessage,
                                )
                                return@synchronized
                            }
                            _state.value = _state.value.copy(errorMessage = err.userMessage)
                        }
                        if (_state.value.sessionIsLive && !isStreamClosedForSessionEnd) {
                            shouldRetry = true
                        }
                    }
                    if (notifyUnauth) onUnauthorized?.invoke()
                    if (shouldRetry) scheduleReconnect(generation)
                },
            )
            synchronized(lock) {
                if (_state.value.isLocked || stateGeneration != generation || activeConnectionId != myConnId) {
                    socket.close()
                } else {
                    structuredSocket = socket
                    if (pendingIdleFlushConnectionId == myConnId &&
                        attachedStructuredConnectionId == myConnId
                    ) {
                        pendingIdleFlushConnectionId = null
                        val cur = _state.value
                        if (cur.sessionIsLive && !cur.isStreaming && cur.pendingApprovals.isEmpty()) {
                            flushNextLocalFollowUpIfReadyLocked()
                        }
                    }
                }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeChatError) {
            var notifyUnauth = false
            var shouldRetry = false
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != generation || activeConnectionId != myConnId) return
                when {
                    err == NativeChatError.Unauthorized -> {
                        clearLocked(cur.isLocked, requiresWebLogin = true)
                        notifyUnauth = true
                    }
                    isNonRetryableStreamError(err) -> {
                        isStreamClosedForSessionEnd = true
                        _state.value = cur.copy(
                            isConnectedStream = false,
                            isReconnecting = false,
                            errorMessage = err.userMessage,
                        )
                    }
                    else -> {
                        _state.value = cur.copy(isConnectedStream = false, errorMessage = err.userMessage)
                        shouldRetry = true
                    }
                }
            }
            if (notifyUnauth) onUnauthorized?.invoke()
            if (shouldRetry) scheduleReconnect(generation)
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != generation || activeConnectionId != myConnId) return
                _state.value = cur.copy(isConnectedStream = false, errorMessage = err.message)
            }
            scheduleReconnect(generation)
        }
    }

    private fun scheduleReconnect(generation: Long) {
        val delayMs = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked ||
                !AppLockPolicy.allowsFastPathPresentation(isLocked = cur.isLocked) ||
                !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
                stateGeneration != generation ||
                cur.requiresWebLogin ||
                isStreamClosedForSessionEnd ||
                !isNetworkOnline ||
                cur.target == null ||
                activeProfile == null
            ) {
                reconnectJob?.cancel()
                reconnectJob = null
                _state.value = cur.copy(isReconnecting = false)
                return
            }
            if (cur.target is FastPathTargetSelection.CodingSession && !cur.sessionIsLive) return
            if (cur.target is FastPathTargetSelection.Conversation ||
                cur.target is FastPathTargetSelection.NotesVault ||
                cur.target is FastPathTargetSelection.DocWorkspace ||
                cur.target is FastPathTargetSelection.TerminalSession
            ) return
            reconnectJob?.cancel()
            val attempt = cur.reconnectAttempt + 1
            _state.value = cur.copy(isReconnecting = true, reconnectAttempt = attempt)
            reconnectBackoff.delayMillis(attempt)
        }

        reconnectJob = scope.launch {
            delay(delayMs)
            val ticket = synchronized(lock) {
                val cur = _state.value
                val p = activeProfile
                val t = cur.target
                if (!isActive || cur.isLocked || stateGeneration != generation ||
                    cur.requiresWebLogin || isStreamClosedForSessionEnd || !isNetworkOnline || p == null || t == null
                ) {
                    null
                } else {
                    t to p
                }
            } ?: return@launch
            performStreamReconnect(ticket.first, ticket.second, generation)
        }
    }

    private fun triggerImmediateReconnect(
        target: FastPathTargetSelection,
        profile: ServerProfile,
        generation: Long,
    ) {
        synchronized(lock) {
            activeProfile = profile
            reconnectJob?.cancel()
            _state.value = _state.value.copy(isReconnecting = true, reconnectAttempt = 0)
        }
        reconnectJob = scope.launch {
            performStreamReconnect(target, profile, generation)
        }
    }

    private suspend fun performStreamReconnect(
        target: FastPathTargetSelection,
        profile: ServerProfile,
        generation: Long,
    ) {
        when (target) {
            is FastPathTargetSelection.PlannerChat -> startPlannerObserver(
                profile = profile,
                chatId = target.chatId,
                hostId = target.hostId,
                generation = generation,
                refetchHistoryFirst = true,
            )

            is FastPathTargetSelection.CodingSession -> startStructuredSessionStream(
                profile = profile,
                sessionId = target.sessionId,
                hostId = target.hostId,
                generation = generation,
            )

            else -> synchronized(lock) {
                _state.value = _state.value.copy(isReconnecting = false)
            }
        }
    }

    private data class OpenHistoryPlan(
        val capturedGen: Long,
        val historyWindow: NativeChatHistoryWindow?,
        val cachedSnapshot: NativeTranscriptSnapshot?,
        val canSkipFullHistoryFetch: Boolean,
    )

    private fun saveActiveTranscriptToCacheIfEligibleLocked() {
        val cur = _state.value
        val profile = activeProfile ?: return
        val currentTarget = cur.target ?: return
        if (cur.isLocked || cur.timeline.isEmpty()) return
        when (currentTarget) {
            is FastPathTargetSelection.PlannerChat,
            is FastPathTargetSelection.CodingSession,
            is FastPathTargetSelection.Conversation,
            -> Unit
            is FastPathTargetSelection.NotesVault,
            is FastPathTargetSelection.DocWorkspace,
            is FastPathTargetSelection.TerminalSession,
            -> return
        }
        transcriptCache.store(
            NativeTranscriptSnapshot(
                key = NativeTranscriptCacheKey(profileId = profile.id, targetId = currentTarget.id),
                originUrlString = profile.urlString,
                timeline = cur.timeline,
                seenEventKeys = seenEventKeys.toSet(),
                lastStructuredSeq = lastStructuredSeq,
                lastStructuredEpoch = lastStructuredEpoch,
                hasAttachedStructuredOnce = hasAttachedStructuredOnce,
                sessionIsLive = cur.sessionIsLive,
                isStreamClosedForSessionEnd = isStreamClosedForSessionEnd,
                isHistoryWindowed = isHistoryWindowed,
                latestTurnSuggestions = cur.latestTurnSuggestions,
                promptSuggestion = cur.promptSuggestion,
                touchedFiles = cur.touchedFiles,
                transcriptAgentSessionId = cur.transcriptAgentSessionId,
                transcriptCwd = cur.transcriptCwd,
                latestTurnId = latestTurnId,
                sessionMetadata = cur.sessionMetadata,
                plannerMetadata = cur.plannerMetadata,
                conversationMetadata = cur.conversationMetadata,
                hasLoadedSessionOrConvMetadata = cur.hasLoadedSessionOrConvMetadata,
                availableModes = cur.availableModes,
                activeModeId = cur.activeModeId,
                availableModels = cur.availableModels,
                activeModelId = cur.activeModelId,
                activeEffort = cur.activeEffort,
                thinkingEnabled = cur.thinkingEnabled,
                contextUsage = cur.contextUsage,
                rateLimit = cur.rateLimit,
                skipApprovalsEnabled = cur.skipApprovalsEnabled,
                promptImagesByTimelineId = cur.promptImagesByTimelineId,
                toolImagesByToolId = cur.toolImagesByToolId,
                compactionDetailsById = cur.compactionDetailsById,
                commandOutputIds = cur.commandOutputIds,
                pageDeltasById = cur.pageDeltasById,
                turnChangedFilesByFooterId = cur.turnChangedFilesByFooterId,
                toolMutationsByToolId = cur.toolMutationsByToolId,
                artifactsSupported = cur.artifactsSupported,
                artifactsTotalCount = cur.artifactsTotalCount,
                primaryArtifactsCount = cur.primaryArtifactsCount,
            ),
        )
    }

    private fun restoreTranscriptSnapshotLocked(
        base: NativeChatUiState,
        snapshot: NativeTranscriptSnapshot,
    ): NativeChatUiState {
        seenEventKeys.clear()
        seenEventKeys.addAll(snapshot.seenEventKeys)
        lastStructuredSeq = snapshot.safeLastStructuredSeq
        lastStructuredEpoch = snapshot.lastStructuredEpoch
        hasAttachedStructuredOnce = snapshot.hasAttachedStructuredOnce
        isStreamClosedForSessionEnd = snapshot.isStreamClosedForSessionEnd
        isHistoryWindowed = snapshot.isHistoryWindowed
        latestTurnId = snapshot.latestTurnId
        return base.copy(
            timeline = snapshot.sanitizedTimeline,
            pendingApprovals = emptyList(),
            pendingBrowserHelps = emptyList(),
            isLoadingHistory = false,
            isStreaming = false,
            sessionIsLive = snapshot.sessionIsLive,
            latestTurnSuggestions = snapshot.latestTurnSuggestions,
            promptSuggestion = snapshot.promptSuggestion,
            touchedFiles = snapshot.touchedFiles,
            transcriptAgentSessionId = snapshot.transcriptAgentSessionId,
            transcriptCwd = snapshot.transcriptCwd,
            sessionMetadata = snapshot.sessionMetadata,
            plannerMetadata = snapshot.plannerMetadata,
            conversationMetadata = snapshot.conversationMetadata,
            hasLoadedSessionOrConvMetadata = snapshot.hasLoadedSessionOrConvMetadata,
            availableModes = snapshot.availableModes,
            activeModeId = snapshot.activeModeId,
            availableModels = snapshot.availableModels,
            activeModelId = snapshot.activeModelId,
            activeEffort = snapshot.activeEffort,
            thinkingEnabled = snapshot.thinkingEnabled,
            contextUsage = snapshot.contextUsage,
            rateLimit = snapshot.rateLimit,
            skipApprovalsEnabled = snapshot.skipApprovalsEnabled,
            promptImagesByTimelineId = snapshot.promptImagesByTimelineId,
            toolImagesByToolId = snapshot.toolImagesByToolId,
            compactionDetailsById = snapshot.compactionDetailsById,
            commandOutputIds = snapshot.commandOutputIds,
            pageDeltasById = snapshot.pageDeltasById,
            turnChangedFilesByFooterId = snapshot.turnChangedFilesByFooterId,
            toolMutationsByToolId = snapshot.toolMutationsByToolId,
            artifactsSupported = snapshot.artifactsSupported,
            artifactsTotalCount = snapshot.artifactsTotalCount,
            primaryArtifactsCount = snapshot.primaryArtifactsCount,
            streamTick = base.streamTick + 1L,
        )
    }

    private fun applySilentRefetchedHistoryLocked(history: List<NativeChatEvent>) {
        seenEventKeys.clear()
        val cur = _state.value
        _state.value = cur.copy(
            timeline = emptyList(),
            pendingApprovals = emptyList(),
            pendingBrowserHelps = emptyList(),
            promptImagesByTimelineId = emptyMap(),
            toolImagesByToolId = emptyMap(),
            compactionDetailsById = emptyMap(),
            commandOutputIds = emptySet(),
            pageDeltasById = emptyMap(),
            turnChangedFilesByFooterId = emptyMap(),
            toolMutationsByToolId = emptyMap(),
            touchedFiles = emptyList(),
            latestTurnSuggestions = emptyList(),
            promptSuggestion = null,
            isStreaming = false,
        )
        for (ev in history) {
            applyEventLocked(ev, NativeChatStreamSource.HISTORY)
        }
        val after = _state.value
        _state.value = after.copy(streamTick = after.streamTick + 1L)
    }

    private fun applyRefetchedPlannerHistoryLocked(history: List<NativeChatEvent>) {
        if (activePlannerPostStreams == 0) {
            seenEventKeys.clear()
            _state.value = _state.value.copy(
                timeline = emptyList(),
                pendingApprovals = emptyList(),
                pendingBrowserHelps = emptyList(),
                isStreaming = false,
            )
            for (ev in history) {
                applyEventLocked(ev, NativeChatStreamSource.HISTORY)
            }
        } else {
            for (ev in history) {
                if (ev.deduplicationKey != null) {
                    applyEventLocked(ev, NativeChatStreamSource.HISTORY)
                }
            }
        }
    }

    private fun teardownStreamsLocked(deferSessionEditSocketClose: Boolean = false) {
        reconnectJob?.cancel()
        reconnectJob = null
        observerJob?.cancel()
        observerJob = null
        activeTurnJob?.cancel()
        activeTurnJob = null
        metadataRefreshJob?.cancel()
        metadataRefreshJob = null
        mentionFilesJob?.cancel()
        mentionFilesJob = null
        mentionFilesRequestToken += 1L
        hasLoadedMentionFiles = false
        jumpHighlightClearJob?.cancel()
        jumpHighlightClearJob = null
        jumpRefetchJob?.cancel()
        jumpRefetchJob = null
        val currentSocket = structuredSocket
        structuredSocket = null
        if (deferSessionEditSocketClose &&
            currentSocket != null &&
            currentSocket === inFlightSessionServerEditSocket
        ) {
            if (deferredCloseAfterLockRestoreSocket !== currentSocket) {
                deferredCloseAfterLockRestoreSocket?.close()
            }
            deferredCloseAfterLockRestoreSocket = currentSocket
        } else {
            currentSocket?.close()
            val keepDeferred = deferSessionEditSocketClose &&
                deferredCloseAfterLockRestoreSocket != null &&
                deferredCloseAfterLockRestoreSocket === inFlightSessionServerEditSocket
            if (!keepDeferred) {
                deferredCloseAfterLockRestoreSocket?.close()
                deferredCloseAfterLockRestoreSocket = null
            }
        }
        if (!deferSessionEditSocketClose) {
            inFlightSessionServerEditSocket = null
            inFlightSessionServerEditProfileId = null
        }
    }

    private fun clearLocked(
        locked: Boolean,
        requiresWebLogin: Boolean = false,
        errorMessage: String? = null,
        clearPromptQueueStore: Boolean = true,
        clearTranscriptCache: Boolean? = null,
        deferSessionEditSocketClose: Boolean = false,
    ) {
        stateGeneration += 1
        activeConnectionId += 1
        teardownStreamsLocked(deferSessionEditSocketClose = deferSessionEditSocketClose)
        resetAutocompleteLocalStateLocked(wipeSharedCache = clearPromptQueueStore)
        if (clearPromptQueueStore) {
            promptQueueStore.clearAll()
        }
        if (clearTranscriptCache ?: clearPromptQueueStore) {
            transcriptCache.removeAll()
        }
        activeProfile = null
        seenEventKeys.clear()
        activePlannerPostStreams = 0
        lastStructuredSeq = 0
        lastStructuredEpoch = null
        hasAttachedStructuredOnce = false
        attachedStructuredConnectionId = null
        pendingIdleFlushConnectionId = null
        isFlushingLocalFollowUp = false
        isStreamClosedForSessionEnd = false
        pendingAskAgentPrefill = null
        pendingLaunchInitialPrompt = null
        activeNotePromptContext = null
        inFlightLaunchOpenJob?.cancel()
        inFlightLaunchOpenJob = null
        inFlightLaunchOpenKey = null
        pendingJumpTarget = null
        isHistoryWindowed = false
        isViewAttached = false
        latestTurnId = null
        resumeFlightGuard.finish()
        undoFlightGuard.finish()
        _state.value = NativeChatUiState(
            isLocked = locked,
            requiresWebLogin = requiresWebLogin,
            errorMessage = errorMessage,
        )
    }

    // ---- Inline Autocomplete & Cross-Device Prompt History (PA-460) ----

    fun configureAutocomplete(
        device: NativeAutocompleteDevice,
        wordCompletionEnabled: Boolean? = null,
        modelDebounceMs: Long? = null,
    ) = synchronized(lock) {
        autocompleteDevice = device
        if (wordCompletionEnabled != null) {
            autocompleteWordCompletionEnabled = wordCompletionEnabled
            if (!wordCompletionEnabled) {
                autocompleteWordDictionary = null
            } else {
                rebuildWordDictionaryIfBaseLoadedLocked()
            }
        }
        if (modelDebounceMs != null) {
            autocompleteModelDebounceMs = maxOf(0L, modelDebounceMs)
        }
        recomputeInlineCompletionLocked(scheduleModel = false)
    }

    fun setWordCompletionEnabled(enabled: Boolean) = synchronized(lock) {
        if (autocompleteWordCompletionEnabled == enabled) return@synchronized
        autocompleteWordCompletionEnabled = enabled
        if (enabled) {
            rebuildWordDictionaryIfBaseLoadedLocked()
            maybeTriggerLazyWordDictionaryLoadLocked(_state.value.draftText)
        } else {
            autocompleteWordDictionary = null
        }
        recomputeInlineCompletionLocked(scheduleModel = false)
    }

    fun updateAutocompleteComposerContext(
        caret: NativeInlineCompletionCaret? = null,
        isComposing: Boolean = false,
        disabled: Boolean = false,
        slashPickerOpen: Boolean = false,
        mentionPickerOpen: Boolean = false,
        historyPickerOpen: Boolean = false,
        isVoiceRecording: Boolean = false,
        isTranscribing: Boolean = false,
    ) = synchronized(lock) {
        val changed = autocompleteCaret != caret ||
            autocompleteIsComposing != isComposing ||
            autocompleteComposerDisabled != disabled ||
            autocompleteSlashPickerOpen != slashPickerOpen ||
            autocompleteMentionPickerOpen != mentionPickerOpen ||
            autocompleteHistoryPickerOpen != historyPickerOpen ||
            autocompleteIsVoiceRecording != isVoiceRecording ||
            autocompleteIsTranscribing != isTranscribing
        if (!changed) return@synchronized

        autocompleteCaret = caret
        autocompleteIsComposing = isComposing
        autocompleteComposerDisabled = disabled
        autocompleteSlashPickerOpen = slashPickerOpen
        autocompleteMentionPickerOpen = mentionPickerOpen
        autocompleteHistoryPickerOpen = historyPickerOpen
        autocompleteIsVoiceRecording = isVoiceRecording
        autocompleteIsTranscribing = isTranscribing

        if (isComposing || disabled || slashPickerOpen || mentionPickerOpen || historyPickerOpen || isVoiceRecording || isTranscribing) {
            modelCompletionController.cancel()
        }
        recomputeInlineCompletionLocked(scheduleModel = false)
    }

    fun handleComposerFocusGained(profile: ServerProfile?) = synchronized(lock) {
        val cur = _state.value
        val effectiveProfile = profile ?: activeProfile ?: return@synchronized
        val currentTarget = cur.target ?: return@synchronized
        if (cur.isLocked ||
            !AppLockPolicy.allowsPromptAutocompleteNetworkActivity(cur.isLocked) ||
            !cur.autocompleteSettings.isModelAutocompleteEnabled ||
            autocompleteComposerDisabled
        ) {
            return@synchronized
        }
        val scopeTarget = resolvedAutocompleteScopeTargetLocked(currentTarget)
        val tail = NativeConversationTailExtractor.extract(
            timeline = cur.timeline,
            cwd = resolvedAutocompleteCwdLocked(currentTarget),
        )
        val hostId = currentTarget.hostId
        val profileId = effectiveProfile.id
        val capturedGen = stateGeneration
        modelCompletionController.triggerWarmup(
            enabled = cur.autocompleteSettings.isModelAutocompleteEnabled,
            disabled = autocompleteComposerDisabled,
            isLocked = cur.isLocked,
            target = scopeTarget,
            lastAssistantReply = tail.lastAssistantReply,
            recentUserPrompts = tail.recentUserPrompts,
            touchedFiles = tail.touchedFiles,
            contextLevel = cur.autocompleteSettings.autocompleteContextLevel,
            onContextLevel = { authoritative ->
                autocompleteCache.updateContextLevel(authoritative, profileId, hostId)
                synchronized(lock) {
                    val stateNow = _state.value
                    if (!stateNow.isLocked && stateGeneration == capturedGen &&
                        stateNow.autocompleteSettings.autocompleteContextLevel != authoritative
                    ) {
                        _state.value = stateNow.copy(
                            autocompleteSettings = stateNow.autocompleteSettings.copy(
                                autocompleteContextLevel = authoritative,
                            ),
                        )
                    }
                }
            },
            completePrompt = { req ->
                service.completePrompt(profile = effectiveProfile, hostId = hostId, request = req)
            },
        )
    }

    fun acceptInlineCompletionFull(): Boolean = synchronized(lock) {
        val cur = _state.value
        val completion = cur.inlineCompletion ?: return@synchronized false
        if (cur.isLocked || completion.remainder.isEmpty()) return@synchronized false
        applyAcceptedCompletionChunkLocked(completion.remainder, completion, partial = false)
    }

    fun acceptInlineCompletionNextWord(): Boolean = synchronized(lock) {
        val cur = _state.value
        val completion = cur.inlineCompletion ?: return@synchronized false
        if (cur.isLocked || completion.remainder.isEmpty()) return@synchronized false
        val chunk = NativeInlineCompletionResolver.extractNextWord(completion.remainder)
        if (chunk.isEmpty()) return@synchronized false
        val partial = chunk != completion.remainder
        applyAcceptedCompletionChunkLocked(chunk, completion, partial = partial)
    }

    fun dismissInlineCompletion(): Boolean = synchronized(lock) {
        val cur = _state.value
        val completion = cur.inlineCompletion ?: return@synchronized false
        if (cur.isLocked) return@synchronized false
        autocompleteImpressionTracker?.recordDismiss(
            completion = completion,
            text = cur.draftText,
            device = autocompleteDevice,
            contextLevel = if (completion.source == NativeAutocompleteSource.MODEL) {
                completion.contextLevel ?: cur.autocompleteSettings.autocompleteContextLevel
            } else {
                NativeAutocompleteContextLevel.BASIC
            },
        )
        modelCompletionController.cancel()
        autocompletePendingModelCompletion = null
        autocompleteDismissedForText = cur.draftText
        if (completion.source == NativeAutocompleteSource.SUGGESTION) {
            autocompleteSuggestionDismissed = true
        }
        _state.value = cur.copy(inlineCompletion = null)
        true
    }

    fun deletePromptHistoryEntry(
        entry: NativePromptHistoryEntry,
        profile: ServerProfile?,
    ) {
        val deleteParams = synchronized(lock) {
            val cur = _state.value
            val effectiveProfile = profile ?: activeProfile ?: return
            val currentTarget = cur.target ?: return
            if (cur.isLocked || !AppLockPolicy.allowsPromptAutocompleteNetworkActivity(cur.isLocked)) return

            val scopeTarget = resolvedAutocompleteScopeTargetLocked(currentTarget)
            val updated = if (scopeTarget != null) {
                autocompleteCache.removeEntry(entry, effectiveProfile.id, currentTarget.hostId, scopeTarget.cacheKey)
            } else {
                cur.promptHistoryEntries.filterNot { item ->
                    if (entry.serverId != null && item.serverId != null) {
                        item.serverId == entry.serverId
                    } else {
                        item.text == entry.text
                    }
                }
            }
            applyPromptHistoryEntriesLocked(updated)
            recomputeInlineCompletionLocked(scheduleModel = false)
            entry.serverId?.let { id -> Triple(effectiveProfile, currentTarget.hostId, id) }
        } ?: return

        scope.launch {
            runCatching {
                service.deletePromptHistoryEntry(
                    profile = deleteParams.first,
                    hostId = deleteParams.second,
                    entryId = deleteParams.third,
                )
            }
        }
    }

    fun flushAutocompleteMetrics() = synchronized(lock) {
        flushAutocompleteMetricsLocked()
    }

    private fun flushAutocompleteMetricsLocked() {
        val cur = _state.value
        if (cur.isLocked || !AppLockPolicy.allowsPromptAutocompleteNetworkActivity(cur.isLocked)) return
        val collector = autocompleteMetricsCollector ?: return
        autocompleteImpressionTracker?.snapshotIfShown()
        scope.launch {
            collector.flush()
        }
    }

    private fun applyAcceptedCompletionChunkLocked(
        chunk: String,
        completion: NativeInlineCompletion,
        partial: Boolean,
    ): Boolean {
        val cur = _state.value
        val currentText = cur.draftText
        autocompleteImpressionTracker?.recordAccept(
            completion = completion,
            text = currentText,
            acceptedChunk = chunk,
            partial = partial,
            device = autocompleteDevice,
            contextLevel = if (completion.source == NativeAutocompleteSource.MODEL) {
                completion.contextLevel ?: cur.autocompleteSettings.autocompleteContextLevel
            } else {
                NativeAutocompleteContextLevel.BASIC
            },
        )
        if (completion.source == NativeAutocompleteSource.SUGGESTION && !partial) {
            autocompleteSuggestionDismissed = true
            autocompleteSuppressDismissResetOnce = true
        }
        val nextText = currentText + chunk
        autocompleteCaret = NativeInlineCompletionCaret.collapsedAtEnd(nextText)
        if (!partial) {
            autocompletePendingModelCompletion = null
        }
        autocompleteDismissedForText = null
        _state.value = cur.copy(draftText = nextText)
        persistActiveDraftInMemoryLocked()
        handleDraftTextDidChangeForAutocompleteLocked(previousText = currentText, newText = nextText)
        return true
    }

    private fun resolvedAutocompleteCwdLocked(target: FastPathTargetSelection): String? {
        val cur = _state.value
        val targetCwd = when (target) {
            is FastPathTargetSelection.CodingSession -> target.cwd
            is FastPathTargetSelection.Conversation -> target.cwd
            is FastPathTargetSelection.TerminalSession -> target.cwd
            else -> null
        }
        return listOf(cur.transcriptCwd, cur.sessionMetadata?.cwd, cur.conversationMetadata?.cwd, targetCwd)
            .mapNotNull { it?.trim()?.takeIf { s -> s.isNotEmpty() } }
            .firstOrNull()
    }

    private fun resolvedAutocompleteScopeTargetLocked(target: FastPathTargetSelection): NativePromptHistoryScopeTarget? =
        NativePromptHistoryScope.resolveTarget(target = target, resolvedCwd = resolvedAutocompleteCwdLocked(target))

    private fun resetAutocompleteLocalStateLocked(wipeSharedCache: Boolean) {
        autocompleteSyncJob?.cancel()
        autocompleteSyncJob = null
        autocompleteDictionaryJob?.cancel()
        autocompleteDictionaryJob = null
        modelCompletionController.resetSession()
        autocompleteImpressionTracker?.clearWithoutReporting()
        if (wipeSharedCache) {
            autocompleteCache.clearAll()
        }
        autocompleteImpressionTracker = null
        autocompleteMetricsCollector = null
        autocompleteNgramTable = NativeNgramTable.EMPTY
        autocompleteProjectVocabulary = NativePromptVocabularyResponse.EMPTY
        autocompleteTranscriptVocabulary = NativeExtractedTranscriptVocabulary.EMPTY
        autocompleteCompletionVocabulary = NativeCompletionVocabulary.EMPTY
        autocompleteWordDictionary = null
        autocompletePendingModelCompletion = null
        autocompleteCaret = null
        autocompleteIsComposing = false
        autocompleteComposerDisabled = false
        autocompleteSlashPickerOpen = false
        autocompleteMentionPickerOpen = false
        autocompleteHistoryPickerOpen = false
        autocompleteIsVoiceRecording = false
        autocompleteIsTranscribing = false
        autocompleteDismissedForText = null
        autocompleteSuggestionDismissed = false
        autocompleteSuppressDismissResetOnce = false
        autocompleteVocabularyDirtyWhileStreaming = false
    }

    private fun resetAutocompleteForChatOpenLocked(
        profile: ServerProfile,
        target: FastPathTargetSelection,
    ) {
        autocompleteSyncJob?.cancel()
        autocompleteSyncJob = null
        modelCompletionController.resetSession()
        modelCompletionController.setLatestText(_state.value.draftText)
        autocompletePendingModelCompletion = null
        autocompleteDismissedForText = null
        autocompleteSuggestionDismissed = false
        autocompleteSuppressDismissResetOnce = false
        autocompleteCaret = NativeInlineCompletionCaret.collapsedAtEnd(_state.value.draftText)
        autocompleteTranscriptVocabulary = NativeExtractedTranscriptVocabulary.EMPTY
        autocompleteVocabularyDirtyWhileStreaming = false

        val hostId = target.hostId
        val collector = autocompleteCache.metricsCollector(
            profileId = profile.id,
            hostId = hostId,
            scope = scope,
            isLockedProvider = { _state.value.isLocked },
            sender = { events ->
                service.postAutocompleteMetrics(profile = profile, hostId = hostId, events = events)
            },
        )
        autocompleteMetricsCollector = collector
        autocompleteImpressionTracker = NativeAutocompleteImpressionTracker(
            surface = "prompt",
            getIncludeText = { _state.value.autocompleteSettings.autocompleteLogText },
            enqueueEvent = { event -> collector.enqueue(event) },
        )

        val cachedSettings = autocompleteCache.settings(profile.id, hostId)
            ?: NativePlannerAutocompleteSettings.DISABLED
        _state.value = _state.value.copy(autocompleteSettings = cachedSettings)

        val scopeTarget = resolvedAutocompleteScopeTargetLocked(target)
        if (scopeTarget != null) {
            val cachedHistory = autocompleteCache.history(profile.id, hostId, scopeTarget.cacheKey).orEmpty()
            applyPromptHistoryEntriesLocked(cachedHistory)
            autocompleteProjectVocabulary = autocompleteCache.vocabulary(profile.id, hostId, scopeTarget.cacheKey)
                ?: NativePromptVocabularyResponse.EMPTY
        } else {
            applyPromptHistoryEntriesLocked(emptyList())
            autocompleteProjectVocabulary = NativePromptVocabularyResponse.EMPTY
        }
        rebuildCompletionVocabularyLocked()
    }

    private fun scheduleAutocompleteAttachSyncLocked(
        profile: ServerProfile,
        target: FastPathTargetSelection,
        generation: Long,
    ) {
        if (_state.value.isLocked || !AppLockPolicy.allowsPromptAutocompleteNetworkActivity(_state.value.isLocked)) {
            return
        }
        autocompleteSyncJob?.cancel()
        val scopeTarget = resolvedAutocompleteScopeTargetLocked(target)
        val hostId = target.hostId
        val resolvedCwd = resolvedAutocompleteCwdLocked(target)
        val needsVocab = target is FastPathTargetSelection.CodingSession ||
            target is FastPathTargetSelection.Conversation
        val vocabSessionId = (target as? FastPathTargetSelection.CodingSession)
            ?.takeIf { it.isLive }?.sessionId

        autocompleteSyncJob = scope.launch {
            if (scopeTarget != null && !scopeTarget.isEmpty) {
                val fetched = runCatching {
                    service.fetchPromptHistory(profile = profile, hostId = hostId, target = scopeTarget)
                }.getOrNull()
                if (fetched != null) {
                    synchronized(lock) {
                        if (_state.value.isLocked || stateGeneration != generation) return@launch
                        autocompleteCache.setHistory(fetched, profile.id, hostId, scopeTarget.cacheKey)
                        applyPromptHistoryEntriesLocked(fetched)
                    }
                }
            }

            if (needsVocab && scopeTarget != null &&
                autocompleteCache.vocabulary(profile.id, hostId, scopeTarget.cacheKey) == null
            ) {
                val vocab = runCatching {
                    service.fetchPromptVocabulary(
                        profile = profile,
                        hostId = hostId,
                        sessionId = vocabSessionId,
                        projectPath = resolvedCwd,
                    )
                }.getOrNull()
                if (vocab != null) {
                    synchronized(lock) {
                        if (_state.value.isLocked || stateGeneration != generation) return@launch
                        autocompleteCache.setVocabulary(vocab, profile.id, hostId, scopeTarget.cacheKey)
                        autocompleteProjectVocabulary = vocab
                        if (!_state.value.isStreaming) {
                            rebuildCompletionVocabularyLocked()
                        } else {
                            autocompleteVocabularyDirtyWhileStreaming = true
                        }
                    }
                }
            }

            if (autocompleteCache.settings(profile.id, hostId) == null) {
                val settings = runCatching {
                    service.fetchAutocompleteSettings(profile = profile, hostId = hostId)
                }.getOrNull()
                if (settings != null) {
                    synchronized(lock) {
                        if (_state.value.isLocked || stateGeneration != generation) return@launch
                        autocompleteCache.setSettings(settings, profile.id, hostId)
                        _state.value = _state.value.copy(autocompleteSettings = settings)
                    }
                }
            }

            synchronized(lock) {
                if (!_state.value.isLocked && stateGeneration == generation) {
                    recomputeInlineCompletionLocked(scheduleModel = false)
                }
            }
        }
    }

    private fun recordHumanPromptInAutocompleteHistoryLocked(trimmed: String) {
        val cur = _state.value
        val profile = activeProfile ?: return
        val currentTarget = cur.target ?: return
        val scopeTarget = resolvedAutocompleteScopeTargetLocked(currentTarget) ?: return
        val hostId = currentTarget.hostId
        val updated = autocompleteCache.optimisticRecord(trimmed, profile.id, hostId, scopeTarget.cacheKey)
        applyPromptHistoryEntriesLocked(updated)

        if (!AppLockPolicy.allowsPromptAutocompleteNetworkActivity(cur.isLocked)) return
        val capturedGen = stateGeneration
        val scopeCacheKey = scopeTarget.cacheKey
        scope.launch {
            val confirmed = runCatching {
                service.recordPromptHistory(
                    profile = profile,
                    hostId = hostId,
                    target = scopeTarget,
                    text = trimmed,
                )
            }.getOrNull() ?: return@launch
            synchronized(lock) {
                if (_state.value.isLocked) return@launch
                val reconciled = autocompleteCache.reconcileConfirmedEntry(
                    confirmed = confirmed,
                    profileId = profile.id,
                    hostId = hostId,
                    scopeCacheKey = scopeCacheKey,
                )
                if (stateGeneration == capturedGen) {
                    applyPromptHistoryEntriesLocked(reconciled)
                }
            }
        }
    }

    private fun applyPromptHistoryEntriesLocked(entries: List<NativePromptHistoryEntry>) {
        _state.value = _state.value.copy(
            promptHistoryEntries = entries,
            sentPromptHistory = entries.map { it.text },
        )
        autocompleteNgramTable = NativeNgramPredictor.buildTable(entries)
        rebuildWordDictionaryIfBaseLoadedLocked()
        if (!_state.value.isStreaming) {
            rebuildCompletionVocabularyLocked()
        } else {
            autocompleteVocabularyDirtyWhileStreaming = true
        }
    }

    private fun refreshTranscriptVocabularyIfIdleLocked() {
        val cur = _state.value
        if (cur.isStreaming) {
            autocompleteVocabularyDirtyWhileStreaming = true
            return
        }
        autocompleteVocabularyDirtyWhileStreaming = false
        val cwd = cur.target?.let { resolvedAutocompleteCwdLocked(it) }
        autocompleteTranscriptVocabulary = NativeVocabularyBuilder.extractTranscriptVocabulary(
            timeline = cur.timeline,
            touchedFiles = cur.touchedFiles,
            cwd = cwd,
        )
        rebuildCompletionVocabularyLocked()
    }

    private fun rebuildCompletionVocabularyLocked() {
        val cur = _state.value
        val jiraKeys = mutableListOf<String>()
        jiraKeys.addAll(autocompleteTranscriptVocabulary.jiraKeys)
        cur.target?.displayTitle?.takeIf { it.isNotEmpty() }?.let {
            jiraKeys.addAll(NativeVocabularyBuilder.extractJiraKeys(it))
        }
        for (entry in cur.promptHistoryEntries.take(50)) {
            jiraKeys.addAll(NativeVocabularyBuilder.extractJiraKeys(entry.text))
        }

        val branches = autocompleteProjectVocabulary.branches + autocompleteTranscriptVocabulary.branches
        val projectFiles = autocompleteProjectVocabulary.files + cur.mentionableWorkspaceFiles
        val commands = cur.effectiveSlashCommandsResolution.commands

        autocompleteCompletionVocabulary = NativeVocabularyBuilder.build(
            NativeVocabularySources(
                projectFiles = projectFiles,
                sessionFiles = autocompleteTranscriptVocabulary.files,
                symbols = autocompleteTranscriptVocabulary.symbols,
                branches = branches,
                jiraKeys = jiraKeys,
                commands = commands,
            ),
        )
    }

    private fun rebuildWordDictionaryIfBaseLoadedLocked() {
        if (!autocompleteWordCompletionEnabled) return
        val base = dictionaryCache.cachedBaseDictionary() ?: return
        val personalCounts = NativeWordDictionaryEngine.countPersonalWords(
            _state.value.promptHistoryEntries.map { it.text },
        )
        autocompleteWordDictionary = NativeWordDictionaryEngine.buildDictionary(base, personalCounts)
    }

    private fun maybeTriggerLazyWordDictionaryLoadLocked(text: String) {
        if (!autocompleteWordCompletionEnabled ||
            autocompleteWordDictionary != null ||
            autocompleteDictionaryJob?.isActive == true
        ) {
            return
        }
        val token = NativeWordDictionaryEngine.extractToken(text)
        if (token.isEmpty()) return
        if (dictionaryCache.cachedBaseDictionary() != null) {
            rebuildWordDictionaryIfBaseLoadedLocked()
            return
        }
        val capturedGen = stateGeneration
        autocompleteDictionaryJob = scope.launch {
            val loaded = dictionaryCache.loadBundledBaseDictionary()
            synchronized(lock) {
                autocompleteDictionaryJob = null
                if (loaded != null && !_state.value.isLocked && stateGeneration == capturedGen) {
                    rebuildWordDictionaryIfBaseLoadedLocked()
                    recomputeInlineCompletionLocked(scheduleModel = false)
                }
            }
        }
    }

    private fun handleDraftTextDidChangeForAutocompleteLocked(previousText: String, newText: String) {
        modelCompletionController.cancel()
        modelCompletionController.setLatestText(newText)

        if (autocompleteSuppressDismissResetOnce) {
            autocompleteSuppressDismissResetOnce = false
        } else {
            autocompleteSuggestionDismissed = false
        }
        autocompleteDismissedForText = null

        if (autocompleteCaret == null || autocompleteCaret?.isCollapsedAtEnd(previousText) == true) {
            autocompleteCaret = NativeInlineCompletionCaret.collapsedAtEnd(newText)
        }

        autocompletePendingModelCompletion?.let { pending ->
            if (NativeInlineCompletionResolver.resolveStillContinuingModelSuffix(newText, pending) == null) {
                autocompletePendingModelCompletion = null
            }
        }

        maybeTriggerLazyWordDictionaryLoadLocked(newText)
        recomputeInlineCompletionLocked(scheduleModel = true)
    }

    private fun recomputeInlineCompletionLocked(scheduleModel: Boolean) {
        val cur = _state.value
        if (cur.isLocked) {
            if (cur.inlineCompletion != null) {
                _state.value = cur.copy(inlineCompletion = null)
            }
            return
        }

        val currentText = cur.draftText
        val effectiveCaret = autocompleteCaret ?: NativeInlineCompletionCaret.collapsedAtEnd(currentText)
        val isDismissed = autocompleteDismissedForText == currentText

        val options = NativeInlineCompletionOptions(
            busy = cur.isStreaming,
            disabled = autocompleteComposerDisabled || cur.isResumingSession,
            isLocked = cur.isLocked,
            isComposing = autocompleteIsComposing,
            pickerOpen = autocompleteSlashPickerOpen,
            mentionOpen = autocompleteMentionPickerOpen,
            historyPickerOpen = autocompleteHistoryPickerOpen,
            isVoiceRecording = autocompleteIsVoiceRecording,
            isTranscribing = autocompleteIsTranscribing,
            dismissed = isDismissed,
            suggestionDismissed = autocompleteSuggestionDismissed,
            ngramTable = autocompleteNgramTable,
            vocabulary = autocompleteCompletionVocabulary,
            wordDictionary = if (autocompleteWordCompletionEnabled) autocompleteWordDictionary else null,
            modelCompletion = autocompletePendingModelCompletion,
        )

        val resolved = NativeInlineCompletionResolver.resolve(
            text = currentText,
            caret = effectiveCaret,
            history = cur.promptHistoryEntries,
            agentSuggestion = cur.promptSuggestion,
            options = options,
        )

        if (cur.inlineCompletion != resolved) {
            _state.value = cur.copy(inlineCompletion = resolved)
        }

        autocompleteImpressionTracker?.observe(
            text = currentText,
            completion = resolved,
            device = autocompleteDevice,
            contextLevel = if (resolved?.source == NativeAutocompleteSource.MODEL) {
                resolved.contextLevel ?: cur.autocompleteSettings.autocompleteContextLevel
            } else {
                NativeAutocompleteContextLevel.BASIC
            },
        )

        if (!scheduleModel) return

        val profile = activeProfile ?: return
        val currentTarget = cur.target ?: return
        if (resolved != null ||
            !cur.autocompleteSettings.isModelAutocompleteEnabled ||
            !AppLockPolicy.allowsPromptAutocompleteNetworkActivity(cur.isLocked) ||
            autocompleteComposerDisabled ||
            cur.isResumingSession ||
            autocompleteIsComposing ||
            autocompleteSlashPickerOpen ||
            autocompleteMentionPickerOpen ||
            autocompleteHistoryPickerOpen ||
            autocompleteIsVoiceRecording ||
            autocompleteIsTranscribing ||
            isDismissed ||
            !effectiveCaret.isCollapsedAtEnd(currentText) ||
            currentText.trim().isEmpty()
        ) {
            return
        }
        val lastCode = currentText[currentText.length - 1].code
        if (lastCode == 10 || lastCode == 13) return

        val scopeTarget = resolvedAutocompleteScopeTargetLocked(currentTarget)
        val tail = NativeConversationTailExtractor.extract(
            timeline = cur.timeline,
            cwd = resolvedAutocompleteCwdLocked(currentTarget),
        )
        val recentPrompts = cur.promptHistoryEntries.take(5).reversed().map { it.text }
        val hostId = currentTarget.hostId
        val profileId = profile.id
        val capturedGen = stateGeneration

        modelCompletionController.scheduleCompletion(
            text = currentText,
            debounceMs = autocompleteModelDebounceMs,
            isLockedProvider = { _state.value.isLocked },
            target = scopeTarget,
            recentPrompts = recentPrompts,
            lastAssistantReply = tail.lastAssistantReply,
            recentUserPrompts = tail.recentUserPrompts,
            touchedFiles = tail.touchedFiles,
            device = autocompleteDevice,
            contextLevel = cur.autocompleteSettings.autocompleteContextLevel,
            onContextLevel = { authoritative ->
                autocompleteCache.updateContextLevel(authoritative, profileId, hostId)
                synchronized(lock) {
                    val stateNow = _state.value
                    if (!stateNow.isLocked && stateGeneration == capturedGen &&
                        stateNow.autocompleteSettings.autocompleteContextLevel != authoritative
                    ) {
                        _state.value = stateNow.copy(
                            autocompleteSettings = stateNow.autocompleteSettings.copy(
                                autocompleteContextLevel = authoritative,
                            ),
                        )
                    }
                }
            },
            completePrompt = { req ->
                service.completePrompt(profile = profile, hostId = hostId, request = req)
            },
            onResult = { candidate ->
                synchronized(lock) {
                    if (!_state.value.isLocked && stateGeneration == capturedGen) {
                        autocompletePendingModelCompletion = candidate
                        recomputeInlineCompletionLocked(scheduleModel = false)
                    }
                }
            },
        )
    }

    private fun finishOpenStreamingMessagesLocked() {
        val list = _state.value.timeline.toMutableList()
        if (finishOpenStreamingInList(list)) {
            _state.value = _state.value.copy(timeline = list)
        }
    }

    private fun finishOpenStreamingInList(list: MutableList<NativeChatTimelineItem>): Boolean {
        var changed = false
        for (i in list.indices) {
            when (val item = list[i]) {
                is NativeChatTimelineItem.Message -> if (item.isStreaming) {
                    list[i] = item.copy(isStreaming = false)
                    changed = true
                }
                is NativeChatTimelineItem.Thinking -> if (item.isStreaming) {
                    list[i] = item.copy(isStreaming = false)
                    changed = true
                }
                else -> Unit
            }
        }
        return changed
    }

    private fun isNonRetryableStreamError(err: NativeChatError): Boolean = when (err) {
        is NativeChatError.ProtocolMismatch,
        is NativeChatError.NotFound,
        NativeChatError.CrossOriginRedirectRefused,
        NativeChatError.NotConfigured,
        NativeChatError.AppLocked,
        -> true
        else -> false
    }

    private fun FastPathTargetSelection.initialSkipApprovalsEnabled(): Boolean = when (this) {
        is FastPathTargetSelection.CodingSession -> skipPermissionsEnabled
        is FastPathTargetSelection.PlannerChat -> skipToolApprovalsEnabled
        else -> false
    }

    private fun FastPathTargetSelection.withSkipApprovalsEnabled(enabled: Boolean): FastPathTargetSelection = when (this) {
        is FastPathTargetSelection.CodingSession -> copy(skipPermissionsEnabled = enabled)
        is FastPathTargetSelection.PlannerChat -> copy(skipToolApprovalsEnabled = enabled)
        else -> this
    }

    private data class SendSnapshot(
        val target: FastPathTargetSelection,
        val text: String,
        val wireText: String,
        val hadNoteContext: Boolean,
        val attachments: List<NativeChatComposerAttachment>,
        val preUploadedIds: List<String>,
        val resumeDescriptor: NativeChatResumeDescriptor?,
        val generation: Long,
    )

    private data class ModelUpdateCtx(
        val target: FastPathTargetSelection,
        val generation: Long,
        val profile: ServerProfile?,
        val prevModel: String?,
        val socket: NativeStructuredSessionSocket?,
        val isLive: Boolean,
        val canResume: Boolean,
    )

    private data class EffortUpdateCtx(
        val target: FastPathTargetSelection,
        val generation: Long,
        val profile: ServerProfile?,
        val prevEffort: String?,
        val prevThinking: Boolean,
        val socket: NativeStructuredSessionSocket?,
    )

    private data class MentionLoadParams(
        val profile: ServerProfile,
        val target: FastPathTargetSelection,
        val cwd: String?,
        val docWorkspaceId: String?,
        val generation: Long,
        val token: Long,
    )

    private data class PendingAskAgentPrefill(
        val profileId: String,
        val targetId: String,
        val payload: DiffViewerAskAgentPayload,
    )

    private data class PendingLaunchInitialPrompt(
        val profileId: String,
        val targetId: String,
        val text: String,
        val attachmentIds: List<String> = emptyList(),
    )

    private data class QueueEditContext(
        val target: FastPathTargetSelection,
        val key: NativePromptSessionKey,
        val generation: Long,
        val socket: NativeStructuredSessionSocket?,
    )

    companion object {
        const val DEFAULT_JUMP_HIGHLIGHT_DURATION_MS: Long = 3_000L
        const val SERVER_DEFAULT_HISTORY_WINDOW_EVENTS: Int = 400
        private val EVENT_ID_PREFIXES: List<String> = listOf("u_", "t_", "x_", "k_", "cc_", "co_")

        /**
         * Resolves a Global Search hit's `eventId` / `turnIndex` to a concrete
         * [NativeChatTimelineItem.stableId] inside [timeline] (matching `eventId` first,
         * mirroring `Transcript.tsx`'s `findJumpTargetTurnIndex`, then falling back to
         * searchable turn index only when [isTimelineWindowed] is `false`).
         */
        fun resolveJumpTargetTimelineItemId(
            timeline: List<NativeChatTimelineItem>,
            target: NativeChatJumpTarget,
            isTimelineWindowed: Boolean = false,
        ): String? {
            if (timeline.isEmpty()) return null

            val rawEvent = target.eventId?.trim()?.takeIf { it.isNotEmpty() }
            if (rawEvent != null) {
                val candidates = buildSet {
                    add(rawEvent)
                    for (prefix in EVENT_ID_PREFIXES) add("$prefix$rawEvent")
                }
                val match = timeline.firstOrNull { item ->
                    val raw = item.rawEventId
                    if (raw in candidates || item.stableId == rawEvent) {
                        true
                    } else {
                        EVENT_ID_PREFIXES.any { prefix ->
                            raw.startsWith(prefix) && raw.removePrefix(prefix) == rawEvent
                        }
                    }
                }
                if (match != null) return match.stableId
            }

            if (isTimelineWindowed) return null

            val turnIndex = target.turnIndex
            if (turnIndex != null && turnIndex >= 0) {
                val turnStartIds = ArrayList<String>()
                var inTurn = false
                for (item in timeline) {
                    when (item) {
                        is NativeChatTimelineItem.Message -> when (item.role) {
                            NativeChatEntryRole.USER -> {
                                turnStartIds.add(item.stableId)
                                inTurn = true
                            }
                            NativeChatEntryRole.ASSISTANT -> {
                                if (!inTurn && item.text.trim().isNotEmpty()) {
                                    turnStartIds.add(item.stableId)
                                    inTurn = true
                                }
                            }
                            NativeChatEntryRole.SYSTEM -> Unit
                        }
                        is NativeChatTimelineItem.ToolCall -> {
                            if (!inTurn) {
                                turnStartIds.add(item.stableId)
                                inTurn = true
                            }
                        }
                        is NativeChatTimelineItem.TurnFooter -> {
                            inTurn = false
                        }
                        is NativeChatTimelineItem.Thinking,
                        is NativeChatTimelineItem.BrowserHelp,
                        is NativeChatTimelineItem.Notice,
                        -> Unit
                    }
                }
                if (turnIndex < turnStartIds.size) {
                    return turnStartIds[turnIndex]
                }
            }

            return null
        }
    }
}
