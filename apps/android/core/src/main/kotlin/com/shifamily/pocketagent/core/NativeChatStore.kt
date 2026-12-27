package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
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

sealed class NativeChatTimelineItem {
    abstract val stableId: String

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

/** Strictly memory-only state published by [NativeChatStore]. */
data class NativeChatUiState(
    val target: FastPathTargetSelection? = null,
    val timeline: List<NativeChatTimelineItem> = emptyList(),
    val pendingApprovals: List<NativeChatApprovalRequest> = emptyList(),
    val isLoadingHistory: Boolean = false,
    val isStreaming: Boolean = false,
    val isSending: Boolean = false,
    val isConnectedStream: Boolean = false,
    val isReconnecting: Boolean = false,
    val reconnectAttempt: Int = 0,
    val sessionIsLive: Boolean = true,
    val queuedPromptCount: Int = 0,
    val errorMessage: String? = null,
    val requiresWebLogin: Boolean = false,
    val isLocked: Boolean = false,
    val inFlightApprovalIds: Set<String> = emptySet(),
    val draftText: String = "",
    val stagedAttachments: List<NativeChatComposerAttachment> = emptyList(),
    val streamTick: Long = 0L,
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
                -> false
            }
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
    private val reconnectBackoff: NativeChatReconnectBackoffPolicy = NativeChatReconnectBackoffPolicy.DEFAULT,
    private val scope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Default),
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
    private var isNetworkOnline: Boolean = true
    private var isStreamClosedForSessionEnd: Boolean = false
    private var pendingAskAgentPrefill: PendingAskAgentPrefill? = null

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
    }

    /** Appends dictated / OCR / Ask Agent prompt text into the composer without EVER auto-sending. */
    fun appendCapturedText(text: String) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return@synchronized
        val next = if (cur.draftText.trim().isEmpty()) trimmed else "${cur.draftText}\n$trimmed"
        _state.value = cur.copy(draftText = next)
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
        clearLocked(locked = _state.value.isLocked)
    }

    fun setLocked(locked: Boolean) = synchronized(lock) {
        if (locked) {
            clearLocked(locked = true)
        } else {
            _state.value = _state.value.copy(isLocked = false)
        }
    }

    fun setAuthenticated(authenticated: Boolean) = synchronized(lock) {
        if (!authenticated) {
            clearLocked(locked = _state.value.isLocked, requiresWebLogin = true)
        } else {
            _state.value = _state.value.copy(requiresWebLogin = false)
        }
    }

    fun handleServerSwitched() = clearAll()

    fun handleServerDeleted() = clearAll()

    /**
     * Tears down live streams and clears the active native chat [target] (and transient RAM state)
     * when leaving or disposing the chat screen so stale targets can never receive subsequent
     * Ask Agent or composer actions. Preserves a pending Ask Agent pre-fill strictly if it was
     * staged for a DIFFERENT incoming target.
     */
    fun disconnectStreamsForDisappear(targetId: String) = synchronized(lock) {
        if (_state.value.target?.id != targetId) return@synchronized
        val preservedPrefill = pendingAskAgentPrefill?.takeIf { it.targetId != targetId }
        clearLocked(locked = _state.value.isLocked)
        pendingAskAgentPrefill = preservedPrefill
    }

    /** Explicitly clears the active native chat target and transient RAM state when navigating back to Home. */
    fun closeActiveTarget() = synchronized(lock) {
        if (_state.value.target == null && pendingAskAgentPrefill == null) return@synchronized
        clearLocked(locked = _state.value.isLocked)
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
        val capturedGen = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsFastPathPresentation(isLocked = cur.isLocked) ||
                !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked)
            ) {
                clearLocked(cur.isLocked)
                return
            }
            teardownStreamsLocked()
            stateGeneration += 1
            activeConnectionId += 1
            activeProfile = resolvedProfile
            seenEventKeys.clear()
            activePlannerPostStreams = 0
            lastStructuredSeq = 0
            lastStructuredEpoch = null
            hasAttachedStructuredOnce = false
            isStreamClosedForSessionEnd = false
            val live = when (target) {
                is FastPathTargetSelection.PlannerChat -> true
                is FastPathTargetSelection.CodingSession -> target.isLive
                is FastPathTargetSelection.Conversation,
                is FastPathTargetSelection.NotesVault,
                -> false
            }
            val matchedPrefill = pendingAskAgentPrefill?.takeIf { pending ->
                pending.profileId == resolvedProfile.id &&
                    pending.targetId == target.id &&
                    target.matchesDiffAskAgentPayload(pending.payload)
            }
            pendingAskAgentPrefill = null
            _state.value = NativeChatUiState(
                target = target,
                isLoadingHistory = true,
                sessionIsLive = live,
                isLocked = cur.isLocked,
                draftText = matchedPrefill?.payload?.promptText?.trim().orEmpty(),
            )
            stateGeneration
        }

        try {
            val history = service.fetchHistory(profile = resolvedProfile, target = target)
            val stillValid = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen) return
                for (ev in history) {
                    applyEventLocked(ev, NativeChatStreamSource.HISTORY)
                }
                _state.value = _state.value.copy(isLoadingHistory = false)
                true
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
            is FastPathTargetSelection.PlannerChat -> startPlannerObserver(
                profile = resolvedProfile,
                chatId = target.chatId,
                hostId = target.hostId,
                generation = capturedGen,
                refetchHistoryFirst = false,
            )

            is FastPathTargetSelection.CodingSession -> if (target.isLive) {
                startStructuredSessionStream(
                    profile = resolvedProfile,
                    sessionId = target.sessionId,
                    hostId = target.hostId,
                    generation = capturedGen,
                )
            }

            is FastPathTargetSelection.Conversation,
            is FastPathTargetSelection.NotesVault,
            -> Unit
        }
    }

    // ---- Send Message / Prompt ----

    suspend fun sendDraft(profile: ServerProfile?) {
        val (target, text, attachmentsToSend, capturedGen) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked ||
                !AppLockPolicy.allowsFastPathNetworkActivity(isLocked = cur.isLocked) ||
                profile == null ||
                cur.target == null
            ) {
                return
            }
            val trimmed = cur.draftText.trim()
            if (trimmed.isEmpty() && cur.stagedAttachments.isEmpty()) return
            _state.value = cur.copy(isSending = true, errorMessage = null)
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
                        val count = service.queuePlannerMessage(
                            profile = profile!!,
                            chatId = target.chatId,
                            hostId = target.hostId,
                            content = text,
                            attachmentIds = uploadedIds,
                        )
                        synchronized(lock) {
                            val cur = _state.value
                            if (cur.isLocked || stateGeneration != capturedGen) return
                            _state.value = cur.copy(
                                draftText = "",
                                stagedAttachments = emptyList(),
                                queuedPromptCount = count,
                                isSending = false,
                            )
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
                                _state.value = cur.copy(isSending = false, errorMessage = err.userMessage)
                                false
                            }
                        }
                        if (notifyUnauth) onUnauthorized?.invoke()
                    } catch (err: Exception) {
                        synchronized(lock) {
                            val cur = _state.value
                            if (cur.isLocked || stateGeneration != capturedGen) return
                            _state.value = cur.copy(isSending = false, errorMessage = err.message)
                        }
                    }
                    return
                }

                synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != capturedGen) return
                    activePlannerPostStreams += 1
                    _state.value = cur.copy(isStreaming = true)
                }
                activeTurnJob?.cancel()
                activeTurnJob = scope.launch {
                    var clearedComposer = false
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
                                    if (!clearedComposer) {
                                        clearedComposer = true
                                        _state.value = cur.copy(
                                            draftText = "",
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
                            if (!clearedComposer) {
                                _state.value = cur.copy(draftText = "", stagedAttachments = emptyList())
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
                                    val count = service.queuePlannerMessage(
                                        profile = profile!!,
                                        chatId = target.chatId,
                                        hostId = target.hostId,
                                        content = text,
                                        attachmentIds = uploadedIds,
                                    )
                                    synchronized(lock) {
                                        val cur = _state.value
                                        if (!cur.isLocked && stateGeneration == capturedGen) {
                                            _state.value = cur.copy(
                                                draftText = "",
                                                stagedAttachments = emptyList(),
                                                queuedPromptCount = count,
                                            )
                                        }
                                    }
                                } catch (_: Exception) {
                                    synchronized(lock) {
                                        val cur = _state.value
                                        if (!cur.isLocked && stateGeneration == capturedGen) {
                                            _state.value = cur.copy(errorMessage = err.userMessage)
                                        }
                                    }
                                }
                            }
                            else -> synchronized(lock) {
                                val cur = _state.value
                                if (!cur.isLocked && stateGeneration == capturedGen) {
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
                val socket = synchronized(lock) { structuredSocket }
                if (socket == null) {
                    synchronized(lock) {
                        val cur = _state.value
                        if (!cur.isLocked && stateGeneration == capturedGen) {
                            _state.value = cur.copy(
                                isSending = false,
                                errorMessage = cur.errorMessage
                                    ?: "Session stream is not connected. Open Full View to continue.",
                            )
                        }
                    }
                    return
                }
                try {
                    socket.sendPrompt(text = text, attachmentIds = uploadedIds)
                    synchronized(lock) {
                        val cur = _state.value
                        if (!cur.isLocked && stateGeneration == capturedGen) {
                            _state.value = cur.copy(
                                draftText = "",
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
                            _state.value = cur.copy(
                                isSending = false,
                                errorMessage = err.message ?: "Prompt send failed.",
                            )
                        }
                    }
                }
            }

            is FastPathTargetSelection.Conversation,
            is FastPathTargetSelection.NotesVault,
            -> synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    _state.value = cur.copy(
                        isSending = false,
                        errorMessage = "Finished transcript — tap Full View to resume.",
                    )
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
                timeline.add(
                    NativeChatTimelineItem.Notice(
                        id = event.id,
                        level = "warn",
                        text = "Browser input needed: ${event.reason} (Open Full View)",
                    ),
                )
            }

            is NativeChatEvent.PromptQueue -> {
                queuedPromptCount = event.count
            }

            is NativeChatEvent.BrowserHelpResolved,
            is NativeChatEvent.Unknown,
            -> return null
        }

        _state.value = cur.copy(
            timeline = timeline,
            pendingApprovals = pendingApprovals,
            isStreaming = isStreaming,
            queuedPromptCount = queuedPromptCount,
            streamTick = cur.streamTick + 1L,
        )
        return hapticToEmit
    }

    // ---- Structured WS Frame Folding ----

    fun applyStructuredWSFrame(frame: NativeStructuredWSFrame) {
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
                    hasAttachedStructuredOnce = true
                    _state.value = _state.value.copy(
                        isConnectedStream = true,
                        isReconnecting = false,
                        reconnectAttempt = 0,
                        errorMessage = null,
                        sessionIsLive = live,
                        isStreaming = frame.busy,
                        pendingApprovals = mergedPending,
                    )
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
                    _state.value = cur.copy(queuedPromptCount = maxOf(cur.queuedPromptCount, frame.position))
                }

                is NativeStructuredWSFrame.PromptReleased -> {
                    _state.value = cur.copy(queuedPromptCount = maxOf(0, cur.queuedPromptCount - 1))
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
                    if (matches) applyStructuredWSFrame(frame)
                },
                onClosed = { err ->
                    var notifyUnauth = false
                    var shouldRetry = false
                    synchronized(lock) {
                        val cur = _state.value
                        if (cur.isLocked || stateGeneration != generation || activeConnectionId != myConnId) {
                            return@synchronized
                        }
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
            if (cur.target is FastPathTargetSelection.Conversation || cur.target is FastPathTargetSelection.NotesVault) return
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

    private fun teardownStreamsLocked() {
        reconnectJob?.cancel()
        reconnectJob = null
        observerJob?.cancel()
        observerJob = null
        activeTurnJob?.cancel()
        activeTurnJob = null
        structuredSocket?.close()
        structuredSocket = null
    }

    private fun clearLocked(
        locked: Boolean,
        requiresWebLogin: Boolean = false,
        errorMessage: String? = null,
    ) {
        stateGeneration += 1
        activeConnectionId += 1
        teardownStreamsLocked()
        activeProfile = null
        seenEventKeys.clear()
        activePlannerPostStreams = 0
        lastStructuredSeq = 0
        lastStructuredEpoch = null
        hasAttachedStructuredOnce = false
        isStreamClosedForSessionEnd = false
        pendingAskAgentPrefill = null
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
}
