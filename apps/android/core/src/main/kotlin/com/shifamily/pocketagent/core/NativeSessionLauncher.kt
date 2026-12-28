package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import java.io.IOException

// ---- Native Session & Chat Launcher Models (PA-406, mirroring iOS PA-393, Strictly In-Memory) ----

/** Top-level launch mode inside `NativeNewSessionSheet`. */
enum class NativeSessionLaunchKind(val wireValue: String, val displayTitle: String) {
    CODING_SESSION("codingSession", "Coding Session"),
    POCKET_AGENT("pocketAgent", "Pocket Agent"),
}

/** Working-tree choice for a new coding session. */
enum class NativeLaunchWorktreeMode(val wireValue: String, val displayTitle: String) {
    MAIN("main", "Selected Workspace"),
    NEW_WORKTREE("newWorktree", "New Git Worktree"),
}

/** Branch strategy for `POST [/h/<hostId>]/api/projects/worktree`. */
enum class NativeLaunchBranchMode(val wireValue: String, val displayTitle: String) {
    NEW("new", "New branch"),
    CURRENT("current", "From current branch tip"),
}

sealed class NativeSessionLauncherError(val userMessage: String) : IOException(userMessage) {
    data object AppLocked : NativeSessionLauncherError("Unlock PocketAgent before starting a new session.")
    data object NotConfigured : NativeSessionLauncherError("No PocketAgent server is configured.")
    data object Unauthorized : NativeSessionLauncherError("Sign in required to start a session.")
    data object CrossOriginRedirectRefused :
        NativeSessionLauncherError("Refused an unexpected cross-origin redirect from the server.")

    data class InvalidPayload(val detail: String) : NativeSessionLauncherError(detail)

    data class ServerError(val statusCode: Int, val detail: String = "") :
        NativeSessionLauncherError(detail.ifBlank { "Server returned HTTP $statusCode." })

    data class NetworkError(val detail: String = "") :
        NativeSessionLauncherError(detail.ifBlank { "Could not reach your PocketAgent server." })

    data class DecodingError(val detail: String = "") :
        NativeSessionLauncherError(detail.ifBlank { "Unexpected server response format." })
}

data class NativeLaunchWorkspaceOption(
    val path: String,
    val name: String,
    val isRoot: Boolean = true,
    val isGitRepo: Boolean = false,
    val gitBranch: String? = null,
    val isWorktree: Boolean = false,
    val parentProjectName: String? = null,
) {
    val id: String = path

    val displayLabel: String
        get() {
            val base = if (isWorktree && !parentProjectName.isNullOrBlank()) {
                "$parentProjectName / $name"
            } else {
                name
            }
            return if (!gitBranch.isNullOrBlank()) "$base ($gitBranch)" else base
        }
}

data class NativeLaunchModelOption(
    val value: String,
    val displayName: String,
    val detail: String? = null,
    val id: String = value,
)

data class NativeLaunchAgentOption(
    val id: String,
    val displayName: String,
    val description: String = "",
    val available: Boolean = true,
    val setupState: String? = null,
    val setupDetail: String? = null,
    val transports: List<FleetSessionTransport> = listOf(FleetSessionTransport.STRUCTURED),
    val defaultTransport: FleetSessionTransport = FleetSessionTransport.STRUCTURED,
    val supportsSkipPermissions: Boolean = false,
    val forcesSkipPermissions: Boolean = false,
    val defaultModel: String? = null,
    val models: List<NativeLaunchModelOption> = emptyList(),
    val providerDisclosure: String? = null,
    val approvalDisclosure: String? = null,
) {
    val effectiveTransports: List<FleetSessionTransport> =
        transports.ifEmpty { listOf(defaultTransport) }

    val isShell: Boolean get() = id == "shell"

    val supportsTransportChoice: Boolean
        get() = !isShell && effectiveTransports.size > 1
}

data class NativeLaunchPocketAgentOption(
    val id: String,
    val name: String,
    val path: String = "",
    val isDefault: Boolean = false,
    val defaultModelId: String? = null,
    val identityPrompt: String? = null,
)

data class NativeLaunchOptionsSnapshot(
    val hosts: List<FleetHostItem> = emptyList(),
    val selectedHostId: String? = null,
    val workspaces: List<NativeLaunchWorkspaceOption> = emptyList(),
    val agents: List<NativeLaunchAgentOption> = emptyList(),
    val pocketAgents: List<NativeLaunchPocketAgentOption> = emptyList(),
    val pocketModels: List<NativeLaunchModelOption> = emptyList(),
    val partialWarnings: List<String> = emptyList(),
)

// ---- Validated Payloads & Approval Invariants ----

/**
 * Input draft for creating a coding or terminal session (`POST [/h/<hostId>]/api/sessions`).
 *
 * Security invariant: `skipPermissions` is **always `false` by default** and must only be
 * enabled by explicit opt-in with visible disclosure.
 */
data class NativeCodingSessionLaunchDraft(
    val hostId: String? = null,
    val agent: String = "",
    val cwd: String = "",
    val transport: FleetSessionTransport = FleetSessionTransport.STRUCTURED,
    val model: String? = null,
    val title: String? = null,
    val skipPermissions: Boolean = false,
    val cols: Int = 80,
    val rows: Int = 24,
    val worktreeMode: NativeLaunchWorktreeMode = NativeLaunchWorktreeMode.MAIN,
    val branchMode: NativeLaunchBranchMode = NativeLaunchBranchMode.NEW,
    val branchName: String = "",
    val initialPrompt: String = "",
)

/** Wire payload matching `CreateSessionRequest` in `packages/protocol/src/http.ts`. */
data class ValidatedCreateSessionPayload(
    val agent: String,
    val cwd: String,
    val cols: Int = 80,
    val rows: Int = 24,
    val title: String? = null,
    val transport: String,
    val skipPermissions: Boolean = false,
    val model: String? = null,
) {
    fun toJsonString(): String = Json.encodeToString(
        buildJsonObject {
            put("agent", agent)
            put("cwd", cwd)
            put("cols", cols)
            put("rows", rows)
            title?.let { put("title", it) }
            put("transport", transport)
            put("skipPermissions", skipPermissions)
            model?.let { put("model", it) }
        },
    )
}

/**
 * Input draft for creating a Pocket Agent chat (`POST [/h/<hostId>]/api/planner/chats`).
 * Never carries `skipPermissions` (server protocol forbids it).
 */
data class NativePocketChatLaunchDraft(
    val hostId: String? = null,
    val workspaceId: String? = null,
    val modelId: String? = null,
    val title: String? = null,
    val initialPrompt: String = "",
)

/** Wire payload matching `CreatePlannerChatRequest` in `packages/protocol/src/planner.ts`. */
data class ValidatedCreatePlannerChatPayload(
    val workspaceId: String? = null,
    val title: String? = null,
    val modelId: String? = null,
) {
    fun toJsonString(): String = Json.encodeToString(
        buildJsonObject {
            workspaceId?.let { put("workspaceId", it) }
            title?.let { put("title", it) }
            modelId?.let { put("modelId", it) }
        },
    )
}

/** Validated worktree creation payload (`POST [/h/<hostId>]/api/projects/worktree`). */
data class ValidatedCreateWorktreePayload(
    val cwd: String,
    val branchMode: String,
    val branchName: String?,
) {
    fun toJsonString(): String = Json.encodeToString(
        buildJsonObject {
            put("cwd", cwd)
            put("branchMode", branchMode)
            branchName?.let { put("branchName", it) }
        },
    )
}

data class ValidatedCodingSessionResult(
    val sessionPayload: ValidatedCreateSessionPayload,
    val worktreePayload: ValidatedCreateWorktreePayload?,
    val sanitizedInitialPrompt: String?,
)

data class ValidatedPocketChatResult(
    val chatPayload: ValidatedCreatePlannerChatPayload,
    val sanitizedInitialPrompt: String?,
)

/** Destination computed after creating a session or Pocket Agent chat. */
sealed class NativeSessionLaunchDestination {
    data class NativeChat(
        val target: FastPathTargetSelection,
        val initialPrompt: String?,
    ) : NativeSessionLaunchDestination()

    data class NativeTerminal(
        val target: FastPathTargetSelection,
    ) : NativeSessionLaunchDestination()

    data class WebView(
        val hashRoute: String,
        val reason: WebViewHandoffReason,
    ) : NativeSessionLaunchDestination()
}

/** Result returned after `POST /api/sessions` or `POST /api/planner/chats` succeeds. */
data class NativeSessionLaunchResult(
    val kind: NativeSessionLaunchKind,
    val id: String,
    val hostId: String? = null,
    val title: String,
    val agentDisplayName: String,
    val cwd: String? = null,
    val transport: FleetSessionTransport? = null,
    val skipPermissionsEnabled: Boolean = false,
    val adopted: Boolean = false,
    val hashRoute: String,
    val initialPrompt: String? = null,
) {
    val isTerminal: Boolean
        get() = kind == NativeSessionLaunchKind.CODING_SESSION &&
            (transport == FleetSessionTransport.TERMINAL || adopted)

    /**
     * Resolves where the app should navigate immediately on creation:
     * - Pocket Agent chat -> `NativeChatScreen` (`PlannerChat`)
     * - Structured coding session -> `NativeChatScreen` (`CodingSession`)
     * - Terminal / Shell session -> `NativeTerminalScreen` (`TerminalSession`, PA-407)
     *   when [useNativeTerminal] is true, else pre-warmed WebView (`TERMINAL`).
     */
    fun destination(useNativeTerminal: Boolean): NativeSessionLaunchDestination = when (kind) {
        NativeSessionLaunchKind.POCKET_AGENT -> NativeSessionLaunchDestination.NativeChat(
            target = FastPathTargetSelection.PlannerChat(
                chatId = id,
                hostId = hostId,
                title = title,
                workspaceName = agentDisplayName,
                skipToolApprovalsEnabled = skipPermissionsEnabled,
            ),
            initialPrompt = initialPrompt,
        )

        NativeSessionLaunchKind.CODING_SESSION -> if (isTerminal) {
            if (useNativeTerminal) {
                NativeSessionLaunchDestination.NativeTerminal(
                    target = FastPathTargetSelection.TerminalSession(
                        sessionId = id,
                        hostId = hostId,
                        title = title,
                        agentDisplayName = agentDisplayName,
                        cwd = cwd,
                        isLive = true,
                        adopted = adopted,
                        skipPermissionsEnabled = skipPermissionsEnabled,
                    ),
                )
            } else {
                NativeSessionLaunchDestination.WebView(
                    hashRoute = hashRoute,
                    reason = WebViewHandoffReason.TERMINAL,
                )
            }
        } else {
            NativeSessionLaunchDestination.NativeChat(
                target = FastPathTargetSelection.CodingSession(
                    sessionId = id,
                    hostId = hostId,
                    title = title,
                    agentDisplayName = agentDisplayName,
                    cwd = cwd,
                    isLive = true,
                    skipPermissionsEnabled = skipPermissionsEnabled,
                ),
                initialPrompt = initialPrompt,
            )
        }
    }
}

// ---- Pure Validation & Limits ----

object NativeSessionLauncherLimits {
    const val MIN_COLS: Int = 20
    const val MAX_COLS: Int = 400
    const val MIN_ROWS: Int = 5
    const val MAX_ROWS: Int = 200
    const val MAX_AGENT_LENGTH: Int = 64
    const val MAX_CWD_LENGTH: Int = 4096
    const val MAX_MODEL_LENGTH: Int = 200
    const val MAX_TITLE_LENGTH: Int = 128
    const val MAX_PLANNER_TITLE_LENGTH: Int = 200
    const val MAX_BRANCH_NAME_LENGTH: Int = 200
    const val MAX_INITIAL_PROMPT_LENGTH: Int = 32_768
}

object NativeSessionLauncherValidator {
    const val SKIP_PERMISSIONS_DISCLOSURE_BANNER: String =
        "Skip approvals is OFF by default. Enabling it runs every tool call immediately without asking you — only opt in for a throwaway workspace you fully trust."

    fun forcesSkipPermissionsBanner(agentDisplayName: String): String =
        "$agentDisplayName has no interactive approval gate in this mode — tool calls execute unattended. This is a CLI limit, not a toggleable setting."

    @Throws(NativeSessionLauncherError::class)
    fun validateCodingSession(
        draft: NativeCodingSessionLaunchDraft,
        agentOption: NativeLaunchAgentOption? = null,
    ): ValidatedCodingSessionResult {
        val agent = draft.agent.trim()
        if (agent.isEmpty() ||
            agent.length > NativeSessionLauncherLimits.MAX_AGENT_LENGTH ||
            agent.any { it.isISOControl() || it.isWhitespace() }
        ) {
            throw NativeSessionLauncherError.InvalidPayload("Select a valid coding agent.")
        }

        if (agentOption != null && !agentOption.available) {
            throw NativeSessionLauncherError.InvalidPayload("${agentOption.displayName} is not installed on this host.")
        }

        val cwd = draft.cwd.trim()
        if (cwd.isEmpty() ||
            cwd.length > NativeSessionLauncherLimits.MAX_CWD_LENGTH ||
            cwd.any { it == '\u0000' || it.isISOControl() }
        ) {
            throw NativeSessionLauncherError.InvalidPayload("Select a valid workspace directory.")
        }

        val effectiveTransport = when {
            agent == "shell" -> FleetSessionTransport.TERMINAL
            agentOption != null && draft.transport !in agentOption.effectiveTransports -> agentOption.defaultTransport
            else -> draft.transport
        }

        // Approval invariant: `skipPermissions` is ALWAYS false by default and strictly
        // refused if the selected agent does not support opt-in skipPermissions.
        val effectiveSkipPermissions = if (draft.skipPermissions) {
            if (agent == "shell") {
                throw NativeSessionLauncherError.InvalidPayload("Shell sessions do not support skip-approvals.")
            }
            if (agentOption != null && !agentOption.supportsSkipPermissions) {
                throw NativeSessionLauncherError.InvalidPayload("${agentOption.displayName} does not support skip-approvals.")
            }
            true
        } else {
            false
        }

        val worktreePayload = if (draft.worktreeMode == NativeLaunchWorktreeMode.NEW_WORKTREE) {
            when (draft.branchMode) {
                NativeLaunchBranchMode.NEW -> {
                    val branch = draft.branchName.trim()
                    if (branch.isEmpty() ||
                        branch.length > NativeSessionLauncherLimits.MAX_BRANCH_NAME_LENGTH ||
                        branch.any { it.isWhitespace() || it.isISOControl() } ||
                        branch.startsWith("-") ||
                        branch.contains("..") ||
                        branch.contains("~") ||
                        branch.contains("^") ||
                        branch.contains(":") ||
                        branch.contains("\\")
                    ) {
                        throw NativeSessionLauncherError.InvalidPayload(
                            "Enter a valid git branch name (e.g. feature/my-branch).",
                        )
                    }
                    ValidatedCreateWorktreePayload(
                        cwd = cwd,
                        branchMode = NativeLaunchBranchMode.NEW.wireValue,
                        branchName = branch,
                    )
                }

                NativeLaunchBranchMode.CURRENT -> ValidatedCreateWorktreePayload(
                    cwd = cwd,
                    branchMode = NativeLaunchBranchMode.CURRENT.wireValue,
                    branchName = null,
                )
            }
        } else {
            null
        }

        val cleanModel = sanitizeOptionalField(draft.model, NativeSessionLauncherLimits.MAX_MODEL_LENGTH)
        val effectiveModel = if (effectiveTransport == FleetSessionTransport.STRUCTURED) cleanModel else null
        val cleanTitle = sanitizeOptionalField(draft.title, NativeSessionLauncherLimits.MAX_TITLE_LENGTH)

        val rawPrompt = draft.initialPrompt.trim()
        if (rawPrompt.length > NativeSessionLauncherLimits.MAX_INITIAL_PROMPT_LENGTH) {
            throw NativeSessionLauncherError.InvalidPayload(
                "Initial prompt exceeds the ${NativeSessionLauncherLimits.MAX_INITIAL_PROMPT_LENGTH}-character limit.",
            )
        }
        // Raw PTY terminals never auto-inject commands on connect; initial prompt is
        // delivered only for structured coding sessions in `NativeChatScreen`.
        val sanitizedInitialPrompt = if (effectiveTransport == FleetSessionTransport.STRUCTURED && rawPrompt.isNotEmpty()) {
            rawPrompt
        } else {
            null
        }

        val cols = draft.cols.coerceIn(NativeSessionLauncherLimits.MIN_COLS, NativeSessionLauncherLimits.MAX_COLS)
        val rows = draft.rows.coerceIn(NativeSessionLauncherLimits.MIN_ROWS, NativeSessionLauncherLimits.MAX_ROWS)

        return ValidatedCodingSessionResult(
            sessionPayload = ValidatedCreateSessionPayload(
                agent = agent,
                cwd = cwd,
                cols = cols,
                rows = rows,
                title = cleanTitle,
                transport = effectiveTransport.wireValue,
                skipPermissions = effectiveSkipPermissions,
                model = effectiveModel,
            ),
            worktreePayload = worktreePayload,
            sanitizedInitialPrompt = sanitizedInitialPrompt,
        )
    }

    @Throws(NativeSessionLauncherError::class)
    fun validatePocketChat(draft: NativePocketChatLaunchDraft): ValidatedPocketChatResult {
        val workspaceId = sanitizeOptionalField(draft.workspaceId, 128)
        if (workspaceId != null && !NativeChromeValidator.isValidOpaqueId(workspaceId)) {
            throw NativeSessionLauncherError.InvalidPayload("Select a valid Pocket Agent workspace.")
        }
        val modelId = sanitizeOptionalField(draft.modelId, NativeSessionLauncherLimits.MAX_MODEL_LENGTH)
        val title = sanitizeOptionalField(draft.title, NativeSessionLauncherLimits.MAX_PLANNER_TITLE_LENGTH)

        val rawPrompt = draft.initialPrompt.trim()
        if (rawPrompt.length > NativeSessionLauncherLimits.MAX_INITIAL_PROMPT_LENGTH) {
            throw NativeSessionLauncherError.InvalidPayload(
                "Initial prompt exceeds the ${NativeSessionLauncherLimits.MAX_INITIAL_PROMPT_LENGTH}-character limit.",
            )
        }
        return ValidatedPocketChatResult(
            chatPayload = ValidatedCreatePlannerChatPayload(
                workspaceId = workspaceId,
                title = title,
                modelId = modelId,
            ),
            sanitizedInitialPrompt = rawPrompt.ifEmpty { null },
        )
    }

    private fun sanitizeOptionalField(value: String?, maxLength: Int): String? {
        val trimmed = value?.trim() ?: return null
        if (trimmed.isEmpty()) return null
        val stripped = trimmed.filterNot { it.isISOControl() }
        if (stripped.isEmpty()) return null
        return if (stripped.length <= maxLength) stripped else stripped.take(maxLength)
    }
}

// ---- Pure Request Builders (Origin-Scoped & Hub `/h/<hostId>/` Prefixed) ----

object NativeSessionLauncherRequestBuilder {
    fun workspacesRequest(baseUrlString: String, hostId: String?, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "${FastPathRouteBuilder.hostPrefix(hostId)}/api/workspaces", cookieHeader)

    fun capabilitiesRequest(baseUrlString: String, hostId: String?, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "${FastPathRouteBuilder.hostPrefix(hostId)}/api/capabilities", cookieHeader)

    fun agentsRequest(baseUrlString: String, hostId: String?, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "${FastPathRouteBuilder.hostPrefix(hostId)}/api/agents", cookieHeader)

    fun plannerWorkspacesRequest(baseUrlString: String, hostId: String?, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "${FastPathRouteBuilder.hostPrefix(hostId)}/api/planner/workspaces", cookieHeader)

    fun plannerModelsRequest(baseUrlString: String, hostId: String?, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "${FastPathRouteBuilder.hostPrefix(hostId)}/api/planner/models", cookieHeader)

    fun projectsRequest(baseUrlString: String, hostId: String?, cookieHeader: String): HttpRequest? =
        NativeFleetRequestBuilder.projectsRequest(baseUrlString, hostId, cookieHeader)

    fun createWorktreeRequest(
        baseUrlString: String,
        hostId: String?,
        payload: ValidatedCreateWorktreePayload,
        cookieHeader: String,
    ): HttpRequest? = makeJsonPost(
        baseUrlString = baseUrlString,
        path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/projects/worktree",
        bodyJson = payload.toJsonString(),
        cookieHeader = cookieHeader,
    )

    fun deleteWorktreeRequest(
        baseUrlString: String,
        hostId: String?,
        cwd: String,
        cookieHeader: String,
    ): HttpRequest? = makeJsonPost(
        baseUrlString = baseUrlString,
        path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/projects/worktree/delete",
        bodyJson = Json.encodeToString(buildJsonObject { put("cwd", cwd) }),
        cookieHeader = cookieHeader,
    )

    fun createSessionRequest(
        baseUrlString: String,
        hostId: String?,
        payload: ValidatedCreateSessionPayload,
        cookieHeader: String,
    ): HttpRequest? = makeJsonPost(
        baseUrlString = baseUrlString,
        path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/sessions",
        bodyJson = payload.toJsonString(),
        cookieHeader = cookieHeader,
    )

    fun createPlannerChatRequest(
        baseUrlString: String,
        hostId: String?,
        payload: ValidatedCreatePlannerChatPayload,
        cookieHeader: String,
    ): HttpRequest? = makeJsonPost(
        baseUrlString = baseUrlString,
        path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/planner/chats",
        bodyJson = payload.toJsonString(),
        cookieHeader = cookieHeader,
    )

    private fun makeGet(baseUrlString: String, path: String, cookieHeader: String): HttpRequest? {
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: Exception) {
            return null
        }
        return HttpRequest(
            url = "$normalized$path",
            method = "GET",
            headers = mapOf(
                "Accept" to "application/json",
                "Cookie" to cookieHeader,
            ),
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
        } catch (_: Exception) {
            return null
        }
        val origin = Origin.fromUrlString(normalized) ?: return null
        return HttpRequest(
            url = "$normalized$path",
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json; charset=utf-8",
                "Accept" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = bodyJson.toByteArray(Charsets.UTF_8),
        )
    }
}

// ---- Service Contract & Wire DTOs ----

interface NativeSessionLauncherService {
    suspend fun fetchLaunchOptions(
        profile: ServerProfile,
        hostId: String? = null,
        knownHosts: List<FleetHostItem> = emptyList(),
    ): NativeLaunchOptionsSnapshot

    suspend fun launchCodingSession(
        profile: ServerProfile,
        draft: NativeCodingSessionLaunchDraft,
        agentOption: NativeLaunchAgentOption? = null,
    ): NativeSessionLaunchResult

    suspend fun launchPocketChat(
        profile: ServerProfile,
        draft: NativePocketChatLaunchDraft,
        workspaceNameFallback: String? = null,
    ): NativeSessionLaunchResult
}

@Serializable
private data class LauncherHubHostsDto(val hosts: List<EntryDto> = emptyList()) {
    @Serializable
    data class StatusDto(val online: Boolean = false, val version: String? = null, val error: String? = null)

    @Serializable
    data class EntryDto(
        val id: String,
        val label: String,
        val baseUrl: String? = null,
        val enabled: Boolean? = null,
        val isDefault: Boolean? = null,
        val status: StatusDto? = null,
    )
}

@Serializable
private data class LauncherWorkspacesDto(val workspaces: List<EntryDto> = emptyList()) {
    @Serializable
    data class EntryDto(
        val path: String,
        val name: String,
        val isRoot: Boolean? = null,
        val isGitRepo: Boolean? = null,
    )
}

@Serializable
private data class LauncherCapabilitiesDto(
    val agents: List<AgentDto>? = null,
    val projects: List<ProjectDto>? = null,
    val pocketAgents: List<PocketAgentDto>? = null,
) {
    @Serializable
    data class AgentDto(
        val id: String,
        val displayName: String,
        val available: Boolean = false,
        val setupState: String? = null,
        val setupDetail: String? = null,
        val transports: List<String>? = null,
        val structured: Boolean? = null,
    )

    @Serializable
    data class ProjectDto(val path: String, val name: String, val label: String? = null)

    @Serializable
    data class PocketAgentDto(
        val id: String,
        val name: String,
        val defaultModelId: String? = null,
        val identityPrompt: String? = null,
    )
}

@Serializable
private data class LauncherAgentsDto(val agents: List<AgentDto> = emptyList()) {
    @Serializable
    data class ModelDto(val value: String, val displayName: String? = null, val description: String? = null)

    @Serializable
    data class AgentDto(
        val id: String,
        val displayName: String,
        val description: String? = null,
        val available: Boolean = false,
        val transports: List<String>? = null,
        val defaultTransport: String? = null,
        val supportsSkipPermissions: Boolean? = null,
        val forcesSkipPermissions: Boolean? = null,
        val defaultModel: String? = null,
        val cachedModels: List<ModelDto>? = null,
        val staticModels: List<ModelDto>? = null,
        val providerDisclosure: String? = null,
        val approvalDisclosure: String? = null,
        val setupState: String? = null,
        val setupDetail: String? = null,
    )
}

@Serializable
private data class LauncherPlannerWorkspacesDto(val workspaces: List<WorkspaceDto> = emptyList()) {
    @Serializable
    data class WorkspaceDto(
        val id: String,
        val name: String,
        val path: String? = null,
        val isDefault: Boolean? = null,
        val defaultModelId: String? = null,
        val identityPrompt: String? = null,
    )
}

@Serializable
private data class LauncherPlannerModelsDto(val models: List<ModelDto> = emptyList()) {
    @Serializable
    data class ModelDto(
        val id: String,
        val modelId: String? = null,
        val label: String,
        val capabilities: List<String>? = null,
    )
}

@Serializable
private data class LauncherProjectsDto(val projects: List<ProjectDto> = emptyList()) {
    @Serializable
    data class ProjectDto(
        val cwd: String,
        val name: String,
        val isGitRepo: Boolean? = null,
        val gitBranch: String? = null,
        val hidden: Boolean? = null,
        val worktrees: List<ProjectDto>? = null,
    )
}

@Serializable
private data class LauncherCreatedWorktreeDto(val cwd: String, val branch: String? = null)

@Serializable
private data class LauncherCreatedSessionDto(
    val id: String,
    val title: String? = null,
    val agent: String? = null,
    val agentDisplayName: String? = null,
    val cwd: String? = null,
    val transport: String? = null,
    val skipPermissionsEnabled: Boolean? = null,
    val adopted: Boolean? = null,
)

@Serializable
private data class LauncherCreatedPlannerChatDto(
    val id: String,
    val workspaceId: String? = null,
    val workspaceName: String? = null,
    val title: String? = null,
    val skipToolApprovalsEnabled: Boolean? = null,
)

/**
 * Origin-scoped, cookie-authenticated session & Pocket Agent launcher client
 * (`PA-406`, mirroring iOS PA-393).
 */
class NativeSessionLauncherClient(
    private val transport: HeadlessHttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
) : NativeSessionLauncherService {

    private val json = Json { ignoreUnknownKeys = true; isLenient = true }

    override suspend fun fetchLaunchOptions(
        profile: ServerProfile,
        hostId: String?,
        knownHosts: List<FleetHostItem>,
    ): NativeLaunchOptionsSnapshot {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)

        var hosts = knownHosts
        var resolvedHostId: String? = null
        val warnings = mutableListOf<String>()

        if (profile.kind == ServerKind.HUB) {
            if (hosts.isEmpty()) {
                val hostsReq = NativeFleetRequestBuilder.hubHostsRequest(normalized, cookieHeader)
                if (hostsReq != null) {
                    val resp = perform(hostsReq, originGuard)
                    val decoded = runCatching {
                        json.decodeFromString<LauncherHubHostsDto>(resp.body.toString(Charsets.UTF_8))
                    }.getOrNull()
                    if (decoded != null) {
                        hosts = decoded.hosts.map { entry ->
                            FleetHostItem(
                                id = entry.id,
                                label = entry.label,
                                baseUrl = entry.baseUrl.orEmpty(),
                                enabled = entry.enabled ?: true,
                                isDefault = entry.isDefault ?: false,
                                online = entry.status?.online ?: false,
                                version = entry.status?.version,
                                error = entry.status?.error,
                            )
                        }
                    }
                }
            }

            val enabledHosts = hosts.filter { it.enabled }
            val trimmedRequestedHost = hostId?.trim()?.takeIf { it.isNotEmpty() }
            resolvedHostId = if (trimmedRequestedHost != null) {
                // Never silently fall back to a different Hub host when one was explicitly requested.
                enabledHosts.firstOrNull { it.id == trimmedRequestedHost }?.id
            } else {
                enabledHosts.firstOrNull { it.isDefault && it.online }?.id
                    ?: enabledHosts.firstOrNull { it.online }?.id
                    ?: (enabledHosts.firstOrNull { it.isDefault } ?: enabledHosts.firstOrNull())?.id
            }

            if (resolvedHostId == null) {
                val msg = if (trimmedRequestedHost != null) {
                    "Selected host \"$trimmedRequestedHost\" is unavailable on this Hub."
                } else {
                    "No enabled hosts available on this Hub."
                }
                return NativeLaunchOptionsSnapshot(
                    hosts = hosts,
                    selectedHostId = null,
                    partialWarnings = listOf(msg),
                )
            }
        }

        val targetHost = resolvedHostId
        val (workspacesDto, capabilitiesDto, agentsDto, plannerWorkspacesDto, plannerModelsDto, projectsDto) = coroutineScope {
            val ws = async { fetchOptional<LauncherWorkspacesDto>(NativeSessionLauncherRequestBuilder.workspacesRequest(normalized, targetHost, cookieHeader), originGuard) }
            val cap = async { fetchOptional<LauncherCapabilitiesDto>(NativeSessionLauncherRequestBuilder.capabilitiesRequest(normalized, targetHost, cookieHeader), originGuard) }
            val ag = async { fetchOptional<LauncherAgentsDto>(NativeSessionLauncherRequestBuilder.agentsRequest(normalized, targetHost, cookieHeader), originGuard) }
            val pws = async { fetchOptional<LauncherPlannerWorkspacesDto>(NativeSessionLauncherRequestBuilder.plannerWorkspacesRequest(normalized, targetHost, cookieHeader), originGuard) }
            val pm = async { fetchOptional<LauncherPlannerModelsDto>(NativeSessionLauncherRequestBuilder.plannerModelsRequest(normalized, targetHost, cookieHeader), originGuard) }
            val pr = async { fetchOptional<LauncherProjectsDto>(NativeSessionLauncherRequestBuilder.projectsRequest(normalized, targetHost, cookieHeader), originGuard) }
            Sextuple(ws.await(), cap.await(), ag.await(), pws.await(), pm.await(), pr.await())
        }

        if (workspacesDto == null && capabilitiesDto == null && agentsDto == null && plannerWorkspacesDto == null) {
            throw NativeSessionLauncherError.NetworkError("Could not load workspaces or agents from server.")
        }

        val branchByCwd = mutableMapOf<String, String>()
        val existingWorktrees = mutableListOf<NativeLaunchWorkspaceOption>()
        projectsDto?.projects?.filter { it.hidden != true }?.forEach { project ->
            project.gitBranch?.takeIf { it.isNotBlank() }?.let { branchByCwd[project.cwd] = it }
            project.worktrees.orEmpty().filter { it.hidden != true }.forEach { wt ->
                wt.gitBranch?.takeIf { it.isNotBlank() }?.let { branchByCwd[wt.cwd] = it }
                existingWorktrees.add(
                    NativeLaunchWorkspaceOption(
                        path = wt.cwd,
                        name = wt.name,
                        isRoot = false,
                        isGitRepo = wt.isGitRepo ?: true,
                        gitBranch = wt.gitBranch,
                        isWorktree = true,
                        parentProjectName = project.name,
                    ),
                )
            }
        }

        val workspaces = mutableListOf<NativeLaunchWorkspaceOption>()
        val seenPaths = mutableSetOf<String>()
        workspacesDto?.workspaces.orEmpty().forEach { entry ->
            if (seenPaths.add(entry.path)) {
                workspaces.add(
                    NativeLaunchWorkspaceOption(
                        path = entry.path,
                        name = entry.name,
                        isRoot = entry.isRoot ?: true,
                        isGitRepo = entry.isGitRepo ?: false,
                        gitBranch = branchByCwd[entry.path],
                        isWorktree = false,
                        parentProjectName = null,
                    ),
                )
            }
        }
        existingWorktrees.forEach { wt ->
            if (seenPaths.add(wt.path)) workspaces.add(wt)
        }
        if (workspaces.isEmpty()) {
            capabilitiesDto?.projects.orEmpty().forEach { proj ->
                if (seenPaths.add(proj.path)) {
                    workspaces.add(
                        NativeLaunchWorkspaceOption(
                            path = proj.path,
                            name = proj.name,
                            isRoot = true,
                            isGitRepo = false,
                            gitBranch = branchByCwd[proj.path],
                        ),
                    )
                }
            }
        }

        val agents = mergeAgents(agentsDto, capabilitiesDto)
        if (agents.isEmpty()) {
            warnings.add("No coding agents reported by this host.")
        }

        val pocketAgents = when {
            !plannerWorkspacesDto?.workspaces.isNullOrEmpty() -> plannerWorkspacesDto.workspaces.map { ws ->
                NativeLaunchPocketAgentOption(
                    id = ws.id,
                    name = ws.name,
                    path = ws.path.orEmpty(),
                    isDefault = ws.isDefault ?: false,
                    defaultModelId = ws.defaultModelId,
                    identityPrompt = ws.identityPrompt,
                )
            }

            !capabilitiesDto?.pocketAgents.isNullOrEmpty() -> capabilitiesDto.pocketAgents.mapIndexed { idx, ws ->
                NativeLaunchPocketAgentOption(
                    id = ws.id,
                    name = ws.name,
                    isDefault = idx == 0,
                    defaultModelId = ws.defaultModelId,
                    identityPrompt = ws.identityPrompt,
                )
            }

            else -> emptyList()
        }

        val pocketModels = plannerModelsDto?.models.orEmpty()
            .filter { model ->
                val caps = model.capabilities
                caps.isNullOrEmpty() || "chat" in caps
            }
            .map { model ->
                NativeLaunchModelOption(
                    id = model.id,
                    value = model.id,
                    displayName = model.label,
                    detail = model.modelId?.takeIf { it != model.label },
                )
            }

        return NativeLaunchOptionsSnapshot(
            hosts = hosts,
            selectedHostId = resolvedHostId,
            workspaces = workspaces,
            agents = agents,
            pocketAgents = pocketAgents,
            pocketModels = pocketModels,
            partialWarnings = warnings,
        )
    }

    override suspend fun launchCodingSession(
        profile: ServerProfile,
        draft: NativeCodingSessionLaunchDraft,
        agentOption: NativeLaunchAgentOption?,
    ): NativeSessionLaunchResult {
        val hostId = if (profile.kind == ServerKind.HUB) {
            draft.hostId?.trim()?.takeIf { it.isNotEmpty() }
                ?: throw NativeSessionLauncherError.InvalidPayload("Select a target Hub host before starting.")
        } else {
            null
        }
        val validated = NativeSessionLauncherValidator.validateCodingSession(draft, agentOption)
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)

        var targetCwd = validated.sessionPayload.cwd
        var createdWorktreeCwd: String? = null
        val wtPayload = validated.worktreePayload
        if (wtPayload != null) {
            val wtReq = NativeSessionLauncherRequestBuilder.createWorktreeRequest(
                baseUrlString = normalized,
                hostId = hostId,
                payload = wtPayload,
                cookieHeader = cookieHeader,
            ) ?: throw NativeSessionLauncherError.NotConfigured
            val wtResp = perform(wtReq, originGuard)
            val createdWt = try {
                json.decodeFromString<LauncherCreatedWorktreeDto>(wtResp.body.toString(Charsets.UTF_8))
            } catch (_: Exception) {
                throw NativeSessionLauncherError.DecodingError("Could not decode created worktree response.")
            }
            targetCwd = createdWt.cwd
            createdWorktreeCwd = createdWt.cwd
        }

        val finalPayload = validated.sessionPayload.copy(cwd = targetCwd)
        val resp = try {
            val req = NativeSessionLauncherRequestBuilder.createSessionRequest(
                baseUrlString = normalized,
                hostId = hostId,
                payload = finalPayload,
                cookieHeader = cookieHeader,
            ) ?: throw NativeSessionLauncherError.NotConfigured
            perform(req, originGuard)
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            val orphanCwd = createdWorktreeCwd
            if (orphanCwd != null) {
                runCatching {
                    NativeSessionLauncherRequestBuilder.deleteWorktreeRequest(
                        baseUrlString = normalized,
                        hostId = hostId,
                        cwd = orphanCwd,
                        cookieHeader = cookieHeader,
                    )?.let { perform(it, originGuard) }
                }
            }
            throw err
        }
        val created = try {
            json.decodeFromString<LauncherCreatedSessionDto>(resp.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw NativeSessionLauncherError.DecodingError("Could not decode created session response.")
        }

        val resolvedTransport = FleetSessionTransport.fromWire(created.transport)
            ?: FleetSessionTransport.fromWire(finalPayload.transport)
            ?: FleetSessionTransport.STRUCTURED
        val displayAgent = created.agentDisplayName ?: agentOption?.displayName ?: created.agent ?: finalPayload.agent
        val resolvedTitle = created.title?.trim()?.takeIf { it.isNotEmpty() } ?: displayAgent

        return NativeSessionLaunchResult(
            kind = NativeSessionLaunchKind.CODING_SESSION,
            id = created.id,
            hostId = hostId,
            title = resolvedTitle,
            agentDisplayName = displayAgent,
            cwd = created.cwd ?: targetCwd,
            transport = resolvedTransport,
            skipPermissionsEnabled = created.skipPermissionsEnabled ?: finalPayload.skipPermissions,
            adopted = created.adopted ?: false,
            hashRoute = FastPathRouteBuilder.sessionHash(sessionId = created.id, hostId = hostId),
            initialPrompt = if (resolvedTransport == FleetSessionTransport.STRUCTURED) {
                validated.sanitizedInitialPrompt
            } else {
                null
            },
        )
    }

    override suspend fun launchPocketChat(
        profile: ServerProfile,
        draft: NativePocketChatLaunchDraft,
        workspaceNameFallback: String?,
    ): NativeSessionLaunchResult {
        val hostId = if (profile.kind == ServerKind.HUB) {
            draft.hostId?.trim()?.takeIf { it.isNotEmpty() }
                ?: throw NativeSessionLauncherError.InvalidPayload("Select a target Hub host before starting.")
        } else {
            null
        }
        val validated = NativeSessionLauncherValidator.validatePocketChat(draft)
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)

        val req = NativeSessionLauncherRequestBuilder.createPlannerChatRequest(
            baseUrlString = normalized,
            hostId = hostId,
            payload = validated.chatPayload,
            cookieHeader = cookieHeader,
        ) ?: throw NativeSessionLauncherError.NotConfigured

        val resp = perform(req, originGuard)
        val created = try {
            json.decodeFromString<LauncherCreatedPlannerChatDto>(resp.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw NativeSessionLauncherError.DecodingError("Could not decode created Pocket Agent chat response.")
        }

        val workspaceName = created.workspaceName ?: workspaceNameFallback ?: "Pocket Agent"
        val title = created.title?.trim()?.takeIf { it.isNotEmpty() } ?: workspaceName

        return NativeSessionLaunchResult(
            kind = NativeSessionLaunchKind.POCKET_AGENT,
            id = created.id,
            hostId = hostId,
            title = title,
            agentDisplayName = workspaceName,
            cwd = null,
            transport = null,
            skipPermissionsEnabled = created.skipToolApprovalsEnabled ?: false,
            adopted = false,
            hashRoute = FastPathRouteBuilder.plannerChatHash(chatId = created.id, hostId = hostId),
            initialPrompt = validated.sanitizedInitialPrompt,
        )
    }

    // ---- Internal Helpers ----

    private fun mergeAgents(
        agentsDto: LauncherAgentsDto?,
        capabilitiesDto: LauncherCapabilitiesDto?,
    ): List<NativeLaunchAgentOption> {
        val result = mutableListOf<NativeLaunchAgentOption>()
        val seenIds = mutableSetOf<String>()

        agentsDto?.agents.orEmpty().forEach { dto ->
            if (!seenIds.add(dto.id)) return@forEach
            val transports = dto.transports.orEmpty().mapNotNull { FleetSessionTransport.fromWire(it) }
            val defTransport = FleetSessionTransport.fromWire(dto.defaultTransport)
                ?: transports.firstOrNull()
                ?: if (dto.id == "shell") FleetSessionTransport.TERMINAL else FleetSessionTransport.STRUCTURED
            val rawModels = dto.staticModels?.takeIf { it.isNotEmpty() } ?: dto.cachedModels.orEmpty()
            val models = rawModels.map { m ->
                NativeLaunchModelOption(
                    value = m.value,
                    displayName = m.displayName?.takeIf { it.isNotEmpty() } ?: m.value,
                    detail = m.description,
                )
            }
            result.add(
                NativeLaunchAgentOption(
                    id = dto.id,
                    displayName = dto.displayName,
                    description = dto.description.orEmpty(),
                    available = dto.available,
                    setupState = dto.setupState,
                    setupDetail = dto.setupDetail,
                    transports = transports.ifEmpty { listOf(defTransport) },
                    defaultTransport = defTransport,
                    supportsSkipPermissions = dto.supportsSkipPermissions ?: false,
                    forcesSkipPermissions = dto.forcesSkipPermissions ?: false,
                    defaultModel = dto.defaultModel,
                    models = models,
                    providerDisclosure = dto.providerDisclosure,
                    approvalDisclosure = dto.approvalDisclosure,
                ),
            )
        }

        capabilitiesDto?.agents.orEmpty().forEach { dto ->
            if (!seenIds.add(dto.id)) return@forEach
            val transports = dto.transports.orEmpty().mapNotNull { FleetSessionTransport.fromWire(it) }
            val defTransport = if (dto.structured == true || FleetSessionTransport.STRUCTURED in transports) {
                FleetSessionTransport.STRUCTURED
            } else {
                FleetSessionTransport.TERMINAL
            }
            result.add(
                NativeLaunchAgentOption(
                    id = dto.id,
                    displayName = dto.displayName,
                    available = dto.available,
                    setupState = dto.setupState,
                    setupDetail = dto.setupDetail,
                    transports = transports.ifEmpty { listOf(defTransport) },
                    defaultTransport = defTransport,
                    supportsSkipPermissions = false,
                    forcesSkipPermissions = false,
                ),
            )
        }

        if ("shell" !in seenIds && result.isNotEmpty()) {
            result.add(
                NativeLaunchAgentOption(
                    id = "shell",
                    displayName = "Shell",
                    description = "Interactive PTY shell",
                    available = true,
                    transports = listOf(FleetSessionTransport.TERMINAL),
                    defaultTransport = FleetSessionTransport.TERMINAL,
                    supportsSkipPermissions = false,
                    forcesSkipPermissions = false,
                ),
            )
        }

        return result.sortedWith { lhs, rhs ->
            if (lhs.id == "shell" && rhs.id != "shell") return@sortedWith 1
            if (rhs.id == "shell" && lhs.id != "shell") return@sortedWith -1
            if (lhs.available != rhs.available) return@sortedWith if (lhs.available) -1 else 1
            val lhsIdx = CANONICAL_AGENT_ORDER.indexOf(lhs.id).let { if (it < 0) Int.MAX_VALUE else it }
            val rhsIdx = CANONICAL_AGENT_ORDER.indexOf(rhs.id).let { if (it < 0) Int.MAX_VALUE else it }
            if (lhsIdx != rhsIdx) return@sortedWith lhsIdx.compareTo(rhsIdx)
            lhs.displayName.compareTo(rhs.displayName, ignoreCase = true)
        }
    }

    private fun authenticatedContext(profile: ServerProfile): Triple<String, OriginGuard, String> {
        val normalized = try {
            ServerURLNormalizer.normalize(profile.urlString)
        } catch (_: Exception) {
            throw NativeSessionLauncherError.NotConfigured
        }
        val originGuard = OriginGuard.fromUrlString(normalized) ?: throw NativeSessionLauncherError.NotConfigured
        val cookieHeader = cookieHeaderProvider(originGuard.allowedOrigin)?.trim()
        if (cookieHeader.isNullOrEmpty()) {
            throw NativeSessionLauncherError.Unauthorized
        }
        return Triple(normalized, originGuard, cookieHeader)
    }

    private suspend fun perform(request: HttpRequest, originGuard: OriginGuard): HttpResponse {
        val resp = try {
            transport.execute(request, originGuard)
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: HeadlessClientError) {
            throw when (err) {
                HeadlessClientError.CrossOriginRedirectRefused -> NativeSessionLauncherError.CrossOriginRedirectRefused
                HeadlessClientError.SignedOut -> NativeSessionLauncherError.Unauthorized
                else -> NativeSessionLauncherError.NetworkError(err.userMessage)
            }
        } catch (_: SameOriginRedirectException) {
            throw NativeSessionLauncherError.CrossOriginRedirectRefused
        } catch (err: Exception) {
            throw NativeSessionLauncherError.NetworkError(err.message.orEmpty())
        }

        if (resp.statusCode == 401) {
            throw NativeSessionLauncherError.Unauthorized
        }
        if (resp.statusCode !in 200..299) {
            val msg = extractErrorMessage(resp.body) ?: "Server returned HTTP ${resp.statusCode}."
            throw NativeSessionLauncherError.ServerError(resp.statusCode, msg)
        }
        return resp
    }

    private suspend inline fun <reified T> fetchOptional(
        request: HttpRequest?,
        originGuard: OriginGuard,
    ): T? {
        if (request == null) return null
        return try {
            val resp = perform(request, originGuard)
            runCatching { json.decodeFromString<T>(resp.body.toString(Charsets.UTF_8)) }.getOrNull()
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeSessionLauncherError) {
            if (err == NativeSessionLauncherError.Unauthorized ||
                err == NativeSessionLauncherError.CrossOriginRedirectRefused
            ) {
                throw err
            }
            null
        } catch (_: Exception) {
            null
        }
    }

    private fun extractErrorMessage(body: ByteArray): String? = try {
        val root = json.parseToJsonElement(body.toString(Charsets.UTF_8)) as? JsonObject
        val errObj = root?.get("error") as? JsonObject
        (errObj?.get("message") as? JsonPrimitive)?.contentOrNull
    } catch (_: Exception) {
        null
    }

    private data class Sextuple<A, B, C, D, E, F>(
        val first: A,
        val second: B,
        val third: C,
        val fourth: D,
        val fifth: E,
        val sixth: F,
    )

    companion object {
        private val CANONICAL_AGENT_ORDER = listOf("claude", "codex", "gemini", "agy", "opencode", "pi")
    }
}

// ---- Strictly In-Memory Store Driving `NativeNewSessionSheet` ----

data class NativeSessionLauncherUiState(
    val launchKind: NativeSessionLaunchKind = NativeSessionLaunchKind.CODING_SESSION,
    val isHub: Boolean = false,
    val hosts: List<FleetHostItem> = emptyList(),
    val selectedHostId: String? = null,
    val hasLoadedOptions: Boolean = false,
    val loadedHostId: String? = null,
    val workspaces: List<NativeLaunchWorkspaceOption> = emptyList(),
    val agents: List<NativeLaunchAgentOption> = emptyList(),
    val pocketAgents: List<NativeLaunchPocketAgentOption> = emptyList(),
    val pocketModels: List<NativeLaunchModelOption> = emptyList(),
    val selectedAgentId: String = "",
    val selectedWorkspacePath: String = "",
    val selectedTransport: FleetSessionTransport = FleetSessionTransport.STRUCTURED,
    val selectedModelValue: String = "",
    val sessionTitle: String = "",
    /** Security invariant: ALWAYS `false` by default; reset on agent/host/mode change and wipe. */
    val skipPermissions: Boolean = false,
    val worktreeMode: NativeLaunchWorktreeMode = NativeLaunchWorktreeMode.MAIN,
    val branchMode: NativeLaunchBranchMode = NativeLaunchBranchMode.NEW,
    val branchName: String = "",
    val selectedPocketAgentId: String = "",
    val selectedPocketModelId: String = "",
    val pocketChatTitle: String = "",
    val initialPrompt: String = "",
    val isLoading: Boolean = false,
    val isSubmitting: Boolean = false,
    val errorMessage: String? = null,
    val partialWarnings: List<String> = emptyList(),
    val requiresWebLogin: Boolean = false,
    val isLocked: Boolean = false,
) {
    val selectedAgent: NativeLaunchAgentOption?
        get() = agents.firstOrNull { it.id == selectedAgentId }

    val selectedWorkspace: NativeLaunchWorkspaceOption?
        get() = workspaces.firstOrNull { it.path == selectedWorkspacePath }

    val selectedPocketAgent: NativeLaunchPocketAgentOption?
        get() = pocketAgents.firstOrNull { it.id == selectedPocketAgentId }

    val supportsInitialPrompt: Boolean
        get() = when (launchKind) {
            NativeSessionLaunchKind.POCKET_AGENT -> true
            NativeSessionLaunchKind.CODING_SESSION ->
                selectedTransport == FleetSessionTransport.STRUCTURED && selectedAgentId != "shell"
        }

    /**
     * True only after options have loaded cleanly for the currently selected target host
     * (and when on a Hub, a non-blank explicit [selectedHostId] is set and matches [loadedHostId]).
     */
    val hasLoadedSelectedHost: Boolean
        get() {
            if (!hasLoadedOptions) return false
            return if (isHub) {
                val target = selectedHostId?.trim().orEmpty()
                target.isNotEmpty() && loadedHostId == target
            } else {
                loadedHostId == null
            }
        }

    val canSubmit: Boolean
        get() {
            if (isLocked || isLoading || isSubmitting) return false
            if (!hasLoadedSelectedHost) return false
            if (isHub && selectedHostId.isNullOrBlank()) return false
            return when (launchKind) {
                NativeSessionLaunchKind.CODING_SESSION -> {
                    val agent = selectedAgent ?: return false
                    if (!agent.available || selectedWorkspacePath.isEmpty()) return false
                    if (worktreeMode == NativeLaunchWorktreeMode.NEW_WORKTREE &&
                        branchMode == NativeLaunchBranchMode.NEW
                    ) {
                        branchName.trim().isNotEmpty()
                    } else {
                        true
                    }
                }

                NativeSessionLaunchKind.POCKET_AGENT -> true
            }
        }

    internal fun withoutHostScopedOptions(
        selectedHostId: String?,
        isHub: Boolean,
        isLoading: Boolean = this.isLoading,
        errorMessage: String? = this.errorMessage,
        launchKind: NativeSessionLaunchKind = this.launchKind,
        requiresWebLogin: Boolean = this.requiresWebLogin,
    ): NativeSessionLauncherUiState = copy(
        launchKind = launchKind,
        isHub = isHub,
        selectedHostId = selectedHostId,
        hasLoadedOptions = false,
        loadedHostId = null,
        workspaces = emptyList(),
        agents = emptyList(),
        pocketAgents = emptyList(),
        pocketModels = emptyList(),
        selectedAgentId = "",
        selectedWorkspacePath = "",
        selectedTransport = FleetSessionTransport.STRUCTURED,
        selectedModelValue = "",
        skipPermissions = false,
        worktreeMode = NativeLaunchWorktreeMode.MAIN,
        branchMode = NativeLaunchBranchMode.NEW,
        branchName = "",
        selectedPocketAgentId = "",
        selectedPocketModelId = "",
        partialWarnings = emptyList(),
        isLoading = isLoading,
        errorMessage = errorMessage,
        requiresWebLogin = requiresWebLogin,
    )
}

class NativeSessionLauncherStore(
    private val service: NativeSessionLauncherService,
    initialLocked: Boolean = false,
) {
    private val lock = Any()
    private val _state = MutableStateFlow(NativeSessionLauncherUiState(isLocked = initialLocked))

    val state: StateFlow<NativeSessionLauncherUiState> = _state.asStateFlow()
    val currentState: NativeSessionLauncherUiState get() = _state.value

    @Volatile
    var onUnauthorized: (() -> Unit)? = null

    private var stateGeneration: Long = 0L
    private var loadToken: Long = 0L
    private var loadedProfileId: String? = null

    // ---- Lifecycle & Privacy Wipes ----

    fun clearAll() = synchronized(lock) {
        clearLocked(_state.value.isLocked)
    }

    fun setLocked(locked: Boolean) = synchronized(lock) {
        if (locked) {
            clearLocked(true)
        } else if (_state.value.isLocked) {
            _state.value = _state.value.copy(isLocked = false)
        }
    }

    fun setAuthenticated(authenticated: Boolean) = synchronized(lock) {
        if (!authenticated) {
            clearLocked(_state.value.isLocked, requiresWebLogin = true)
        } else if (_state.value.requiresWebLogin) {
            _state.value = _state.value.copy(requiresWebLogin = false)
        }
    }

    fun handleServerSwitched() = synchronized(lock) {
        clearLocked(_state.value.isLocked)
    }

    fun handleServerDeleted() = synchronized(lock) {
        clearLocked(_state.value.isLocked)
    }

    private fun clearLocked(
        locked: Boolean,
        requiresWebLogin: Boolean = false,
        errorMessage: String? = null,
    ) {
        stateGeneration += 1
        loadToken += 1
        loadedProfileId = null
        _state.value = NativeSessionLauncherUiState(
            isLocked = locked,
            requiresWebLogin = requiresWebLogin,
            errorMessage = errorMessage,
        )
    }

    // ---- Form Selection Helpers (Never Carry Over Skip Permissions) ----

    fun setLaunchKind(kind: NativeSessionLaunchKind) = synchronized(lock) {
        _state.value = _state.value.copy(launchKind = kind, skipPermissions = false, errorMessage = null)
    }

    fun selectAgent(agentId: String) = synchronized(lock) {
        val cur = _state.value
        val agent = cur.agents.firstOrNull { it.id == agentId }
        _state.value = cur.copy(
            selectedAgentId = agentId,
            // Approval invariant: switching agent ALWAYS resets skipPermissions back to false.
            skipPermissions = false,
            selectedTransport = agent?.defaultTransport ?: cur.selectedTransport,
            selectedModelValue = agent?.defaultModel.orEmpty(),
        )
    }

    fun selectWorkspace(path: String) = synchronized(lock) {
        _state.value = _state.value.copy(
            selectedWorkspacePath = path,
            worktreeMode = NativeLaunchWorktreeMode.MAIN,
            branchMode = NativeLaunchBranchMode.NEW,
            branchName = "",
        )
    }

    fun selectPocketAgent(workspaceId: String) = synchronized(lock) {
        val cur = _state.value
        val ws = cur.pocketAgents.firstOrNull { it.id == workspaceId }
        _state.value = cur.copy(
            selectedPocketAgentId = workspaceId,
            selectedPocketModelId = ws?.defaultModelId.orEmpty(),
        )
    }

    fun setSelectedTransport(transport: FleetSessionTransport) = synchronized(lock) {
        _state.value = _state.value.copy(selectedTransport = transport)
    }

    fun setSelectedModelValue(value: String) = synchronized(lock) {
        _state.value = _state.value.copy(selectedModelValue = value)
    }

    fun setSelectedPocketModelId(value: String) = synchronized(lock) {
        _state.value = _state.value.copy(selectedPocketModelId = value)
    }

    fun setSessionTitle(title: String) = synchronized(lock) {
        _state.value = _state.value.copy(sessionTitle = title)
    }

    fun setPocketChatTitle(title: String) = synchronized(lock) {
        _state.value = _state.value.copy(pocketChatTitle = title)
    }

    fun setSkipPermissions(enabled: Boolean) = synchronized(lock) {
        _state.value = _state.value.copy(skipPermissions = enabled)
    }

    fun setWorktreeMode(mode: NativeLaunchWorktreeMode) = synchronized(lock) {
        _state.value = _state.value.copy(worktreeMode = mode)
    }

    fun setBranchMode(mode: NativeLaunchBranchMode) = synchronized(lock) {
        _state.value = _state.value.copy(branchMode = mode)
    }

    fun setBranchName(name: String) = synchronized(lock) {
        _state.value = _state.value.copy(branchName = name)
    }

    fun setInitialPrompt(prompt: String) = synchronized(lock) {
        _state.value = _state.value.copy(initialPrompt = prompt)
    }

    // ---- Load & Submit ----

    suspend fun loadOptions(
        profile: ServerProfile?,
        initialKind: NativeSessionLaunchKind? = null,
        hostId: String? = null,
        prefillCwd: String? = null,
        knownHosts: List<FleetHostItem> = emptyList(),
    ) {
        val isHub = profile?.kind == ServerKind.HUB
        val (capturedGen, myToken, requestedHostId) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsSessionLauncherPresentation(isLocked = cur.isLocked) ||
                !AppLockPolicy.allowsSessionLauncherNetworkActivity(isLocked = cur.isLocked) ||
                profile == null
            ) {
                clearLocked(cur.isLocked)
                return
            }
            loadToken += 1
            val token = loadToken
            val reqHost = if (isHub) {
                (hostId ?: cur.selectedHostId)?.trim()?.takeIf { it.isNotEmpty() }
            } else {
                null
            }
            val targetChanged = loadedProfileId != profile.id ||
                cur.isHub != isHub ||
                reqHost != cur.selectedHostId ||
                reqHost != cur.loadedHostId ||
                !cur.hasLoadedOptions
            val nextKind = initialKind ?: cur.launchKind
            _state.value = if (targetChanged) {
                cur.withoutHostScopedOptions(
                    selectedHostId = reqHost,
                    isHub = isHub,
                    isLoading = true,
                    errorMessage = null,
                    launchKind = nextKind,
                    requiresWebLogin = false,
                ).let { cleared ->
                    if (loadedProfileId != null && loadedProfileId != profile.id) {
                        cleared.copy(hosts = if (isHub) knownHosts else emptyList())
                    } else {
                        cleared
                    }
                }
            } else {
                cur.copy(
                    launchKind = nextKind,
                    isHub = isHub,
                    selectedHostId = reqHost,
                    hasLoadedOptions = false,
                    loadedHostId = null,
                    // Always start every launch sheet with skipPermissions OFF.
                    skipPermissions = false,
                    isLoading = true,
                    errorMessage = null,
                    requiresWebLogin = false,
                )
            }
            Triple(stateGeneration, token, reqHost)
        }

        try {
            val snapshot = service.fetchLaunchOptions(
                profile = profile!!,
                hostId = requestedHostId,
                knownHosts = knownHosts,
            )
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen || loadToken != myToken) return

                val resolvedHostId = if (isHub) {
                    snapshot.selectedHostId?.trim()?.takeIf { it.isNotEmpty() }
                } else {
                    null
                }
                if (isHub && resolvedHostId == null) {
                    val keptSelection = requestedHostId?.takeIf { req -> snapshot.hosts.any { it.id == req } }
                    _state.value = cur.withoutHostScopedOptions(
                        selectedHostId = keptSelection,
                        isHub = true,
                        isLoading = false,
                        errorMessage = snapshot.partialWarnings.firstOrNull()
                            ?: "No enabled hosts available on this Hub.",
                    ).copy(
                        hosts = snapshot.hosts,
                        partialWarnings = snapshot.partialWarnings,
                    )
                    return
                }
                if (isHub && requestedHostId != null && resolvedHostId != requestedHostId) {
                    _state.value = cur.withoutHostScopedOptions(
                        selectedHostId = requestedHostId,
                        isHub = true,
                        isLoading = false,
                        errorMessage = "Selected host \"$requestedHostId\" could not be loaded.",
                    ).copy(hosts = snapshot.hosts)
                    return
                }

                val workspaces = snapshot.workspaces.toMutableList()
                var nextWorkspacePath = cur.selectedWorkspacePath
                var nextWorktreeMode = cur.worktreeMode
                var nextBranchMode = cur.branchMode
                var nextBranchName = cur.branchName
                var nextError: String? = null

                val rawPrefill = prefillCwd?.trim().orEmpty()
                if (rawPrefill.isNotEmpty()) {
                    if (workspaces.any { it.path == rawPrefill }) {
                        nextWorkspacePath = rawPrefill
                        nextWorktreeMode = NativeLaunchWorktreeMode.MAIN
                        nextBranchMode = NativeLaunchBranchMode.NEW
                        nextBranchName = ""
                    } else {
                        val synthesized = synthesizeContainedWorktreeOption(rawPrefill, workspaces)
                        if (synthesized != null) {
                            workspaces.add(synthesized)
                            nextWorkspacePath = synthesized.path
                            nextWorktreeMode = NativeLaunchWorktreeMode.MAIN
                            nextBranchMode = NativeLaunchBranchMode.NEW
                            nextBranchName = ""
                        } else {
                            // Never silently launch into a different repository/tree when an explicit
                            // directory was requested.
                            nextWorkspacePath = ""
                            nextWorktreeMode = NativeLaunchWorktreeMode.MAIN
                            nextBranchMode = NativeLaunchBranchMode.NEW
                            nextBranchName = ""
                            nextError = "Directory \"$rawPrefill\" is not in this host's configured workspaces."
                        }
                    }
                } else if (workspaces.none { it.path == nextWorkspacePath }) {
                    nextWorkspacePath = workspaces.firstOrNull()?.path.orEmpty()
                    nextWorktreeMode = NativeLaunchWorktreeMode.MAIN
                    nextBranchMode = NativeLaunchBranchMode.NEW
                    nextBranchName = ""
                }

                var nextAgentId = cur.selectedAgentId
                var nextTransport = cur.selectedTransport
                var nextModel = cur.selectedModelValue
                if (snapshot.agents.none { it.id == nextAgentId && it.available }) {
                    val preferred = snapshot.agents.firstOrNull { it.available && !it.isShell }
                        ?: snapshot.agents.firstOrNull { it.available }
                        ?: snapshot.agents.firstOrNull()
                    nextAgentId = preferred?.id.orEmpty()
                    nextTransport = preferred?.defaultTransport ?: FleetSessionTransport.STRUCTURED
                    nextModel = preferred?.defaultModel.orEmpty()
                }

                var nextPocketAgentId = cur.selectedPocketAgentId
                var nextPocketModelId = cur.selectedPocketModelId
                if (snapshot.pocketAgents.none { it.id == nextPocketAgentId }) {
                    val defaultPa = snapshot.pocketAgents.firstOrNull { it.isDefault }
                        ?: snapshot.pocketAgents.firstOrNull()
                    nextPocketAgentId = defaultPa?.id.orEmpty()
                    nextPocketModelId = defaultPa?.defaultModelId.orEmpty()
                }

                loadedProfileId = profile.id
                _state.value = cur.copy(
                    isHub = isHub,
                    hosts = snapshot.hosts,
                    selectedHostId = resolvedHostId,
                    hasLoadedOptions = true,
                    loadedHostId = resolvedHostId,
                    workspaces = workspaces,
                    agents = snapshot.agents,
                    pocketAgents = snapshot.pocketAgents,
                    pocketModels = snapshot.pocketModels,
                    selectedWorkspacePath = nextWorkspacePath,
                    worktreeMode = nextWorktreeMode,
                    branchMode = nextBranchMode,
                    branchName = nextBranchName,
                    selectedAgentId = nextAgentId,
                    selectedTransport = nextTransport,
                    selectedModelValue = nextModel,
                    skipPermissions = false,
                    selectedPocketAgentId = nextPocketAgentId,
                    selectedPocketModelId = nextPocketModelId,
                    partialWarnings = snapshot.partialWarnings,
                    errorMessage = nextError,
                    isLoading = false,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeSessionLauncherError) {
            val notifyUnauth = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen || loadToken != myToken) return
                if (err == NativeSessionLauncherError.Unauthorized) {
                    clearLocked(cur.isLocked, requiresWebLogin = true, errorMessage = err.userMessage)
                    true
                } else {
                    _state.value = cur.withoutHostScopedOptions(
                        selectedHostId = if (isHub) requestedHostId else null,
                        isHub = isHub,
                        isLoading = false,
                        errorMessage = err.userMessage,
                    )
                    false
                }
            }
            if (notifyUnauth) onUnauthorized?.invoke()
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen || loadToken != myToken) return
                _state.value = cur.withoutHostScopedOptions(
                    selectedHostId = if (isHub) requestedHostId else null,
                    isHub = isHub,
                    isLoading = false,
                    errorMessage = err.message ?: "Failed to load options.",
                )
            }
        }
    }

    suspend fun switchHost(hostId: String, profile: ServerProfile?) {
        val currentHosts = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || !AppLockPolicy.allowsSessionLauncherNetworkActivity(isLocked = cur.isLocked)) {
                return
            }
            val nextHost = hostId.trim().takeIf { it.isNotEmpty() }
            _state.value = cur.withoutHostScopedOptions(
                selectedHostId = nextHost,
                isHub = profile?.kind == ServerKind.HUB || cur.isHub,
                isLoading = true,
                errorMessage = null,
            )
            cur.hosts
        }
        loadOptions(profile = profile, hostId = hostId, knownHosts = currentHosts)
    }

    suspend fun submit(profile: ServerProfile?): NativeSessionLaunchResult? {
        val (capturedGen, snapshotState) = synchronized(lock) {
            val cur = _state.value
            val isHubProfile = profile?.kind == ServerKind.HUB
            if (cur.isLocked ||
                !AppLockPolicy.allowsSessionLauncherPresentation(isLocked = cur.isLocked) ||
                !AppLockPolicy.allowsSessionLauncherNetworkActivity(isLocked = cur.isLocked) ||
                profile == null ||
                loadedProfileId != profile.id ||
                cur.isHub != isHubProfile ||
                (isHubProfile && cur.selectedHostId.isNullOrBlank()) ||
                !cur.canSubmit ||
                cur.isSubmitting
            ) {
                return null
            }
            _state.value = cur.copy(isSubmitting = true, errorMessage = null)
            stateGeneration to cur
        }

        return try {
            val result = when (snapshotState.launchKind) {
                NativeSessionLaunchKind.CODING_SESSION -> {
                    val draft = NativeCodingSessionLaunchDraft(
                        hostId = if (profile!!.kind == ServerKind.HUB) snapshotState.selectedHostId else null,
                        agent = snapshotState.selectedAgentId,
                        cwd = snapshotState.selectedWorkspacePath,
                        transport = snapshotState.selectedTransport,
                        model = snapshotState.selectedModelValue.ifEmpty { null },
                        title = snapshotState.sessionTitle.ifEmpty { null },
                        skipPermissions = snapshotState.skipPermissions,
                        worktreeMode = if (snapshotState.selectedWorkspace?.isGitRepo == true) {
                            snapshotState.worktreeMode
                        } else {
                            NativeLaunchWorktreeMode.MAIN
                        },
                        branchMode = snapshotState.branchMode,
                        branchName = snapshotState.branchName,
                        initialPrompt = snapshotState.initialPrompt,
                    )
                    service.launchCodingSession(
                        profile = profile,
                        draft = draft,
                        agentOption = snapshotState.selectedAgent,
                    )
                }

                NativeSessionLaunchKind.POCKET_AGENT -> {
                    val draft = NativePocketChatLaunchDraft(
                        hostId = if (profile!!.kind == ServerKind.HUB) snapshotState.selectedHostId else null,
                        workspaceId = snapshotState.selectedPocketAgentId.ifEmpty { null },
                        modelId = snapshotState.selectedPocketModelId.ifEmpty { null },
                        title = snapshotState.pocketChatTitle.ifEmpty { null },
                        initialPrompt = snapshotState.initialPrompt,
                    )
                    service.launchPocketChat(
                        profile = profile,
                        draft = draft,
                        workspaceNameFallback = snapshotState.selectedPocketAgent?.name,
                    )
                }
            }
            synchronized(lock) {
                if (_state.value.isLocked || stateGeneration != capturedGen) return null
                _state.value = _state.value.copy(isSubmitting = false)
            }
            result
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeSessionLauncherError) {
            val notifyUnauth = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen) return null
                if (err == NativeSessionLauncherError.Unauthorized) {
                    clearLocked(cur.isLocked, requiresWebLogin = true, errorMessage = err.userMessage)
                    true
                } else {
                    _state.value = cur.copy(isSubmitting = false, errorMessage = err.userMessage)
                    false
                }
            }
            if (notifyUnauth) onUnauthorized?.invoke()
            null
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen) return null
                _state.value = cur.copy(isSubmitting = false, errorMessage = err.message ?: "Failed to create session.")
            }
            null
        }
    }

    companion object {
        /**
         * Synthesizes a launchable workspace option for a valid subdirectory (such as a
         * freshly created sessionless `.worktrees/<slug>` checkout) contained inside one of
         * the host's registered workspace roots. Refuses traversal segments (`..`), NUL/control
         * characters, and paths outside every configured root.
         */
        fun synthesizeContainedWorktreeOption(
            rawPath: String,
            workspaces: List<NativeLaunchWorkspaceOption>,
        ): NativeLaunchWorkspaceOption? {
            val trimmed = rawPath.trim()
            if (trimmed.isEmpty() ||
                trimmed.length > NativeSessionLauncherLimits.MAX_CWD_LENGTH ||
                trimmed.any { it == '\u0000' || it.isISOControl() }
            ) {
                return null
            }
            val segments = trimmed.split('/')
            if (".." in segments) return null

            val parent = workspaces
                .sortedByDescending { it.path.length }
                .firstOrNull { ws ->
                    val base = if (ws.path.endsWith("/")) ws.path else "${ws.path}/"
                    trimmed.startsWith(base) && trimmed.length > base.length
                } ?: return null

            val leaf = trimmed.trimEnd('/').substringAfterLast('/', "")
            val isWorktree = trimmed.contains("/.worktrees/")
            return NativeLaunchWorkspaceOption(
                path = trimmed,
                name = leaf.ifEmpty { trimmed },
                isRoot = false,
                isGitRepo = parent.isGitRepo || isWorktree,
                gitBranch = null,
                isWorktree = isWorktree,
                parentProjectName = parent.name,
            )
        }
    }
}
