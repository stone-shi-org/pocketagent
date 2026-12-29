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
) {
    val canSendCurrentDraft: Boolean
        get() {
            if (isLocked || !AppLockPolicy.allowsFastPathPresentation(isLocked = isLocked)) return false
            val currentTarget = target ?: return false
            val hasContent = draftText.trim().isNotEmpty() || stagedAttachments.isNotEmpty()
            if (!hasContent || isSending) return false
            return when (currentTarget) {
                is FastPathTargetSelection.PlannerChat -> true
                is FastPathTargetSelection.CodingSession -> sessionIsLive && isConnectedStream
                is FastPathTargetSelection.Conversation,
                is FastPathTargetSelection.NotesVault,
                is FastPathTargetSelection.DocWorkspace,
                is FastPathTargetSelection.TerminalSession,
                -> false
            }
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
) {
    private val lock = Any()
    private val _state = MutableStateFlow(NativeChatUiState(isLocked = initialLocked))

    val state: StateFlow<NativeChatUiState> = _state.asStateFlow()
    val currentState: NativeChatUiState get() = _state.value

    @Volatile
    var onUnauthorized: (() -> Unit)? = null

    @Volatile
    var onRequiresFullView: ((hashRoute: String) -> Unit)? = null

    @Volatile
    var onApprovalHaptic: ((NativeHapticStyle) -> Unit)? = null

    private var activeProfile: ServerProfile? = null
    private var stateGeneration: Long = 0L
    private var activeConnectionId: Long = 0L
    private val seenEventKeys = mutableSetOf<String>()
    private var activePlannerPostStreams: Int = 0
    private var observerJob: Job? = null
    private var activeTurnJob: Job? = null
    private var reconnectJob: Job? = null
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

    fun updateDraftText(text: String) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        _state.value = cur.copy(draftText = text)
        persistActiveDraftInMemoryLocked()
    }

    fun dismissRecoveredDraftBanner() = synchronized(lock) {
        _state.value = _state.value.copy(draftRecoveredBanner = false)
    }

    fun discardCurrentDraft() = synchronized(lock) {
        activeSessionKeyLocked()?.let { promptQueueStore.clearDraft(it) }
        _state.value = _state.value.copy(draftText = "", draftRecoveredBanner = false)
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
    ): Boolean = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || !AppLockPolicy.allowsFastPathPresentation(isLocked = cur.isLocked)) {
            return@synchronized false
        }
        val trimmed = prompt.trim()
        if (trimmed.isEmpty() || profileId.isBlank() || targetId.isBlank()) {
            return@synchronized false
        }
        pendingLaunchInitialPrompt = PendingLaunchInitialPrompt(
            profileId = profileId,
            targetId = targetId,
            text = trimmed,
        )
        true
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
    }

    fun removeAttachment(id: String) = synchronized(lock) {
        val cur = _state.value
        _state.value = cur.copy(stagedAttachments = cur.stagedAttachments.filterNot { it.id == id })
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
            clearLocked(
                locked = true,
                clearPromptQueueStore = false,
                deferSessionEditSocketClose = true,
            )
        } else {
            _state.value = _state.value.copy(isLocked = false)
        }
    }

    fun setAuthenticated(authenticated: Boolean) = synchronized(lock) {
        promptQueueStore.setAuthenticated(authenticated)
        if (!authenticated) {
            clearLocked(
                locked = _state.value.isLocked,
                requiresWebLogin = true,
                clearPromptQueueStore = false,
                deferSessionEditSocketClose = false,
            )
        } else {
            _state.value = _state.value.copy(requiresWebLogin = false)
        }
    }

    fun handleServerSwitched() = synchronized(lock) {
        promptQueueStore.handleServerSwitched()
        clearLocked(
            locked = _state.value.isLocked,
            clearPromptQueueStore = false,
            deferSessionEditSocketClose = false,
        )
    }

    fun handleServerDeleted() = synchronized(lock) {
        promptQueueStore.handleServerDeleted()
        clearLocked(
            locked = _state.value.isLocked,
            clearPromptQueueStore = false,
            deferSessionEditSocketClose = false,
        )
    }

    /**
     * Tears down live streams and clears the active native chat [target] when leaving or
     * disposing the chat screen, while retaining any unsent draft strictly in memory inside
     * [promptQueueStore] (if unlocked) so accidental navigation recovers cleanly.
     */
    fun disconnectStreamsForDisappear(targetId: String) = synchronized(lock) {
        if (_state.value.target?.id != targetId) return@synchronized
        if (!_state.value.isLocked) {
            persistActiveDraftInMemoryLocked()
        }
        val preservedPrefill = pendingAskAgentPrefill?.takeIf { it.targetId != targetId }
        val preservedJump = pendingJumpTarget?.takeIf { !_state.value.isLocked && it.targetId != targetId }
        clearLocked(
            locked = _state.value.isLocked,
            clearPromptQueueStore = false,
            deferSessionEditSocketClose = true,
        )
        pendingAskAgentPrefill = preservedPrefill
        pendingJumpTarget = preservedJump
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
        val (capturedGen, historyWindow) = synchronized(lock) {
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
            if (!cur.isLocked && prevProfile != null && prevProfile.id == resolvedProfile.id) {
                persistActiveDraftInMemoryLocked()
            } else if ((prevProfile != null && prevProfile.id != resolvedProfile.id) ||
                (inFlightSessionServerEditProfileId != null && inFlightSessionServerEditProfileId != resolvedProfile.id)
            ) {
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
            _state.value = NativeChatUiState(
                target = target,
                isLoadingHistory = true,
                sessionIsLive = live,
                isLocked = cur.isLocked,
                draftText = initialDraft,
                draftRecoveredBanner = restoredDraft.trim().isNotEmpty(),
                queuedPrompts = queued,
                queuedPromptCount = queued.size,
                isMutatingQueue = promptQueueStore.isMutatingQueue,
                skipApprovalsEnabled = target.initialSkipApprovalsEnabled(),
            )
            if (prefillText.isNotEmpty() || matchedLaunchPrompt != null) {
                promptQueueStore.saveDraft(initialDraft, sessionKey)
            }
            stateGeneration to jumpWindow
        }

        try {
            val (history, targetMetadata) = coroutineScope {
                val metadataDeferred = if (target is FastPathTargetSelection.CodingSession ||
                    target is FastPathTargetSelection.PlannerChat
                ) {
                    async {
                        try {
                            service.fetchTargetMetadata(profile = resolvedProfile, target = target)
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
                val fetchedHistory = service.fetchHistory(
                    profile = resolvedProfile,
                    target = target,
                    historyWindow = historyWindow,
                )
                val fetchedMetadata = metadataDeferred?.await()
                fetchedHistory to fetchedMetadata
            }
            val stillValid = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen) return
                for (ev in history) {
                    applyEventLocked(ev, NativeChatStreamSource.HISTORY)
                }
                isHistoryWindowed = target !is FastPathTargetSelection.PlannerChat &&
                    history.size >= SERVER_DEFAULT_HISTORY_WINDOW_EVENTS
                val effectiveSkip = targetMetadata?.skipApprovalsEnabled ?: _state.value.skipApprovalsEnabled
                val updatedTarget = if (targetMetadata != null) {
                    _state.value.target?.withSkipApprovalsEnabled(targetMetadata.skipApprovalsEnabled)
                } else {
                    _state.value.target
                }
                _state.value = _state.value.copy(
                    target = updatedTarget,
                    skipApprovalsEnabled = effectiveSkip,
                    isLoadingHistory = false,
                    highlightedTimelineItemId = null,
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
            if (stillValid) {
                scope.launch { service.markRead(resolvedProfile, target) }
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
                        if (pendingLaunchInitialPrompt?.profileId == resolvedProfile.id &&
                            pendingLaunchInitialPrompt?.targetId == target.id
                        ) {
                            pendingLaunchInitialPrompt = null
                        }
                        isStreamClosedForSessionEnd = true
                        _state.value = cur.copy(isLoadingHistory = false, errorMessage = err.userMessage)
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
    }

    private fun clearPendingLaunchPromptIfMatchingLocked(launchPrompt: PendingLaunchInitialPrompt?) {
        val lp = launchPrompt ?: return
        val current = pendingLaunchInitialPrompt ?: return
        if (current.profileId == lp.profileId && current.targetId == lp.targetId && current.text == lp.text) {
            pendingLaunchInitialPrompt = null
        }
    }

    private fun restoreFailedDraftInMemoryLocked(
        text: String,
        attachments: List<NativeChatComposerAttachment> = emptyList(),
        sessionKey: NativePromptSessionKey?,
        generation: Long,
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
        }
    }

    // ---- Send Message / Prompt ----

    suspend fun sendDraft(profile: ServerProfile?) {
        sendDraftInternal(profile = profile, launchPrompt = null)
    }

    private suspend fun sendDraftInternal(
        profile: ServerProfile?,
        launchPrompt: PendingLaunchInitialPrompt?,
    ) {
        val (target, text, attachmentsToSend, capturedGen) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked ||
                !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
                profile == null ||
                cur.target == null
            ) {
                return
            }
            val rawText = if (launchPrompt != null && cur.draftText.trim().isEmpty()) {
                launchPrompt.text
            } else {
                cur.draftText
            }
            val trimmed = rawText.trim()
            if (trimmed.isEmpty() && cur.stagedAttachments.isEmpty()) return
            jumpHighlightClearJob?.cancel()
            jumpHighlightClearJob = null
            _state.value = cur.copy(
                draftText = rawText,
                isSending = true,
                errorMessage = null,
                highlightedTimelineItemId = null,
            )
            SendSnapshot(cur.target, trimmed, cur.stagedAttachments, stateGeneration)
        }

        val uploadedIds = mutableListOf<String>()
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
                    if (_state.value.isLocked || stateGeneration != capturedGen) return
                }
                uploadedIds.add(attId)
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: NativeChatError) {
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
                            content = text,
                            attachmentIds = uploadedIds,
                        )
                        synchronized(lock) {
                            val cur = _state.value
                            if (cur.isLocked || stateGeneration != capturedGen) return
                            val key = activeSessionKeyLocked()
                            if (key != null) {
                                promptQueueStore.clearDraft(key)
                                promptQueueStore.applyPlannerQueueSnapshot(snapshot, key)
                            }
                            _state.value = cur.copy(
                                draftText = "",
                                draftRecoveredBanner = false,
                                stagedAttachments = emptyList(),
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
                            content = text,
                            attachmentIds = uploadedIds,
                            onEvent = { ev ->
                                synchronized(lock) {
                                    val cur = _state.value
                                    if (cur.isLocked || stateGeneration != capturedGen) return@synchronized
                                    didConfirmDelivery = true
                                    if (!clearedComposer) {
                                        clearedComposer = true
                                        activeSessionKeyLocked()?.let { promptQueueStore.clearDraft(it) }
                                        clearPendingLaunchPromptIfMatchingLocked(launchPrompt)
                                        _state.value = cur.copy(
                                            draftText = if (cur.draftText.trim() == text) "" else cur.draftText,
                                            draftRecoveredBanner = false,
                                            stagedAttachments = emptyList(),
                                            isSending = false,
                                        )
                                    }
                                    applyEventLocked(ev, NativeChatStreamSource.ACTIVE_TURN)
                                }
                            },
                        )
                        synchronized(lock) {
                            val cur = _state.value
                            if (cur.isLocked || stateGeneration != capturedGen) return@synchronized
                            didConfirmDelivery = true
                            if (!clearedComposer) {
                                activeSessionKeyLocked()?.let { promptQueueStore.clearDraft(it) }
                                clearPendingLaunchPromptIfMatchingLocked(launchPrompt)
                                _state.value = cur.copy(
                                    draftText = if (cur.draftText.trim() == text) "" else cur.draftText,
                                    draftRecoveredBanner = false,
                                    stagedAttachments = emptyList(),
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
                                        content = text,
                                        attachmentIds = uploadedIds,
                                    )
                                    synchronized(lock) {
                                        val cur = _state.value
                                        if (!cur.isLocked && stateGeneration == capturedGen) {
                                            val key = activeSessionKeyLocked()
                                            if (key != null) {
                                                promptQueueStore.clearDraft(key)
                                                promptQueueStore.applyPlannerQueueSnapshot(snapshot, key)
                                            }
                                            _state.value = cur.copy(
                                                draftText = "",
                                                draftRecoveredBanner = false,
                                                stagedAttachments = emptyList(),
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
                            promptQueueStore.enqueueSessionLocalFollowUp(text, sessionKey)
                        }.isSuccess
                    }
                    if (queuedLocally) {
                        synchronized(lock) {
                            val cur = _state.value
                            if (!cur.isLocked && stateGeneration == capturedGen) {
                                promptQueueStore.clearDraft(sessionKey)
                                clearPendingLaunchPromptIfMatchingLocked(launchPrompt)
                                _state.value = cur.copy(
                                    draftText = "",
                                    draftRecoveredBanner = false,
                                    stagedAttachments = emptyList(),
                                    isSending = false,
                                )
                                syncPublishedQueueFromStoreLocked()
                            }
                        }
                        return
                    }
                }
                try {
                    socket.sendPrompt(text = text, attachmentIds = uploadedIds)
                    synchronized(lock) {
                        val cur = _state.value
                        if (!cur.isLocked && stateGeneration == capturedGen) {
                            sessionKey?.let { promptQueueStore.clearDraft(it) }
                            clearPendingLaunchPromptIfMatchingLocked(launchPrompt)
                            _state.value = cur.copy(
                                draftText = if (cur.draftText.trim() == text) "" else cur.draftText,
                                draftRecoveredBanner = false,
                                stagedAttachments = emptyList(),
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
            if (approval.hasQuestions) {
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

        when (event) {
            is NativeChatEvent.UserPrompt -> {
                finishOpenStreamingInList(timeline)
                timeline.add(
                    NativeChatTimelineItem.Message(
                        id = event.id,
                        role = NativeChatEntryRole.USER,
                        text = event.text,
                        attachmentNames = event.attachmentNames,
                        isStreaming = false,
                        isInterim = false,
                    ),
                )
                if (!isReplayOrHistory) isStreaming = true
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
                val stats = NativeChatTurnStats(
                    durationMs = event.durationMs,
                    inputTokens = event.inputTokens,
                    outputTokens = event.outputTokens,
                    costUsd = event.costUsd,
                    isError = event.isError,
                )
                if (stats.compactLabel != null || event.isError) {
                    timeline.add(
                        NativeChatTimelineItem.TurnFooter(
                            id = UUID.randomUUID().toString(),
                            stats = stats,
                        ),
                    )
                }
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
                timeline.add(
                    NativeChatTimelineItem.Notice(id = event.id, level = "info", text = event.text),
                )
            }

            is NativeChatEvent.ContextCompaction -> {
                timeline.add(
                    NativeChatTimelineItem.Notice(
                        id = event.id,
                        level = "info",
                        text = "Context compacted (${event.tokensBefore} → ${event.tokensAfter} tokens).",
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
            streamTick = cur.streamTick + 1L,
        )
        if (event is NativeChatEvent.TurnComplete && !isReplayOrHistory && !event.isError) {
            flushNextLocalFollowUpIfReadyLocked()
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
                    _state.value = _state.value.copy(
                        target = updatedTarget,
                        skipApprovalsEnabled = effectiveSkip,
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
                    _state.value = cur.copy(
                        sessionIsLive = live,
                        isStreaming = frame.busy ?: cur.isStreaming,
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
        deferSessionEditSocketClose: Boolean = false,
    ) {
        stateGeneration += 1
        activeConnectionId += 1
        teardownStreamsLocked(deferSessionEditSocketClose = deferSessionEditSocketClose)
        if (clearPromptQueueStore) {
            promptQueueStore.clearAll()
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
        pendingJumpTarget = null
        isHistoryWindowed = false
        isViewAttached = false
        _state.value = NativeChatUiState(
            isLocked = locked,
            requiresWebLogin = requiresWebLogin,
            errorMessage = errorMessage,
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
        val attachments: List<NativeChatComposerAttachment>,
        val generation: Long,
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
