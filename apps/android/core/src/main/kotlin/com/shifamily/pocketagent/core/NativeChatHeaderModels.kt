package com.shifamily.pocketagent.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import java.text.DateFormat
import java.text.NumberFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

// ---- Grouped Standing Disclosures, Chat Header Models, Composer Status & Approval Mode (PA-450) ----

/**
 * Severity level for a standing disclosure notice in a session or chat header.
 * Sorted strictly `DANGER -> WARN -> INFO` so grouped header indicators always
 * carry the highest-severity visual cue.
 */
enum class NativeDisclosureVariant(val wireValue: String, val sortPriority: Int) {
    DANGER("danger", 0),
    WARN("warn", 1),
    INFO("info", 2),
}

enum class NativeDisclosureIcon(val wireValue: String) {
    SHIELD("shield"),
    INFO("info"),
    HUB("hub"),
    SEARCH("search"),
    GLOBE("globe"),
    LAPTOP("laptop"),
}

data class NativeDisclosureItem(
    val id: String,
    val variant: NativeDisclosureVariant,
    val icon: NativeDisclosureIcon,
    val label: String,
    val detail: String,
)

data class NativeDisclosurePillSummary(
    val sortedItems: List<NativeDisclosureItem>,
) {
    init {
        require(sortedItems.isNotEmpty()) { "NativeDisclosurePillSummary requires at least one item" }
    }

    val primary: NativeDisclosureItem = sortedItems.first()
    val extraCount: Int = max(0, sortedItems.size - 1)
    val totalCount: Int = sortedItems.size
    val wideTitle: String = if (extraCount > 0) "${primary.label} +$extraCount" else primary.label
    val compactCountText: String = sortedItems.size.toString()
    val hoverTooltip: String = sortedItems.joinToString("\n") { "${it.label} — ${it.detail}" }
    val accessibilitySummary: String = sortedItems.joinToString(" · ") { "${it.label}: ${it.detail}" }
}

object NativeDisclosureBuilder {
    /**
     * Modes known NOT to escalate tool auto-approval beyond the host's base policy
     * (mirrors `SAFE_AGENT_MODES` in `packages/protocol/src/agent-events.ts`).
     */
    val SAFE_AGENT_MODES: Set<String> = setOf("default", "plan", "dontask")

    const val SKIP_PERMISSIONS_MODE_NOTE: String =
        "Session-wide auto-approve is on — tool calls are bypassed regardless of mode."

    const val GEMINI_LIVE_DISCLOSURE_TEXT: String =
        "Live mode in this chat uses Gemini Live. While it is on, your voice, this conversation and tool results (such as files it reads and session output) are sent to Google. Gemini bills audio for as long as the mic is open."

    const val GEMINI_LIVE_UNAVAILABLE_TEXT: String =
        "This agent is set to use Gemini Live for live mode, but no usable Gemini Live model and API key are configured on this server, so live mode is unavailable here. Assign a live model on a Gemini provider in Providers and Models."

    /** Fails closed: any non-empty mode outside [SAFE_AGENT_MODES] is treated as auto-approving. */
    fun isAutoApprovingAgentMode(mode: String?): Boolean {
        val normalized = mode?.trim()?.lowercase(Locale.US) ?: return false
        if (normalized.isEmpty()) return false
        return normalized !in SAFE_AGENT_MODES
    }

    /** Stable sort by severity (`DANGER -> WARN -> INFO`) preserving caller order within a level. */
    fun sort(items: List<NativeDisclosureItem>): List<NativeDisclosureItem> =
        items.withIndex()
            .sortedWith(compareBy<IndexedValue<NativeDisclosureItem>> { it.value.variant.sortPriority }.thenBy { it.index })
            .map { it.value }

    fun pillSummary(items: List<NativeDisclosureItem>): NativeDisclosurePillSummary? {
        if (items.isEmpty()) return null
        return NativeDisclosurePillSummary(sortedItems = sort(items))
    }

    fun buildCodingSessionDisclosures(
        session: NativeChatSessionMetadata?,
        currentModeId: String?,
        currentModeLabel: String?,
        fallbackSkipPermissions: Boolean = false,
        fallbackAgentDisplayName: String? = null,
    ): List<NativeDisclosureItem> {
        val items = mutableListOf<NativeDisclosureItem>()

        val skipPermissions = session?.skipPermissionsEnabled ?: fallbackSkipPermissions
        val modeAutoApproves = isAutoApprovingAgentMode(currentModeId)
        val agentName = nonEmpty(session?.agentDisplayName)
            ?: nonEmpty(fallbackAgentDisplayName)
            ?: "The agent"

        if (skipPermissions || modeAutoApproves) {
            val detail = if (modeAutoApproves) {
                when (currentModeId) {
                    "auto" ->
                        "Mode: Auto — $agentName auto-approves file edits and safe commands without asking. Any session-wide skip-permissions or host settings bypass also remains active."
                    "accept-edits", "acceptEdits" ->
                        "Mode: Accept edits — $agentName auto-approves file edits in the workspace without asking. Any session-wide skip-permissions or host settings bypass also remains active."
                    "bypassPermissions" ->
                        "Mode: Bypass permissions — $agentName bypasses all tool approval checks without asking."
                    else -> {
                        val modeTitle = nonEmpty(currentModeLabel) ?: nonEmpty(currentModeId) ?: "Auto"
                        "Mode: $modeTitle — this mode may auto-approve tool calls without asking."
                    }
                }
            } else {
                "Approvals are bypassed for this session — tool calls run unattended."
            }
            val label = if (modeAutoApproves) {
                val modeLabel = nonEmpty(currentModeLabel) ?: nonEmpty(currentModeId)
                if (modeLabel != null) "Auto-approve · $modeLabel" else "Auto-approve"
            } else {
                "Auto-approve"
            }
            items.add(
                NativeDisclosureItem(
                    id = "auto-approve",
                    variant = NativeDisclosureVariant.DANGER,
                    icon = NativeDisclosureIcon.SHIELD,
                    label = label,
                    detail = detail,
                ),
            )
        }

        nonEmpty(session?.approvalDisclosure)?.let { approvalDisclosure ->
            items.add(
                NativeDisclosureItem(
                    id = "approval-disclosure",
                    variant = NativeDisclosureVariant.WARN,
                    icon = NativeDisclosureIcon.INFO,
                    label = "Edits auto-approved",
                    detail = approvalDisclosure,
                ),
            )
        }

        nonEmpty(session?.providerDisclosure)?.let { providerDisclosure ->
            items.add(
                NativeDisclosureItem(
                    id = "provider-disclosure",
                    variant = NativeDisclosureVariant.WARN,
                    icon = NativeDisclosureIcon.INFO,
                    label = "Notice",
                    detail = providerDisclosure,
                ),
            )
        }

        if (session?.fleetMcpAttached == true) {
            items.add(
                NativeDisclosureItem(
                    id = "fleet-mcp",
                    variant = NativeDisclosureVariant.WARN,
                    icon = NativeDisclosureIcon.HUB,
                    label = "Fleet MCP",
                    detail = "Fleet MCP is attached: this session’s agent can list the Hub’s hosts and start work on them. Approvals on those hosts still wait for a person there.",
                ),
            )
        }

        if (session?.notesMcpAttached == true) {
            items.add(
                NativeDisclosureItem(
                    id = "notes-mcp",
                    variant = NativeDisclosureVariant.INFO,
                    icon = NativeDisclosureIcon.SEARCH,
                    label = "Notes search",
                    detail = "Notes search MCP is attached (read-only): this session can list vaults, search across all Notes vaults, and read notes via PocketAgent's /mcp. No MCP write tool is exposed; file edits still go through this agent's approval-gated tools.",
                ),
            )
        }

        if (session?.browserMcpAttached == true) {
            items.add(
                NativeDisclosureItem(
                    id = "browser-mcp",
                    variant = NativeDisclosureVariant.WARN,
                    icon = NativeDisclosureIcon.GLOBE,
                    label = "Browser MCP",
                    detail = "Browser MCP is attached (loopback, session-scoped): this session can inspect and drive this project's shared Chromium browser. Password fields are refused; logins stay in the shared profile.",
                ),
            )
        }

        if (session?.desktopMcpAttached == true) {
            items.add(
                NativeDisclosureItem(
                    id = "desktop-mcp",
                    variant = NativeDisclosureVariant.WARN,
                    icon = NativeDisclosureIcon.LAPTOP,
                    label = "Desktop MCP",
                    detail = "Desktop MCP is attached (loopback, session-scoped): this session can capture the screen, inspect UI Automation, and send approval-gated input on this host. Password fields are refused; UAC prompts and elevated windows require a person at the machine.",
                ),
            )
        }

        return sort(items)
    }

    fun buildPlannerChatDisclosures(
        chat: NativeChatPlannerMetadata?,
        attachedDocWorkspace: NativeChatAttachedDocWorkspace?,
        fallbackSkipToolApprovals: Boolean = false,
        geminiLiveStatus: NativeChatGeminiLiveStatus? = null,
        includeGeminiLiveInPill: Boolean = false,
    ): List<NativeDisclosureItem> {
        val items = mutableListOf<NativeDisclosureItem>()

        val skipApprovals = chat?.skipToolApprovalsEnabled ?: fallbackSkipToolApprovals
        if (skipApprovals) {
            items.add(
                NativeDisclosureItem(
                    id = "skip-tool-approvals",
                    variant = NativeDisclosureVariant.DANGER,
                    icon = NativeDisclosureIcon.SHIELD,
                    label = "Auto-approve",
                    detail = "Tool approvals are bypassed in this chat. It was started by a trigger configured to skip them, so its file and command tools run without asking.",
                ),
            )
        }

        val workspaceAutoApprove: Pair<String, Boolean> = when {
            attachedDocWorkspace != null ->
                attachedDocWorkspace.name to (attachedDocWorkspace.autoApproveEdits && attachedDocWorkspace.versionStoreAvailable)
            chat?.docWorkspaceAutoApproveEdits == true ->
                (nonEmpty(chat.docWorkspaceName) ?: "attached workspace") to true
            else -> "" to false
        }

        if (workspaceAutoApprove.second) {
            items.add(
                NativeDisclosureItem(
                    id = "workspace-auto-approve-edits",
                    variant = NativeDisclosureVariant.WARN,
                    icon = NativeDisclosureIcon.INFO,
                    label = "Edits auto-approved",
                    detail = "Auto-approve edits is enabled for workspace ${workspaceAutoApprove.first}. File, notebook, annotation, sticker, and image tools inside this workspace run without asking (file, notebook, and annotation changes save automatic version snapshots for undo; sticker and image generation may incur provider API cost). Shell commands, MCP tools, settings, and paths outside this workspace still require approval.",
                ),
            )
        }

        if (includeGeminiLiveInPill && geminiLiveStatus != null && geminiLiveStatus.selectedForAgent) {
            items.add(
                NativeDisclosureItem(
                    id = "gemini-live",
                    variant = if (geminiLiveStatus.serverAvailable) NativeDisclosureVariant.INFO else NativeDisclosureVariant.WARN,
                    icon = NativeDisclosureIcon.INFO,
                    label = if (geminiLiveStatus.serverAvailable) "Gemini Live" else "Gemini Live unavailable",
                    detail = geminiLiveStatus.disclosureText,
                ),
            )
        }

        return sort(items)
    }

    internal fun nonEmpty(raw: String?): String? = raw?.trim()?.takeIf { it.isNotEmpty() }
}

// ---- Connection & Session Status Badges ----

enum class NativeChatConnectionBadgeState(val label: String) {
    CONNECTING("Connecting"),
    CONNECTED("Connected"),
    RECONNECTING("Reconnecting"),
    DISCONNECTED("Disconnected"),
}

enum class NativeChatSessionStatusBadge(val label: String) {
    STARTING("Starting"),
    RUNNING("Running"),
    IDLE("Idle"),
    RESUMING("Resuming"),
    EXITED("Exited"),
    KILLED("Killed"),
    ERROR("Error"),
    INTERRUPTED("Interrupted");

    val isAliveOrResuming: Boolean
        get() = this == STARTING || this == RUNNING || this == IDLE || this == RESUMING
}

// ---- Holder / Durability Chip ----

enum class NativeSessionHolderMode(val wireValue: String) {
    HELD("held"),
    TMUX("tmux"),
    DIRECT("direct"),
}

data class NativeSessionHolderPresentation(
    val mode: NativeSessionHolderMode,
    val label: String,
    val tooltip: String,
)

// ---- Agent Mode, Model, Context Usage, Rate Limit ----

data class NativeAgentModeInfo(
    val id: String,
    val name: String,
    val description: String = "",
) {
    val isAutoApproving: Boolean
        get() = NativeDisclosureBuilder.isAutoApprovingAgentMode(id)

    val isPlan: Boolean
        get() = id.trim().equals("plan", ignoreCase = true)

    companion object {
        fun parse(obj: JsonObject): NativeAgentModeInfo? {
            val id = obj.headerStr("id")?.takeIf { it.isNotEmpty() } ?: return null
            val name = obj.headerStr("name")?.takeIf { it.isNotEmpty() } ?: id
            val description = obj.headerStr("description").orEmpty()
            return NativeAgentModeInfo(id = id, name = name, description = description)
        }
    }
}

/**
 * Model catalog entry with dynamic free-form [supportedEffortLevels] reported by the backend
 * (never hard-coded) and [supportsEffort].
 */
data class NativeChatModelInfo(
    val value: String,
    val resolvedModel: String? = null,
    val displayName: String,
    val description: String = "",
    val group: String? = null,
    val supportsEffort: Boolean = false,
    val supportedEffortLevels: List<String> = emptyList(),
    val imageOnly: Boolean = false,
) {
    val id: String get() = value

    companion object {
        fun parse(obj: JsonObject): NativeChatModelInfo? {
            val value = obj.headerStr("value")?.takeIf { it.isNotEmpty() } ?: return null
            val displayName = obj.headerStr("displayName")?.takeIf { it.isNotEmpty() } ?: value
            val resolvedModel = obj.headerStr("resolvedModel")?.takeIf { it.isNotEmpty() }
            val description = obj.headerStr("description").orEmpty()
            val group = obj.headerStr("group")?.takeIf { it.isNotEmpty() }
            val supportsEffort = obj.headerBool("supportsEffort") ?: false
            val supportedEffortLevels = (obj["supportedEffortLevels"] as? JsonArray)
                ?.mapNotNull { entry ->
                    (entry as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
                }
                .orEmpty()
            val imageOnly = obj.headerBool("imageOnly") ?: false
            return NativeChatModelInfo(
                value = value,
                resolvedModel = resolvedModel,
                displayName = displayName,
                description = description,
                group = group,
                supportsEffort = supportsEffort,
                supportedEffortLevels = supportedEffortLevels,
                imageOnly = imageOnly,
            )
        }
    }
}

data class NativeContextUsage(
    val usedTokens: Int,
    val contextWindow: Int,
) {
    val safeUsedTokens: Int = max(0, usedTokens)
    val safeContextWindow: Int = max(0, contextWindow)
}

enum class NativeContextUsageLevel {
    NORMAL,
    WARN,
    DANGER,
}

data class NativeContextUsagePresentation(
    val percent: Int,
    val label: String,
    val detail: String,
    val level: NativeContextUsageLevel,
)

data class NativeRateLimitInfo(
    val provider: String,
    val resetsAtMs: Long? = null,
    val limitType: String? = null,
    val resetsAtLabel: String? = null,
) {
    fun detailText(
        locale: Locale = Locale.getDefault(),
        timeZone: TimeZone = TimeZone.getDefault(),
    ): String {
        if (resetsAtMs != null && resetsAtMs > 0L) {
            val fmt = DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT, locale).apply {
                this.timeZone = timeZone
            }
            return "Usage limit reached. Resets ${fmt.format(Date(resetsAtMs))}."
        }
        val label = resetsAtLabel?.trim()
        if (!label.isNullOrEmpty()) {
            return "Usage limit reached. Resets $label."
        }
        return "Usage limit reached. Reset time is unavailable."
    }

    companion object {
        fun parse(obj: JsonObject): NativeRateLimitInfo? {
            val provider = obj.headerStr("provider")?.takeIf { it.isNotEmpty() } ?: return null
            val resetsAtMs = obj.headerLong("resetsAt")
            val limitType = obj.headerStr("limitType")
            val resetsAtLabel = obj.headerStr("resetsAtLabel")
            return NativeRateLimitInfo(
                provider = provider,
                resetsAtMs = resetsAtMs,
                limitType = limitType,
                resetsAtLabel = resetsAtLabel,
            )
        }
    }
}

// ---- Background Tasks ----

sealed class NativeChatBackgroundTaskItem {
    abstract val id: String
    abstract val isRunning: Boolean

    data class Command(override val id: String, val command: String) : NativeChatBackgroundTaskItem() {
        override val isRunning: Boolean = true
    }

    data class SubagentSession(
        override val id: String,
        val sessionId: String,
        val title: String,
        val subtitle: String,
        override val isRunning: Boolean,
        val hostId: String?,
        val cwd: String?,
        val agentDisplayName: String,
        val skipPermissionsEnabled: Boolean,
    ) : NativeChatBackgroundTaskItem()

    data class SubagentChat(
        override val id: String,
        val chatId: String,
        val title: String,
        val subtitle: String,
        override val isRunning: Boolean,
        val hostId: String?,
        val workspaceName: String,
        val skipToolApprovalsEnabled: Boolean,
    ) : NativeChatBackgroundTaskItem()

    data class WakeTimer(
        override val id: String,
        val dueAtMs: Long,
        val delaySeconds: Int,
    ) : NativeChatBackgroundTaskItem() {
        override val isRunning: Boolean = true
    }

    val isWakeTimer: Boolean get() = this is WakeTimer
    val isCommand: Boolean get() = this is Command

    val nativeTarget: FastPathTargetSelection?
        get() = when (this) {
            is SubagentSession -> FastPathTargetSelection.CodingSession(
                sessionId = sessionId,
                hostId = hostId,
                title = title,
                agentDisplayName = agentDisplayName,
                cwd = cwd,
                isLive = isRunning,
                skipPermissionsEnabled = skipPermissionsEnabled,
            )
            is SubagentChat -> FastPathTargetSelection.PlannerChat(
                chatId = chatId,
                hostId = hostId,
                title = title,
                workspaceName = workspaceName,
                skipToolApprovalsEnabled = skipToolApprovalsEnabled,
            )
            is Command, is WakeTimer -> null
        }
}

data class NativeBackgroundTasksSummary(
    val activeCount: Int,
    val finishedCount: Int,
    val label: String,
    val preview: String?,
)

// ---- Git Context & Session / Planner Metadata ----

data class NativeChatGitContext(
    val projectName: String? = null,
    val worktreeName: String? = null,
    val gitBranch: String? = null,
    val gitStatus: String? = null,
    val gitCommit: String? = null,
) {
    val branchDisplayLabel: String
        get() = gitBranch?.takeIf { it.isNotEmpty() } ?: "HEAD"

    val showWorktree: Boolean
        get() = !worktreeName.isNullOrEmpty() && worktreeName != gitBranch

    val gitStatusLabel: String?
        get() = when (gitStatus) {
            "clean" -> "Clean working tree"
            "unpushed" -> "Unpushed commits"
            "dirty" -> "Uncommitted changes"
            else -> null
        }
}

data class NativeChatSessionMetadata(
    val id: String,
    val title: String = "",
    val agent: String = "",
    val agentDisplayName: String = "",
    val cwd: String = "",
    val workspaceLabel: String = "",
    val status: String = "running",
    val backend: String = "direct",
    val transport: String = "structured",
    val agentSessionId: String? = null,
    val durable: Boolean = false,
    val skipPermissionsEnabled: Boolean = false,
    val providerDisclosure: String? = null,
    val approvalDisclosure: String? = null,
    val backgroundCommands: List<String> = emptyList(),
    val fleetMcpAttached: Boolean = false,
    val notesMcpAttached: Boolean = false,
    val browserMcpAttached: Boolean = false,
    val desktopMcpAttached: Boolean = false,
    val holderProcessId: String? = null,
    val holderMode: String? = null,
    val holderDirectReason: String? = null,
    val busy: Boolean = false,
    val rateLimit: NativeRateLimitInfo? = null,
    val agentMode: String? = null,
    val additionalDirectories: List<String> = emptyList(),
    val model: String? = null,
    val resuming: Boolean = false,
    val resumingReason: String? = null,
    val gitBranch: String? = null,
    val gitStatus: String? = null,
    val gitCommit: String? = null,
    val worktreeName: String? = null,
) {
    val isLive: Boolean
        get() = status == "running" || status == "starting"

    /** Preserves REST-fetched git fields when a subsequent WS `attached`/`status` frame omits them. */
    fun mergingGitMetadata(previous: NativeChatSessionMetadata?): NativeChatSessionMetadata {
        if (previous == null || previous.id != id || previous.cwd != cwd) return this
        val nextHasGit = gitBranch != null || gitStatus != null || gitCommit != null || worktreeName != null
        if (nextHasGit) return this
        val prevHasGit = previous.gitBranch != null || previous.gitStatus != null ||
            previous.gitCommit != null || previous.worktreeName != null
        if (!prevHasGit) return this
        return copy(
            gitBranch = previous.gitBranch,
            gitStatus = previous.gitStatus,
            gitCommit = previous.gitCommit,
            worktreeName = previous.worktreeName,
        )
    }

    companion object {
        fun parse(obj: JsonObject): NativeChatSessionMetadata? {
            val id = obj.headerStr("id")?.takeIf { it.isNotEmpty() } ?: return null
            val rateLimitObj = obj["rateLimit"] as? JsonObject
            val agent = obj.headerStr("agent").orEmpty()
            return NativeChatSessionMetadata(
                id = id,
                title = obj.headerStr("title").orEmpty(),
                agent = agent,
                agentDisplayName = obj.headerStr("agentDisplayName") ?: agent.ifEmpty { "Agent" },
                cwd = obj.headerStr("cwd").orEmpty(),
                workspaceLabel = obj.headerStr("workspaceLabel").orEmpty(),
                status = obj.headerStr("status") ?: "running",
                backend = obj.headerStr("backend") ?: "direct",
                transport = obj.headerStr("transport") ?: "structured",
                agentSessionId = obj.headerStr("agentSessionId"),
                durable = obj.headerBool("durable") ?: false,
                skipPermissionsEnabled = obj.headerBool("skipPermissionsEnabled") ?: false,
                providerDisclosure = obj.headerStr("providerDisclosure"),
                approvalDisclosure = obj.headerStr("approvalDisclosure"),
                backgroundCommands = (obj["backgroundCommands"] as? JsonArray)
                    ?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull }
                    .orEmpty(),
                fleetMcpAttached = obj.headerBool("fleetMcpAttached") ?: false,
                notesMcpAttached = obj.headerBool("notesMcpAttached") ?: false,
                browserMcpAttached = obj.headerBool("browserMcpAttached") ?: false,
                desktopMcpAttached = obj.headerBool("desktopMcpAttached") ?: false,
                holderProcessId = obj.headerStr("holderProcessId"),
                holderMode = obj.headerStr("holderMode"),
                holderDirectReason = obj.headerStr("holderDirectReason"),
                busy = obj.headerBool("busy") ?: false,
                rateLimit = rateLimitObj?.let { NativeRateLimitInfo.parse(it) },
                agentMode = obj.headerStr("agentMode"),
                additionalDirectories = (obj["additionalDirectories"] as? JsonArray)
                    ?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull }
                    .orEmpty(),
                model = obj.headerStr("model"),
                resuming = obj.headerBool("resuming") ?: false,
                resumingReason = obj.headerStr("resumingReason"),
                gitBranch = obj.headerStr("gitBranch"),
                gitStatus = obj.headerStr("gitStatus"),
                gitCommit = obj.headerStr("gitCommit"),
                worktreeName = obj.headerStr("worktreeName"),
            )
        }
    }
}

data class NativePlannerWakeTimer(
    val dueAtMs: Long,
    val delaySeconds: Int,
) {
    val safeDelaySeconds: Int = max(1, delaySeconds)
}

data class NativeChatPlannerMetadata(
    val id: String,
    val workspaceId: String? = null,
    val workspaceName: String = "Pocket Agent",
    val title: String? = null,
    val lastModelId: String? = null,
    val lastEffort: String? = null,
    val thinkingEnabled: Boolean = true,
    val skipToolApprovalsEnabled: Boolean = false,
    val parentChatId: String? = null,
    val docWorkspaceId: String? = null,
    val docWorkspaceName: String? = null,
    val docWorkspaceAutoApproveEdits: Boolean = false,
    val pendingWakeTimer: NativePlannerWakeTimer? = null,
    val pendingSubagentsCount: Int = 0,
    val busy: Boolean = false,
) {
    companion object {
        fun parse(obj: JsonObject): NativeChatPlannerMetadata? {
            val id = obj.headerStr("id")?.takeIf { it.isNotEmpty() } ?: return null
            val timerObj = obj["pendingWakeTimer"] as? JsonObject
            val wakeTimer = if (timerObj != null) {
                val dueAt = timerObj.headerLong("dueAt")
                val delaySec = timerObj.headerInt("delaySeconds") ?: 0
                if (dueAt != null && delaySec > 0) {
                    NativePlannerWakeTimer(dueAtMs = dueAt, delaySeconds = delaySec)
                } else {
                    null
                }
            } else {
                null
            }
            val rawEffort = obj.headerStr("lastEffort")?.trim()?.takeIf { it.isNotEmpty() }
            return NativeChatPlannerMetadata(
                id = id,
                workspaceId = obj.headerStr("workspaceId"),
                workspaceName = obj.headerStr("workspaceName") ?: "Pocket Agent",
                title = obj.headerStr("title"),
                lastModelId = obj.headerStr("lastModelId"),
                lastEffort = rawEffort,
                thinkingEnabled = obj.headerBool("thinkingEnabled") ?: true,
                skipToolApprovalsEnabled = obj.headerBool("skipToolApprovalsEnabled") ?: false,
                parentChatId = obj.headerStr("parentChatId"),
                docWorkspaceId = obj.headerStr("docWorkspaceId"),
                docWorkspaceName = obj.headerStr("docWorkspaceName"),
                docWorkspaceAutoApproveEdits = obj.headerBool("docWorkspaceAutoApproveEdits") ?: false,
                pendingWakeTimer = wakeTimer,
                pendingSubagentsCount = max(0, obj.headerInt("pendingSubagentsCount") ?: 0),
                busy = obj.headerBool("busy") ?: false,
            )
        }
    }
}

data class NativeChatSharedBrowserScope(
    val id: String,
    val label: String,
    val state: String,
    val pendingHelp: Int = 0,
) {
    val isRunning: Boolean get() = state == "running"

    val tooltip: String
        get() = if (isRunning) {
            "The shared browser is running — watch or drive it"
        } else {
            "Open the shared browser (keeps logins)"
        }

    fun openRequest(hostId: String?, hostLabel: String?): NativeBrowserOpenRequest =
        NativeBrowserOpenRequest(
            browserId = id,
            hostId = hostId,
            hostLabel = hostLabel,
            label = label.ifEmpty { "Shared Browser" },
        )

    companion object {
        fun parse(obj: JsonObject): NativeChatSharedBrowserScope? {
            val browser = (obj["browser"] as? JsonObject) ?: return null
            val id = browser.headerStr("id") ?: return null
            if (!NativeBrowserIdValidator.isValid(id)) return null
            return NativeChatSharedBrowserScope(
                id = id,
                label = browser.headerStr("label") ?: "Shared Browser",
                state = browser.headerStr("state") ?: "stopped",
                pendingHelp = max(0, browser.headerInt("pendingHelp") ?: 0),
            )
        }
    }
}

data class NativeChatAttachedDocWorkspace(
    val id: String,
    val name: String,
    val path: String = "",
    val kind: String = "documents",
    val autoApproveEdits: Boolean = false,
    val versionStoreAvailable: Boolean = true,
) {
    companion object {
        fun parse(obj: JsonObject): NativeChatAttachedDocWorkspace? {
            val id = obj.headerStr("id")?.takeIf { it.isNotEmpty() } ?: return null
            val name = obj.headerStr("name") ?: return null
            return NativeChatAttachedDocWorkspace(
                id = id,
                name = name,
                path = obj.headerStr("path").orEmpty(),
                kind = obj.headerStr("kind") ?: "documents",
                autoApproveEdits = obj.headerBool("autoApproveEdits") ?: false,
                versionStoreAvailable = obj.headerBool("versionStoreAvailable") ?: true,
            )
        }
    }
}

data class NativeChatGeminiLiveStatus(
    val selectedForAgent: Boolean,
    val serverAvailable: Boolean,
) {
    val isConfigured: Boolean get() = selectedForAgent && serverAvailable

    val disclosureText: String
        get() = if (serverAvailable) {
            NativeDisclosureBuilder.GEMINI_LIVE_DISCLOSURE_TEXT
        } else {
            NativeDisclosureBuilder.GEMINI_LIVE_UNAVAILABLE_TEXT
        }

    companion object {
        val DEFAULT = NativeChatGeminiLiveStatus(selectedForAgent = false, serverAvailable = false)
    }
}

data class NativeChatSessionArtifactsSummary(
    val supported: Boolean,
    val totalCount: Int,
    val primaryCount: Int,
) {
    companion object {
        val EMPTY = NativeChatSessionArtifactsSummary(supported = false, totalCount = 0, primaryCount = 0)
    }
}

// ---- Formatting & Resolution Helpers ----

object NativeChatHeaderFormatter {
    private val CLAUDE_PREFIX_REGEX = Regex("^claude[\\s-]+", RegexOption.IGNORE_CASE)
    private val CHAIN_SEP_REGEX = Regex("\\s*(?:;|&&|\\|\\|)\\s+")
    private val REDIRECT_SUFFIX_REGEX = Regex("(?:\\s+(?:\\d?>{1,2}|&>)\\s*\\S+|\\s+\\d?>&\\d+)+$")

    fun describeHolderMode(session: NativeChatSessionMetadata): NativeSessionHolderPresentation? {
        val isHeld = session.holderMode == "held" ||
            (session.holderMode == null && !session.holderProcessId.isNullOrEmpty())
        if (isHeld) {
            return NativeSessionHolderPresentation(
                mode = NativeSessionHolderMode.HELD,
                label = "pa-holder",
                tooltip = "Held by the session holder (pa-holder) — this agent keeps running across PocketAgent restarts and reattaches automatically.",
            )
        }
        if (session.backend.equals("tmux", ignoreCase = true)) {
            return NativeSessionHolderPresentation(
                mode = NativeSessionHolderMode.TMUX,
                label = "tmux",
                tooltip = "Running in tmux — this session survives PocketAgent restarts.",
            )
        }
        if (session.transport != "structured" && session.holderMode != "direct" && session.backend != "direct") {
            return null
        }
        return NativeSessionHolderPresentation(
            mode = NativeSessionHolderMode.DIRECT,
            label = "direct",
            tooltip = formatDirectTooltip(session.holderDirectReason),
        )
    }

    private fun formatDirectTooltip(reason: String?): String = when (reason) {
        "setting_disabled" ->
            "Direct — will stop if PocketAgent restarts (\"Keep agents running across restarts\" was off when started)."
        "engine_unsupported" ->
            "Direct — will stop if PocketAgent restarts (this agent engine does not support the session holder yet)."
        "holder_not_configured" ->
            "Direct — will stop if PocketAgent restarts (no session holder is configured on this host)."
        "holder_unreachable" ->
            "Direct — will stop if PocketAgent restarts (the session holder was unreachable when started)."
        "holder_incompatible" ->
            "Direct — will stop if PocketAgent restarts (the session holder protocol version is incompatible)."
        "reattach_failed" ->
            "Direct — could not reattach to the previous held process after restart; running directly."
        "terminal_transport" ->
            "Direct — terminal sessions use the configured process backend rather than the session holder."
        else ->
            "Direct — will stop if PocketAgent restarts."
    }

    fun formatContextUsage(usage: NativeContextUsage): NativeContextUsagePresentation {
        val ratio = if (usage.safeContextWindow > 0) {
            usage.safeUsedTokens.toDouble() / usage.safeContextWindow.toDouble()
        } else {
            0.0
        }
        val percent = min(100, max(0, (ratio * 100.0 + 0.5).toInt()))
        val label = if (usage.safeUsedTokens > 0 && percent == 0) "<1% of context" else "$percent% of context"
        val level = when {
            percent >= 90 -> NativeContextUsageLevel.DANGER
            percent >= 75 -> NativeContextUsageLevel.WARN
            else -> NativeContextUsageLevel.NORMAL
        }
        val nf = NumberFormat.getIntegerInstance(Locale.US)
        val usedText = nf.format(usage.safeUsedTokens)
        val windowText = nf.format(usage.safeContextWindow)
        val detail = "$usedText / $windowText tokens ($label)"
        return NativeContextUsagePresentation(percent = percent, label = label, detail = detail, level = level)
    }

    fun findMatchingModel(
        models: List<NativeChatModelInfo>,
        modelId: String?,
    ): NativeChatModelInfo? {
        val raw = modelId?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        models.firstOrNull { it.value == raw }?.let { return it }
        models.firstOrNull { it.value != "default" && it.resolvedModel == raw }?.let { return it }
        return models.firstOrNull { it.resolvedModel == raw }
    }

    fun resolveCurrentModel(
        models: List<NativeChatModelInfo>,
        modelId: String?,
    ): NativeChatModelInfo? = findMatchingModel(models, modelId) ?: models.firstOrNull()

    fun modelDisplayName(
        models: List<NativeChatModelInfo>,
        modelId: String?,
    ): String? {
        val raw = modelId?.trim()?.takeIf { it.isNotEmpty() } ?: return models.firstOrNull()?.displayName
        findMatchingModel(models, raw)?.let { return it.displayName }
        val stripped = CLAUDE_PREFIX_REGEX.replaceFirst(raw, "")
        return stripped.ifEmpty { raw }
    }

    /** Human-friendly label for a free-form backend effort string (never hard-codes valid values). */
    fun effortLabel(level: String): String {
        val trimmed = level.trim()
        if (trimmed.isEmpty()) return "Default"
        return when (trimmed.lowercase(Locale.US)) {
            "low" -> "Low"
            "medium" -> "Medium"
            "high" -> "High"
            "xhigh" -> "Extra high"
            "max" -> "Max"
            "off" -> "Off"
            else -> trimmed.replaceFirstChar { it.uppercaseChar() }
        }
    }

    fun compactModelAndEffortLabel(
        modelLabel: String?,
        supportsEffort: Boolean,
        effort: String?,
        thinkingEnabled: Boolean,
    ): String {
        val modelPart = modelLabel?.trim()?.takeIf { it.isNotEmpty() } ?: "Model"
        if (!supportsEffort) return modelPart
        if (!thinkingEnabled || effort?.trim()?.equals("off", ignoreCase = true) == true) {
            return "$modelPart · Think off"
        }
        val cleanEffort = effort?.trim()?.takeIf { it.isNotEmpty() }
        return if (cleanEffort != null) "$modelPart · ${effortLabel(cleanEffort)}" else modelPart
    }

    fun resolveCurrentMode(
        modes: List<NativeAgentModeInfo>,
        modeId: String?,
    ): NativeAgentModeInfo? {
        if (!modeId.isNullOrEmpty()) {
            modes.firstOrNull { it.id == modeId }?.let { return it }
        }
        return modes.firstOrNull()
    }

    fun summarizeBackgroundCommand(raw: String, maxChars: Int = 32): String {
        val collapsed = raw.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }.joinToString(" ")
        if (collapsed.isEmpty()) return "background task"

        var head = collapsed
        var hasMore = false
        val chainMatch = CHAIN_SEP_REGEX.find(collapsed)
        if (chainMatch != null) {
            head = collapsed.substring(0, chainMatch.range.first).trim()
            hasMore = true
        }
        if (hasMore || head.length > maxChars) {
            val candidate = REDIRECT_SUFFIX_REGEX.replaceFirst(head, "").trim()
            if (candidate.isNotEmpty()) head = candidate
        }
        if (head.length > maxChars) {
            val limit = max(1, maxChars - 1)
            return "${head.take(limit).trim()}…"
        }
        return if (hasMore) "$head…" else head
    }

    fun formatWakeCountdown(remainingMs: Long): String {
        if (remainingMs <= 0L) return "waking…"
        val totalSec = ((remainingMs + 999L) / 1000L).toInt()
        if (totalSec < 60) return "${totalSec}s"
        val minutes = totalSec / 60
        val seconds = totalSec % 60
        return if (seconds > 0) "${minutes}m ${seconds}s" else "${minutes}m"
    }

    fun describeBackgroundTasks(
        items: List<NativeChatBackgroundTaskItem>,
        nowMs: Long,
    ): NativeBackgroundTasksSummary {
        var activeCount = 0
        var finishedCount = 0
        for (item in items) {
            if (item.isRunning) activeCount += 1 else finishedCount += 1
        }

        if (items.size == 1 && items[0] is NativeChatBackgroundTaskItem.WakeTimer) {
            val timer = items[0] as NativeChatBackgroundTaskItem.WakeTimer
            val remaining = timer.dueAtMs - nowMs
            val countdown = formatWakeCountdown(remaining)
            return NativeBackgroundTasksSummary(
                activeCount = 1,
                finishedCount = 0,
                label = if (remaining <= 0L) "Waking soon…" else "Wake in $countdown",
                preview = null,
            )
        }

        if (items.isNotEmpty() && items.all { it.isCommand }) {
            val label = if (items.size == 1) "1 background task" else "${items.size} background tasks"
            val preview = if (items.size == 1) {
                summarizeBackgroundCommand((items[0] as NativeChatBackgroundTaskItem.Command).command)
            } else {
                null
            }
            return NativeBackgroundTasksSummary(
                activeCount = activeCount,
                finishedCount = 0,
                label = label,
                preview = preview,
            )
        }

        if (activeCount > 0) {
            val label = when {
                finishedCount > 0 -> "$activeCount running · $finishedCount done"
                activeCount == 1 -> "1 background task"
                else -> "$activeCount background tasks"
            }
            return NativeBackgroundTasksSummary(
                activeCount = activeCount,
                finishedCount = finishedCount,
                label = label,
                preview = null,
            )
        }

        return NativeBackgroundTasksSummary(
            activeCount = 0,
            finishedCount = finishedCount,
            label = "$finishedCount subagent${if (finishedCount == 1) "" else "s"}",
            preview = null,
        )
    }

    fun resolveGitContext(
        session: NativeChatSessionMetadata?,
        projects: List<FleetProjectItem> = emptyList(),
    ): NativeChatGitContext? {
        if (session == null) return null
        val targetCwd = normalizePath(session.cwd)

        if (targetCwd.isNotEmpty() && projects.isNotEmpty()) {
            for (project in projects) {
                for (wt in project.worktrees) {
                    if (normalizePath(wt.cwd) == targetCwd) {
                        contextFromProject(project, wt, isWorktree = true, fallbackCommit = session.gitCommit)
                            ?.let { return it }
                    }
                }
                if (normalizePath(project.cwd) == targetCwd) {
                    contextFromProject(project, project, isWorktree = false, fallbackCommit = session.gitCommit)
                        ?.let { return it }
                }
            }

            var bestOwner: FleetProjectItem? = null
            var bestEntry: FleetProjectItem? = null
            var bestIsWt = false
            var bestLen = -1
            for (project in projects) {
                for (wt in project.worktrees) {
                    val wtNorm = normalizePath(wt.cwd)
                    if (isDescendantPath(wtNorm, targetCwd) && wtNorm.length > bestLen) {
                        bestOwner = project
                        bestEntry = wt
                        bestIsWt = true
                        bestLen = wtNorm.length
                    }
                }
                val projNorm = normalizePath(project.cwd)
                if (isDescendantPath(projNorm, targetCwd) && projNorm.length > bestLen) {
                    bestOwner = project
                    bestEntry = project
                    bestIsWt = false
                    bestLen = projNorm.length
                }
            }
            if (bestOwner != null && bestEntry != null) {
                contextFromProject(bestOwner, bestEntry, isWorktree = bestIsWt, fallbackCommit = session.gitCommit)
                    ?.let { return it }
            }
        }

        if (session.gitBranch != null || session.gitStatus != null || session.gitCommit != null) {
            return NativeChatGitContext(
                projectName = inferProjectName(session),
                worktreeName = session.worktreeName,
                gitBranch = session.gitBranch,
                gitStatus = session.gitStatus,
                gitCommit = session.gitCommit,
            )
        }
        return null
    }

    fun formatGitTooltip(
        session: NativeChatSessionMetadata,
        git: NativeChatGitContext,
    ): String {
        val projectPart = if (!git.projectName.isNullOrEmpty()) {
            if (!git.worktreeName.isNullOrEmpty()) "${git.projectName} / ${git.worktreeName}" else git.projectName
        } else {
            git.worktreeName
        }
        val shortCommit = git.gitCommit?.take(7)
        val workspacePart = when {
            session.workspaceLabel.isNotEmpty() && session.workspaceLabel != projectPart -> session.workspaceLabel
            session.cwd.isNotEmpty() && session.cwd != projectPart -> session.cwd
            else -> null
        }
        return listOfNotNull(
            projectPart,
            git.branchDisplayLabel,
            shortCommit,
            git.gitStatusLabel,
            workspacePart,
        ).filter { it.isNotEmpty() }.joinToString(" · ")
    }

    fun formatTitleTooltip(
        title: String,
        workspaceLabel: String?,
        cwd: String?,
    ): String {
        val lines = mutableListOf<String>()
        val cleanTitle = title.trim()
        if (cleanTitle.isNotEmpty()) lines.add(cleanTitle)
        val cleanWs = workspaceLabel?.trim()?.takeIf { it.isNotEmpty() }
        if (cleanWs != null) lines.add(cleanWs)
        val cleanCwd = cwd?.trim()?.takeIf { it.isNotEmpty() }
        if (cleanCwd != null && cleanCwd != cleanWs) lines.add(cleanCwd)
        return lines.joinToString("\n")
    }

    fun relativeFilePath(rawPath: String, sessionCwd: String?): String? {
        val cleaned = rawPath.trim().replace('\\', '/')
        if (cleaned.isEmpty()) return null
        if (!sessionCwd.isNullOrEmpty()) {
            val normCwd = normalizePath(sessionCwd)
            if (cleaned.startsWith("$normCwd/")) {
                val rel = cleaned.removePrefix("$normCwd/")
                return try {
                    DiffViewerRequestValidator.validateOptionalRelativePath(rel)
                } catch (_: Exception) {
                    null
                }
            }
        }
        if (!cleaned.startsWith("/")) {
            return try {
                DiffViewerRequestValidator.validateOptionalRelativePath(cleaned)
            } catch (_: Exception) {
                null
            }
        }
        return null
    }

    private fun contextFromProject(
        owner: FleetProjectItem,
        entry: FleetProjectItem,
        isWorktree: Boolean,
        fallbackCommit: String?,
    ): NativeChatGitContext? {
        if (!entry.isGitRepo && entry.gitBranch == null && entry.gitStatus == null) return null
        return NativeChatGitContext(
            projectName = owner.name,
            worktreeName = if (isWorktree) entry.name else null,
            gitBranch = entry.gitBranch,
            gitStatus = entry.gitStatus,
            gitCommit = fallbackCommit,
        )
    }

    private fun normalizePath(p: String): String {
        val unified = p.replace('\\', '/')
        return if (unified.length > 1) unified.trimEnd('/').ifEmpty { "/" } else unified
    }

    private fun isDescendantPath(parent: String, child: String): Boolean {
        if (parent.isEmpty() || child.isEmpty()) return false
        if (parent == "/") return child.startsWith("/")
        return child.startsWith("$parent/")
    }

    private fun inferProjectName(session: NativeChatSessionMetadata): String? {
        val normCwd = normalizePath(session.cwd)
        if (session.worktreeName != null) {
            val idx = normCwd.lastIndexOf("/.worktrees/")
            if (idx > 0) {
                val mainPart = normCwd.substring(0, idx)
                val base = mainPart.substringAfterLast('/')
                if (base.isNotEmpty()) return base
            }
        }
        val source = normalizePath(session.workspaceLabel.ifEmpty { session.cwd })
        return source.substringAfterLast('/').takeIf { it.isNotEmpty() }
    }
}

// ---- Composer Priority Status Line & Always-Visible Approval Mode (PA-450) ----

enum class ComposerStatusTone {
    RED,
    ORANGE,
    SECONDARY,
}

enum class ComposerStatusKind {
    CHAT_ERROR,
    DICTATION_ERROR,
    DISCONNECTED,
    RECONNECTING,
    RESUMING,
    RATE_LIMIT,
    USAGE_WARNING,
    RECOVERED_DRAFT,
    CANNOT_RESUME,
}

/**
 * Single highest-priority status line displayed directly above the floating chat composer.
 * Priority: errors > disconnected/reconnecting > resuming > rate limit / schedule-continue
 * > usage >= 80% > recovered draft > cannot-resume.
 */
data class ComposerStatusLine(
    val id: String,
    val kind: ComposerStatusKind,
    val text: String,
    val tone: ComposerStatusTone,
    val showProgress: Boolean = false,
    val showsScheduleContinue: Boolean = false,
    val isContinueScheduled: Boolean = false,
    val showsStopAction: Boolean = false,
    val showsOpenFullWebAction: Boolean = false,
    val showsDismissDictationError: Boolean = false,
    val showsOpenInspectorInfoAction: Boolean = false,
    val showsClearRecoveredDraftAction: Boolean = false,
    val showsDismissRecoveredDraftAction: Boolean = false,
) {
    companion object {
        const val USAGE_WARNING_THRESHOLD_PERCENT: Double = 80.0

        fun build(
            isLocked: Boolean,
            isCodingSession: Boolean,
            isPlannerChat: Boolean,
            sessionIsLive: Boolean,
            connectionState: NativeChatConnectionBadgeState,
            isReconnecting: Boolean,
            isResuming: Boolean,
            resumingReason: String? = null,
            rateLimit: NativeRateLimitInfo? = null,
            rateLimitScheduledSuccess: Boolean = false,
            chatErrorMessage: String? = null,
            dictationErrorMessage: String? = null,
            contextUsage: NativeContextUsage? = null,
            usageProviders: List<NativeUsageProviderSnapshot> = emptyList(),
            isHub: Boolean = false,
            selectedHostId: String? = null,
            activeAgentId: String? = null,
            hasRecoveredDraft: Boolean = false,
            cannotResumeReason: String? = null,
            locale: Locale = Locale.getDefault(),
            timeZone: TimeZone = TimeZone.getDefault(),
        ): ComposerStatusLine? {
            if (isLocked) return null

            // 1. Errors (chat error, then dictation error)
            NativeDisclosureBuilder.nonEmpty(chatErrorMessage)?.let { err ->
                return ComposerStatusLine(
                    id = "error.chat",
                    kind = ComposerStatusKind.CHAT_ERROR,
                    text = err,
                    tone = ComposerStatusTone.RED,
                    showsOpenFullWebAction = true,
                )
            }

            NativeDisclosureBuilder.nonEmpty(dictationErrorMessage)?.let { err ->
                return ComposerStatusLine(
                    id = "error.dictation",
                    kind = ComposerStatusKind.DICTATION_ERROR,
                    text = err,
                    tone = ComposerStatusTone.RED,
                    showsDismissDictationError = true,
                )
            }

            val tracksLiveConnection = isPlannerChat || (isCodingSession && sessionIsLive)
            val activeLimit = if (isCodingSession) rateLimit else null

            // 2. Disconnected / Reconnecting (merges active rate limit if present)
            if (tracksLiveConnection &&
                (connectionState == NativeChatConnectionBadgeState.DISCONNECTED ||
                    connectionState == NativeChatConnectionBadgeState.RECONNECTING ||
                    isReconnecting)
            ) {
                val isDisconnected = connectionState == NativeChatConnectionBadgeState.DISCONNECTED && !isReconnecting
                val baseText = if (isDisconnected) "Disconnected" else "Reconnecting…"
                val fullText = if (activeLimit != null) {
                    "$baseText · ${activeLimit.detailText(locale, timeZone)}"
                } else {
                    if (isDisconnected) "Disconnected — waiting to reconnect" else "Reconnecting…"
                }
                return ComposerStatusLine(
                    id = if (isDisconnected) "connection.disconnected" else "connection.reconnecting",
                    kind = if (isDisconnected) ComposerStatusKind.DISCONNECTED else ComposerStatusKind.RECONNECTING,
                    text = fullText,
                    tone = if (isDisconnected) ComposerStatusTone.RED else ComposerStatusTone.ORANGE,
                    showProgress = !isDisconnected,
                    showsScheduleContinue = activeLimit != null,
                    isContinueScheduled = rateLimitScheduledSuccess,
                    showsOpenFullWebAction = isDisconnected && activeLimit == null,
                )
            }

            // 3. Resuming after server restart
            if (isCodingSession && isResuming) {
                val text = NativeDisclosureBuilder.nonEmpty(resumingReason)
                    ?: "Resuming after a server restart…"
                return ComposerStatusLine(
                    id = "session.resuming",
                    kind = ComposerStatusKind.RESUMING,
                    text = text,
                    tone = ComposerStatusTone.ORANGE,
                    showProgress = true,
                    showsStopAction = true,
                )
            }

            // 4. Rate limit / schedule-continue
            if (activeLimit != null) {
                return ComposerStatusLine(
                    id = "session.rateLimit",
                    kind = ComposerStatusKind.RATE_LIMIT,
                    text = activeLimit.detailText(locale, timeZone),
                    tone = ComposerStatusTone.ORANGE,
                    showsScheduleContinue = true,
                    isContinueScheduled = rateLimitScheduledSuccess,
                )
            }

            // 5. Usage >= 80% (context window or provider quota)
            if (tracksLiveConnection) {
                val usageText = buildUsageWarningText(
                    isCodingSession = isCodingSession,
                    contextUsage = contextUsage,
                    usageProviders = usageProviders,
                    isHub = isHub,
                    selectedHostId = selectedHostId,
                    activeAgentId = activeAgentId,
                )
                if (usageText != null) {
                    return ComposerStatusLine(
                        id = "session.usageWarning",
                        kind = ComposerStatusKind.USAGE_WARNING,
                        text = usageText,
                        tone = ComposerStatusTone.ORANGE,
                        showsOpenInspectorInfoAction = true,
                    )
                }
            }

            // 6. Recovered unsent draft
            if (hasRecoveredDraft) {
                return ComposerStatusLine(
                    id = "draft.recovered",
                    kind = ComposerStatusKind.RECOVERED_DRAFT,
                    text = "Recovered unsent draft",
                    tone = ComposerStatusTone.SECONDARY,
                    showsClearRecoveredDraftAction = true,
                    showsDismissRecoveredDraftAction = true,
                )
            }

            // 7. Cannot resume
            NativeDisclosureBuilder.nonEmpty(cannotResumeReason)?.let { reason ->
                return ComposerStatusLine(
                    id = "session.cannotResume",
                    kind = ComposerStatusKind.CANNOT_RESUME,
                    text = reason,
                    tone = ComposerStatusTone.SECONDARY,
                    showsOpenFullWebAction = true,
                )
            }

            return null
        }

        private fun buildUsageWarningText(
            isCodingSession: Boolean,
            contextUsage: NativeContextUsage?,
            usageProviders: List<NativeUsageProviderSnapshot>,
            isHub: Boolean,
            selectedHostId: String?,
            activeAgentId: String?,
        ): String? {
            val contextPct: Int? = contextUsage
                ?.takeIf { it.safeContextWindow > 0 }
                ?.let { NativeChatHeaderFormatter.formatContextUsage(it).percent }
                ?.takeIf { it.toDouble() >= USAGE_WARNING_THRESHOLD_PERCENT }

            val preferredKind = NativeUsageProviderKind.fromRawAgentId(activeAgentId)
            val scopedProviders = usageProviders.filter { snap ->
                snap.available && (!isHub || selectedHostId == null || snap.hostId == selectedHostId)
            }
            val matchingProviders = if (isCodingSession && preferredKind != null) {
                scopedProviders.filter { it.provider == preferredKind }
            } else {
                scopedProviders
            }
            var fullestLabel: String? = null
            var fullestPct = -1
            var fullestReset: String? = null
            for (provider in matchingProviders) {
                for (win in provider.effectiveWindows) {
                    if (win.clampedPercentUsed >= USAGE_WARNING_THRESHOLD_PERCENT) {
                        val pct = win.clampedPercentUsed.roundToInt()
                        if (pct > fullestPct) {
                            fullestPct = pct
                            val winLabel = win.label.trim()
                            fullestLabel = if (winLabel.isEmpty()) {
                                provider.resolvedDisplayName
                            } else if (winLabel.contains(provider.resolvedDisplayName, ignoreCase = true)) {
                                winLabel
                            } else {
                                "${provider.resolvedDisplayName} $winLabel"
                            }
                            fullestReset = win.resetsAtLabel?.trim()?.takeIf { it.isNotEmpty() }
                        }
                    }
                }
            }

            val providerText = if (fullestLabel != null && fullestPct >= 80) {
                val suffix = fullestReset?.let { " · resets $it" }.orEmpty()
                "$fullestLabel at $fullestPct%$suffix"
            } else {
                null
            }

            return when {
                contextPct != null && providerText != null ->
                    if (fullestPct >= contextPct) providerText else "Context window at $contextPct%"
                providerText != null -> providerText
                contextPct != null -> "Context window at $contextPct%"
                else -> null
            }
        }
    }
}

enum class ComposerApprovalModeKind(val wireValue: String) {
    ASK_FIRST("askFirst"),
    EDITS_AUTO_APPROVED("editsAutoApproved"),
    AUTO_APPROVE("autoApprove"),
}

/**
 * Always-visible composer presentation of the active chat/session's real approval setting.
 * Shows `"Ask first"` (neutral) or `"Auto-approve"` / `"Edits auto-approved"` in warning orange.
 * Never introduces a new bypass toggle.
 */
data class ComposerApprovalMode(
    val kind: ComposerApprovalModeKind,
    val label: String,
    val isWarning: Boolean,
    val headline: String,
    val explanation: String,
    val additionalDetails: List<String> = emptyList(),
    val supportsModeSelection: Boolean = false,
    val currentModeId: String? = null,
    val currentModeLabel: String? = null,
    val skipPermissionsEnabled: Boolean = false,
) {
    val accessibilityLabel: String = "Approval mode"

    val accessibilityValue: String
        get() = when (kind) {
            ComposerApprovalModeKind.ASK_FIRST -> {
                val mode = currentModeLabel?.takeIf { it.isNotEmpty() && !it.equals("Default", ignoreCase = true) }
                if (mode != null) "Ask first, $mode mode, approvals required" else "Ask first, approvals required"
            }
            ComposerApprovalModeKind.EDITS_AUTO_APPROVED -> "Edits auto-approved"
            ComposerApprovalModeKind.AUTO_APPROVE -> {
                val mode = currentModeLabel?.takeIf {
                    it.isNotEmpty() && NativeDisclosureBuilder.isAutoApprovingAgentMode(currentModeId)
                }
                if (mode != null) "Auto-approve, $mode mode, approvals bypassed" else "Auto-approve, approvals bypassed"
            }
        }

    companion object {
        fun resolve(
            isLocked: Boolean,
            target: FastPathTargetSelection?,
            sessionMetadata: NativeChatSessionMetadata? = null,
            effectiveModeId: String? = null,
            currentModeLabel: String? = null,
            plannerMetadata: NativeChatPlannerMetadata? = null,
            attachedDocWorkspace: NativeChatAttachedDocWorkspace? = null,
            sessionIsLive: Boolean = false,
            connectionState: NativeChatConnectionBadgeState = NativeChatConnectionBadgeState.DISCONNECTED,
            availableModes: List<NativeAgentModeInfo> = emptyList(),
        ): ComposerApprovalMode? {
            if (isLocked || target == null) return null

            return when (target) {
                is FastPathTargetSelection.CodingSession -> {
                    val matchingMeta = sessionMetadata?.takeIf { it.id == target.sessionId }
                    val skipPermissions = matchingMeta?.skipPermissionsEnabled ?: target.skipPermissionsEnabled
                    val modeId = if (matchingMeta != null) NativeDisclosureBuilder.nonEmpty(effectiveModeId) else null
                    val modeLabel = if (matchingMeta != null) {
                        NativeDisclosureBuilder.nonEmpty(currentModeLabel) ?: modeId
                    } else {
                        null
                    }
                    val modeAutoApproves = NativeDisclosureBuilder.isAutoApprovingAgentMode(modeId)
                    val canChangeMode = sessionIsLive &&
                        connectionState == NativeChatConnectionBadgeState.CONNECTED &&
                        availableModes.isNotEmpty()

                    val disclosures = NativeDisclosureBuilder.buildCodingSessionDisclosures(
                        session = matchingMeta,
                        currentModeId = modeId,
                        currentModeLabel = modeLabel,
                        fallbackSkipPermissions = target.skipPermissionsEnabled,
                        fallbackAgentDisplayName = target.agentDisplayName,
                    )
                    val autoApproveNotice = disclosures.firstOrNull { it.id == "auto-approve" }
                    val editsNotice = disclosures.firstOrNull { it.id == "approval-disclosure" }

                    if (skipPermissions || modeAutoApproves) {
                        val extra = mutableListOf<String>()
                        if (skipPermissions && modeAutoApproves) {
                            extra.add(NativeDisclosureBuilder.SKIP_PERMISSIONS_MODE_NOTE)
                        }
                        if (editsNotice != null) extra.add(editsNotice.detail)
                        ComposerApprovalMode(
                            kind = ComposerApprovalModeKind.AUTO_APPROVE,
                            label = "Auto-approve",
                            isWarning = true,
                            headline = autoApproveNotice?.label ?: "Auto-approve",
                            explanation = autoApproveNotice?.detail
                                ?: "Approvals are bypassed for this session — tool calls run unattended.",
                            additionalDetails = extra,
                            supportsModeSelection = canChangeMode,
                            currentModeId = modeId,
                            currentModeLabel = modeLabel,
                            skipPermissionsEnabled = skipPermissions,
                        )
                    } else if (editsNotice != null) {
                        ComposerApprovalMode(
                            kind = ComposerApprovalModeKind.EDITS_AUTO_APPROVED,
                            label = "Edits auto-approved",
                            isWarning = true,
                            headline = editsNotice.label,
                            explanation = editsNotice.detail,
                            supportsModeSelection = canChangeMode,
                            currentModeId = modeId,
                            currentModeLabel = modeLabel,
                            skipPermissionsEnabled = false,
                        )
                    } else {
                        val extra = mutableListOf<String>()
                        if (modeId?.equals("plan", ignoreCase = true) == true) {
                            val title = modeLabel ?: "Plan"
                            extra.add("Current mode: $title — planning only; file edits and commands still require approval.")
                        }
                        ComposerApprovalMode(
                            kind = ComposerApprovalModeKind.ASK_FIRST,
                            label = "Ask first",
                            isWarning = false,
                            headline = "Ask first",
                            explanation = "This session asks for your approval before running tools or making changes. PocketAgent never auto-approves requests on a timer.",
                            additionalDetails = extra,
                            supportsModeSelection = canChangeMode,
                            currentModeId = modeId,
                            currentModeLabel = modeLabel,
                            skipPermissionsEnabled = false,
                        )
                    }
                }

                is FastPathTargetSelection.PlannerChat -> {
                    val matchingMeta = plannerMetadata?.takeIf { it.id == target.chatId }
                    val matchingDocWs = if (matchingMeta != null) attachedDocWorkspace else null
                    val disclosures = NativeDisclosureBuilder.buildPlannerChatDisclosures(
                        chat = matchingMeta,
                        attachedDocWorkspace = matchingDocWs,
                        fallbackSkipToolApprovals = target.skipToolApprovalsEnabled,
                    )
                    val skipNotice = disclosures.firstOrNull { it.id == "skip-tool-approvals" }
                    val editsNotice = disclosures.firstOrNull { it.id == "workspace-auto-approve-edits" }

                    if (skipNotice != null) {
                        ComposerApprovalMode(
                            kind = ComposerApprovalModeKind.AUTO_APPROVE,
                            label = "Auto-approve",
                            isWarning = true,
                            headline = "Auto-approve",
                            explanation = skipNotice.detail,
                            additionalDetails = editsNotice?.let { listOf(it.detail) }.orEmpty(),
                            supportsModeSelection = false,
                            skipPermissionsEnabled = true,
                        )
                    } else if (editsNotice != null) {
                        ComposerApprovalMode(
                            kind = ComposerApprovalModeKind.EDITS_AUTO_APPROVED,
                            label = "Edits auto-approved",
                            isWarning = true,
                            headline = editsNotice.label,
                            explanation = editsNotice.detail,
                            supportsModeSelection = false,
                            skipPermissionsEnabled = false,
                        )
                    } else {
                        ComposerApprovalMode(
                            kind = ComposerApprovalModeKind.ASK_FIRST,
                            label = "Ask first",
                            isWarning = false,
                            headline = "Ask first",
                            explanation = "This Pocket Agent asks for your approval before running tools or modifying files. PocketAgent never auto-approves requests on a timer.",
                            supportsModeSelection = false,
                            skipPermissionsEnabled = false,
                        )
                    }
                }

                is FastPathTargetSelection.Conversation -> ComposerApprovalMode(
                    kind = ComposerApprovalModeKind.ASK_FIRST,
                    label = "Ask first",
                    isWarning = false,
                    headline = "Ask first",
                    explanation = "Continuing this conversation starts a new session that asks for your approval before running tools or making changes. PocketAgent never auto-approves requests on a timer.",
                    supportsModeSelection = false,
                    skipPermissionsEnabled = false,
                )

                is FastPathTargetSelection.TerminalSession,
                is FastPathTargetSelection.NotesVault,
                is FastPathTargetSelection.DocWorkspace,
                -> null
            }
        }
    }
}

private fun JsonObject.headerStr(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

private fun JsonObject.headerBool(key: String): Boolean? =
    (this[key] as? JsonPrimitive)?.booleanOrNull

private fun JsonObject.headerInt(key: String): Int? =
    (this[key] as? JsonPrimitive)?.intOrNull

private fun JsonObject.headerLong(key: String): Long? =
    (this[key] as? JsonPrimitive)?.longOrNull
