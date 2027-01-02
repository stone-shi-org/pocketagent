package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.serialization.encodeToString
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
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.io.IOException
import java.net.URI
import java.util.UUID

// ---- Native Streaming Chat Models & Protocol Parsing (PA-387, mirroring iOS PA-361) ----

object NativeChatProtocolConstants {
    const val WS_PROTOCOL_VERSION: Int = 21
    const val WS_CLOSE_PROTOCOL_MISMATCH: Int = 4001
    const val WS_CLOSE_UNAUTHORIZED: Int = 4003
    const val MAX_INPUT_PREVIEW_CHARS: Int = 480

    /**
     * Maximum command/tool-input characters rendered inline inside an Approval Card (16 KiB).
     * Inputs longer than this are flagged `isInputTruncated = true`, strictly disabling inline
     * Allow / Allow Session / Allow Workspace / Allow Global so a hidden tail is never approved
     * unseen; only Deny and Open Full View remain available.
     */
    const val MAX_APPROVAL_INPUT_CHARS: Int = 16_384
    const val MAX_TOOL_OUTPUT_PREVIEW_CHARS: Int = 4_000
    const val MAX_SSE_OBSERVER_BYTES: Int = 16 * 1024 * 1024
    const val MAX_SSE_TURN_BYTES: Int = 8 * 1024 * 1024
}

sealed class NativeChatError(val userMessage: String) : IOException(userMessage) {
    data object AppLocked : NativeChatError("Unlock PocketAgent to open chat.")
    data object NotConfigured : NativeChatError("No PocketAgent server is configured.")
    data object Unauthorized : NativeChatError("Sign in required to continue.")
    data object CrossOriginRedirectRefused :
        NativeChatError("Refused an unexpected cross-origin redirect from the server.")

    data class NotFound(val detail: String = "") :
        NativeChatError(detail.ifBlank { "This chat or session no longer exists." })

    data class Busy(val detail: String = "") :
        NativeChatError(detail.ifBlank { "A turn is already in flight." })

    data class RequiresInApp(val detail: String = "") :
        NativeChatError(detail.ifBlank { "Open Full View to answer this interactive prompt." })

    data class ProtocolMismatch(val detail: String = "") :
        NativeChatError(detail.ifBlank { "Server protocol version mismatch — open Full View to continue." })

    data class ServerError(val statusCode: Int, val detail: String = "") :
        NativeChatError(detail.ifBlank { "Server returned HTTP $statusCode." })

    data class NetworkError(val detail: String = "") :
        NativeChatError(detail.ifBlank { "Connection interrupted." })
}

/**
 * Pending tool approval surfaced inline inside `NativeChatScreen`.
 * Never auto-approves; carries zero expiration timers.
 */
data class NativeChatApprovalRequest(
    val id: String,
    val toolName: String,
    val title: String,
    val displayName: String? = null,
    val filePath: String? = null,
    val reason: String? = null,
    val inputSummary: String? = null,
    val isInputTruncated: Boolean = false,
    val inputTotalChars: Int? = null,
    val canAllowForSession: Boolean = false,
    val hasQuestions: Boolean = false,
    val questions: List<NativeChatQuestionItem> = emptyList(),
    val rememberScopes: List<String> = emptyList(),
    val isInputLoaded: Boolean = true,
) {
    /** True when this prompt is an interactive `AskUserQuestion` with parsed questions. */
    val effectiveHasQuestions: Boolean
        get() = hasQuestions || questions.isNotEmpty()

    /**
     * True ONLY when the complete tool input is loaded and inspectable inline (not truncated
     * and not an interactive multi-question prompt). Fail-closed; never auto-approves.
     */
    val allowsInlineApproval: Boolean
        get() = isInputLoaded && !effectiveHasQuestions && !isInputTruncated
}

/** Explicit human approval choice for an inline Approval Card. */
enum class NativeChatApprovalChoice(val wireValue: String) {
    ALLOW_ONCE("allow_once"),
    ALLOW_SESSION("allow_session"),
    ALLOW_WORKSPACE("allow_workspace"),
    ALLOW_GLOBAL("allow_global"),
    DENY("deny");

    fun plannerWireValue(): String = when (this) {
        ALLOW_ONCE, ALLOW_SESSION -> "allow_once"
        ALLOW_WORKSPACE -> "allow_workspace"
        ALLOW_GLOBAL -> "allow_global"
        DENY -> "deny"
    }

    fun sessionWireValue(): String = when (this) {
        ALLOW_ONCE, ALLOW_WORKSPACE, ALLOW_GLOBAL -> "allow"
        ALLOW_SESSION -> "allow_session"
        DENY -> "deny"
    }
}

/** Normalized PocketAgent `AgentEvent` (`packages/protocol/src/agent-events.ts`). */
sealed class NativeChatEvent {
    data class UserPrompt(
        val id: String,
        val text: String,
        val attachmentNames: List<String> = emptyList(),
        val image: NativeInlineImageData? = null,
    ) : NativeChatEvent()

    data class Text(
        val id: String,
        val text: String,
        val interim: Boolean = false,
    ) : NativeChatEvent()

    data class TextDelta(
        val id: String,
        val text: String,
    ) : NativeChatEvent()

    data class Thinking(
        val id: String,
        val text: String,
    ) : NativeChatEvent()

    data class ThinkingDelta(
        val id: String,
        val text: String,
    ) : NativeChatEvent()

    data class ToolUse(
        val id: String,
        val name: String,
        val summary: String,
        val filePath: String? = null,
        val inputPreview: String? = null,
        val fileMutations: List<NativeToolFileMutation> = emptyList(),
    ) : NativeChatEvent()

    data class ToolResult(
        val id: String,
        val toolUseId: String,
        val content: String,
        val truncated: Boolean = false,
        val isError: Boolean = false,
        val image: NativeInlineImageData? = null,
    ) : NativeChatEvent()

    data class PermissionRequest(val request: NativeChatApprovalRequest) : NativeChatEvent()

    data class PermissionResolved(
        val id: String,
        val decision: String,
        val message: String? = null,
    ) : NativeChatEvent()

    data class TurnComplete(
        val isError: Boolean = false,
        val durationMs: Int? = null,
        val inputTokens: Int? = null,
        val outputTokens: Int? = null,
        val costUsd: Double? = null,
        val completedAtMs: Long? = null,
        val turnId: String? = null,
        val suggestions: List<String> = emptyList(),
        val changedFiles: List<NativeDocTurnChangedFile> = emptyList(),
        val undone: Boolean = false,
    ) : NativeChatEvent()

    data class TurnSuggestions(
        val turnId: String,
        val suggestions: List<String>,
    ) : NativeChatEvent()

    data class PromptSuggestion(val suggestion: String) : NativeChatEvent()
    data class Notice(val level: String, val text: String) : NativeChatEvent()
    data class CommandOutput(val id: String, val text: String) : NativeChatEvent()
    data class ContextCompaction(
        val id: String,
        val summary: String,
        val tokensBefore: Int,
        val tokensAfter: Int,
        val reason: String = "threshold",
    ) : NativeChatEvent()

    data class BrowserHelpRequest(val id: String, val browserId: String, val reason: String) : NativeChatEvent()
    data class BrowserHelpResolved(val id: String, val outcome: String) : NativeChatEvent()
    data class PromptQueue(val prompts: List<NativeQueuedPromptSummary>) : NativeChatEvent() {
        val count: Int get() = prompts.size
    }

    data class CommandsAvailable(val commands: List<NativeSlashCommandInfo>) : NativeChatEvent()
    data class ModelsAvailable(val models: List<NativeChatModelInfo>) : NativeChatEvent()
    data class ModelChanged(val model: String) : NativeChatEvent()
    data class EffortChanged(val effort: String?) : NativeChatEvent()
    data class ModesAvailable(val modes: List<NativeAgentModeInfo>) : NativeChatEvent()
    data class ModeChanged(val mode: String) : NativeChatEvent()
    data class ContextUsage(val usedTokens: Int, val contextWindow: Int) : NativeChatEvent()
    data class RateLimit(val limit: NativeRateLimitInfo) : NativeChatEvent()
    data class ConversationReset(val newConversationId: String) : NativeChatEvent()
    data class PageDelta(val item: NativeChatPageDeltaItem) : NativeChatEvent()
    data class Unknown(val kind: String) : NativeChatEvent()

    /** Deduplication key shared across `GET /events` observer and `POST /messages` active turn. */
    val deduplicationKey: String?
        get() = when (this) {
            is UserPrompt -> "user_prompt:$id"
            is Text -> "text:$id"
            is Thinking -> "thinking:$id"
            is ToolUse -> "tool_use:$id"
            is ToolResult -> "tool_result:$id"
            is PermissionRequest -> "permission_request:${request.id}"
            is PermissionResolved -> "permission_resolved:$id"
            is CommandOutput -> "command_output:$id"
            is ContextCompaction -> "context_compaction:$id"
            is BrowserHelpRequest -> "browser_help_request:$id"
            is BrowserHelpResolved -> "browser_help_resolved:$id"
            is PageDelta -> "page_delta:${item.id}"
            is TextDelta,
            is ThinkingDelta,
            is TurnComplete,
            is TurnSuggestions,
            is PromptSuggestion,
            is Notice,
            is PromptQueue,
            is CommandsAvailable,
            is ModelsAvailable,
            is ModelChanged,
            is EffortChanged,
            is ModesAvailable,
            is ModeChanged,
            is ContextUsage,
            is RateLimit,
            is ConversationReset,
            is Unknown,
            -> null
        }

    val isStreamingDelta: Boolean
        get() = this is TextDelta || this is ThinkingDelta
}

data class FormattedApprovalInput(
    val text: String?,
    val isTruncated: Boolean,
    val totalChars: Int?,
)

/** Decodes raw JSON objects into [NativeChatEvent] cleanly without crashing on unknown kinds/fields. */
object NativeChatEventParser {
    private val json = Json { ignoreUnknownKeys = true; isLenient = true }
    private val prettyJson = Json { prettyPrint = true; ignoreUnknownKeys = true }

    fun parse(rawJson: String): NativeChatEvent? {
        val elem = try {
            json.parseToJsonElement(rawJson)
        } catch (_: Exception) {
            return null
        }
        val obj = elem as? JsonObject ?: return null
        return parse(obj)
    }

    fun parseHistoryResponse(rawJson: String): List<NativeChatEvent> =
        parseHistoryResponseWithMetadata(rawJson).events

    fun parseHistoryResponseWithMetadata(rawJson: String): ParsedHistoryResponse {
        val root = try {
            json.parseToJsonElement(rawJson) as? JsonObject
        } catch (_: Exception) {
            null
        } ?: throw NativeChatError.ServerError(200, "Invalid history JSON payload.")
        val eventsArr = root["events"] as? JsonArray
        val events = eventsArr?.mapNotNull { entry ->
            (entry as? JsonObject)?.let { parse(it) }
        }.orEmpty()
        val conversation = (root["conversation"] as? JsonObject)?.let {
            NativeChatConversationMetadata.parse(it)
        }
        val agentSessionId = root.str("agentSessionId")?.takeIf { it.isNotEmpty() }
        val cwd = root.str("cwd")?.takeIf { it.isNotEmpty() } ?: conversation?.cwd
        return ParsedHistoryResponse(
            events = events,
            conversation = conversation,
            agentSessionId = agentSessionId,
            cwd = cwd,
        )
    }

    /** Parses `GET [/h/<hostId>]/api/sessions/:id/permissions` (`SessionPendingPermissionsResponse`). */
    fun parsePendingPermissionsResponse(rawJson: String): List<NativeChatApprovalRequest> {
        val root = try {
            json.parseToJsonElement(rawJson) as? JsonObject
        } catch (_: Exception) {
            null
        } ?: throw NativeChatError.ServerError(200, "Invalid pending permissions JSON payload.")
        val permsArr = root["permissions"] as? JsonArray
            ?: throw NativeChatError.ServerError(200, "Invalid pending permissions JSON payload.")
        return permsArr.mapNotNull { entry ->
            val obj = entry as? JsonObject ?: return@mapNotNull null
            (parse(obj) as? NativeChatEvent.PermissionRequest)?.request
        }
    }

    fun parse(obj: JsonObject): NativeChatEvent? {
        val kind = obj.str("kind") ?: return null
        return when (kind) {
            "user_prompt" -> {
                val id = obj.str("id") ?: UUID.randomUUID().toString()
                val text = obj.str("text").orEmpty()
                val attNames = (obj["attachments"] as? JsonArray)
                    ?.mapNotNull { (it as? JsonObject)?.str("name") }
                    .orEmpty()
                val image = NativeInlineImageData.parse(obj["image"] as? JsonObject)
                NativeChatEvent.UserPrompt(id = id, text = text, attachmentNames = attNames, image = image)
            }

            "text" -> NativeChatEvent.Text(
                id = obj.str("id") ?: UUID.randomUUID().toString(),
                text = obj.str("text").orEmpty(),
                interim = obj.bool("interim") ?: false,
            )

            "text_delta" -> NativeChatEvent.TextDelta(
                id = obj.str("id") ?: "stream",
                text = obj.str("text").orEmpty(),
            )

            "thinking" -> NativeChatEvent.Thinking(
                id = obj.str("id") ?: UUID.randomUUID().toString(),
                text = obj.str("text").orEmpty(),
            )

            "thinking_delta" -> NativeChatEvent.ThinkingDelta(
                id = obj.str("id") ?: "thinking",
                text = obj.str("text").orEmpty(),
            )

            "tool_use" -> {
                val id = obj.str("id") ?: UUID.randomUUID().toString()
                val name = obj.str("name") ?: "tool"
                val summary = obj.str("summary") ?: name
                val filePath = obj.str("filePath")
                val rawInputObj = obj["input"] as? JsonObject
                val fileMutations = NativeTurnChangedFilesExtractor.extractToolMutations(
                    toolName = name,
                    filePath = filePath,
                    rawInput = rawInputObj,
                )
                NativeChatEvent.ToolUse(
                    id = id,
                    name = name,
                    summary = summary,
                    filePath = filePath,
                    inputPreview = formatCompactJson(obj["input"], NativeChatProtocolConstants.MAX_INPUT_PREVIEW_CHARS),
                    fileMutations = fileMutations,
                )
            }

            "tool_result" -> NativeChatEvent.ToolResult(
                id = obj.str("id") ?: UUID.randomUUID().toString(),
                toolUseId = obj.str("toolUseId").orEmpty(),
                content = truncateText(
                    obj.str("content").orEmpty(),
                    NativeChatProtocolConstants.MAX_TOOL_OUTPUT_PREVIEW_CHARS,
                ),
                truncated = obj.bool("truncated") ?: false,
                isError = obj.bool("isError") ?: false,
                image = NativeInlineImageData.parse(obj["image"] as? JsonObject),
            )

            "permission_request" -> {
                val id = obj.str("id") ?: return null
                val toolName = obj.str("toolName") ?: "tool"
                val title = obj.str("title") ?: "Approval needed for $toolName"
                val displayName = obj.str("displayName")
                val filePath = obj.str("filePath")
                val reason = obj.str("reason")
                val canAllowForSession = obj.bool("canAllowForSession") ?: false
                val questionsArr = obj["questions"] as? JsonArray
                val parsedQuestions = NativeChatQuestionItem.parseList(questionsArr)
                val hasQuestions = (questionsArr != null && questionsArr.isNotEmpty()) || parsedQuestions.isNotEmpty()
                val rememberScopes = (obj["rememberScopes"] as? JsonArray)
                    ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
                    ?: listOf("workspace", "global")
                val rawInput = obj["input"]
                val formatted = formatApprovalInput(
                    rawInput,
                    NativeChatProtocolConstants.MAX_APPROVAL_INPUT_CHARS,
                )
                val serverMarkedUnloaded = obj.bool("inputLoaded") == false
                val inputLoaded = when {
                    serverMarkedUnloaded -> false
                    rawInput == null || rawInput is JsonNull -> false
                    rawInput is JsonObject && rawInput.isEmpty() -> true
                    else -> formatted.text != null
                }
                val serverMarkedTruncated = (obj.bool("inputTruncated") == true) ||
                    (obj.bool("truncated") == true)
                NativeChatEvent.PermissionRequest(
                    NativeChatApprovalRequest(
                        id = id,
                        toolName = toolName,
                        title = title,
                        displayName = displayName,
                        filePath = filePath,
                        reason = reason,
                        inputSummary = formatted.text,
                        isInputTruncated = formatted.isTruncated || serverMarkedTruncated,
                        inputTotalChars = formatted.totalChars,
                        canAllowForSession = canAllowForSession,
                        hasQuestions = hasQuestions,
                        questions = parsedQuestions,
                        rememberScopes = rememberScopes,
                        isInputLoaded = inputLoaded,
                    ),
                )
            }

            "permission_resolved" -> {
                val id = obj.str("id") ?: return null
                NativeChatEvent.PermissionResolved(
                    id = id,
                    decision = obj.str("decision") ?: "deny",
                    message = obj.str("message"),
                )
            }

            "turn_complete" -> {
                val turnId = obj.str("turnId")?.takeIf { it.isNotEmpty() }
                val suggestions = (obj["suggestions"] as? JsonArray)
                    ?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull?.trim()?.takeIf { s -> s.isNotEmpty() } }
                    .orEmpty()
                val changedFiles = (obj["changedFiles"] as? JsonArray)
                    ?.mapNotNull { (it as? JsonObject)?.let { cf -> NativeDocTurnChangedFile.parse(cf) } }
                    .orEmpty()
                NativeChatEvent.TurnComplete(
                    isError = obj.bool("isError") ?: false,
                    durationMs = obj.intVal("durationMs"),
                    inputTokens = obj.intVal("inputTokens"),
                    outputTokens = obj.intVal("outputTokens"),
                    costUsd = obj.doubleVal("costUsd"),
                    completedAtMs = obj.longVal("completedAt"),
                    turnId = turnId,
                    suggestions = suggestions,
                    changedFiles = changedFiles,
                    undone = obj.bool("undone") ?: false,
                )
            }

            "turn_suggestions" -> {
                val turnId = obj.str("turnId").orEmpty()
                val suggestions = (obj["suggestions"] as? JsonArray)
                    ?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull?.trim()?.takeIf { s -> s.isNotEmpty() } }
                    .orEmpty()
                NativeChatEvent.TurnSuggestions(turnId = turnId, suggestions = suggestions)
            }

            "prompt_suggestion" -> {
                val suggestion = obj.str("suggestion")?.trim().orEmpty()
                if (suggestion.isEmpty()) return null
                NativeChatEvent.PromptSuggestion(suggestion = suggestion)
            }

            "notice" -> NativeChatEvent.Notice(
                level = obj.str("level") ?: "info",
                text = obj.str("text").orEmpty(),
            )

            "command_output" -> NativeChatEvent.CommandOutput(
                id = obj.str("id") ?: UUID.randomUUID().toString(),
                text = obj.str("text").orEmpty(),
            )

            "context_compaction" -> NativeChatEvent.ContextCompaction(
                id = obj.str("id") ?: UUID.randomUUID().toString(),
                summary = obj.str("summary").orEmpty(),
                tokensBefore = obj.intVal("tokensBefore") ?: 0,
                tokensAfter = obj.intVal("tokensAfter") ?: 0,
                reason = obj.str("reason") ?: "threshold",
            )

            "browser_help_request" -> NativeChatEvent.BrowserHelpRequest(
                id = obj.str("id") ?: UUID.randomUUID().toString(),
                browserId = obj.str("browserId").orEmpty(),
                reason = obj.str("reason") ?: "Browser input requested.",
            )

            "browser_help_resolved" -> NativeChatEvent.BrowserHelpResolved(
                id = obj.str("id") ?: UUID.randomUUID().toString(),
                outcome = obj.str("outcome") ?: "done",
            )

            "prompt_queue" -> {
                val promptsArr = obj["prompts"] as? JsonArray
                val parsed = promptsArr
                    ?.mapNotNull { (it as? JsonObject)?.let { itemObj -> NativeQueuedPromptSummary.parse(itemObj) } }
                    .orEmpty()
                NativeChatEvent.PromptQueue(prompts = parsed)
            }

            "commands_available" -> {
                val cmds = (obj["commands"] as? JsonArray)
                    ?.mapNotNull { (it as? JsonObject)?.let { c -> NativeSlashCommandInfo.parse(c) } }
                    .orEmpty()
                NativeChatEvent.CommandsAvailable(commands = cmds)
            }

            "models_available" -> {
                val models = (obj["models"] as? JsonArray)
                    ?.mapNotNull { (it as? JsonObject)?.let { m -> NativeChatModelInfo.parse(m) } }
                    .orEmpty()
                NativeChatEvent.ModelsAvailable(models = models)
            }

            "model_changed" -> {
                val model = obj.str("model")?.takeIf { it.isNotEmpty() } ?: return null
                NativeChatEvent.ModelChanged(model = model)
            }

            "effort_changed" -> {
                val effort = obj.str("effort")?.trim()?.takeIf { it.isNotEmpty() }
                NativeChatEvent.EffortChanged(effort = effort)
            }

            "modes_available" -> {
                val modes = (obj["modes"] as? JsonArray)
                    ?.mapNotNull { (it as? JsonObject)?.let { m -> NativeAgentModeInfo.parse(m) } }
                    .orEmpty()
                NativeChatEvent.ModesAvailable(modes = modes)
            }

            "mode_changed" -> {
                val mode = obj.str("mode")?.takeIf { it.isNotEmpty() } ?: return null
                NativeChatEvent.ModeChanged(mode = mode)
            }

            "context_usage" -> {
                val used = obj.intVal("usedTokens") ?: return null
                val window = obj.intVal("contextWindow")?.takeIf { it > 0 } ?: return null
                NativeChatEvent.ContextUsage(usedTokens = maxOf(0, used), contextWindow = window)
            }

            "rate_limit" -> {
                val limit = NativeRateLimitInfo.parse(obj) ?: return null
                NativeChatEvent.RateLimit(limit = limit)
            }

            "conversation_reset" -> {
                NativeChatEvent.ConversationReset(newConversationId = obj.str("newConversationId").orEmpty())
            }

            "page_delta" -> {
                val item = NativeChatPageDeltaItem.parse(obj) ?: return null
                NativeChatEvent.PageDelta(item = item)
            }

            else -> NativeChatEvent.Unknown(kind = kind)
        }
    }

    /**
     * Formats an approval tool input up to [maxChars] (default 16 KiB) without dropping keys,
     * returning an explicit `isTruncated = true` flag whenever the rendered input exceeds
     * [maxChars] so callers strictly disable inline Allow actions.
     */
    fun formatApprovalInput(
        element: JsonElement?,
        maxChars: Int = NativeChatProtocolConstants.MAX_APPROVAL_INPUT_CHARS,
    ): FormattedApprovalInput {
        if (element == null || element is JsonNull) {
            return FormattedApprovalInput(text = null, isTruncated = false, totalChars = null)
        }
        val fullText: String = when (element) {
            is JsonPrimitive -> element.contentOrNull.orEmpty()
            is JsonObject -> {
                if (element.isEmpty()) {
                    return FormattedApprovalInput(text = null, isTruncated = false, totalChars = null)
                }
                if (element.size == 1) {
                    val singleCmd = (element["command"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
                        ?: (element["cmd"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
                    singleCmd ?: prettyJson.encodeToString(JsonObject(element.toSortedMap()))
                } else {
                    prettyJson.encodeToString(JsonObject(element.toSortedMap()))
                }
            }
            is JsonArray -> {
                if (element.isEmpty()) {
                    return FormattedApprovalInput(text = null, isTruncated = false, totalChars = null)
                }
                prettyJson.encodeToString(element)
            }
        }
        if (fullText.isEmpty()) {
            return FormattedApprovalInput(text = null, isTruncated = false, totalChars = null)
        }
        val total = fullText.length
        val limit = maxOf(1, maxChars)
        return if (total > limit) {
            FormattedApprovalInput(
                text = fullText.take(limit) + "…",
                isTruncated = true,
                totalChars = total,
            )
        } else {
            FormattedApprovalInput(
                text = fullText,
                isTruncated = false,
                totalChars = total,
            )
        }
    }

    private fun formatCompactJson(element: JsonElement?, maxChars: Int): String? {
        if (element == null || element is JsonNull) return null
        if (element is JsonObject && element.isEmpty()) return null
        val encoded = try {
            if (element is JsonObject) {
                json.encodeToString(JsonObject(element.toSortedMap()))
            } else {
                json.encodeToString(element)
            }
        } catch (_: Exception) {
            return null
        }
        return truncateText(encoded, maxChars)
    }

    private fun truncateText(raw: String, maxChars: Int): String =
        if (raw.length > maxChars) raw.take(maxChars) + "…" else raw

    private fun JsonObject.str(key: String): String? =
        (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

    private fun JsonObject.bool(key: String): Boolean? =
        (this[key] as? JsonPrimitive)?.booleanOrNull

    private fun JsonObject.intVal(key: String): Int? =
        (this[key] as? JsonPrimitive)?.intOrNull

    private fun JsonObject.longVal(key: String): Long? =
        (this[key] as? JsonPrimitive)?.longOrNull

    private fun JsonObject.doubleVal(key: String): Double? =
        (this[key] as? JsonPrimitive)?.doubleOrNull
}

// ---- Resilient SSE Frame Parser ----

/**
 * Pure Kotlin SSE frame accumulator matching `apps/server/src/routes/sse.ts`
 * (`data: <json>\n\n`, `: ping\n\n` heartbeats, and multi-line `data:` continuation).
 */
class NativeChatSSEParser {
    private val dataLines = mutableListOf<String>()

    fun feedLine(rawLine: String): NativeChatEvent? {
        val line = if (rawLine.endsWith('\r')) rawLine.dropLast(1) else rawLine
        if (line.isEmpty()) {
            return flush()
        }
        if (line.startsWith(':')) {
            return null
        }
        if (line.startsWith("data:")) {
            var value = line.removePrefix("data:")
            if (value.startsWith(' ')) {
                value = value.drop(1)
            }
            dataLines.add(value)
            if (dataLines.size == 1) {
                val parsed = NativeChatEventParser.parse(value)
                if (parsed != null) {
                    dataLines.clear()
                    return parsed
                }
            }
        }
        return null
    }

    fun flush(): NativeChatEvent? {
        if (dataLines.isEmpty()) return null
        val joined = dataLines.joinToString("\n")
        dataLines.clear()
        return NativeChatEventParser.parse(joined)
    }
}

// ---- Structured Coding Session WebSocket Frame Parser ----

data class SequencedNativeChatEvent(
    val seq: Int,
    val event: NativeChatEvent,
)

/**
 * Optional server-side history window parameters for `GET [/h/<hostId>]/api/sessions/:id/history`
 * and `GET [/h/<hostId>]/api/conversations/:id/history` (`apps/server/src/transcript-search/chunker.ts`).
 */
data class NativeChatHistoryWindow(
    val aroundEventId: String? = null,
    val aroundTurnIndex: Int? = null,
) {
    val normalizedEventId: String?
        get() = aroundEventId?.trim()?.takeIf { id ->
            id.isNotEmpty() && id.none { Character.isISOControl(it) }
        }

    val normalizedTurnIndex: Int?
        get() = aroundTurnIndex?.takeIf { it >= 0 }

    val hasParams: Boolean
        get() = normalizedEventId != null || normalizedTurnIndex != null
}

data class ParsedHistoryResponse(
    val events: List<NativeChatEvent>,
    val conversation: NativeChatConversationMetadata? = null,
    val agentSessionId: String? = null,
    val cwd: String? = null,
)

data class NativePlannerCompactResult(
    val compacted: Boolean,
    val message: String,
)

/** Server-verified metadata for an opened chat/session target (strictly memory-only). */
data class NativeChatTargetMetadata(
    val skipApprovalsEnabled: Boolean,
)

/** Full server-verified metadata for an opened chat/session target (strictly memory-only). */
data class NativeChatFullTargetMetadata(
    val skipApprovalsEnabled: Boolean,
    val sessionMetadata: NativeChatSessionMetadata? = null,
    val plannerMetadata: NativeChatPlannerMetadata? = null,
)

/** Decoded `ServerMessage` frames from `GET [/h/<hostId>]/api/ws?v=21` (`packages/protocol/src/ws.ts`). */
sealed class NativeStructuredWSFrame {
    data class Attached(
        val status: String,
        val busy: Boolean,
        val epoch: String?,
        val replayEvents: List<SequencedNativeChatEvent>,
        val pendingPermissions: List<NativeChatApprovalRequest>,
        val replayTruncated: Boolean = false,
        val skipPermissionsEnabled: Boolean? = null,
        val sessionMetadata: NativeChatSessionMetadata? = null,
    ) : NativeStructuredWSFrame()

    data class AgentEvent(val seq: Int, val event: NativeChatEvent) : NativeStructuredWSFrame()
    data class Status(
        val status: String,
        val busy: Boolean?,
        val sessionMetadata: NativeChatSessionMetadata? = null,
    ) : NativeStructuredWSFrame()
    data class Exit(val exitCode: Int?) : NativeStructuredWSFrame()
    data class Error(val code: String, val message: String) : NativeStructuredWSFrame()
    data class PromptQueued(
        val promptId: String,
        val position: Int,
        val treeRoot: String = "",
        val waitingForResume: Boolean = false,
        val failedReason: String? = null,
        val text: String? = null,
    ) : NativeStructuredWSFrame()
    data class PromptReleased(val promptId: String, val reason: String) : NativeStructuredWSFrame()
    data object Pong : NativeStructuredWSFrame()
    data class Unknown(val type: String) : NativeStructuredWSFrame()

    companion object {
        private val json = Json { ignoreUnknownKeys = true; isLenient = true }

        fun parse(text: String): NativeStructuredWSFrame? {
            val raw = try {
                json.parseToJsonElement(text) as? JsonObject
            } catch (_: Exception) {
                return null
            } ?: return null
            val type = (raw["type"] as? JsonPrimitive)?.contentOrNull ?: return null

            return when (type) {
                "attached" -> {
                    val session = raw["session"] as? JsonObject
                    val status = (session?.get("status") as? JsonPrimitive)?.contentOrNull ?: "running"
                    val busy = (session?.get("busy") as? JsonPrimitive)?.booleanOrNull ?: false
                    val epoch = (session?.get("epoch") as? JsonPrimitive)?.contentOrNull
                    val skipPermissionsEnabled = (session?.get("skipPermissionsEnabled") as? JsonPrimitive)?.booleanOrNull

                    val replayEvents = mutableListOf<SequencedNativeChatEvent>()
                    var replayTruncated = false
                    val agentReplay = raw["agentReplay"] as? JsonObject
                    if (agentReplay != null) {
                        replayTruncated = (agentReplay["truncated"] as? JsonPrimitive)?.booleanOrNull ?: false
                        val rawEvents = agentReplay["events"] as? JsonArray
                        rawEvents?.forEach { entry ->
                            val entryObj = entry as? JsonObject ?: return@forEach
                            val seq = (entryObj["seq"] as? JsonPrimitive)?.intOrNull ?: 0
                            val eventObj = entryObj["event"] as? JsonObject ?: return@forEach
                            val parsed = NativeChatEventParser.parse(eventObj) ?: return@forEach
                            replayEvents.add(SequencedNativeChatEvent(seq = seq, event = parsed))
                        }
                    }

                    val pending = mutableListOf<NativeChatApprovalRequest>()
                    val rawPending = raw["pendingPermissions"] as? JsonArray
                    rawPending?.forEach { p ->
                        val pObj = p as? JsonObject ?: return@forEach
                        val ev = NativeChatEventParser.parse(pObj)
                        if (ev is NativeChatEvent.PermissionRequest) {
                            pending.add(ev.request)
                        }
                    }

                    Attached(
                        status = status,
                        busy = busy,
                        epoch = epoch,
                        replayEvents = replayEvents,
                        pendingPermissions = pending,
                        replayTruncated = replayTruncated,
                        skipPermissionsEnabled = skipPermissionsEnabled,
                        sessionMetadata = session?.let { NativeChatSessionMetadata.parse(it) },
                    )
                }

                "agent_event" -> {
                    val seq = (raw["seq"] as? JsonPrimitive)?.intOrNull ?: 0
                    val eventObj = raw["event"] as? JsonObject ?: return null
                    val event = NativeChatEventParser.parse(eventObj) ?: return null
                    AgentEvent(seq = seq, event = event)
                }

                "status" -> {
                    val status = (raw["status"] as? JsonPrimitive)?.contentOrNull ?: "running"
                    val session = raw["session"] as? JsonObject
                    val busy = (session?.get("busy") as? JsonPrimitive)?.booleanOrNull
                    Status(
                        status = status,
                        busy = busy,
                        sessionMetadata = session?.let { NativeChatSessionMetadata.parse(it) },
                    )
                }

                "exit" -> Exit(exitCode = (raw["exitCode"] as? JsonPrimitive)?.intOrNull)

                "error" -> Error(
                    code = (raw["code"] as? JsonPrimitive)?.contentOrNull ?: "internal",
                    message = (raw["message"] as? JsonPrimitive)?.contentOrNull ?: "Session error.",
                )

                "prompt_queued" -> PromptQueued(
                    promptId = (raw["promptId"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
                    position = (raw["position"] as? JsonPrimitive)?.intOrNull ?: 1,
                    treeRoot = (raw["treeRoot"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
                    waitingForResume = (raw["waitingForResume"] as? JsonPrimitive)?.booleanOrNull ?: false,
                    failedReason = (raw["failedReason"] as? JsonPrimitive)?.contentOrNull,
                    text = (raw["text"] as? JsonPrimitive)?.contentOrNull,
                )

                "prompt_released" -> PromptReleased(
                    promptId = (raw["promptId"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
                    reason = (raw["reason"] as? JsonPrimitive)?.contentOrNull ?: "sent",
                )

                "pong" -> Pong
                else -> Unknown(type = type)
            }
        }
    }
}

// ---- Pure Request & WebSocket Frame Builders ----

object NativeChatRequestBuilder {
    fun plannerHistoryRequest(
        baseUrlString: String,
        hostId: String?,
        chatId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(chatId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(chatId)
        return makeGet(baseUrlString, "$prefix/api/planner/chats/$enc/history", "application/json", cookieHeader)
    }

    fun plannerEventsRequest(
        baseUrlString: String,
        hostId: String?,
        chatId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(chatId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(chatId)
        return makeGet(baseUrlString, "$prefix/api/planner/chats/$enc/events", "text/event-stream", cookieHeader)
    }

    fun plannerSendMessageRequest(
        baseUrlString: String,
        hostId: String?,
        chatId: String,
        content: String,
        attachmentIds: List<String> = emptyList(),
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(chatId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(chatId)
        val body = buildJsonObject {
            put("content", content)
            if (attachmentIds.isNotEmpty()) {
                put("attachments", buildJsonArray { attachmentIds.forEach { add(JsonPrimitive(it)) } })
            }
        }
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "$prefix/api/planner/chats/$enc/messages",
            bodyJson = Json.encodeToString(body),
            accept = "text/event-stream, application/json",
            cookieHeader = cookieHeader,
        )
    }

    fun plannerChatDetailsRequest(
        baseUrlString: String,
        hostId: String?,
        chatId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(chatId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(chatId)
        return makeGet(baseUrlString, "$prefix/api/planner/chats/$enc", "application/json", cookieHeader)
    }

    fun plannerQueuePromptRequest(
        baseUrlString: String,
        hostId: String?,
        chatId: String,
        content: String,
        attachmentIds: List<String> = emptyList(),
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(chatId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(chatId)
        val body = buildJsonObject {
            put("content", content)
            if (attachmentIds.isNotEmpty()) {
                put("attachments", buildJsonArray { attachmentIds.forEach { add(JsonPrimitive(it)) } })
            }
        }
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "$prefix/api/planner/chats/$enc/queue",
            bodyJson = Json.encodeToString(body),
            accept = "application/json",
            cookieHeader = cookieHeader,
        )
    }

    fun plannerCancelQueuedPromptRequest(
        baseUrlString: String,
        hostId: String?,
        chatId: String,
        promptId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(chatId) ||
            !NativeChromeValidator.isValidOpaqueId(promptId)
        ) {
            return null
        }
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encChat = FastPathRouteBuilder.encodeSegment(chatId)
        val encPrompt = FastPathRouteBuilder.encodeSegment(promptId)
        return makeDelete(
            baseUrlString = baseUrlString,
            path = "$prefix/api/planner/chats/$encChat/queue/$encPrompt",
            cookieHeader = cookieHeader,
        )
    }

    fun sessionCancelQueuedPromptRequest(
        baseUrlString: String,
        hostId: String?,
        sessionId: String,
        promptId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(sessionId) ||
            !NativeChromeValidator.isValidOpaqueId(promptId)
        ) {
            return null
        }
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encSession = FastPathRouteBuilder.encodeSegment(sessionId)
        val encPrompt = FastPathRouteBuilder.encodeSegment(promptId)
        return makeDelete(
            baseUrlString = baseUrlString,
            path = "$prefix/api/sessions/$encSession/queued-prompts/$encPrompt",
            cookieHeader = cookieHeader,
        )
    }

    fun plannerResolveApprovalRequest(
        baseUrlString: String,
        hostId: String?,
        chatId: String,
        approvalId: String,
        choice: NativeChatApprovalChoice,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(chatId) ||
            !NativeChromeValidator.isValidOpaqueId(approvalId)
        ) {
            return null
        }
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encChat = FastPathRouteBuilder.encodeSegment(chatId)
        val encApproval = FastPathRouteBuilder.encodeSegment(approvalId)
        val body = buildJsonObject { put("decision", choice.plannerWireValue()) }
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "$prefix/api/planner/chats/$encChat/approvals/$encApproval",
            bodyJson = Json.encodeToString(body),
            accept = "text/event-stream, application/json",
            cookieHeader = cookieHeader,
        )
    }

    fun historyWindowQueryString(historyWindow: NativeChatHistoryWindow?): String {
        if (historyWindow == null) return ""
        val params = ArrayList<String>(2)
        historyWindow.normalizedEventId?.let { id ->
            params.add("aroundEventId=${AttentionInboxRequestBuilder.encodeQueryValue(id)}")
        }
        historyWindow.normalizedTurnIndex?.let { idx ->
            params.add("aroundTurnIndex=$idx")
        }
        return if (params.isEmpty()) "" else "?${params.joinToString("&")}"
    }

    fun sessionDetailsRequest(
        baseUrlString: String,
        hostId: String?,
        sessionId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(sessionId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(sessionId)
        return makeGet(baseUrlString, "$prefix/api/sessions/$enc", "application/json", cookieHeader)
    }

    fun sessionHistoryRequest(
        baseUrlString: String,
        hostId: String?,
        sessionId: String,
        cookieHeader: String,
        historyWindow: NativeChatHistoryWindow? = null,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(sessionId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(sessionId)
        val query = historyWindowQueryString(historyWindow)
        return makeGet(baseUrlString, "$prefix/api/sessions/$enc/history$query", "application/json", cookieHeader)
    }

    fun sessionPermissionsRequest(
        baseUrlString: String,
        hostId: String?,
        sessionId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(sessionId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(sessionId)
        return makeGet(baseUrlString, "$prefix/api/sessions/$enc/permissions", "application/json", cookieHeader)
    }

    fun conversationHistoryRequest(
        baseUrlString: String,
        hostId: String?,
        conversationId: String,
        cookieHeader: String,
        historyWindow: NativeChatHistoryWindow? = null,
    ): HttpRequest? {
        if (conversationId.isBlank() || conversationId.contains('/') || conversationId.contains("..")) {
            return null
        }
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(conversationId)
        val query = historyWindowQueryString(historyWindow)
        return makeGet(baseUrlString, "$prefix/api/conversations/$enc/history$query", "application/json", cookieHeader)
    }

    fun sessionPermissionRequest(
        baseUrlString: String,
        hostId: String?,
        sessionId: String,
        requestId: String,
        choice: NativeChatApprovalChoice,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(sessionId) ||
            !NativeChromeValidator.isValidOpaqueId(requestId)
        ) {
            return null
        }
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encSess = FastPathRouteBuilder.encodeSegment(sessionId)
        val encReq = FastPathRouteBuilder.encodeSegment(requestId)
        val body = buildJsonObject { put("decision", choice.sessionWireValue()) }
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "$prefix/api/sessions/$encSess/permissions/$encReq",
            bodyJson = Json.encodeToString(body),
            accept = "application/json",
            cookieHeader = cookieHeader,
        )
    }

    fun sessionWebSocketUrl(
        baseUrlString: String,
        hostId: String?,
        protocolVersion: Int = NativeChatProtocolConstants.WS_PROTOCOL_VERSION,
    ): String? {
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: Exception) {
            return null
        }
        val wsBase = when {
            normalized.startsWith("https://") -> "wss://" + normalized.removePrefix("https://")
            normalized.startsWith("http://") -> "ws://" + normalized.removePrefix("http://")
            else -> return null
        }
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return "$wsBase$prefix/api/ws?v=$protocolVersion"
    }

    /** Validates a `ws://` / `wss://` URL against [OriginGuard] by mapping to `http://` / `https://`. */
    fun isWebSocketSameOrigin(wsUrl: String, originGuard: OriginGuard): Boolean {
        val httpEquivalent = when {
            wsUrl.startsWith("wss://", ignoreCase = true) -> "https://" + wsUrl.substring(6)
            wsUrl.startsWith("ws://", ignoreCase = true) -> "http://" + wsUrl.substring(5)
            else -> return false
        }
        return originGuard.isSameOriginNavigation(httpEquivalent)
    }

    fun encodeWsAttachFrame(
        sessionId: String,
        afterSeq: Int? = null,
        epoch: String? = null,
    ): String {
        val obj = buildJsonObject {
            put("type", "attach")
            put("sessionId", sessionId)
            if (afterSeq != null && afterSeq > 0) {
                put("afterSeq", afterSeq)
            }
            if (!epoch.isNullOrEmpty()) {
                put("epoch", epoch)
            }
        }
        return Json.encodeToString(obj)
    }

    fun encodeWsPromptFrame(
        sessionId: String,
        text: String,
        attachmentIds: List<String> = emptyList(),
    ): String {
        val obj = buildJsonObject {
            put("type", "prompt")
            put("sessionId", sessionId)
            put("text", text)
            if (attachmentIds.isNotEmpty()) {
                put("attachments", buildJsonArray { attachmentIds.forEach { add(JsonPrimitive(it)) } })
            }
        }
        return Json.encodeToString(obj)
    }

    fun encodeWsPermissionFrame(
        sessionId: String,
        requestId: String,
        choice: NativeChatApprovalChoice,
        message: String? = null,
        answer: NativeChatQuestionAnswer? = null,
    ): String {
        val obj = buildJsonObject {
            put("type", "permission")
            put("sessionId", sessionId)
            put("requestId", requestId)
            put("decision", choice.sessionWireValue())
            val trimmedMsg = message?.trim()?.takeIf { it.isNotEmpty() }
            if (trimmedMsg != null) {
                put("message", trimmedMsg.take(2000))
            }
            if (answer != null) {
                put("answer", answer.toJsonObject())
            }
        }
        return Json.encodeToString(obj)
    }

    fun encodeWsInterruptFrame(sessionId: String): String {
        val obj = buildJsonObject {
            put("type", "interrupt")
            put("sessionId", sessionId)
        }
        return Json.encodeToString(obj)
    }

    fun encodeWsModelFrame(sessionId: String, model: String): String? {
        val trimmed = model.trim()
        if (trimmed.isEmpty() || trimmed.length > 200) return null
        val obj = buildJsonObject {
            put("type", "model")
            put("sessionId", sessionId)
            put("model", trimmed)
        }
        return Json.encodeToString(obj)
    }

    fun encodeWsEffortFrame(sessionId: String, effort: String?): String {
        val trimmed = effort?.trim()?.takeIf { it.isNotEmpty() }
        val obj = buildJsonObject {
            put("type", "effort")
            put("sessionId", sessionId)
            if (trimmed != null) put("effort", trimmed) else put("effort", JsonNull)
        }
        return Json.encodeToString(obj)
    }

    fun encodeWsModeFrame(sessionId: String, mode: String): String? {
        val trimmed = mode.trim()
        if (trimmed.isEmpty() || trimmed.length > 64) return null
        val obj = buildJsonObject {
            put("type", "mode")
            put("sessionId", sessionId)
            put("mode", trimmed)
        }
        return Json.encodeToString(obj)
    }

    fun encodeWsLocalCommandFrame(sessionId: String, name: String, args: String): String? {
        val trimmed = name.trim()
        if (trimmed.isEmpty() || trimmed.length > 128) return null
        val obj = buildJsonObject {
            put("type", "local_command")
            put("sessionId", sessionId)
            put("name", trimmed)
            put("args", args)
        }
        return Json.encodeToString(obj)
    }

    fun encodeWsQueuedPromptFrame(
        sessionId: String,
        promptId: String,
        action: String,
    ): String? {
        if (action != "cancel" && action != "force") return null
        val obj = buildJsonObject {
            put("type", "queued_prompt")
            put("sessionId", sessionId)
            put("promptId", promptId)
            put("action", action)
        }
        return Json.encodeToString(obj)
    }

    fun plannerModelsRequest(
        baseUrlString: String,
        hostId: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return makeGet(baseUrlString, "$prefix/api/planner/models", "application/json", cookieHeader)
    }

    fun plannerProvidersRequest(
        baseUrlString: String,
        hostId: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return makeGet(baseUrlString, "$prefix/api/planner/providers", "application/json", cookieHeader)
    }

    fun plannerUpdateSettingsRequest(
        baseUrlString: String,
        hostId: String?,
        chatId: String,
        patch: NativePlannerChatSettingsPatch,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(chatId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(chatId)
        return makeJsonPatch(
            baseUrlString = baseUrlString,
            path = "$prefix/api/planner/chats/$enc",
            bodyJson = Json.encodeToString(patch.toJsonObject()),
            accept = "application/json",
            cookieHeader = cookieHeader,
        )
    }

    fun agentCommandsRequest(
        baseUrlString: String,
        hostId: String?,
        agentId: String,
        cwd: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val trimmedAgent = agentId.trim()
        if (trimmedAgent.isEmpty() || trimmedAgent.contains('/') || trimmedAgent.contains("..")) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encAgent = FastPathRouteBuilder.encodeSegment(trimmedAgent)
        val query = cwd?.trim()?.takeIf { it.isNotEmpty() }?.let {
            "?cwd=${AttentionInboxRequestBuilder.encodeQueryValue(it)}"
        }.orEmpty()
        return makeGet(baseUrlString, "$prefix/api/agents/$encAgent/commands$query", "application/json", cookieHeader)
    }

    fun agentsListRequest(
        baseUrlString: String,
        hostId: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return makeGet(baseUrlString, "$prefix/api/agents", "application/json", cookieHeader)
    }

    fun resumeSessionRequest(
        baseUrlString: String,
        hostId: String?,
        payload: NativeResumeSessionRequestPayload,
        cookieHeader: String,
    ): HttpRequest? {
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "$prefix/api/sessions",
            bodyJson = Json.encodeToString(payload.toJsonObject()),
            accept = "application/json",
            cookieHeader = cookieHeader,
        )
    }

    fun sessionContinueAfterLimitRequest(
        baseUrlString: String,
        hostId: String?,
        sessionId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(sessionId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(sessionId)
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "$prefix/api/sessions/$enc/continue-after-limit",
            bodyJson = "{}",
            accept = "application/json",
            cookieHeader = cookieHeader,
        )
    }

    fun plannerUndoTurnRequest(
        baseUrlString: String,
        hostId: String?,
        chatId: String,
        turnId: String,
        confirm: Boolean = false,
        cookieHeader: String,
    ): HttpRequest? {
        val trimmedTurn = turnId.trim()
        if (!NativeChromeValidator.isValidOpaqueId(chatId) ||
            trimmedTurn.isEmpty() ||
            trimmedTurn.contains('/') ||
            trimmedTurn.contains("..")
        ) {
            return null
        }
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encChat = FastPathRouteBuilder.encodeSegment(chatId)
        val encTurn = FastPathRouteBuilder.encodeSegment(trimmedTurn)
        val body = buildJsonObject {
            if (confirm) put("confirm", true)
        }
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "$prefix/api/planner/chats/$encChat/turns/$encTurn/undo",
            bodyJson = Json.encodeToString(body),
            accept = "application/json",
            cookieHeader = cookieHeader,
        )
    }

    fun sessionMentionFilesRequest(
        baseUrlString: String,
        hostId: String?,
        sessionId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(sessionId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(sessionId)
        return makeGet(
            baseUrlString,
            "$prefix/api/sessions/$enc/files?recursive=1&limit=${NativeFileMentionLimits.MAX_WORKSPACE_FILES_FETCHED}",
            "application/json",
            cookieHeader,
        )
    }

    fun workspaceMentionFilesRequest(
        baseUrlString: String,
        hostId: String?,
        cwd: String,
        cookieHeader: String,
    ): HttpRequest? {
        val trimmed = cwd.trim()
        if (trimmed.isEmpty()) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encCwd = AttentionInboxRequestBuilder.encodeQueryValue(trimmed)
        return makeGet(
            baseUrlString,
            "$prefix/api/workspaces/files?cwd=$encCwd&recursive=1&limit=${NativeFileMentionLimits.MAX_WORKSPACE_FILES_FETCHED}",
            "application/json",
            cookieHeader,
        )
    }

    fun docWorkspaceMentionFilesRequest(
        baseUrlString: String,
        hostId: String?,
        workspaceId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(workspaceId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(workspaceId)
        return makeGet(baseUrlString, "$prefix/api/doc-workspaces/$enc/files", "application/json", cookieHeader)
    }

    fun plannerClearHistoryRequest(
        baseUrlString: String,
        hostId: String?,
        chatId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(chatId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(chatId)
        return makeDelete(baseUrlString, "$prefix/api/planner/chats/$enc/history", cookieHeader)
    }

    fun plannerCompactRequest(
        baseUrlString: String,
        hostId: String?,
        chatId: String,
        focus: String?,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(chatId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(chatId)
        val body = buildJsonObject {
            val trimmed = focus?.trim()?.takeIf { it.isNotEmpty() }
            if (trimmed != null) put("focus", trimmed) else put("focus", JsonNull)
        }
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "$prefix/api/planner/chats/$enc/compact",
            bodyJson = Json.encodeToString(body),
            accept = "application/json",
            cookieHeader = cookieHeader,
        )
    }

    fun mcpRegistriesRequest(
        baseUrlString: String,
        hostId: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return makeGet(baseUrlString, "$prefix/api/mcp-registries", "application/json", cookieHeader)
    }

    fun stopSessionRequest(
        baseUrlString: String,
        hostId: String?,
        sessionId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(sessionId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(sessionId)
        return makeDelete(baseUrlString, "$prefix/api/sessions/$enc", cookieHeader)
    }

    fun docWorkspacesListRequest(
        baseUrlString: String,
        hostId: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return makeGet(baseUrlString, "$prefix/api/doc-workspaces", "application/json", cookieHeader)
    }

    fun docWorkspaceFilesRequest(
        baseUrlString: String,
        hostId: String?,
        workspaceId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(workspaceId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(workspaceId)
        return makeGet(baseUrlString, "$prefix/api/doc-workspaces/$enc/files", "application/json", cookieHeader)
    }

    fun plannerUpdateDocWorkspaceRequest(
        baseUrlString: String,
        hostId: String?,
        chatId: String,
        docWorkspaceId: String?,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(chatId)) return null
        if (docWorkspaceId != null && !NativeChromeValidator.isValidOpaqueId(docWorkspaceId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(chatId)
        val body = buildJsonObject {
            if (docWorkspaceId != null) {
                put("docWorkspaceId", docWorkspaceId)
            } else {
                put("docWorkspaceId", JsonNull)
            }
        }
        return makeJsonPatch(
            baseUrlString = baseUrlString,
            path = "$prefix/api/planner/chats/$enc",
            bodyJson = Json.encodeToString(body),
            accept = "application/json",
            cookieHeader = cookieHeader,
        )
    }

    fun plannerWorkspacesRequest(
        baseUrlString: String,
        hostId: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return makeGet(baseUrlString, "$prefix/api/planner/workspaces", "application/json", cookieHeader)
    }

    fun geminiLiveSettingsRequest(
        baseUrlString: String,
        hostId: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return makeGet(baseUrlString, "$prefix/api/planner/gemini-live", "application/json", cookieHeader)
    }

    fun plannerSubagentsRequest(
        baseUrlString: String,
        hostId: String?,
        chatId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(chatId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(chatId)
        return makeGet(baseUrlString, "$prefix/api/planner/chats/$enc/subagents", "application/json", cookieHeader)
    }

    fun sessionArtifactsRequest(
        baseUrlString: String,
        hostId: String?,
        sessionId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(sessionId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(sessionId)
        return makeGet(baseUrlString, "$prefix/api/sessions/$enc/artifacts", "application/json", cookieHeader)
    }

    fun plannerArtifactsRequest(
        baseUrlString: String,
        hostId: String?,
        chatId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(chatId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(chatId)
        return makeGet(baseUrlString, "$prefix/api/planner/chats/$enc/artifacts", "application/json", cookieHeader)
    }

    // ---- Prompt History & Inline Autocomplete Requests (PA-460) ----

    fun promptHistoryListRequest(
        baseUrlString: String,
        hostId: String?,
        target: NativePromptHistoryScopeTarget,
        cookieHeader: String,
    ): HttpRequest? {
        if (target.isEmpty) return null
        val params = mutableListOf<String>()
        if (!target.scope.isNullOrEmpty()) {
            params.add("scope=${AttentionInboxRequestBuilder.encodeQueryValue(target.scope)}")
        } else {
            target.sessionId?.takeIf { it.isNotEmpty() }?.let {
                params.add("sessionId=${AttentionInboxRequestBuilder.encodeQueryValue(it)}")
            }
            target.chatId?.takeIf { it.isNotEmpty() }?.let {
                params.add("chatId=${AttentionInboxRequestBuilder.encodeQueryValue(it)}")
            }
            target.projectPath?.takeIf { it.isNotEmpty() }?.let {
                params.add("projectPath=${AttentionInboxRequestBuilder.encodeQueryValue(it)}")
            }
        }
        if (params.isEmpty()) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return makeGet(baseUrlString, "$prefix/api/prompt-history?${params.joinToString("&")}", "application/json", cookieHeader)
    }

    fun recordPromptHistoryRequest(
        baseUrlString: String,
        hostId: String?,
        target: NativePromptHistoryScopeTarget,
        text: String,
        cookieHeader: String,
    ): HttpRequest? {
        val trimmed = text.trim()
        if (trimmed.isEmpty() || target.isEmpty) return null
        val body = buildJsonObject {
            if (!target.scope.isNullOrEmpty()) {
                put("scope", target.scope)
            } else {
                target.sessionId?.takeIf { it.isNotEmpty() }?.let { put("sessionId", it) }
                target.chatId?.takeIf { it.isNotEmpty() }?.let { put("chatId", it) }
                target.projectPath?.takeIf { it.isNotEmpty() }?.let { put("projectPath", it) }
            }
            put("text", trimmed)
        }
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return makeJsonPost(baseUrlString, "$prefix/api/prompt-history", Json.encodeToString(body), "application/json", cookieHeader)
    }

    fun deletePromptHistoryRequest(
        baseUrlString: String,
        hostId: String?,
        entryId: Long,
        cookieHeader: String,
    ): HttpRequest? {
        if (entryId <= 0L) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return makeDelete(baseUrlString, "$prefix/api/prompt-history/$entryId", cookieHeader)
    }

    fun promptVocabularyRequest(
        baseUrlString: String,
        hostId: String?,
        sessionId: String?,
        projectPath: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val query = when {
            !sessionId.isNullOrEmpty() -> "sessionId=${AttentionInboxRequestBuilder.encodeQueryValue(sessionId)}"
            !projectPath.isNullOrEmpty() -> "projectPath=${AttentionInboxRequestBuilder.encodeQueryValue(projectPath)}"
            else -> return null
        }
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return makeGet(baseUrlString, "$prefix/api/prompt-history/vocabulary?$query", "application/json", cookieHeader)
    }

    fun plannerSettingsRequest(
        baseUrlString: String,
        hostId: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return makeGet(baseUrlString, "$prefix/api/planner/settings", "application/json", cookieHeader)
    }

    fun completePromptRequest(
        baseUrlString: String,
        hostId: String?,
        payload: NativePromptCompletionRequest,
        cookieHeader: String,
    ): HttpRequest? {
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "$prefix/api/complete",
            bodyJson = Json.encodeToString(payload.toJsonObject()),
            accept = "application/json",
            cookieHeader = cookieHeader,
        )
    }

    fun autocompleteMetricsRequest(
        baseUrlString: String,
        hostId: String?,
        events: List<NativeAutocompleteMetricEventInput>,
        cookieHeader: String,
    ): HttpRequest? {
        if (events.isEmpty()) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "$prefix/api/autocomplete/metrics",
            bodyJson = NativeAutocompleteMetricEventInput.encodeBatchJson(events),
            accept = "application/json",
            cookieHeader = cookieHeader,
        )
    }

    private fun makeJsonPatch(
        baseUrlString: String,
        path: String,
        bodyJson: String,
        accept: String,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: Exception) {
            return null
        }
        val origin = Origin.fromUrlString(normalized) ?: return null
        return HttpRequest(
            url = "$normalized$path",
            method = "PATCH",
            headers = mapOf(
                "Content-Type" to "application/json; charset=utf-8",
                "Accept" to accept,
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = bodyJson.toByteArray(Charsets.UTF_8),
        )
    }

    private fun makeDelete(
        baseUrlString: String,
        path: String,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: Exception) {
            return null
        }
        val origin = Origin.fromUrlString(normalized) ?: return null
        return HttpRequest(
            url = "$normalized$path",
            method = "DELETE",
            headers = mapOf(
                "Accept" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
        )
    }

    private fun makeGet(
        baseUrlString: String,
        path: String,
        accept: String,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: Exception) {
            return null
        }
        return HttpRequest(
            url = "$normalized$path",
            method = "GET",
            headers = mapOf(
                "Accept" to accept,
                "Cookie" to cookieHeader,
            ),
        )
    }

    private fun makeJsonPost(
        baseUrlString: String,
        path: String,
        bodyJson: String,
        accept: String,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: Exception) {
            return null
        }
        val origin = Origin.fromUrlString(normalized) ?: return null
        return HttpRequest(
            url = "$normalized$path",
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json; charset=utf-8",
                "Accept" to accept,
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = bodyJson.toByteArray(Charsets.UTF_8),
        )
    }
}

// ---- Live Structured Session Connection & WebSocket Factory Seam ----

interface NativeStructuredSessionSocket {
    suspend fun sendPrompt(text: String, attachmentIds: List<String> = emptyList())
    suspend fun sendInterrupt()
    suspend fun sendModel(model: String) {}
    suspend fun sendEffort(effort: String?) {}
    suspend fun sendMode(mode: String) {}
    suspend fun sendLocalCommand(name: String, args: String) {}
    suspend fun sendPermission(
        requestId: String,
        choice: NativeChatApprovalChoice,
        message: String? = null,
        answer: NativeChatQuestionAnswer? = null,
    ) {}
    suspend fun sendQueuedPromptAction(promptId: String, action: String) {}
    fun close()
}

fun interface NativeStructuredWebSocketFactory {
    fun connect(
        wsUrl: String,
        cookieHeader: String,
        originGuard: OriginGuard,
        sessionId: String,
        afterSeq: Int?,
        epoch: String?,
        onFrame: (NativeStructuredWSFrame) -> Unit,
        onClosed: (NativeChatError?) -> Unit,
    ): NativeStructuredSessionSocket
}

// ---- Service Contract & Cookie-Authenticated Client ----

interface NativeChatService {
    suspend fun fetchHistory(
        profile: ServerProfile,
        target: FastPathTargetSelection,
    ): List<NativeChatEvent>

    suspend fun fetchHistory(
        profile: ServerProfile,
        target: FastPathTargetSelection,
        historyWindow: NativeChatHistoryWindow?,
    ): List<NativeChatEvent> = fetchHistory(profile, target)

    suspend fun fetchHistoryWithMetadata(
        profile: ServerProfile,
        target: FastPathTargetSelection,
        historyWindow: NativeChatHistoryWindow? = null,
    ): ParsedHistoryResponse = ParsedHistoryResponse(
        events = fetchHistory(profile, target, historyWindow),
    )

    suspend fun fetchTargetMetadata(
        profile: ServerProfile,
        target: FastPathTargetSelection,
    ): NativeChatTargetMetadata? = null

    suspend fun fetchFullTargetMetadata(
        profile: ServerProfile,
        target: FastPathTargetSelection,
    ): NativeChatFullTargetMetadata? = fetchTargetMetadata(profile, target)?.let {
        NativeChatFullTargetMetadata(skipApprovalsEnabled = it.skipApprovalsEnabled)
    }

    suspend fun fetchPlannerModelsAndProviders(
        profile: ServerProfile,
        hostId: String?,
    ): List<NativeChatModelInfo> = emptyList()

    suspend fun updatePlannerChatSettings(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
        patch: NativePlannerChatSettingsPatch,
    ): NativeChatPlannerMetadata? = null

    suspend fun fetchAgentCommands(
        profile: ServerProfile,
        agentId: String,
        cwd: String?,
        hostId: String?,
    ): NativeCachedAgentCommands = NativeCachedAgentCommands.EMPTY

    suspend fun fetchAgentsCatalog(
        profile: ServerProfile,
        hostId: String?,
    ): List<NativeResumeAgentInfo> = emptyList()

    suspend fun resumeSession(
        profile: ServerProfile,
        hostId: String?,
        payload: NativeResumeSessionRequestPayload,
    ): NativeChatSessionMetadata {
        throw NativeChatError.NotConfigured
    }

    suspend fun fetchMentionableWorkspaceFiles(
        profile: ServerProfile,
        target: FastPathTargetSelection,
        cwd: String?,
        docWorkspaceId: String?,
    ): List<String> = emptyList()

    suspend fun undoPlannerTurn(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
        turnId: String,
        confirm: Boolean = false,
    ): NativeTurnUndoResponse {
        throw NativeChatError.NotConfigured
    }

    suspend fun scheduleContinueAfterLimit(
        profile: ServerProfile,
        sessionId: String,
        hostId: String?,
    ) {}

    suspend fun clearPlannerChatHistory(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
    ) {}

    suspend fun compactPlannerChat(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
        focus: String?,
    ): NativePlannerCompactResult = NativePlannerCompactResult(compacted = false, message = "Not supported.")

    suspend fun fetchMcpRegistriesSummary(
        profile: ServerProfile,
        hostId: String?,
    ): String = "No MCP servers configured."

    suspend fun stopSession(
        profile: ServerProfile,
        sessionId: String,
        hostId: String?,
    ) {}

    suspend fun fetchDocWorkspaces(
        profile: ServerProfile,
        hostId: String?,
    ): List<NativeChatAttachedDocWorkspace> = emptyList()

    suspend fun fetchDocWorkspaceFileCount(
        profile: ServerProfile,
        workspaceId: String,
        hostId: String?,
    ): Pair<NativeChatAttachedDocWorkspace?, Int> = null to 0

    suspend fun updatePlannerChatDocWorkspace(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
        docWorkspaceId: String?,
    ): NativeChatPlannerMetadata? = null

    suspend fun fetchGeminiLiveStatus(
        profile: ServerProfile,
        hostId: String?,
        workspaceId: String?,
    ): NativeChatGeminiLiveStatus = NativeChatGeminiLiveStatus.DEFAULT

    suspend fun fetchPlannerSubagents(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
    ): List<NativeChatBackgroundTaskItem> = emptyList()

    suspend fun fetchArtifactsSummary(
        profile: ServerProfile,
        target: FastPathTargetSelection,
    ): NativeChatSessionArtifactsSummary = NativeChatSessionArtifactsSummary.EMPTY

    suspend fun subscribePlannerEvents(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
        onEvent: (NativeChatEvent) -> Unit,
    )

    suspend fun sendPlannerMessage(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
        content: String,
        attachmentIds: List<String> = emptyList(),
        onEvent: (NativeChatEvent) -> Unit,
    )

    suspend fun queuePlannerMessage(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
        content: String,
        attachmentIds: List<String> = emptyList(),
    ): Int

    suspend fun fetchPlannerQueuedPrompts(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
    ): List<NativeQueuedPromptSummary> = emptyList()

    suspend fun queuePlannerMessageWithSnapshot(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
        content: String,
        attachmentIds: List<String> = emptyList(),
    ): List<NativeQueuedPromptSummary> {
        queuePlannerMessage(
            profile = profile,
            chatId = chatId,
            hostId = hostId,
            content = content,
            attachmentIds = attachmentIds,
        )
        return listOf(
            NativeQueuedPromptSummary(
                id = "q-${UUID.randomUUID()}",
                text = content,
                hasImage = false,
                attachmentNames = attachmentIds,
                createdAtMs = System.currentTimeMillis(),
            ),
        )
    }

    suspend fun cancelPlannerQueuedPrompt(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
        promptId: String,
    ) {}

    suspend fun cancelSessionQueuedPrompt(
        profile: ServerProfile,
        sessionId: String,
        hostId: String?,
        promptId: String,
    ) {}

    suspend fun resolvePlannerApproval(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
        approvalId: String,
        choice: NativeChatApprovalChoice,
        onEvent: (NativeChatEvent) -> Unit,
    )

    suspend fun interruptPlannerChat(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
    )

    suspend fun resolveSessionPermission(
        profile: ServerProfile,
        sessionId: String,
        hostId: String?,
        requestId: String,
        choice: NativeChatApprovalChoice,
    )

    suspend fun connectStructuredSession(
        profile: ServerProfile,
        sessionId: String,
        hostId: String?,
        afterSeq: Int?,
        epoch: String?,
        onFrame: (NativeStructuredWSFrame) -> Unit,
        onClosed: (NativeChatError?) -> Unit,
    ): NativeStructuredSessionSocket

    suspend fun uploadAttachment(
        profile: ServerProfile,
        hostId: String?,
        fileName: String,
        mimeType: String,
        bytes: ByteArray,
    ): String

    suspend fun markRead(
        profile: ServerProfile,
        target: FastPathTargetSelection,
    )

    suspend fun fetchPromptHistory(
        profile: ServerProfile,
        hostId: String?,
        target: NativePromptHistoryScopeTarget,
    ): List<NativePromptHistoryEntry> = emptyList()

    suspend fun recordPromptHistory(
        profile: ServerProfile,
        hostId: String?,
        target: NativePromptHistoryScopeTarget,
        text: String,
    ): NativePromptHistoryEntry? = null

    suspend fun deletePromptHistoryEntry(
        profile: ServerProfile,
        hostId: String?,
        entryId: Long,
    ) {}

    suspend fun fetchPromptVocabulary(
        profile: ServerProfile,
        hostId: String?,
        sessionId: String?,
        projectPath: String?,
    ): NativePromptVocabularyResponse = NativePromptVocabularyResponse.EMPTY

    suspend fun fetchAutocompleteSettings(
        profile: ServerProfile,
        hostId: String?,
    ): NativePlannerAutocompleteSettings = NativePlannerAutocompleteSettings.DISABLED

    suspend fun completePrompt(
        profile: ServerProfile,
        hostId: String?,
        request: NativePromptCompletionRequest,
    ): NativePromptCompletionResponse = NativePromptCompletionResponse.EMPTY

    suspend fun postAutocompleteMetrics(
        profile: ServerProfile,
        hostId: String?,
        events: List<NativeAutocompleteMetricEventInput>,
    ) {}
}

/**
 * Origin-scoped, cookie-authenticated streaming chat client for both Pocket Agent chats
 * (HTTP + SSE) and structured coding sessions (HTTP history + WebSocket `/api/ws?v=21`).
 */
class NativeChatClient(
    private val transport: HeadlessHttpTransport,
    private val webSocketFactory: NativeStructuredWebSocketFactory,
    private val cookieHeaderProvider: (Origin) -> String?,
) : NativeChatService {

    private val json = Json { ignoreUnknownKeys = true; isLenient = true }

    override suspend fun fetchHistory(
        profile: ServerProfile,
        target: FastPathTargetSelection,
    ): List<NativeChatEvent> = fetchHistory(profile = profile, target = target, historyWindow = null)

    override suspend fun fetchHistory(
        profile: ServerProfile,
        target: FastPathTargetSelection,
        historyWindow: NativeChatHistoryWindow?,
    ): List<NativeChatEvent> = fetchHistoryWithMetadata(profile, target, historyWindow).events

    override suspend fun fetchHistoryWithMetadata(
        profile: ServerProfile,
        target: FastPathTargetSelection,
        historyWindow: NativeChatHistoryWindow?,
    ): ParsedHistoryResponse {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = when (target) {
            is FastPathTargetSelection.PlannerChat -> NativeChatRequestBuilder.plannerHistoryRequest(
                baseUrlString = normalized,
                hostId = target.hostId,
                chatId = target.chatId,
                cookieHeader = cookieHeader,
            )

            is FastPathTargetSelection.CodingSession -> NativeChatRequestBuilder.sessionHistoryRequest(
                baseUrlString = normalized,
                hostId = target.hostId,
                sessionId = target.sessionId,
                cookieHeader = cookieHeader,
                historyWindow = historyWindow,
            )

            is FastPathTargetSelection.Conversation -> NativeChatRequestBuilder.conversationHistoryRequest(
                baseUrlString = normalized,
                hostId = target.hostId,
                conversationId = target.conversationId,
                cookieHeader = cookieHeader,
                historyWindow = historyWindow,
            )

            is FastPathTargetSelection.NotesVault,
            is FastPathTargetSelection.DocWorkspace,
            is FastPathTargetSelection.TerminalSession,
            -> null
        } ?: throw NativeChatError.NotConfigured

        val resp = performData(req, originGuard)
        return NativeChatEventParser.parseHistoryResponseWithMetadata(resp.body.toString(Charsets.UTF_8))
    }

    override suspend fun fetchTargetMetadata(
        profile: ServerProfile,
        target: FastPathTargetSelection,
    ): NativeChatTargetMetadata? = fetchFullTargetMetadata(profile, target)?.let { full ->
        val hasExplicitFlag = when (target) {
            is FastPathTargetSelection.CodingSession ->
                full.sessionMetadata?.skipPermissionsEnabled != null || full.skipApprovalsEnabled
            is FastPathTargetSelection.PlannerChat ->
                full.plannerMetadata?.skipToolApprovalsEnabled != null || full.skipApprovalsEnabled
            else -> false
        }
        if (hasExplicitFlag) NativeChatTargetMetadata(skipApprovalsEnabled = full.skipApprovalsEnabled) else null
    }

    override suspend fun fetchFullTargetMetadata(
        profile: ServerProfile,
        target: FastPathTargetSelection,
    ): NativeChatFullTargetMetadata? {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = when (target) {
            is FastPathTargetSelection.CodingSession -> NativeChatRequestBuilder.sessionDetailsRequest(
                baseUrlString = normalized,
                hostId = target.hostId,
                sessionId = target.sessionId,
                cookieHeader = cookieHeader,
            )

            is FastPathTargetSelection.PlannerChat -> NativeChatRequestBuilder.plannerChatDetailsRequest(
                baseUrlString = normalized,
                hostId = target.hostId,
                chatId = target.chatId,
                cookieHeader = cookieHeader,
            )

            else -> return null
        } ?: return null

        val resp = try {
            performData(req, originGuard)
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeChatError) {
            when (err) {
                NativeChatError.Unauthorized,
                NativeChatError.CrossOriginRedirectRefused,
                -> throw err
                else -> return null
            }
        } catch (_: Exception) {
            return null
        }

        val root = try {
            json.parseToJsonElement(resp.body.toString(Charsets.UTF_8)) as? JsonObject
        } catch (_: Exception) {
            null
        } ?: return null

        return when (target) {
            is FastPathTargetSelection.CodingSession -> {
                val sessionObj = (root["session"] as? JsonObject) ?: root
                val parsed = NativeChatSessionMetadata.parse(sessionObj)
                val skipFlag = (sessionObj["skipPermissionsEnabled"] as? JsonPrimitive)?.booleanOrNull
                    ?: parsed?.skipPermissionsEnabled
                if (skipFlag == null && parsed == null) {
                    null
                } else {
                    NativeChatFullTargetMetadata(
                        skipApprovalsEnabled = skipFlag ?: false,
                        sessionMetadata = parsed,
                    )
                }
            }

            is FastPathTargetSelection.PlannerChat -> {
                val chatObj = (root["chat"] as? JsonObject) ?: root
                val parsed = NativeChatPlannerMetadata.parse(chatObj)
                val skipFlag = (chatObj["skipToolApprovalsEnabled"] as? JsonPrimitive)?.booleanOrNull
                    ?: parsed?.skipToolApprovalsEnabled
                if (skipFlag == null && parsed == null) {
                    null
                } else {
                    NativeChatFullTargetMetadata(
                        skipApprovalsEnabled = skipFlag ?: false,
                        plannerMetadata = parsed,
                    )
                }
            }
        }
    }

    override suspend fun fetchPlannerModelsAndProviders(
        profile: ServerProfile,
        hostId: String?,
    ): List<NativeChatModelInfo> {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val modelsReq = NativeChatRequestBuilder.plannerModelsRequest(normalized, hostId, cookieHeader)
            ?: return emptyList()
        val providersReq = NativeChatRequestBuilder.plannerProvidersRequest(normalized, hostId, cookieHeader)

        val modelsResp = performData(modelsReq, originGuard)
        val modelsRoot = try {
            json.parseToJsonElement(modelsResp.body.toString(Charsets.UTF_8)) as? JsonObject
        } catch (_: Exception) {
            null
        }
        val modelItems = (modelsRoot?.get("models") as? JsonArray)
            ?.mapNotNull { (it as? JsonObject)?.let { m -> NativePlannerModelCatalogItem.parse(m) } }
            .orEmpty()

        val providerItems = if (providersReq != null) {
            try {
                val provResp = performData(providersReq, originGuard)
                val provRoot = json.parseToJsonElement(provResp.body.toString(Charsets.UTF_8)) as? JsonObject
                (provRoot?.get("providers") as? JsonArray)
                    ?.mapNotNull { (it as? JsonObject)?.let { p -> NativePlannerProviderCatalogItem.parse(p) } }
                    .orEmpty()
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: Exception) {
                emptyList()
            }
        } else {
            emptyList()
        }

        return NativePlannerModelMapper.toModelInfos(models = modelItems, providers = providerItems)
    }

    override suspend fun updatePlannerChatSettings(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
        patch: NativePlannerChatSettingsPatch,
    ): NativeChatPlannerMetadata? {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.plannerUpdateSettingsRequest(
            baseUrlString = normalized,
            hostId = hostId,
            chatId = chatId,
            patch = patch,
            cookieHeader = cookieHeader,
        ) ?: throw NativeChatError.NotConfigured
        val resp = performData(req, originGuard)
        val root = try {
            json.parseToJsonElement(resp.body.toString(Charsets.UTF_8)) as? JsonObject
        } catch (_: Exception) {
            null
        } ?: return null
        val chatObj = (root["chat"] as? JsonObject) ?: root
        return NativeChatPlannerMetadata.parse(chatObj)
    }

    override suspend fun fetchAgentCommands(
        profile: ServerProfile,
        agentId: String,
        cwd: String?,
        hostId: String?,
    ): NativeCachedAgentCommands {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.agentCommandsRequest(
            baseUrlString = normalized,
            hostId = hostId,
            agentId = agentId,
            cwd = cwd,
            cookieHeader = cookieHeader,
        ) ?: return NativeCachedAgentCommands.EMPTY
        val resp = performData(req, originGuard)
        return NativeCachedAgentCommands.parse(resp.body.toString(Charsets.UTF_8))
    }

    override suspend fun fetchAgentsCatalog(
        profile: ServerProfile,
        hostId: String?,
    ): List<NativeResumeAgentInfo> {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.agentsListRequest(normalized, hostId, cookieHeader)
            ?: return emptyList()
        val resp = performData(req, originGuard)
        return NativeResumeAgentInfo.parseList(resp.body.toString(Charsets.UTF_8))
    }

    override suspend fun resumeSession(
        profile: ServerProfile,
        hostId: String?,
        payload: NativeResumeSessionRequestPayload,
    ): NativeChatSessionMetadata {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.resumeSessionRequest(
            baseUrlString = normalized,
            hostId = hostId,
            payload = payload,
            cookieHeader = cookieHeader,
        ) ?: throw NativeChatError.NotConfigured
        val resp = performData(req, originGuard)
        val root = try {
            json.parseToJsonElement(resp.body.toString(Charsets.UTF_8)) as? JsonObject
        } catch (_: Exception) {
            null
        } ?: throw NativeChatError.ServerError(200, "Invalid resume session response.")
        val sessionObj = (root["session"] as? JsonObject) ?: root
        return NativeChatSessionMetadata.parse(sessionObj)
            ?: throw NativeChatError.ServerError(200, "Resume response missing session id.")
    }

    override suspend fun fetchMentionableWorkspaceFiles(
        profile: ServerProfile,
        target: FastPathTargetSelection,
        cwd: String?,
        docWorkspaceId: String?,
    ): List<String> {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        when (target) {
            is FastPathTargetSelection.PlannerChat -> {
                val wsId = docWorkspaceId?.trim()?.takeIf { it.isNotEmpty() } ?: return emptyList()
                val req = NativeChatRequestBuilder.docWorkspaceMentionFilesRequest(
                    baseUrlString = normalized,
                    hostId = target.hostId,
                    workspaceId = wsId,
                    cookieHeader = cookieHeader,
                ) ?: return emptyList()
                val resp = performData(req, originGuard)
                val root = try {
                    json.parseToJsonElement(resp.body.toString(Charsets.UTF_8)) as? JsonObject
                } catch (_: Exception) {
                    null
                }
                val rawEntries = (root?.get("files") as? JsonArray ?: root?.get("entries") as? JsonArray)
                    ?.mapNotNull { it as? JsonObject }
                    .orEmpty()
                return NativeFileMentionEngine.sanitizeDocWorkspaceFilePaths(rawEntries)
            }

            is FastPathTargetSelection.CodingSession -> {
                val req = NativeChatRequestBuilder.sessionMentionFilesRequest(
                    baseUrlString = normalized,
                    hostId = target.hostId,
                    sessionId = target.sessionId,
                    cookieHeader = cookieHeader,
                ) ?: return emptyList()
                val resp = performData(req, originGuard)
                val dto = try {
                    json.decodeFromString(
                        WorkspaceFileListResponseDto.serializer(),
                        resp.body.toString(Charsets.UTF_8),
                    )
                } catch (_: Exception) {
                    null
                } ?: return emptyList()
                return NativeFileMentionEngine.sanitizeWorkspaceFileList(dto.entries)
            }

            is FastPathTargetSelection.Conversation -> {
                val dir = cwd?.trim()?.takeIf { it.isNotEmpty() } ?: target.cwd?.trim()?.takeIf { it.isNotEmpty() }
                    ?: return emptyList()
                val req = NativeChatRequestBuilder.workspaceMentionFilesRequest(
                    baseUrlString = normalized,
                    hostId = target.hostId,
                    cwd = dir,
                    cookieHeader = cookieHeader,
                ) ?: return emptyList()
                val resp = performData(req, originGuard)
                val dto = try {
                    json.decodeFromString(
                        WorkspaceFileListResponseDto.serializer(),
                        resp.body.toString(Charsets.UTF_8),
                    )
                } catch (_: Exception) {
                    null
                } ?: return emptyList()
                return NativeFileMentionEngine.sanitizeWorkspaceFileList(dto.entries)
            }

            else -> return emptyList()
        }
    }

    override suspend fun undoPlannerTurn(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
        turnId: String,
        confirm: Boolean,
    ): NativeTurnUndoResponse {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.plannerUndoTurnRequest(
            baseUrlString = normalized,
            hostId = hostId,
            chatId = chatId,
            turnId = turnId,
            confirm = confirm,
            cookieHeader = cookieHeader,
        ) ?: throw NativeChatError.NotConfigured
        val resp = performData(req, originGuard)
        return NativeTurnUndoResponse.parse(resp.body.toString(Charsets.UTF_8))
    }

    override suspend fun scheduleContinueAfterLimit(
        profile: ServerProfile,
        sessionId: String,
        hostId: String?,
    ) {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.sessionContinueAfterLimitRequest(
            baseUrlString = normalized,
            hostId = hostId,
            sessionId = sessionId,
            cookieHeader = cookieHeader,
        ) ?: throw NativeChatError.NotConfigured
        performData(req, originGuard)
    }

    override suspend fun clearPlannerChatHistory(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
    ) {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.plannerClearHistoryRequest(
            baseUrlString = normalized,
            hostId = hostId,
            chatId = chatId,
            cookieHeader = cookieHeader,
        ) ?: throw NativeChatError.NotConfigured
        performData(req, originGuard)
    }

    override suspend fun compactPlannerChat(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
        focus: String?,
    ): NativePlannerCompactResult {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.plannerCompactRequest(
            baseUrlString = normalized,
            hostId = hostId,
            chatId = chatId,
            focus = focus,
            cookieHeader = cookieHeader,
        ) ?: throw NativeChatError.NotConfigured
        val resp = performData(req, originGuard)
        val root = try {
            json.parseToJsonElement(resp.body.toString(Charsets.UTF_8)) as? JsonObject
        } catch (_: Exception) {
            null
        }
        val compacted = (root?.get("compacted") as? JsonPrimitive)?.booleanOrNull ?: true
        val message = (root?.get("message") as? JsonPrimitive)?.contentOrNull
            ?: if (compacted) "Conversation compacted." else "Nothing to compact."
        return NativePlannerCompactResult(compacted = compacted, message = message)
    }

    override suspend fun fetchMcpRegistriesSummary(
        profile: ServerProfile,
        hostId: String?,
    ): String {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.mcpRegistriesRequest(normalized, hostId, cookieHeader)
            ?: throw NativeChatError.NotConfigured
        val resp = performData(req, originGuard)
        val root = try {
            json.parseToJsonElement(resp.body.toString(Charsets.UTF_8)) as? JsonObject
        } catch (_: Exception) {
            null
        } ?: return "No MCP servers configured."
        val registries = (root["registries"] as? JsonArray ?: root["servers"] as? JsonArray)
            ?.mapNotNull { it as? JsonObject }
            .orEmpty()
        if (registries.isEmpty()) return "No MCP servers configured."
        return registries.joinToString("\n") { reg ->
            val name = (reg["name"] as? JsonPrimitive)?.contentOrNull
                ?: (reg["id"] as? JsonPrimitive)?.contentOrNull
                ?: "MCP"
            val enabled = (reg["enabled"] as? JsonPrimitive)?.booleanOrNull ?: true
            val tools = (reg["tools"] as? JsonArray)?.size
            val suffix = buildString {
                if (!enabled) append(" (disabled)")
                if (tools != null) append(" — $tools tools")
            }
            "• $name$suffix"
        }
    }

    override suspend fun stopSession(
        profile: ServerProfile,
        sessionId: String,
        hostId: String?,
    ) {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.stopSessionRequest(
            baseUrlString = normalized,
            hostId = hostId,
            sessionId = sessionId,
            cookieHeader = cookieHeader,
        ) ?: throw NativeChatError.NotConfigured
        performData(req, originGuard)
    }

    override suspend fun fetchDocWorkspaces(
        profile: ServerProfile,
        hostId: String?,
    ): List<NativeChatAttachedDocWorkspace> {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.docWorkspacesListRequest(normalized, hostId, cookieHeader)
            ?: return emptyList()
        val resp = performData(req, originGuard)
        val root = try {
            json.parseToJsonElement(resp.body.toString(Charsets.UTF_8)) as? JsonObject
        } catch (_: Exception) {
            null
        } ?: return emptyList()
        return (root["workspaces"] as? JsonArray)
            ?.mapNotNull { (it as? JsonObject)?.let { w -> NativeChatAttachedDocWorkspace.parse(w) } }
            .orEmpty()
    }

    override suspend fun fetchDocWorkspaceFileCount(
        profile: ServerProfile,
        workspaceId: String,
        hostId: String?,
    ): Pair<NativeChatAttachedDocWorkspace?, Int> {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.docWorkspaceFilesRequest(
            baseUrlString = normalized,
            hostId = hostId,
            workspaceId = workspaceId,
            cookieHeader = cookieHeader,
        ) ?: return null to 0
        return try {
            val resp = performData(req, originGuard)
            val root = try {
                json.parseToJsonElement(resp.body.toString(Charsets.UTF_8)) as? JsonObject
            } catch (_: Exception) {
                null
            } ?: return null to 0
            val ws = (root["workspace"] as? JsonObject)?.let { NativeChatAttachedDocWorkspace.parse(it) }
            val entries = (root["entries"] as? JsonArray).orEmpty()
            val fileCount = entries.count { elem ->
                ((elem as? JsonObject)?.get("isDir") as? JsonPrimitive)?.booleanOrNull != true
            }
            ws to fileCount
        } catch (_: NativeChatError.NotFound) {
            null to 0
        }
    }

    override suspend fun updatePlannerChatDocWorkspace(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
        docWorkspaceId: String?,
    ): NativeChatPlannerMetadata? {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.plannerUpdateDocWorkspaceRequest(
            baseUrlString = normalized,
            hostId = hostId,
            chatId = chatId,
            docWorkspaceId = docWorkspaceId,
            cookieHeader = cookieHeader,
        ) ?: throw NativeChatError.NotConfigured
        val resp = performData(req, originGuard)
        val root = try {
            json.parseToJsonElement(resp.body.toString(Charsets.UTF_8)) as? JsonObject
        } catch (_: Exception) {
            null
        } ?: return null
        val chatObj = (root["chat"] as? JsonObject) ?: root
        return NativeChatPlannerMetadata.parse(chatObj)
    }

    override suspend fun fetchGeminiLiveStatus(
        profile: ServerProfile,
        hostId: String?,
        workspaceId: String?,
    ): NativeChatGeminiLiveStatus {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        var selectedForAgent = false
        if (!workspaceId.isNullOrBlank()) {
            val wsReq = NativeChatRequestBuilder.plannerWorkspacesRequest(normalized, hostId, cookieHeader)
            if (wsReq != null) {
                val wsRoot = runCatching {
                    val resp = performData(wsReq, originGuard)
                    json.parseToJsonElement(resp.body.toString(Charsets.UTF_8)) as? JsonObject
                }.getOrNull()
                val workspaces = wsRoot?.get("workspaces") as? JsonArray
                val matched = workspaces?.firstOrNull { elem ->
                    ((elem as? JsonObject)?.get("id") as? JsonPrimitive)?.contentOrNull == workspaceId
                } as? JsonObject
                selectedForAgent = (matched?.get("liveProvider") as? JsonPrimitive)?.contentOrNull == "gemini-live"
            }
        }
        var serverAvailable = false
        val geminiReq = NativeChatRequestBuilder.geminiLiveSettingsRequest(normalized, hostId, cookieHeader)
        if (geminiReq != null) {
            val gRoot = runCatching {
                val resp = performData(geminiReq, originGuard)
                json.parseToJsonElement(resp.body.toString(Charsets.UTF_8)) as? JsonObject
            }.getOrNull()
            serverAvailable = (gRoot?.get("available") as? JsonPrimitive)?.booleanOrNull == true
        }
        return NativeChatGeminiLiveStatus(
            selectedForAgent = selectedForAgent,
            serverAvailable = serverAvailable,
        )
    }

    override suspend fun fetchPlannerSubagents(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
    ): List<NativeChatBackgroundTaskItem> {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.plannerSubagentsRequest(normalized, hostId, chatId, cookieHeader)
            ?: return emptyList()
        val resp = try {
            performData(req, originGuard)
        } catch (_: NativeChatError.NotFound) {
            return emptyList()
        }
        val root = try {
            json.parseToJsonElement(resp.body.toString(Charsets.UTF_8)) as? JsonObject
        } catch (_: Exception) {
            null
        } ?: return emptyList()
        val out = mutableListOf<NativeChatBackgroundTaskItem>()
        val sessions = root["sessions"] as? JsonArray
        sessions?.forEach { elem ->
            val obj = elem as? JsonObject ?: return@forEach
            val sid = (obj["id"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return@forEach
            val title = (obj["title"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() }
                ?: (obj["agentDisplayName"] as? JsonPrimitive)?.contentOrNull
                ?: "Subagent"
            val agentDisplay = (obj["agentDisplayName"] as? JsonPrimitive)?.contentOrNull
                ?: (obj["agent"] as? JsonPrimitive)?.contentOrNull
                ?: "Agent"
            val status = (obj["status"] as? JsonPrimitive)?.contentOrNull ?: "running"
            val running = status == "running" || status == "starting" ||
                (obj["busy"] as? JsonPrimitive)?.booleanOrNull == true
            val cwd = (obj["cwd"] as? JsonPrimitive)?.contentOrNull
            val skip = (obj["skipPermissionsEnabled"] as? JsonPrimitive)?.booleanOrNull == true
            val itemHost = (obj["hostId"] as? JsonPrimitive)?.contentOrNull ?: hostId
            out.add(
                NativeChatBackgroundTaskItem.SubagentSession(
                    id = "sub-sess:$sid",
                    sessionId = sid,
                    title = title,
                    subtitle = "$agentDisplay · ${if (running) "Running" else status}",
                    isRunning = running,
                    hostId = itemHost,
                    cwd = cwd,
                    agentDisplayName = agentDisplay,
                    skipPermissionsEnabled = skip,
                ),
            )
        }
        val chats = root["chats"] as? JsonArray
        chats?.forEach { elem ->
            val obj = elem as? JsonObject ?: return@forEach
            val cid = (obj["id"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return@forEach
            val title = (obj["title"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() }
                ?: (obj["workspaceName"] as? JsonPrimitive)?.contentOrNull
                ?: "Subagent Chat"
            val wsName = (obj["workspaceName"] as? JsonPrimitive)?.contentOrNull ?: "Pocket Agent"
            val running = (obj["busy"] as? JsonPrimitive)?.booleanOrNull == true
            val skip = (obj["skipToolApprovalsEnabled"] as? JsonPrimitive)?.booleanOrNull == true
            val itemHost = (obj["hostId"] as? JsonPrimitive)?.contentOrNull ?: hostId
            out.add(
                NativeChatBackgroundTaskItem.SubagentChat(
                    id = "sub-chat:$cid",
                    chatId = cid,
                    title = title,
                    subtitle = "$wsName · ${if (running) "Running" else "Idle"}",
                    isRunning = running,
                    hostId = itemHost,
                    workspaceName = wsName,
                    skipToolApprovalsEnabled = skip,
                ),
            )
        }
        return out
    }

    override suspend fun fetchArtifactsSummary(
        profile: ServerProfile,
        target: FastPathTargetSelection,
    ): NativeChatSessionArtifactsSummary {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = when (target) {
            is FastPathTargetSelection.CodingSession ->
                NativeChatRequestBuilder.sessionArtifactsRequest(normalized, target.hostId, target.sessionId, cookieHeader)
            is FastPathTargetSelection.PlannerChat ->
                NativeChatRequestBuilder.plannerArtifactsRequest(normalized, target.hostId, target.chatId, cookieHeader)
            else -> null
        } ?: return NativeChatSessionArtifactsSummary.EMPTY
        val resp = performData(req, originGuard)
        val root = try {
            json.parseToJsonElement(resp.body.toString(Charsets.UTF_8)) as? JsonObject
        } catch (_: Exception) {
            null
        } ?: return NativeChatSessionArtifactsSummary.EMPTY
        val supported = (root["supported"] as? JsonPrimitive)?.booleanOrNull ?: true
        val items = (root["artifacts"] as? JsonArray ?: root["items"] as? JsonArray).orEmpty()
        val primaryCount = items.count { entry ->
            ((entry as? JsonObject)?.get("primary") as? JsonPrimitive)?.booleanOrNull == true
        }
        return NativeChatSessionArtifactsSummary(
            supported = supported,
            totalCount = items.size,
            primaryCount = primaryCount,
        )
    }

    override suspend fun subscribePlannerEvents(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
        onEvent: (NativeChatEvent) -> Unit,
    ) {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.plannerEventsRequest(
            baseUrlString = normalized,
            hostId = hostId,
            chatId = chatId,
            cookieHeader = cookieHeader,
        ) ?: throw NativeChatError.NotConfigured
        streamSse(req, originGuard, NativeChatProtocolConstants.MAX_SSE_OBSERVER_BYTES, onEvent)
    }

    override suspend fun sendPlannerMessage(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
        content: String,
        attachmentIds: List<String>,
        onEvent: (NativeChatEvent) -> Unit,
    ) {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.plannerSendMessageRequest(
            baseUrlString = normalized,
            hostId = hostId,
            chatId = chatId,
            content = content,
            attachmentIds = attachmentIds,
            cookieHeader = cookieHeader,
        ) ?: throw NativeChatError.NotConfigured
        streamSse(req, originGuard, NativeChatProtocolConstants.MAX_SSE_TURN_BYTES, onEvent)
    }

    override suspend fun queuePlannerMessage(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
        content: String,
        attachmentIds: List<String>,
    ): Int {
        val snapshot = queuePlannerMessageWithSnapshot(
            profile = profile,
            chatId = chatId,
            hostId = hostId,
            content = content,
            attachmentIds = attachmentIds,
        )
        return maxOf(1, snapshot.size)
    }

    override suspend fun fetchPlannerQueuedPrompts(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
    ): List<NativeQueuedPromptSummary> {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.plannerChatDetailsRequest(
            baseUrlString = normalized,
            hostId = hostId,
            chatId = chatId,
            cookieHeader = cookieHeader,
        ) ?: throw NativeChatError.NotConfigured
        val resp = performData(req, originGuard)
        return parseQueuedPromptsArray(resp.body.toString(Charsets.UTF_8))
    }

    override suspend fun queuePlannerMessageWithSnapshot(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
        content: String,
        attachmentIds: List<String>,
    ): List<NativeQueuedPromptSummary> {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.plannerQueuePromptRequest(
            baseUrlString = normalized,
            hostId = hostId,
            chatId = chatId,
            content = content,
            attachmentIds = attachmentIds,
            cookieHeader = cookieHeader,
        ) ?: throw NativeChatError.NotConfigured
        val resp = performData(req, originGuard)
        return parseQueuedPromptsArray(resp.body.toString(Charsets.UTF_8))
    }

    override suspend fun cancelPlannerQueuedPrompt(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
        promptId: String,
    ) {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.plannerCancelQueuedPromptRequest(
            baseUrlString = normalized,
            hostId = hostId,
            chatId = chatId,
            promptId = promptId,
            cookieHeader = cookieHeader,
        ) ?: throw NativeChatError.NotConfigured
        performData(req, originGuard)
    }

    override suspend fun cancelSessionQueuedPrompt(
        profile: ServerProfile,
        sessionId: String,
        hostId: String?,
        promptId: String,
    ) {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.sessionCancelQueuedPromptRequest(
            baseUrlString = normalized,
            hostId = hostId,
            sessionId = sessionId,
            promptId = promptId,
            cookieHeader = cookieHeader,
        ) ?: throw NativeChatError.NotConfigured
        performData(req, originGuard)
    }

    private fun parseQueuedPromptsArray(rawJson: String): List<NativeQueuedPromptSummary> {
        val obj = try {
            json.parseToJsonElement(rawJson) as? JsonObject
        } catch (_: Exception) {
            null
        } ?: return emptyList()
        val arr = (obj["queuedPrompts"] as? JsonArray) ?: (obj["prompts"] as? JsonArray) ?: return emptyList()
        return arr.mapNotNull { entry ->
            (entry as? JsonObject)?.let { NativeQueuedPromptSummary.parse(it) }
        }
    }

    override suspend fun resolvePlannerApproval(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
        approvalId: String,
        choice: NativeChatApprovalChoice,
        onEvent: (NativeChatEvent) -> Unit,
    ) {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.plannerResolveApprovalRequest(
            baseUrlString = normalized,
            hostId = hostId,
            chatId = chatId,
            approvalId = approvalId,
            choice = choice,
            cookieHeader = cookieHeader,
        ) ?: throw NativeChatError.NotConfigured
        streamSse(req, originGuard, NativeChatProtocolConstants.MAX_SSE_TURN_BYTES, onEvent)
    }

    override suspend fun interruptPlannerChat(
        profile: ServerProfile,
        chatId: String,
        hostId: String?,
    ) {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeFleetRequestBuilder.interruptPlannerChatRequest(
            baseUrlString = normalized,
            hostId = hostId,
            chatId = chatId,
            cookieHeader = cookieHeader,
        ) ?: throw NativeChatError.NotConfigured
        performData(req, originGuard)
    }

    override suspend fun resolveSessionPermission(
        profile: ServerProfile,
        sessionId: String,
        hostId: String?,
        requestId: String,
        choice: NativeChatApprovalChoice,
    ) {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.sessionPermissionRequest(
            baseUrlString = normalized,
            hostId = hostId,
            sessionId = sessionId,
            requestId = requestId,
            choice = choice,
            cookieHeader = cookieHeader,
        ) ?: throw NativeChatError.NotConfigured
        performData(req, originGuard)
    }

    override suspend fun connectStructuredSession(
        profile: ServerProfile,
        sessionId: String,
        hostId: String?,
        afterSeq: Int?,
        epoch: String?,
        onFrame: (NativeStructuredWSFrame) -> Unit,
        onClosed: (NativeChatError?) -> Unit,
    ): NativeStructuredSessionSocket {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val wsUrl = NativeChatRequestBuilder.sessionWebSocketUrl(
            baseUrlString = normalized,
            hostId = hostId,
        ) ?: throw NativeChatError.NotConfigured
        if (!NativeChatRequestBuilder.isWebSocketSameOrigin(wsUrl, originGuard)) {
            throw NativeChatError.CrossOriginRedirectRefused
        }
        return webSocketFactory.connect(
            wsUrl = wsUrl,
            cookieHeader = cookieHeader,
            originGuard = originGuard,
            sessionId = sessionId,
            afterSeq = afterSeq,
            epoch = epoch,
            onFrame = onFrame,
            onClosed = onClosed,
        )
    }

    override suspend fun uploadAttachment(
        profile: ServerProfile,
        hostId: String?,
        fileName: String,
        mimeType: String,
        bytes: ByteArray,
    ): String {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = CaptureRequestBuilder.attachmentUploadRequest(
            baseUrlString = normalized,
            hostId = hostId,
            fileName = fileName,
            mimeType = mimeType,
            bytes = bytes,
            cookieHeader = cookieHeader,
        ) ?: throw NativeChatError.NotConfigured
        val resp = performData(req, originGuard)
        val obj = try {
            json.parseToJsonElement(resp.body.toString(Charsets.UTF_8)) as? JsonObject
        } catch (_: Exception) {
            null
        }
        val attachmentId = (obj?.get("attachmentId") as? JsonPrimitive)?.contentOrNull
        if (attachmentId.isNullOrBlank()) {
            throw NativeChatError.ServerError(200, "Invalid attachment upload response.")
        }
        return attachmentId
    }

    override suspend fun markRead(
        profile: ServerProfile,
        target: FastPathTargetSelection,
    ) {
        val (normalized, originGuard, cookieHeader) = try {
            authenticatedContext(profile)
        } catch (_: Exception) {
            return
        }
        val (kind, id) = when (target) {
            is FastPathTargetSelection.PlannerChat -> "planner" to target.chatId
            is FastPathTargetSelection.CodingSession -> "session" to target.sessionId
            is FastPathTargetSelection.Conversation,
            is FastPathTargetSelection.NotesVault,
            is FastPathTargetSelection.DocWorkspace,
            is FastPathTargetSelection.TerminalSession,
            -> return
        }
        val req = NativeFleetRequestBuilder.markChatReadRequest(
            baseUrlString = normalized,
            hostId = target.hostId,
            kind = kind,
            id = id,
            cookieHeader = cookieHeader,
        ) ?: return
        try {
            performData(req, originGuard)
        } catch (_: Exception) {
        }
    }

    private fun authenticatedContext(profile: ServerProfile): Triple<String, OriginGuard, String> {
        val normalized = try {
            ServerURLNormalizer.normalize(profile.urlString)
        } catch (_: Exception) {
            throw NativeChatError.NotConfigured
        }
        val originGuard = OriginGuard.fromUrlString(normalized) ?: throw NativeChatError.NotConfigured
        val cookieHeader = cookieHeaderProvider(originGuard.allowedOrigin)?.trim()
        if (cookieHeader.isNullOrEmpty()) {
            throw NativeChatError.Unauthorized
        }
        return Triple(normalized, originGuard, cookieHeader)
    }

    private suspend fun performData(request: HttpRequest, originGuard: OriginGuard): HttpResponse {
        val resp = try {
            transport.execute(request, originGuard)
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: HeadlessClientError) {
            throw mapHeadlessError(err)
        } catch (_: SameOriginRedirectException) {
            throw NativeChatError.CrossOriginRedirectRefused
        } catch (err: Exception) {
            throw NativeChatError.NetworkError(err.message.orEmpty())
        }
        throwIfBadStatus(resp.statusCode, resp.body)
        return resp
    }

    private suspend fun streamSse(
        request: HttpRequest,
        originGuard: OriginGuard,
        maxBytes: Int,
        onEvent: (NativeChatEvent) -> Unit,
    ) {
        val parser = NativeChatSSEParser()
        val parserLock = Any()
        val statusCode = try {
            transport.streamSse(
                request = request,
                originGuard = originGuard,
                maxBytes = maxBytes,
                onLine = { line ->
                    val event = synchronized(parserLock) { parser.feedLine(line) }
                    if (event != null) {
                        onEvent(event)
                    }
                    true
                },
            )
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: HeadlessClientError) {
            throw mapHeadlessError(err)
        } catch (_: SameOriginRedirectException) {
            throw NativeChatError.CrossOriginRedirectRefused
        } catch (err: Exception) {
            throw NativeChatError.NetworkError(err.message.orEmpty())
        }
        val trailing = synchronized(parserLock) { parser.flush() }
        if (trailing != null) {
            onEvent(trailing)
        }
        throwIfBadStatus(statusCode, ByteArray(0))
    }

    private fun throwIfBadStatus(statusCode: Int, body: ByteArray) {
        if (statusCode in 200..299) return
        val errObj = try {
            val root = json.parseToJsonElement(body.toString(Charsets.UTF_8)) as? JsonObject
            root?.get("error") as? JsonObject
        } catch (_: Exception) {
            null
        }
        val code = (errObj?.get("code") as? JsonPrimitive)?.contentOrNull.orEmpty()
        val message = (errObj?.get("message") as? JsonPrimitive)?.contentOrNull.orEmpty()
        when (statusCode) {
            401 -> throw NativeChatError.Unauthorized
            404 -> throw NativeChatError.NotFound(message)
            409 -> if (code == "question_requires_in_app_answer") {
                throw NativeChatError.RequiresInApp(message)
            } else {
                throw NativeChatError.Busy(message)
            }
            else -> throw NativeChatError.ServerError(statusCode, message)
        }
    }

    private fun mapHeadlessError(err: HeadlessClientError): NativeChatError = when (err) {
        HeadlessClientError.AppLocked -> NativeChatError.AppLocked
        HeadlessClientError.SignedOut -> NativeChatError.Unauthorized
        HeadlessClientError.CrossOriginRedirectRefused -> NativeChatError.CrossOriginRedirectRefused
        HeadlessClientError.NotConfigured, HeadlessClientError.InvalidServerUrl -> NativeChatError.NotConfigured
        is HeadlessClientError.ServerError -> NativeChatError.ServerError(err.statusCode, err.detail)
        else -> NativeChatError.NetworkError(err.userMessage)
    }

    // ---- Prompt History & Inline Autocomplete Client Methods (PA-460) ----

    override suspend fun fetchPromptHistory(
        profile: ServerProfile,
        hostId: String?,
        target: NativePromptHistoryScopeTarget,
    ): List<NativePromptHistoryEntry> {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.promptHistoryListRequest(normalized, hostId, target, cookieHeader)
            ?: return emptyList()
        val resp = performData(req, originGuard)
        val root = try {
            json.parseToJsonElement(resp.body.toString(Charsets.UTF_8)) as? JsonObject
        } catch (_: Exception) {
            null
        } ?: return emptyList()
        val entries = root["entries"] as? JsonArray ?: return emptyList()
        return entries.mapNotNull { (it as? JsonObject)?.let(NativePromptHistoryEntry::parse) }
    }

    override suspend fun recordPromptHistory(
        profile: ServerProfile,
        hostId: String?,
        target: NativePromptHistoryScopeTarget,
        text: String,
    ): NativePromptHistoryEntry? {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.recordPromptHistoryRequest(normalized, hostId, target, text, cookieHeader)
            ?: return null
        val resp = performData(req, originGuard)
        val root = try {
            json.parseToJsonElement(resp.body.toString(Charsets.UTF_8)) as? JsonObject
        } catch (_: Exception) {
            null
        } ?: return null
        val entryObj = root["entry"] as? JsonObject ?: return null
        return NativePromptHistoryEntry.parse(entryObj)
    }

    override suspend fun deletePromptHistoryEntry(
        profile: ServerProfile,
        hostId: String?,
        entryId: Long,
    ) {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.deletePromptHistoryRequest(normalized, hostId, entryId, cookieHeader)
            ?: return
        performData(req, originGuard)
    }

    override suspend fun fetchPromptVocabulary(
        profile: ServerProfile,
        hostId: String?,
        sessionId: String?,
        projectPath: String?,
    ): NativePromptVocabularyResponse {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.promptVocabularyRequest(normalized, hostId, sessionId, projectPath, cookieHeader)
            ?: return NativePromptVocabularyResponse.EMPTY
        val resp = performData(req, originGuard)
        return NativePromptVocabularyResponse.parse(resp.body.toString(Charsets.UTF_8))
    }

    override suspend fun fetchAutocompleteSettings(
        profile: ServerProfile,
        hostId: String?,
    ): NativePlannerAutocompleteSettings {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.plannerSettingsRequest(normalized, hostId, cookieHeader)
            ?: return NativePlannerAutocompleteSettings.DISABLED
        val resp = performData(req, originGuard)
        return NativePlannerAutocompleteSettings.parse(resp.body.toString(Charsets.UTF_8))
    }

    override suspend fun completePrompt(
        profile: ServerProfile,
        hostId: String?,
        request: NativePromptCompletionRequest,
    ): NativePromptCompletionResponse {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.completePromptRequest(normalized, hostId, request, cookieHeader)
            ?: return NativePromptCompletionResponse.EMPTY
        val resp = performData(req, originGuard)
        return NativePromptCompletionResponse.parse(resp.body.toString(Charsets.UTF_8))
    }

    override suspend fun postAutocompleteMetrics(
        profile: ServerProfile,
        hostId: String?,
        events: List<NativeAutocompleteMetricEventInput>,
    ) {
        if (events.isEmpty()) return
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeChatRequestBuilder.autocompleteMetricsRequest(normalized, hostId, events, cookieHeader)
            ?: return
        performData(req, originGuard)
    }
}
