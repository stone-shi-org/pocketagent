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
    val rememberScopes: List<String> = emptyList(),
) {
    /**
     * True ONLY when the complete tool input is inspectable inline (not truncated and
     * not an interactive multi-question prompt). Never auto-approves.
     */
    val allowsInlineApproval: Boolean
        get() = !hasQuestions && !isInputTruncated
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
    ) : NativeChatEvent()

    data class ToolResult(
        val id: String,
        val toolUseId: String,
        val content: String,
        val truncated: Boolean = false,
        val isError: Boolean = false,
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
    ) : NativeChatEvent()

    data class Notice(val level: String, val text: String) : NativeChatEvent()
    data class CommandOutput(val id: String, val text: String) : NativeChatEvent()
    data class ContextCompaction(
        val id: String,
        val summary: String,
        val tokensBefore: Int,
        val tokensAfter: Int,
    ) : NativeChatEvent()

    data class BrowserHelpRequest(val id: String, val browserId: String, val reason: String) : NativeChatEvent()
    data class BrowserHelpResolved(val id: String, val outcome: String) : NativeChatEvent()
    data class PromptQueue(val prompts: List<NativeQueuedPromptSummary>) : NativeChatEvent() {
        val count: Int get() = prompts.size
    }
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
            is TextDelta, is ThinkingDelta, is TurnComplete, is Notice, is PromptQueue, is Unknown -> null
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

    fun parseHistoryResponse(rawJson: String): List<NativeChatEvent> {
        val root = try {
            json.parseToJsonElement(rawJson) as? JsonObject
        } catch (_: Exception) {
            null
        } ?: throw NativeChatError.ServerError(200, "Invalid history JSON payload.")
        val eventsArr = root["events"] as? JsonArray ?: return emptyList()
        return eventsArr.mapNotNull { entry ->
            (entry as? JsonObject)?.let { parse(it) }
        }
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
                NativeChatEvent.UserPrompt(id = id, text = text, attachmentNames = attNames)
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

            "tool_use" -> NativeChatEvent.ToolUse(
                id = obj.str("id") ?: UUID.randomUUID().toString(),
                name = obj.str("name") ?: "tool",
                summary = obj.str("summary") ?: obj.str("name") ?: "tool",
                filePath = obj.str("filePath"),
                inputPreview = formatCompactJson(obj["input"], NativeChatProtocolConstants.MAX_INPUT_PREVIEW_CHARS),
            )

            "tool_result" -> NativeChatEvent.ToolResult(
                id = obj.str("id") ?: UUID.randomUUID().toString(),
                toolUseId = obj.str("toolUseId").orEmpty(),
                content = truncateText(
                    obj.str("content").orEmpty(),
                    NativeChatProtocolConstants.MAX_TOOL_OUTPUT_PREVIEW_CHARS,
                ),
                truncated = obj.bool("truncated") ?: false,
                isError = obj.bool("isError") ?: false,
            )

            "permission_request" -> {
                val id = obj.str("id") ?: return null
                val toolName = obj.str("toolName") ?: "tool"
                val title = obj.str("title") ?: "Approval needed for $toolName"
                val displayName = obj.str("displayName")
                val filePath = obj.str("filePath")
                val reason = obj.str("reason")
                val canAllowForSession = obj.bool("canAllowForSession") ?: false
                val questions = obj["questions"] as? JsonArray
                val hasQuestions = questions != null && questions.isNotEmpty()
                val rememberScopes = (obj["rememberScopes"] as? JsonArray)
                    ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
                    ?: listOf("workspace", "global")
                val formatted = formatApprovalInput(
                    obj["input"],
                    NativeChatProtocolConstants.MAX_APPROVAL_INPUT_CHARS,
                )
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
                        rememberScopes = rememberScopes,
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

            "turn_complete" -> NativeChatEvent.TurnComplete(
                isError = obj.bool("isError") ?: false,
                durationMs = obj.intVal("durationMs"),
                inputTokens = obj.intVal("inputTokens"),
                outputTokens = obj.intVal("outputTokens"),
                costUsd = obj.doubleVal("costUsd"),
                completedAtMs = obj.longVal("completedAt"),
            )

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

/** Server-verified metadata for an opened chat/session target (strictly memory-only). */
data class NativeChatTargetMetadata(
    val skipApprovalsEnabled: Boolean,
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
    ) : NativeStructuredWSFrame()

    data class AgentEvent(val seq: Int, val event: NativeChatEvent) : NativeStructuredWSFrame()
    data class Status(val status: String, val busy: Boolean?) : NativeStructuredWSFrame()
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
                    Status(status = status, busy = busy)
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
    ): String {
        val obj = buildJsonObject {
            put("type", "permission")
            put("sessionId", sessionId)
            put("requestId", requestId)
            put("decision", choice.sessionWireValue())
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

    suspend fun fetchTargetMetadata(
        profile: ServerProfile,
        target: FastPathTargetSelection,
    ): NativeChatTargetMetadata? = null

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
    ): List<NativeChatEvent> {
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
        return NativeChatEventParser.parseHistoryResponse(resp.body.toString(Charsets.UTF_8))
    }

    override suspend fun fetchTargetMetadata(
        profile: ServerProfile,
        target: FastPathTargetSelection,
    ): NativeChatTargetMetadata? {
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

        val skipFlag = when (target) {
            is FastPathTargetSelection.CodingSession -> {
                val sessionObj = (root["session"] as? JsonObject) ?: root
                (sessionObj["skipPermissionsEnabled"] as? JsonPrimitive)?.booleanOrNull
            }

            is FastPathTargetSelection.PlannerChat -> {
                val chatObj = (root["chat"] as? JsonObject) ?: root
                (chatObj["skipToolApprovalsEnabled"] as? JsonPrimitive)?.booleanOrNull
            }
        } ?: return null

        return NativeChatTargetMetadata(skipApprovalsEnabled = skipFlag)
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
}
