package com.shifamily.pocketagent.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import java.util.Locale
import kotlin.math.max
import kotlin.math.min

// ---- Native Chat Parity Models: PATCH Settings, Resume Policy, Questions, Export & Prompt History (PA-450) ----

/**
 * Distinguishes omitted JSON keys ([Unchanged]), explicit JSON `null` ([Null]),
 * and a concrete value ([Value]). Required so resetting `effort` to Default
 * serializes `"effort": null` rather than omitting the key.
 */
sealed class NativeNullablePatchValue<out T> {
    data object Unchanged : NativeNullablePatchValue<Nothing>()
    data object Null : NativeNullablePatchValue<Nothing>()
    data class Value<T>(val value: T) : NativeNullablePatchValue<T>()
}

/** Request payload for `PATCH [/h/<hostId>]/api/planner/chats/:id`. */
data class NativePlannerChatSettingsPatch(
    val modelId: String? = null,
    val effort: NativeNullablePatchValue<String> = NativeNullablePatchValue.Unchanged,
    val thinking: Boolean? = null,
) {
    fun toJsonObject(): JsonObject = buildJsonObject {
        if (!modelId.isNullOrEmpty()) {
            put("modelId", modelId)
        }
        when (effort) {
            NativeNullablePatchValue.Unchanged -> Unit
            NativeNullablePatchValue.Null -> put("effort", JsonNull)
            is NativeNullablePatchValue.Value -> put("effort", effort.value)
        }
        if (thinking != null) {
            put("thinking", thinking)
        }
    }
}

// ---- Planner Models & Providers Mapper ----

data class NativePlannerProviderCatalogItem(
    val id: String,
    val label: String,
    val sortOrder: Int = 0,
    val createdAt: Long = 0L,
) {
    companion object {
        fun parse(obj: JsonObject): NativePlannerProviderCatalogItem? {
            val id = obj.parityStr("id")?.takeIf { it.isNotEmpty() } ?: return null
            val label = obj.parityStr("label")?.takeIf { it.isNotEmpty() } ?: id
            return NativePlannerProviderCatalogItem(
                id = id,
                label = label,
                sortOrder = obj.parityInt("sortOrder") ?: 0,
                createdAt = obj.parityLong("createdAt") ?: 0L,
            )
        }
    }
}

data class NativePlannerModelCatalogItem(
    val id: String,
    val providerId: String? = null,
    val modelId: String,
    val label: String,
    val supportsEffort: Boolean = true,
    val capabilities: List<String> = listOf("chat"),
    val sortOrder: Int = 0,
    val createdAt: Long = 0L,
) {
    fun hasCapability(cap: String): Boolean =
        if (capabilities.isEmpty()) cap == "chat" else cap in capabilities

    companion object {
        fun parse(obj: JsonObject): NativePlannerModelCatalogItem? {
            val id = obj.parityStr("id")?.takeIf { it.isNotEmpty() } ?: return null
            val modelId = obj.parityStr("modelId")?.takeIf { it.isNotEmpty() } ?: return null
            val label = obj.parityStr("label")?.takeIf { it.isNotEmpty() } ?: modelId
            val providerId = obj.parityStr("providerId")?.takeIf { it.isNotEmpty() }
            val supportsEffort = obj.parityBool("supportsEffort") ?: true
            val capabilities = (obj["capabilities"] as? JsonArray)
                ?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull }
                ?: listOf("chat")
            return NativePlannerModelCatalogItem(
                id = id,
                providerId = providerId,
                modelId = modelId,
                label = label,
                supportsEffort = supportsEffort,
                capabilities = capabilities,
                sortOrder = obj.parityInt("sortOrder") ?: 0,
                createdAt = obj.parityLong("createdAt") ?: 0L,
            )
        }
    }
}

object NativePlannerModelMapper {
    val DEFAULT_PLANNER_EFFORT_LEVELS: List<String> = listOf("low", "medium", "high", "xhigh")

    fun toModelInfos(
        models: List<NativePlannerModelCatalogItem>,
        providers: List<NativePlannerProviderCatalogItem> = emptyList(),
        includeImageModels: Boolean = false,
    ): List<NativeChatModelInfo> {
        val eligible = models.filter { m ->
            m.hasCapability("chat") || (includeImageModels && m.hasCapability("image"))
        }

        val sortedProviders = providers.sortedWith(
            compareBy<NativePlannerProviderCatalogItem> { it.sortOrder }.thenBy { it.createdAt },
        )

        val assigned = mutableSetOf<String>()
        val out = mutableListOf<NativeChatModelInfo>()

        fun appendGroup(providerLabel: String?, items: List<NativePlannerModelCatalogItem>) {
            val sorted = items.sortedWith(
                compareBy<NativePlannerModelCatalogItem> { it.sortOrder }.thenBy { it.createdAt },
            )
            for (m in sorted) {
                val imageOnly = m.hasCapability("image") && !m.hasCapability("chat")
                val suffix = if (imageOnly) " · Direct image" else ""
                val desc = if (providerLabel != null) {
                    "$providerLabel · ${m.modelId}$suffix"
                } else {
                    "${m.modelId}$suffix"
                }
                out.add(
                    NativeChatModelInfo(
                        value = m.id,
                        resolvedModel = m.modelId,
                        displayName = m.label,
                        description = desc,
                        group = providerLabel,
                        supportsEffort = if (imageOnly) false else m.supportsEffort,
                        supportedEffortLevels = if (imageOnly || !m.supportsEffort) emptyList() else DEFAULT_PLANNER_EFFORT_LEVELS,
                        imageOnly = imageOnly,
                    ),
                )
            }
        }

        for (provider in sortedProviders) {
            val matching = eligible.filter { it.providerId == provider.id }
            if (matching.isEmpty()) continue
            matching.forEach { assigned.add(it.id) }
            appendGroup(provider.label, matching)
        }

        val remaining = eligible.filter { it.id !in assigned }
        if (remaining.isNotEmpty()) {
            appendGroup(if (sortedProviders.isEmpty()) null else "Default", remaining)
        }

        return out
    }
}

// ---- Coding Agent Catalog & Stopped-Session Resume Model Resolution ----

data class NativeResumeAgentInfo(
    val id: String,
    val displayName: String,
    val available: Boolean = true,
    val staticModels: List<NativeChatModelInfo> = emptyList(),
    val cachedModels: List<NativeChatModelInfo> = emptyList(),
    val defaultModel: String? = null,
    val defaultEffort: String? = null,
    val supportsSkipPermissions: Boolean = false,
    val providerDisclosure: String? = null,
    val approvalDisclosure: String? = null,
) {
    val preferredModels: List<NativeChatModelInfo>
        get() = staticModels.ifEmpty { cachedModels }

    companion object {
        private val json = Json { ignoreUnknownKeys = true; isLenient = true }

        fun parse(obj: JsonObject): NativeResumeAgentInfo? {
            val id = obj.parityStr("id")?.takeIf { it.isNotEmpty() } ?: return null
            val displayName = obj.parityStr("displayName")?.takeIf { it.isNotEmpty() } ?: id
            val staticModels = (obj["staticModels"] as? JsonArray)
                ?.mapNotNull { (it as? JsonObject)?.let { m -> NativeChatModelInfo.parse(m) } }
                .orEmpty()
            val cachedModels = (obj["cachedModels"] as? JsonArray)
                ?.mapNotNull { (it as? JsonObject)?.let { m -> NativeChatModelInfo.parse(m) } }
                .orEmpty()
            return NativeResumeAgentInfo(
                id = id,
                displayName = displayName,
                available = obj.parityBool("available") ?: true,
                staticModels = staticModels,
                cachedModels = cachedModels,
                defaultModel = obj.parityStr("defaultModel")?.takeIf { it.isNotEmpty() },
                defaultEffort = obj.parityStr("defaultEffort")?.takeIf { it.isNotEmpty() },
                supportsSkipPermissions = obj.parityBool("supportsSkipPermissions") ?: false,
                providerDisclosure = obj.parityStr("providerDisclosure")?.takeIf { it.isNotEmpty() },
                approvalDisclosure = obj.parityStr("approvalDisclosure")?.takeIf { it.isNotEmpty() },
            )
        }

        fun parseList(rawJson: String): List<NativeResumeAgentInfo> {
            val root = try {
                json.parseToJsonElement(rawJson) as? JsonObject
            } catch (_: Exception) {
                null
            } ?: return emptyList()
            val arr = root["agents"] as? JsonArray ?: return emptyList()
            return arr.mapNotNull { (it as? JsonObject)?.let { a -> parse(a) } }
        }
    }
}

data class NativeEffectiveResumeModelState(
    val models: List<NativeChatModelInfo>,
    val model: String?,
    val effort: String?,
    val resumeModelForRequest: String?,
    val resumeEffortForRequest: NativeNullablePatchValue<String>,
)

object NativeResumeModelResolver {
    fun clampEffort(
        effort: String?,
        modelInfo: NativeChatModelInfo?,
    ): String? {
        if (modelInfo == null || !modelInfo.supportsEffort) return null
        val raw = effort?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        if (raw.equals("off", ignoreCase = true)) return "off"
        if (modelInfo.supportedEffortLevels.isEmpty() || raw in modelInfo.supportedEffortLevels) {
            return raw
        }
        return null
    }

    fun resolve(
        alive: Boolean,
        canResume: Boolean,
        sessionAgent: String?,
        resumeModelOverride: String?,
        resumeEffortOverride: NativeNullablePatchValue<String>,
        agents: List<NativeResumeAgentInfo>,
        transcriptModels: List<NativeChatModelInfo>,
        transcriptModel: String?,
        transcriptEffort: String?,
    ): NativeEffectiveResumeModelState {
        if (alive || !canResume) {
            val effortPatch = if (transcriptEffort != null) {
                NativeNullablePatchValue.Value(transcriptEffort)
            } else {
                NativeNullablePatchValue.Unchanged
            }
            return NativeEffectiveResumeModelState(
                models = transcriptModels,
                model = transcriptModel,
                effort = transcriptEffort,
                resumeModelForRequest = transcriptModel,
                resumeEffortForRequest = effortPatch,
            )
        }

        val currentAgent = sessionAgent?.let { id -> agents.firstOrNull { it.id == id } }
        val models = when {
            currentAgent != null && currentAgent.staticModels.isNotEmpty() -> currentAgent.staticModels
            transcriptModels.isNotEmpty() -> transcriptModels
            else -> currentAgent?.preferredModels.orEmpty()
        }

        val candidateModel = resumeModelOverride ?: transcriptModel
        val validModel = when {
            candidateModel != null &&
                (currentAgent?.staticModels.isNullOrEmpty() ||
                    NativeChatHeaderFormatter.findMatchingModel(models, candidateModel) != null) -> candidateModel
            currentAgent != null && currentAgent.staticModels.isNotEmpty() ->
                NativeChatHeaderFormatter.resolveCurrentModel(models, currentAgent.defaultModel)?.value
                    ?: currentAgent.defaultModel
            else -> candidateModel ?: currentAgent?.defaultModel
        }

        val modelInfo = NativeChatHeaderFormatter.resolveCurrentModel(models, validModel)

        val rawEffort: String?
        val hasOverride: Boolean
        when (resumeEffortOverride) {
            NativeNullablePatchValue.Unchanged -> {
                rawEffort = transcriptEffort ?: currentAgent?.defaultEffort
                hasOverride = false
            }
            NativeNullablePatchValue.Null -> {
                rawEffort = null
                hasOverride = true
            }
            is NativeNullablePatchValue.Value -> {
                rawEffort = resumeEffortOverride.value
                hasOverride = true
            }
        }

        val clampedEffort = if (modelInfo != null) clampEffort(rawEffort, modelInfo) else rawEffort
        val requestEffort = when {
            hasOverride -> if (clampedEffort != null) NativeNullablePatchValue.Value(clampedEffort) else NativeNullablePatchValue.Null
            clampedEffort != null -> NativeNullablePatchValue.Value(clampedEffort)
            else -> NativeNullablePatchValue.Unchanged
        }

        return NativeEffectiveResumeModelState(
            models = models,
            model = validModel,
            effort = clampedEffort,
            resumeModelForRequest = validModel,
            resumeEffortForRequest = requestEffort,
        )
    }
}

// ---- Conversation Metadata & Finished-Chat Resume Policy ----

data class NativeChatConversationMetadata(
    val id: String,
    val title: String,
    val cwd: String,
    val workspaceLabel: String = "",
    val gitBranch: String? = null,
) {
    companion object {
        fun parse(obj: JsonObject): NativeChatConversationMetadata? {
            val id = obj.parityStr("id")?.takeIf { it.isNotEmpty() } ?: return null
            val cwd = obj.parityStr("cwd")?.takeIf { it.isNotEmpty() } ?: return null
            return NativeChatConversationMetadata(
                id = id,
                title = obj.parityStr("title").orEmpty(),
                cwd = cwd,
                workspaceLabel = obj.parityStr("workspaceLabel").orEmpty(),
                gitBranch = obj.parityStr("gitBranch")?.takeIf { it.isNotEmpty() },
            )
        }
    }
}

/**
 * Everything needed to continue an ended coding session or saved conversation via
 * `POST [/h/<hostId>]/api/sessions`.
 *
 * Security invariant: [skipPermissions] strictly mirrors the original session's own
 * `skipPermissionsEnabled` setting and is ALWAYS `false` for conversations.
 */
data class NativeChatResumeDescriptor(
    val agent: String,
    val agentDisplayName: String,
    val cwd: String,
    val resumeAgentSessionId: String,
    val title: String?,
    val skipPermissions: Boolean,
    val hostId: String?,
    val isConversation: Boolean,
)

sealed class NativeChatResumeState {
    data object Live : NativeChatResumeState()
    data class BootResuming(val reason: String?) : NativeChatResumeState()
    data object LoadingMetadata : NativeChatResumeState()
    data class CanResume(val descriptor: NativeChatResumeDescriptor) : NativeChatResumeState()
    data class CannotResume(val reason: String) : NativeChatResumeState()

    val isResumable: Boolean
        get() = this is CanResume

    val descriptorOrNull: NativeChatResumeDescriptor?
        get() = (this as? CanResume)?.descriptor
}

/** Wire body for `POST [/h/<hostId>]/api/sessions` in-place resume. */
data class NativeResumeSessionRequestPayload(
    val agent: String,
    val cwd: String,
    val cols: Int = 80,
    val rows: Int = 24,
    val title: String? = null,
    val transport: String = "structured",
    val resumeAgentSessionId: String,
    val forkSession: Boolean = false,
    val skipPermissions: Boolean = false,
    val model: String? = null,
    val effort: NativeNullablePatchValue<String> = NativeNullablePatchValue.Unchanged,
) {
    fun toJsonObject(): JsonObject = buildJsonObject {
        put("agent", agent)
        put("cwd", cwd)
        put("cols", cols)
        put("rows", rows)
        if (!title.isNullOrEmpty()) {
            put("title", title)
        }
        put("transport", transport)
        put("resumeAgentSessionId", resumeAgentSessionId)
        put("forkSession", forkSession)
        put("skipPermissions", skipPermissions)
        if (!model.isNullOrEmpty()) {
            put("model", model)
        }
        when (effort) {
            NativeNullablePatchValue.Unchanged -> Unit
            NativeNullablePatchValue.Null -> put("effort", JsonNull)
            is NativeNullablePatchValue.Value -> put("effort", effort.value)
        }
    }
}

/** Synchronous single-flight guard preventing double-send from creating two sessions. */
class NativeResumeSingleFlightGuard {
    private val lock = Any()
    private var inFlight: Boolean = false

    val isInFlight: Boolean
        get() = synchronized(lock) { inFlight }

    fun tryBegin(): Boolean = synchronized(lock) {
        if (inFlight) return@synchronized false
        inFlight = true
        true
    }

    fun finish() = synchronized(lock) {
        inFlight = false
    }
}

object NativeChatResumePolicy {
    const val MAX_TITLE_LENGTH: Int = 128

    fun clampTitle(raw: String?): String? {
        if (raw == null) return null
        val collapsed = raw.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }.joinToString(" ")
        if (collapsed.isEmpty()) return null
        return if (collapsed.length <= MAX_TITLE_LENGTH) collapsed else collapsed.take(MAX_TITLE_LENGTH)
    }

    fun resolveState(
        target: FastPathTargetSelection?,
        sessionIsLive: Boolean,
        sessionMetadata: NativeChatSessionMetadata?,
        conversationMetadata: NativeChatConversationMetadata?,
        transcriptAgentSessionId: String?,
        transcriptCwd: String?,
        isLoadingHistory: Boolean,
        hasLoadedMetadata: Boolean,
    ): NativeChatResumeState {
        if (target == null) {
            return NativeChatResumeState.CannotResume("No session selected.")
        }

        return when (target) {
            is FastPathTargetSelection.PlannerChat -> NativeChatResumeState.Live

            is FastPathTargetSelection.CodingSession -> {
                if (sessionMetadata?.resuming == true) {
                    return NativeChatResumeState.BootResuming(sessionMetadata.resumingReason)
                }
                if (sessionIsLive) {
                    return NativeChatResumeState.Live
                }
                if (isLoadingHistory || (!hasLoadedMetadata && sessionMetadata == null)) {
                    return NativeChatResumeState.LoadingMetadata
                }

                val agentSessionId = nonEmpty(sessionMetadata?.agentSessionId)
                    ?: nonEmpty(transcriptAgentSessionId)
                    ?: return NativeChatResumeState.CannotResume(
                        "Cannot resume — this session ended before the agent recorded a conversation ID.",
                    )

                val agent = nonEmpty(sessionMetadata?.agent)
                    ?: return NativeChatResumeState.CannotResume(
                        "Cannot resume — session agent details could not be loaded.",
                    )

                val cwd = nonEmpty(sessionMetadata?.cwd)
                    ?: nonEmpty(transcriptCwd)
                    ?: nonEmpty(target.cwd)
                    ?: return NativeChatResumeState.CannotResume(
                        "Cannot resume — this session has no working folder.",
                    )

                if (sessionMetadata?.transport == "terminal") {
                    return NativeChatResumeState.CannotResume(
                        "Cannot resume — terminal sessions cannot be continued in structured chat.",
                    )
                }

                // Exact carry-over invariant: never enable skipPermissions unless original session had it.
                val carrySkipPermissions = sessionMetadata?.skipPermissionsEnabled ?: target.skipPermissionsEnabled
                val title = clampTitle(nonEmpty(sessionMetadata?.title) ?: nonEmpty(target.title))
                val agentDisplay = nonEmpty(sessionMetadata?.agentDisplayName) ?: target.agentDisplayName

                NativeChatResumeState.CanResume(
                    NativeChatResumeDescriptor(
                        agent = agent,
                        agentDisplayName = agentDisplay,
                        cwd = cwd,
                        resumeAgentSessionId = agentSessionId,
                        title = title,
                        skipPermissions = carrySkipPermissions,
                        hostId = target.hostId,
                        isConversation = false,
                    ),
                )
            }

            is FastPathTargetSelection.Conversation -> {
                if (isLoadingHistory && conversationMetadata == null) {
                    return NativeChatResumeState.LoadingMetadata
                }
                val cwd = nonEmpty(conversationMetadata?.cwd)
                    ?: nonEmpty(transcriptCwd)
                    ?: nonEmpty(target.cwd)
                if (cwd == null) {
                    return if (!hasLoadedMetadata) {
                        NativeChatResumeState.LoadingMetadata
                    } else {
                        NativeChatResumeState.CannotResume(
                            "Cannot resume — this conversation's working folder is unavailable.",
                        )
                    }
                }
                val title = clampTitle(nonEmpty(conversationMetadata?.title) ?: nonEmpty(target.title))
                NativeChatResumeState.CanResume(
                    NativeChatResumeDescriptor(
                        agent = "claude",
                        agentDisplayName = nonEmpty(target.agentDisplayName) ?: "Claude Code",
                        cwd = cwd,
                        resumeAgentSessionId = target.conversationId,
                        title = title,
                        skipPermissions = false,
                        hostId = target.hostId,
                        isConversation = true,
                    ),
                )
            }

            is FastPathTargetSelection.NotesVault,
            is FastPathTargetSelection.DocWorkspace,
            is FastPathTargetSelection.TerminalSession,
            -> NativeChatResumeState.CannotResume("This view does not support chat continuation.")
        }
    }

    fun buildRequestPayload(
        descriptor: NativeChatResumeDescriptor,
        model: String? = null,
        effort: NativeNullablePatchValue<String> = NativeNullablePatchValue.Unchanged,
    ): NativeResumeSessionRequestPayload = NativeResumeSessionRequestPayload(
        agent = descriptor.agent,
        cwd = descriptor.cwd,
        cols = 80,
        rows = 24,
        title = clampTitle(descriptor.title),
        transport = "structured",
        resumeAgentSessionId = descriptor.resumeAgentSessionId,
        forkSession = false,
        skipPermissions = descriptor.skipPermissions,
        model = nonEmpty(model),
        effort = effort,
    )

    private fun nonEmpty(raw: String?): String? = raw?.trim()?.takeIf { it.isNotEmpty() }
}

// ---- Native Multiple-Choice Questions (`AskUserQuestion`) ----

data class NativeChatQuestionOption(
    val label: String,
    val description: String = "",
    val preview: String? = null,
) {
    val id: String get() = label
}

data class NativeChatQuestionItem(
    val question: String,
    val header: String = "",
    val options: List<NativeChatQuestionOption>,
    val multiSelect: Boolean = false,
) {
    val id: String get() = "$header:$question"

    companion object {
        fun parseList(rawArray: JsonArray?): List<NativeChatQuestionItem> {
            if (rawArray == null || rawArray.isEmpty()) return emptyList()
            return rawArray.mapNotNull { entry ->
                val obj = entry as? JsonObject ?: return@mapNotNull null
                val question = obj.parityStr("question")?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
                val header = obj.parityStr("header").orEmpty()
                val multiSelect = obj.parityBool("multiSelect") ?: false
                val options = (obj["options"] as? JsonArray)?.mapNotNull { optEntry ->
                    val optObj = optEntry as? JsonObject ?: return@mapNotNull null
                    val label = optObj.parityStr("label")?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
                    NativeChatQuestionOption(
                        label = label,
                        description = optObj.parityStr("description").orEmpty(),
                        preview = optObj.parityStr("preview"),
                    )
                }.orEmpty()
                NativeChatQuestionItem(
                    question = question,
                    header = header,
                    options = options,
                    multiSelect = multiSelect,
                )
            }
        }
    }
}

data class NativeChatQuestionAnswer(
    val answers: Map<String, String>,
    val response: String? = null,
) {
    val normalizedResponse: String? = response?.trim()?.takeIf { it.isNotEmpty() }?.take(4000)

    fun toJsonObject(): JsonObject = buildJsonObject {
        put(
            "answers",
            buildJsonObject {
                for ((k, v) in answers) {
                    put(k, v)
                }
            },
        )
        normalizedResponse?.let { put("response", it) }
    }

    companion object {
        fun buildValidated(
            questions: List<NativeChatQuestionItem>,
            selectedByIndex: Map<Int, List<String>>,
            customTextByIndex: Map<Int, String>,
        ): NativeChatQuestionAnswer? {
            if (questions.isEmpty()) return null
            val answers = LinkedHashMap<String, String>()
            for ((index, item) in questions.withIndex()) {
                val custom = customTextByIndex[index]?.trim().orEmpty()
                val picks = selectedByIndex[index].orEmpty()
                when {
                    custom.isNotEmpty() -> answers[item.question] = custom.take(4000)
                    picks.isNotEmpty() -> answers[item.question] = picks.joinToString(", ")
                    else -> return null
                }
            }
            return NativeChatQuestionAnswer(answers = answers)
        }
    }
}

// ---- Compaction Detail & Floating Latest Scroll Policy ----

data class NativeChatCompactionDetail(
    val summary: String,
    val tokensBefore: Int,
    val tokensAfter: Int,
    val reason: String = "threshold",
) {
    val headlineText: String
        get() {
            val why = when (reason) {
                "manual" -> "on request"
                "overflow" -> "after the model ran out of room"
                else -> "to fit the context window"
            }
            return "Earlier conversation summarized $why ($tokensBefore → $tokensAfter tokens)"
        }
}

object NativeChatLatestScrollPolicy {
    const val BOTTOM_PIN_TOLERANCE_DP: Double = 28.0
    const val MINIMUM_SCROLLABLE_OFFSET_DP: Double = 4.0

    fun isPinnedToBottom(
        documentHeight: Double,
        viewportHeight: Double,
        distanceFromBottom: Double,
    ): Boolean {
        if (!documentHeight.isFinite() || !viewportHeight.isFinite() || !distanceFromBottom.isFinite()) {
            return true
        }
        val maxOffset = max(0.0, documentHeight - viewportHeight)
        if (maxOffset <= MINIMUM_SCROLLABLE_OFFSET_DP) return true
        return distanceFromBottom <= BOTTOM_PIN_TOLERANCE_DP
    }

    fun shouldShowLatestButton(
        isPinnedToBottom: Boolean,
        hasTimelineContent: Boolean,
        isLocked: Boolean,
    ): Boolean = !isLocked && hasTimelineContent && !isPinnedToBottom
}

/** Reason a bounded settle-to-bottom window was started on a native chat transcript (`PA-466`). */
enum class NativeChatBottomSettleReason {
    USER_JUMP_TO_BOTTOM,
    INITIAL_OPEN,
}

/** Decision returned by [NativeChatBottomSettleState.evaluateTimerCheck]. */
sealed class NativeChatBottomSettleTimerDecision {
    data object Inactive : NativeChatBottomSettleTimerDecision()
    data class Wait(val delayMs: Long) : NativeChatBottomSettleTimerDecision()
    data class Reapply(val delayMs: Long) : NativeChatBottomSettleTimerDecision()
    data object Expired : NativeChatBottomSettleTimerDecision()
}

/**
 * Pure bounded settle-to-bottom state machine mirroring Swift `NativeChatBottomSettleState`
 * (`PA-466`). Re-applies scroll-to-bottom while variable-height lazy rows, images, or
 * diagrams expand content height within a short bounded window (~750 ms), and cancels
 * immediately on user touch/drag so manual scrolling is never fought.
 */
class NativeChatBottomSettleState(
    windowMs: Long = DEFAULT_WINDOW_MS,
    initialAnimationGuardMs: Long = DEFAULT_INITIAL_ANIMATION_GUARD_MS,
    maxReapplyCount: Int = DEFAULT_MAX_REAPPLY_COUNT,
) {
    val windowMs: Long = windowMs.coerceAtLeast(50L)
    val initialAnimationGuardMs: Long = initialAnimationGuardMs.coerceAtLeast(0L)
    val maxReapplyCount: Int = maxReapplyCount.coerceAtLeast(1)

    var reason: NativeChatBottomSettleReason? = null
        private set
    var startedAtMs: Long = 0L
        private set
    var deadlineMs: Long = 0L
        private set
    var initialAnimationEndsAtMs: Long = 0L
        private set
    var lastObservedContentHeight: Double = 0.0
        private set
    var lastAppliedContentHeight: Double = 0.0
        private set
    var reapplyCount: Int = 0
        private set
    var wasCancelledByUser: Boolean = false
        private set

    fun begin(
        nowMs: Long,
        contentHeight: Double,
        reason: NativeChatBottomSettleReason,
        animateInitialJump: Boolean,
    ) {
        val safeHeight = if (contentHeight.isFinite()) max(0.0, contentHeight) else 0.0
        this.reason = reason
        this.startedAtMs = nowMs
        this.deadlineMs = nowMs + windowMs
        this.initialAnimationEndsAtMs = nowMs + if (animateInitialJump) initialAnimationGuardMs else 0L
        this.lastObservedContentHeight = safeHeight
        this.lastAppliedContentHeight = safeHeight
        this.reapplyCount = 0
        this.wasCancelledByUser = false
    }

    fun cancel(userInterrupted: Boolean) {
        reason = null
        deadlineMs = 0L
        initialAnimationEndsAtMs = 0L
        wasCancelledByUser = userInterrupted
    }

    fun isActive(nowMs: Long): Boolean = reason != null && nowMs < deadlineMs

    fun shouldSuppressUnpin(nowMs: Long, isUserInteracting: Boolean): Boolean {
        if (isUserInteracting) {
            if (reason != null) cancel(userInterrupted = true)
            return false
        }
        if (reason == null) return false
        if (nowMs >= deadlineMs) {
            cancel(userInterrupted = false)
            return false
        }
        return true
    }

    fun shouldReapplyOnContentResize(
        nowMs: Long,
        newContentHeight: Double,
        distanceFromBottom: Double,
        isUserInteracting: Boolean,
    ): Boolean {
        if (isUserInteracting) {
            if (reason != null) cancel(userInterrupted = true)
            return false
        }
        if (reason == null) return false
        if (nowMs >= deadlineMs) {
            cancel(userInterrupted = false)
            return false
        }
        if (!newContentHeight.isFinite() || !distanceFromBottom.isFinite()) return false
        val safeHeight = max(0.0, newContentHeight)
        val grew = (safeHeight - lastObservedContentHeight) > CONTENT_GROWTH_EPSILON ||
            (safeHeight - lastAppliedContentHeight) > CONTENT_GROWTH_EPSILON
        lastObservedContentHeight = safeHeight
        if (!grew || distanceFromBottom <= BOTTOM_CONVERGENCE_TOLERANCE) return false
        if (reapplyCount >= maxReapplyCount) {
            cancel(userInterrupted = false)
            return false
        }
        lastAppliedContentHeight = safeHeight
        reapplyCount += 1
        return true
    }

    fun evaluateTimerCheck(
        nowMs: Long,
        contentHeight: Double,
        distanceFromBottom: Double,
        isUserInteracting: Boolean,
    ): NativeChatBottomSettleTimerDecision {
        if (isUserInteracting) {
            if (reason != null) cancel(userInterrupted = true)
            return NativeChatBottomSettleTimerDecision.Inactive
        }
        if (reason == null) return NativeChatBottomSettleTimerDecision.Inactive
        if (nowMs >= deadlineMs) {
            cancel(userInterrupted = false)
            return NativeChatBottomSettleTimerDecision.Expired
        }
        val safeHeight = if (contentHeight.isFinite()) max(0.0, contentHeight) else lastObservedContentHeight
        val safeDistance = if (distanceFromBottom.isFinite()) max(0.0, distanceFromBottom) else 0.0
        val remaining = max(10L, deadlineMs - nowMs)
        val nextDelay = minOf(TIMER_POLL_INTERVAL_MS, remaining)

        if (nowMs < initialAnimationEndsAtMs) {
            val grew = (safeHeight - lastAppliedContentHeight) > CONTENT_GROWTH_EPSILON
            lastObservedContentHeight = safeHeight
            if (grew && safeDistance > BOTTOM_CONVERGENCE_TOLERANCE && reapplyCount < maxReapplyCount) {
                lastAppliedContentHeight = safeHeight
                reapplyCount += 1
                return NativeChatBottomSettleTimerDecision.Reapply(nextDelay)
            }
            val waitUntil = minOf(max(10L, initialAnimationEndsAtMs - nowMs), nextDelay)
            return NativeChatBottomSettleTimerDecision.Wait(waitUntil)
        }

        lastObservedContentHeight = safeHeight
        if (safeDistance > BOTTOM_CONVERGENCE_TOLERANCE) {
            if (reapplyCount >= maxReapplyCount) {
                cancel(userInterrupted = false)
                return NativeChatBottomSettleTimerDecision.Expired
            }
            lastAppliedContentHeight = safeHeight
            reapplyCount += 1
            return NativeChatBottomSettleTimerDecision.Reapply(nextDelay)
        }

        return NativeChatBottomSettleTimerDecision.Wait(nextDelay)
    }

    companion object {
        const val DEFAULT_WINDOW_MS: Long = 750L
        const val DEFAULT_INITIAL_ANIMATION_GUARD_MS: Long = 350L
        const val BOTTOM_CONVERGENCE_TOLERANCE: Double = 2.0
        const val CONTENT_GROWTH_EPSILON: Double = 0.5
        const val TIMER_POLL_INTERVAL_MS: Long = 80L
        const val DEFAULT_MAX_REAPPLY_COUNT: Int = 24
    }
}

// ---- Markdown Transcript Export ----

object NativeChatTranscriptExporter {
    fun toMarkdown(
        title: String?,
        timeline: List<NativeChatTimelineItem>,
        compactionSummaries: Map<String, NativeChatCompactionDetail> = emptyMap(),
        commandOutputIds: Set<String> = emptySet(),
        pageDeltaIds: Set<String> = emptySet(),
    ): String {
        val sections = mutableListOf<String>()
        val cleanTitle = title?.trim().orEmpty()
        if (cleanTitle.isNotEmpty()) {
            sections.add("# $cleanTitle")
        }

        for (item in timeline) {
            when (item) {
                is NativeChatTimelineItem.Message -> when (item.role) {
                    NativeChatEntryRole.USER -> {
                        val sb = StringBuilder("## User\n\n")
                        val trimmed = item.text.trim()
                        when {
                            trimmed.isNotEmpty() -> sb.append(item.text)
                            item.attachmentNames.isNotEmpty() ->
                                sb.append("_Attachments: ${item.attachmentNames.joinToString(", ")}_")
                            else -> sb.append("_Image prompt_")
                        }
                        if (item.attachmentNames.isNotEmpty() && trimmed.isNotEmpty()) {
                            sb.append("\n\n_Attachments: ${item.attachmentNames.joinToString(", ")}_")
                        }
                        sections.add(sb.toString())
                    }
                    NativeChatEntryRole.ASSISTANT -> {
                        val trimmed = item.text.trim()
                        if (trimmed.isNotEmpty()) {
                            sections.add("## Assistant\n\n$trimmed")
                        }
                    }
                    NativeChatEntryRole.SYSTEM -> {
                        val trimmed = item.text.trim()
                        if (trimmed.isNotEmpty()) {
                            sections.add("> $trimmed")
                        }
                    }
                }

                is NativeChatTimelineItem.Thinking -> Unit

                is NativeChatTimelineItem.ToolCall -> {
                    val tool = item.tool
                    val statusSuffix = when (tool.status) {
                        NativeChatToolStatus.ERROR -> " (failed)"
                        NativeChatToolStatus.DENIED -> " (denied)"
                        else -> ""
                    }
                    sections.add("_Tool: `${tool.name}` — ${tool.summary}${statusSuffix}_")
                }

                is NativeChatTimelineItem.BrowserHelp -> {
                    sections.add("> Browser help: ${item.request.reason}")
                }

                is NativeChatTimelineItem.Notice -> {
                    when {
                        item.id in pageDeltaIds -> Unit // Never export raw untrusted page_delta cards
                        item.id in compactionSummaries -> {
                            val compaction = compactionSummaries.getValue(item.id)
                            var block = "---\n\n_${compaction.headlineText}_"
                            if (compaction.summary.trim().isNotEmpty()) {
                                block += "\n\n```\n${compaction.summary}\n```"
                            }
                            sections.add(block)
                        }
                        item.id in commandOutputIds -> {
                            sections.add("```\n${item.text}\n```")
                        }
                        item.text.trim().isNotEmpty() -> {
                            sections.add("> ${item.text}")
                        }
                    }
                }

                is NativeChatTimelineItem.TurnFooter -> Unit
            }
        }

        return if (sections.isEmpty()) "" else sections.joinToString("\n\n") + "\n"
    }

    fun suggestedFilename(title: String?, customArg: String? = null): String {
        val rawBase = customArg?.trim()?.takeIf { it.isNotEmpty() }
            ?: title?.trim()?.takeIf { it.isNotEmpty() }
            ?: "conversation"
        val cleaned = rawBase
            .replace('/', '-')
            .replace('\\', '-')
            .replace(':', '-')
            .trim { it.isWhitespace() || it == '.' }
        val stem = if (cleaned.isEmpty()) "conversation" else cleaned.take(80)
        return if (stem.lowercase(Locale.US).endsWith(".md")) stem else "$stem.md"
    }
}

// ---- Composer Up/Down Prompt History Navigator ----

data class NativePromptHistoryStepResult(
    val consumed: Boolean,
    val nextDraft: String?,
)

class NativeChatPromptHistoryNavigator(
    initialIndex: Int? = null,
    initialSavedDraft: String = "",
) {
    var index: Int? = initialIndex
        private set
    var savedDraft: String = initialSavedDraft
        private set

    fun stepPrevious(
        currentDraft: String,
        history: List<String>,
    ): NativePromptHistoryStepResult {
        if (history.isEmpty()) {
            return NativePromptHistoryStepResult(consumed = false, nextDraft = null)
        }
        val current = index
        if (current != null) {
            val next = min(history.size - 1, current + 1)
            if (next == current) {
                return NativePromptHistoryStepResult(consumed = true, nextDraft = null)
            }
            index = next
            return NativePromptHistoryStepResult(consumed = true, nextDraft = history[next])
        }
        if (currentDraft.trim().isNotEmpty()) {
            return NativePromptHistoryStepResult(consumed = false, nextDraft = null)
        }
        savedDraft = currentDraft
        index = 0
        return NativePromptHistoryStepResult(consumed = true, nextDraft = history[0])
    }

    fun stepNext(history: List<String>): NativePromptHistoryStepResult {
        val current = index ?: return NativePromptHistoryStepResult(consumed = false, nextDraft = null)
        if (current > 0 && current - 1 < history.size) {
            val prev = current - 1
            index = prev
            return NativePromptHistoryStepResult(consumed = true, nextDraft = history[prev])
        }
        val restore = savedDraft
        index = null
        savedDraft = ""
        return NativePromptHistoryStepResult(consumed = true, nextDraft = restore)
    }

    fun handleDraftDidChange(newDraft: String, history: List<String>) {
        val current = index ?: return
        if (current in history.indices && newDraft == history[current]) {
            return
        }
        index = null
        savedDraft = ""
    }

    fun reset() {
        index = null
        savedDraft = ""
    }
}

// ---- Follow-Up Suggestion Chip Policy (PA-450) ----

/** Outcome of tapping a follow-up suggestion chip in the native chat transcript. */
sealed class NativeFollowUpSuggestionResult {
    /** Composer was empty — filled with [nextDraft]; never auto-sends or touches attachments. */
    data class FilledEmptyDraft(val nextDraft: String) : NativeFollowUpSuggestionResult()

    /**
     * Composer already had non-empty text — preserved existing draft verbatim and appended
     * the suggestion on a new line so a half-written prompt is never lost; never auto-sends
     * or touches staged/uploaded attachments.
     */
    data class AppendedToNonEmptyDraft(val nextDraft: String) : NativeFollowUpSuggestionResult()

    /** No-op (locked, blank suggestion, or exact suggestion already present at the end of draft). */
    data object Ignored : NativeFollowUpSuggestionResult()
}

object NativeFollowUpSuggestionPolicy {
    /**
     * Resolves how tapping a follow-up suggestion chip updates the composer draft.
     *
     * Invariants:
     * - Strictly fills the composer (matching Mac/iPad) — NEVER auto-sends and NEVER
     *   dispatches or alters staged/uploaded attachments.
     * - Never overwrites or destroys an existing non-empty draft.
     */
    fun resolve(
        currentDraft: String,
        suggestion: String,
        isLocked: Boolean,
    ): NativeFollowUpSuggestionResult {
        if (isLocked) return NativeFollowUpSuggestionResult.Ignored
        val cleanSuggestion = suggestion.trim()
        if (cleanSuggestion.isEmpty()) return NativeFollowUpSuggestionResult.Ignored

        val trimmedDraft = currentDraft.trim()
        if (trimmedDraft.isEmpty()) {
            return NativeFollowUpSuggestionResult.FilledEmptyDraft(cleanSuggestion)
        }
        val trimmedEnd = currentDraft.trimEnd()
        if (trimmedDraft == cleanSuggestion || trimmedEnd.endsWith("\n$cleanSuggestion")) {
            return NativeFollowUpSuggestionResult.Ignored
        }
        return NativeFollowUpSuggestionResult.AppendedToNonEmptyDraft("$trimmedEnd\n$cleanSuggestion")
    }
}

private fun JsonObject.parityStr(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

private fun JsonObject.parityBool(key: String): Boolean? =
    (this[key] as? JsonPrimitive)?.booleanOrNull

private fun JsonObject.parityInt(key: String): Int? =
    (this[key] as? JsonPrimitive)?.intOrNull

private fun JsonObject.parityLong(key: String): Long? =
    (this[key] as? JsonPrimitive)?.longOrNull
