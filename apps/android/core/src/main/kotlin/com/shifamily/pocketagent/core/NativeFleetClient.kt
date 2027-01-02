package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import java.io.IOException

// ---- Native Home / Fleet Browser Models (PA-387, Strictly In-Memory) ----

sealed class NativeFleetError(val userMessage: String) : IOException(userMessage) {
    data object AppLocked : NativeFleetError("Unlock PocketAgent to view your hosts and sessions.")
    data object NotConfigured : NativeFleetError("No PocketAgent server is configured.")
    data object Unauthorized : NativeFleetError("Sign in required to load hosts and sessions.")
    data object CrossOriginRedirectRefused :
        NativeFleetError("Refused an unexpected cross-origin redirect from the server.")

    data class ServerError(val statusCode: Int, val detail: String = "") :
        NativeFleetError(detail.ifBlank { "Server returned HTTP $statusCode." })

    data class MissingAdoptTarget(val detail: String = "") :
        NativeFleetError(detail.ifBlank { "That tmux session is no longer running on this host." })

    data class NetworkError(val detail: String = "") :
        NativeFleetError(detail.ifBlank { "Could not reach your PocketAgent server." })

    data class DecodingError(val detail: String = "") :
        NativeFleetError(detail.ifBlank { "Unexpected server response format." })
}

enum class FleetSessionTransport(val wireValue: String) {
    STRUCTURED("structured"),
    TERMINAL("terminal");

    companion object {
        fun fromWire(raw: String?): FleetSessionTransport? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

/** Adoptable tmux target returned by `GET /api/adoptable` and `POST /api/adoptable`. */
@Serializable
data class AdoptedTmuxTargetInfo(
    val id: String,
    val sessionName: String,
    val cwd: String,
    val cols: Int = 80,
    val rows: Int = 24,
    val command: String? = null,
)

/** Prompt state shown when re-attaching an adopted tmux session whose underlying pane vanished. */
data class AdoptedTmuxRecreatePrompt(
    val sessionName: String,
    val cwd: String,
    val cwdLabel: String? = null,
) {
    val displayLocation: String
        get() = cwdLabel?.trim()?.takeIf { it.isNotEmpty() } ?: cwd
}

/** Result of `POST /api/sessions` with `adoptTargetId`. */
data class FleetReattachSessionResult(
    val id: String,
    val title: String,
    val agent: String = "shell",
    val cwd: String = "",
    val status: String = "running",
    val cols: Int = 80,
    val rows: Int = 24,
    val adopted: Boolean = true,
    val adoptTargetId: String? = null,
    val adoptSessionName: String? = null,
    val skipPermissionsEnabled: Boolean = false,
)

/** Shared helpers mirroring `apps/web/src/components/RecreateShellDialog.tsx`. */
object AdoptedTmuxSessionHelper {
    private val json = Json { ignoreUnknownKeys = true; isLenient = true }

    /**
     * Derives the tmux session name behind an adopted shell session.
     * Prefers explicit [adoptSessionName], then parses `"<cmd> · <name>"` titles.
     */
    fun extractSessionName(adoptSessionName: String?, title: String): String {
        val explicit = adoptSessionName?.trim().orEmpty()
        if (explicit.isNotEmpty()) return explicit
        val parts = title.split(" · ")
        if (parts.size > 1) {
            val name = parts.drop(1).joinToString(" · ").trim()
            if (name.isNotEmpty()) return name
        }
        return title.trim()
    }

    /** True when `POST /api/sessions` with `adoptTargetId` failed because the pane vanished. */
    fun isMissingAdoptTargetError(statusCode: Int, code: String?): Boolean =
        statusCode == 404 || code == "not_found" || code == "adoption_disabled"

    /** Parses `{ "error": { "code": "...", "message": "..." } }` JSON responses. */
    fun parseApiError(body: ByteArray): Pair<String?, String?> {
        if (body.isEmpty()) return null to null
        return try {
            @Serializable
            data class ErrorBody(val code: String? = null, val message: String? = null)
            @Serializable
            data class ErrorEnvelope(val error: ErrorBody? = null)
            val env = json.decodeFromString<ErrorEnvelope>(body.toString(Charsets.UTF_8))
            env.error?.code to env.error?.message
        } catch (_: Exception) {
            null to null
        }
    }
}

data class FleetHostItem(
    val id: String,
    val label: String,
    val baseUrl: String = "",
    val enabled: Boolean = true,
    val isDefault: Boolean = false,
    val online: Boolean,
    val version: String? = null,
    val error: String? = null,
    val runningCount: Int = 0,
    val pendingApprovalsCount: Int = 0,
) {
    val safeRunningCount: Int = maxOf(0, runningCount)
    val safePendingApprovalsCount: Int = maxOf(0, pendingApprovalsCount)
}

/**
 * Pure-JVM safety gate ensuring the compact Home approval card NEVER enables inline
 * **Allow** when any part of a command / tool input could be clipped or hidden from view.
 *
 * Commands that exceed [MAX_INLINE_LINES] or [MAX_INLINE_CHARS] (as well as server-truncated,
 * un-enriched, or multi-question approvals) strictly disable inline **Allow** on Home and offer
 * only **Deny** + **Inspect / Full View**. Never auto-approves; zero timers.
 */
object HomeApprovalPreviewPolicy {
    const val MAX_INLINE_LINES: Int = 5
    const val MAX_INLINE_CHARS: Int = 280

    fun fitsInlineWithoutClipping(inputPreview: String?): Boolean {
        if (inputPreview.isNullOrEmpty()) return true
        if (inputPreview.length > MAX_INLINE_CHARS) return false
        val normalized = inputPreview.replace("\r\n", "\n").replace('\r', '\n')
        val lineCount = normalized.count { it == '\n' } + 1
        return lineCount <= MAX_INLINE_LINES
    }
}

/**
 * Pending approval row surfaced at the top of `NativeHomeScreen`.
 * Fail-closed: `isPreviewLoaded` defaults to `false` so un-enriched, failed-enrichment,
 * over-budget, truncated, clipped/multi-line, or multi-question rows strictly disable inline Allow
 * (leaving only Deny + Inspect/Full View).
 */
data class FleetPendingApprovalItem(
    val approvalId: String?,
    val sessionId: String,
    val hostId: String? = null,
    val hostLabel: String? = null,
    val agentKind: NativeApprovalAgentKind,
    val title: String,
    val subtitle: String,
    val route: String,
    val pendingCount: Int = 1,
    val toolName: String? = null,
    val inputPreview: String? = null,
    val isPreviewLoaded: Boolean = false,
    val isInputTruncated: Boolean = false,
    val inputTotalChars: Int? = null,
    val hasQuestions: Boolean = false,
    val browserId: String? = null,
    val browserHelpId: String? = null,
    val browserHelpReason: String? = null,
) {
    val id: String = "${hostId ?: "local"}:${agentKind.wireValue}:$sessionId:${approvalId ?: browserHelpId ?: "prompt"}"
    val safePendingCount: Int = maxOf(1, pendingCount)

    val isBrowserHelp: Boolean
        get() = browserId != null && NativeBrowserIdValidator.isValid(browserId)

    val browserOpenRequest: NativeBrowserOpenRequest?
        get() {
            val bid = browserId?.takeIf { NativeBrowserIdValidator.isValid(it) } ?: return null
            return NativeBrowserOpenRequest(
                browserId = bid,
                hostId = hostId,
                hostLabel = hostLabel,
                label = title,
                initialHelpId = browserHelpId,
                initialHelpReason = browserHelpReason,
                initialChatId = if (agentKind == NativeApprovalAgentKind.POCKET) sessionId else null,
                initialChatTitle = title,
            )
        }

    val canDecideDirectly: Boolean
        get() = approvalId != null

    /** True when the entire `inputPreview` fits comfortably on the Home card without clipping/ellipsis. */
    val fitsHomeInlinePreview: Boolean
        get() = HomeApprovalPreviewPolicy.fitsInlineWithoutClipping(inputPreview)

    /**
     * True ONLY when an inline Allow button is safe on the Home card:
     * actionable `approvalId`, loaded inline preview, zero interactive multi-choice questions,
     * non-truncated tool input, AND fits completely within [HomeApprovalPreviewPolicy] bounds.
     * Never allows approving an unseen or clipped command.
     */
    val allowsInlineApproval: Boolean
        get() = canDecideDirectly &&
            isPreviewLoaded &&
            !hasQuestions &&
            !isInputTruncated &&
            fitsHomeInlinePreview

    val decisionTarget: ApprovalDecisionTarget?
        get() {
            val safeApproval = approvalId ?: return null
            return when (agentKind) {
                NativeApprovalAgentKind.CODING -> ApprovalDecisionTarget.Session(
                    sessionId = sessionId,
                    approvalId = safeApproval,
                    hostId = hostId,
                )

                NativeApprovalAgentKind.POCKET -> ApprovalDecisionTarget.Planner(
                    chatId = sessionId,
                    approvalId = safeApproval,
                    hostId = hostId,
                )
            }
        }

    val nativeChatTarget: FastPathTargetSelection
        get() = when (agentKind) {
            NativeApprovalAgentKind.CODING -> FastPathTargetSelection.CodingSession(
                sessionId = sessionId,
                hostId = hostId,
                title = title,
                agentDisplayName = subtitle,
                cwd = null,
                isLive = true,
            )

            NativeApprovalAgentKind.POCKET -> FastPathTargetSelection.PlannerChat(
                chatId = sessionId,
                hostId = hostId,
                title = title,
                workspaceName = subtitle,
            )
        }
}

data class FleetSessionItem(
    val sessionId: String,
    val conversationId: String? = null,
    val hostId: String? = null,
    val hostLabel: String? = null,
    val title: String,
    val agent: String,
    val agentDisplayName: String,
    val cwd: String,
    val workspaceLabel: String,
    val transport: FleetSessionTransport,
    val status: String,
    val isLive: Boolean,
    val isBusy: Boolean,
    val awaitingApproval: Boolean = false,
    val pendingApprovalsCount: Int = 0,
    val pendingApprovalId: String? = null,
    val unread: Boolean = false,
    val pinned: Boolean = false,
    val skipPermissionsEnabled: Boolean = false,
    val model: String? = null,
    val adopted: Boolean = false,
    val updatedAtMs: Long = 0L,
    val adoptTargetId: String? = null,
    val adoptSessionName: String? = null,
    val isResuming: Boolean = false,
) {
    val id: String = "${hostId ?: "local"}:session:$sessionId"
    val effectiveAwaitingApproval: Boolean = awaitingApproval || pendingApprovalsCount > 0

    val isTerminal: Boolean
        get() = transport == FleetSessionTransport.TERMINAL || agent == "shell" || adopted

    val displayTitle: String
        get() = title.trim().ifEmpty { agentDisplayName }

    val hashRoute: String
        get() = FastPathRouteBuilder.sessionHash(sessionId = sessionId, hostId = hostId)

    /** Structured sessions open in `NativeChatScreen`; raw PTY terminals open natively or in WebView. */
    val nativeChatTarget: FastPathTargetSelection?
        get() = if (isTerminal) {
            null
        } else {
            FastPathTargetSelection.CodingSession(
                sessionId = sessionId,
                hostId = hostId,
                title = displayTitle,
                agentDisplayName = agentDisplayName,
                cwd = cwd.ifEmpty { null },
                isLive = isLive,
                skipPermissionsEnabled = skipPermissionsEnabled,
            )
        }

    /** Native 120 Hz Compose/Canvas PTY target when [isTerminal] is true (PA-407). */
    val nativeTerminalTarget: FastPathTargetSelection?
        get() = if (!isTerminal) {
            null
        } else {
            FastPathTargetSelection.TerminalSession(
                sessionId = sessionId,
                hostId = hostId,
                title = displayTitle,
                agentDisplayName = agentDisplayName,
                cwd = cwd.ifEmpty { null },
                isLive = isLive,
                adopted = adopted,
                skipPermissionsEnabled = skipPermissionsEnabled,
            )
        }

    val diffViewerRequest: DiffViewerOpenRequest?
        get() {
            if (!NativeChromeValidator.isValidOpaqueId(sessionId)) return null
            val safeHost = hostId?.takeIf { NativeChromeValidator.isValidOpaqueId(it) }
            return DiffViewerOpenRequest(
                sessionId = sessionId,
                hostId = safeHost,
                kind = DiffViewerTargetKind.SESSION,
                initialTab = DiffViewerTab.DIFF,
                transport = if (isTerminal) DiffViewerSessionTransport.TERMINAL else DiffViewerSessionTransport.STRUCTURED,
            )
        }
}

data class FleetPlannerChatItem(
    val chatId: String,
    val hostId: String? = null,
    val hostLabel: String? = null,
    val workspaceId: String? = null,
    val workspaceName: String,
    val title: String? = null,
    val lastModelId: String? = null,
    val isBusy: Boolean = false,
    val awaitingApproval: Boolean = false,
    val pendingApprovalId: String? = null,
    val unread: Boolean = false,
    val pinned: Boolean = false,
    val skipToolApprovalsEnabled: Boolean = false,
    val parentChatId: String? = null,
    val cronJobId: String? = null,
    val lastActivityAtMs: Long = 0L,
    val hasPendingWakeTimer: Boolean = false,
    val pendingSubagentsCount: Int = 0,
) {
    val id: String = "${hostId ?: "local"}:planner:$chatId"
    val safePendingSubagentsCount: Int = maxOf(0, pendingSubagentsCount)
    val isWaitingOnBackgroundWork: Boolean
        get() = hasPendingWakeTimer || safePendingSubagentsCount > 0

    val displayTitle: String
        get() {
            val trimmed = title?.trim()
            if (!trimmed.isNullOrEmpty()) return trimmed
            return workspaceName.ifEmpty { "Untitled Pocket Chat" }
        }

    val hashRoute: String
        get() = FastPathRouteBuilder.plannerChatHash(chatId = chatId, hostId = hostId)

    val nativeChatTarget: FastPathTargetSelection
        get() = FastPathTargetSelection.PlannerChat(
            chatId = chatId,
            hostId = hostId,
            title = displayTitle,
            workspaceName = workspaceName,
            skipToolApprovalsEnabled = skipToolApprovalsEnabled,
        )

    val diffViewerRequest: DiffViewerOpenRequest?
        get() {
            if (!NativeChromeValidator.isValidOpaqueId(chatId)) return null
            val safeHost = hostId?.takeIf { NativeChromeValidator.isValidOpaqueId(it) }
            return DiffViewerOpenRequest(
                sessionId = chatId,
                hostId = safeHost,
                kind = DiffViewerTargetKind.PLANNER_CHAT,
                initialTab = DiffViewerTab.ARTIFACTS,
            )
        }
}

data class FleetProjectChatRef(
    val rawId: String,
    val sessionId: String? = null,
    val conversationId: String? = null,
    val hostId: String? = null,
    val title: String,
    val agentDisplayName: String,
    val transport: FleetSessionTransport? = null,
    val isLive: Boolean = false,
    val isBusy: Boolean = false,
    val awaitingApproval: Boolean = false,
    val unread: Boolean = false,
    val pinned: Boolean = false,
    val cwd: String,
    val updatedAtMs: Long = 0L,
) {
    val id: String = "${hostId ?: "local"}:projchat:$rawId"

    val isTerminal: Boolean
        get() = transport == FleetSessionTransport.TERMINAL

    val hashRoute: String
        get() = when {
            sessionId != null -> FastPathRouteBuilder.sessionHash(sessionId, hostId)
            conversationId != null -> FastPathRouteBuilder.conversationHash(conversationId, hostId)
            else -> FastPathRouteBuilder.composeHash(cwd, hostId)
        }

    val nativeChatTarget: FastPathTargetSelection?
        get() {
            if (isTerminal) return null
            if (sessionId != null) {
                return FastPathTargetSelection.CodingSession(
                    sessionId = sessionId,
                    hostId = hostId,
                    title = title,
                    agentDisplayName = agentDisplayName,
                    cwd = cwd,
                    isLive = isLive,
                )
            }
            if (conversationId != null) {
                return FastPathTargetSelection.Conversation(
                    conversationId = conversationId,
                    hostId = hostId,
                    title = title,
                    agentDisplayName = agentDisplayName,
                    cwd = cwd,
                )
            }
            return null
        }

    /** Native 120 Hz Compose/Canvas PTY target for terminal sessions inside a project (PA-407). */
    val nativeTerminalTarget: FastPathTargetSelection?
        get() {
            val sid = sessionId ?: return null
            if (!isTerminal) return null
            return FastPathTargetSelection.TerminalSession(
                sessionId = sid,
                hostId = hostId,
                title = title,
                agentDisplayName = agentDisplayName,
                cwd = cwd,
                isLive = isLive,
                adopted = false,
                skipPermissionsEnabled = false,
            )
        }

    val diffViewerRequest: DiffViewerOpenRequest?
        get() {
            val sid = sessionId ?: return null
            if (!NativeChromeValidator.isValidOpaqueId(sid)) return null
            val safeHost = hostId?.takeIf { NativeChromeValidator.isValidOpaqueId(it) }
            return DiffViewerOpenRequest(
                sessionId = sid,
                hostId = safeHost,
                kind = DiffViewerTargetKind.SESSION,
                initialTab = DiffViewerTab.DIFF,
                transport = if (isTerminal) DiffViewerSessionTransport.TERMINAL else DiffViewerSessionTransport.STRUCTURED,
            )
        }
}

data class FleetProjectItem(
    val cwd: String,
    val name: String,
    val workspaceLabel: String,
    val hostId: String? = null,
    val hostLabel: String? = null,
    val isGitRepo: Boolean = false,
    val gitBranch: String? = null,
    val gitStatus: String? = null,
    val isWorkspace: Boolean = true,
    val browserId: String? = null,
    val chats: List<FleetProjectChatRef> = emptyList(),
    val worktrees: List<FleetProjectItem> = emptyList(),
) {
    val id: String = "${hostId ?: "local"}:project:$cwd"

    val liveChatCount: Int
        get() = chats.count { it.isLive } + worktrees.sumOf { it.liveChatCount }

    val totalChatCount: Int
        get() = chats.size + worktrees.sumOf { it.totalChatCount }

    val composeHashRoute: String
        get() = FastPathRouteBuilder.composeHash(cwd = cwd, hostId = hostId)
}

data class FleetVaultItem(
    val vaultId: String,
    val name: String,
    val hostId: String? = null,
    val hostLabel: String? = null,
    val pinned: Boolean = false,
) {
    val id: String = "${hostId ?: "local"}:vault:$vaultId"

    val hashRoute: String
        get() = FastPathRouteBuilder.notesVaultHash(vaultId = vaultId, hostId = hostId)
}

data class NativeFleetSnapshot(
    val hosts: List<FleetHostItem> = emptyList(),
    val selectedHostId: String? = null,
    val pendingApprovals: List<FleetPendingApprovalItem> = emptyList(),
    val sessions: List<FleetSessionItem> = emptyList(),
    val shells: List<FleetSessionItem> = emptyList(),
    val plannerChats: List<FleetPlannerChatItem> = emptyList(),
    val projects: List<FleetProjectItem> = emptyList(),
    val vaults: List<FleetVaultItem> = emptyList(),
    val browsers: List<NativeBrowserTreeEntry> = emptyList(),
    val partialWarnings: List<String> = emptyList(),
)

enum class NativeFleetPinKind(val wireValue: String) {
    SESSION("session"),
    CONVERSATION("conversation"),
    PLANNER("planner"),
    VAULT("vault"),
}

// ---- Pure Request Builders ----

object NativeFleetRequestBuilder {
    fun hubHostsRequest(baseUrlString: String, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "/api/hub/hosts", cookieHeader)

    fun hubAgentsSummaryRequest(baseUrlString: String, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "/api/hub/agents/summary", cookieHeader)

    fun projectsRequest(baseUrlString: String, hostId: String?, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "${FastPathRouteBuilder.hostPrefix(hostId)}/api/projects", cookieHeader)

    fun sessionsRequest(baseUrlString: String, hostId: String?, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "${FastPathRouteBuilder.hostPrefix(hostId)}/api/sessions", cookieHeader)

    fun plannerChatsRequest(baseUrlString: String, hostId: String?, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "${FastPathRouteBuilder.hostPrefix(hostId)}/api/planner/chats", cookieHeader)

    fun vaultsRequest(baseUrlString: String, hostId: String?, cookieHeader: String): HttpRequest? =
        makeGet(baseUrlString, "${FastPathRouteBuilder.hostPrefix(hostId)}/api/notes/vaults", cookieHeader)

    fun setPinRequest(
        baseUrlString: String,
        hostId: String?,
        kind: NativeFleetPinKind,
        id: String,
        pinned: Boolean,
        sessionId: String? = null,
        conversationId: String? = null,
        cookieHeader: String,
    ): HttpRequest? {
        if (id.isBlank()) return null
        val body = buildJsonObject {
            put("kind", kind.wireValue)
            put("id", id)
            put("pinned", pinned)
            if (sessionId != null) put("sessionId", sessionId)
            if (conversationId != null) put("conversationId", conversationId)
        }
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/chats/pin",
            bodyJson = Json.encodeToString(body),
            cookieHeader = cookieHeader,
        )
    }

    fun stopSessionRequest(
        baseUrlString: String,
        hostId: String?,
        sessionId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(sessionId)) return null
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: Exception) {
            return null
        }
        val origin = Origin.fromUrlString(normalized) ?: return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(sessionId)
        return HttpRequest(
            url = "$normalized$prefix/api/sessions/$enc",
            method = "DELETE",
            headers = mapOf(
                "Accept" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
        )
    }

    fun reattachSessionRequest(
        baseUrlString: String,
        hostId: String?,
        agent: String = "shell",
        cwd: String,
        cols: Int = 80,
        rows: Int = 24,
        adoptTargetId: String,
        cookieHeader: String,
    ): HttpRequest? {
        val trimmedTarget = adoptTargetId.trim()
        if (trimmedTarget.isEmpty()) return null
        val resolvedAgent = agent.trim().ifEmpty { "shell" }
        val body = buildJsonObject {
            put("agent", resolvedAgent)
            put("cwd", cwd)
            put("cols", maxOf(2, cols))
            put("rows", maxOf(2, rows))
            put("transport", "terminal")
            put("adoptTargetId", trimmedTarget)
        }
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/sessions",
            bodyJson = Json.encodeToString(body),
            cookieHeader = cookieHeader,
        )
    }

    fun listAdoptableRequest(
        baseUrlString: String,
        hostId: String?,
        all: Boolean = true,
        cookieHeader: String,
    ): HttpRequest? {
        val query = if (all) "?all=1" else ""
        return makeGet(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/adoptable$query",
            cookieHeader = cookieHeader,
        )
    }

    fun createAdoptableSessionRequest(
        baseUrlString: String,
        hostId: String?,
        name: String,
        cwd: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val trimmedName = name.trim()
        if (trimmedName.isEmpty()) return null
        val trimmedCwd = cwd?.trim()?.takeIf { it.isNotEmpty() }
        val body = buildJsonObject {
            put("name", trimmedName)
            if (trimmedCwd != null) put("cwd", trimmedCwd)
        }
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/adoptable",
            bodyJson = Json.encodeToString(body),
            cookieHeader = cookieHeader,
        )
    }

    fun interruptPlannerChatRequest(
        baseUrlString: String,
        hostId: String?,
        chatId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(chatId)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val enc = FastPathRouteBuilder.encodeSegment(chatId)
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "$prefix/api/planner/chats/$enc/interrupt",
            bodyJson = "{}",
            cookieHeader = cookieHeader,
        )
    }

    fun markChatReadRequest(
        baseUrlString: String,
        hostId: String?,
        kind: String,
        id: String,
        cookieHeader: String,
    ): HttpRequest? {
        if ((kind != "session" && kind != "planner") || id.isBlank()) return null
        val body = buildJsonObject {
            put("kind", kind)
            put("id", id)
        }
        return makeJsonPost(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/chats/read",
            bodyJson = Json.encodeToString(body),
            cookieHeader = cookieHeader,
        )
    }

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

interface NativeFleetService {
    suspend fun fetchHomeSnapshot(
        profile: ServerProfile,
        selectedHostId: String? = null,
    ): NativeFleetSnapshot

    suspend fun setPinned(
        profile: ServerProfile,
        hostId: String?,
        kind: NativeFleetPinKind,
        id: String,
        pinned: Boolean,
        sessionId: String? = null,
        conversationId: String? = null,
    ): Boolean

    suspend fun stopSession(
        profile: ServerProfile,
        hostId: String?,
        sessionId: String,
    )

    suspend fun reattachAdoptedSession(
        profile: ServerProfile,
        hostId: String?,
        agent: String = "shell",
        cwd: String,
        cols: Int = 80,
        rows: Int = 24,
        adoptTargetId: String,
    ): FleetReattachSessionResult

    suspend fun recreateAndAttachAdoptedSession(
        profile: ServerProfile,
        hostId: String?,
        sessionName: String,
        cwd: String,
    ): FleetReattachSessionResult

    suspend fun resolvePendingApproval(
        profile: ServerProfile,
        item: FleetPendingApprovalItem,
        allow: Boolean,
    ): AttentionApprovalActionOutcome
}

@Serializable
private data class FleetHubHostsResponseDto(
    val hosts: List<EntryDto> = emptyList(),
) {
    @Serializable
    data class StatusDto(
        val online: Boolean = false,
        val version: String? = null,
        val error: String? = null,
    )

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

/** Strict probe DTO requiring an explicit `"hosts"` JSON array (no default value). */
@Serializable
private data class FleetHubHostsProbeDto(
    val hosts: List<FleetHubHostsResponseDto.EntryDto>,
)

@Serializable
private data class FleetHubAgentsSummaryResponseDto(
    val hosts: List<HostDto> = emptyList(),
) {
    @Serializable
    data class SummaryDto(
        val running: Int? = null,
        val needYou: Int? = null,
        val unread: Int? = null,
        val queued: Int? = null,
    )

    @Serializable
    data class HostDto(
        val hostId: String,
        val label: String = "",
        val online: Boolean = false,
        val status: String? = null,
        val summary: SummaryDto? = null,
    )
}

@Serializable
private data class FleetProjectsResponseDto(
    val projects: List<ProjectDto> = emptyList(),
    val shells: List<ShellDto>? = null,
    val browsers: List<BrowserTreeEntryDto>? = null,
) {
    @Serializable
    data class BrowserTreeEntryDto(
        val id: String,
        val kind: String,
        val label: String,
        val state: String,
        val pendingHelp: Int? = null,
    )
    @Serializable
    data class ChatDto(
        val id: String,
        val sessionId: String? = null,
        val conversationId: String? = null,
        val title: String? = null,
        val agent: String? = null,
        val agentDisplayName: String? = null,
        val transport: String? = null,
        val status: String? = null,
        val live: Boolean? = null,
        val updatedAt: Long? = null,
        val busySince: Long? = null,
        val awaitingApproval: Boolean? = null,
        val unread: Boolean? = null,
        val pinned: Boolean? = null,
    )

    @Serializable
    data class ShellDto(
        val id: String,
        val sessionId: String? = null,
        val conversationId: String? = null,
        val title: String? = null,
        val agent: String? = null,
        val agentDisplayName: String? = null,
        val transport: String? = null,
        val status: String? = null,
        val live: Boolean? = null,
        val updatedAt: Long? = null,
        val busySince: Long? = null,
        val awaitingApproval: Boolean? = null,
        val unread: Boolean? = null,
        val pinned: Boolean? = null,
        val cwd: String? = null,
        val cwdLabel: String? = null,
        val adopted: Boolean? = null,
        val adoptTargetId: String? = null,
        val adoptSessionName: String? = null,
        val resuming: Boolean? = null,
    )

    @Serializable
    data class ProjectDto(
        val cwd: String,
        val name: String,
        val workspaceLabel: String? = null,
        val isGitRepo: Boolean? = null,
        val gitBranch: String? = null,
        val gitStatus: String? = null,
        val hidden: Boolean? = null,
        val isWorkspace: Boolean? = null,
        val browserId: String? = null,
        val chats: List<ChatDto>? = null,
        val worktrees: List<ProjectDto>? = null,
    )
}

@Serializable
private data class FleetSessionsResponseDto(
    val sessions: List<SessionDto> = emptyList(),
) {
    @Serializable
    data class SessionDto(
        val id: String,
        val title: String? = null,
        val agent: String? = null,
        val agentDisplayName: String? = null,
        val cwd: String? = null,
        val workspaceLabel: String? = null,
        val status: String? = null,
        val transport: String? = null,
        val agentSessionId: String? = null,
        val busy: Boolean? = null,
        val busySince: Long? = null,
        val createdAt: Long? = null,
        val startedAt: Long? = null,
        val lastActivityAt: Long? = null,
        val pendingApprovalsCount: Int? = null,
        val pendingApprovalId: String? = null,
        val unread: Boolean? = null,
        val skipPermissionsEnabled: Boolean? = null,
        val model: String? = null,
        val adopted: Boolean? = null,
        val adoptTargetId: String? = null,
        val adoptSessionName: String? = null,
        val resuming: Boolean? = null,
    )
}

data class FleetPlannerChatPartition(
    val regular: List<FleetPlannerChatItem>,
    val scheduled: List<FleetPlannerChatItem>,
) {
    val scheduledBusyCount: Int get() = scheduled.count { it.isBusy || it.isWaitingOnBackgroundWork }
    val scheduledApprovalCount: Int get() = scheduled.count { it.awaitingApproval }
}

/**
 * Splits [visible] Pocket Agent chats into regular chats (plus explicitly pinned
 * scheduled chats) and unpinned scheduled-job chats, mirroring
 * `packages/protocol/src/agent-summary.ts`'s `isScheduledPlannerChat`.
 */
fun partitionPlannerChats(
    visible: List<FleetPlannerChatItem>,
    all: List<FleetPlannerChatItem>,
): FleetPlannerChatPartition {
    val byKey = HashMap<String, FleetPlannerChatItem>(all.size * 2)
    for (item in all) {
        byKey["${item.hostId ?: "local"}:${item.chatId}"] = item
    }

    fun isScheduled(chat: FleetPlannerChatItem): Boolean {
        var cur: FleetPlannerChatItem? = chat
        val seen = HashSet<String>()
        while (cur != null) {
            if (!cur.cronJobId.isNullOrEmpty()) return true
            val key = "${cur.hostId ?: "local"}:${cur.chatId}"
            if (!seen.add(key)) return false
            val parentId = cur.parentChatId
            if (parentId.isNullOrEmpty()) return false
            cur = byKey["${cur.hostId ?: "local"}:$parentId"]
        }
        return false
    }

    val regular = ArrayList<FleetPlannerChatItem>()
    val scheduled = ArrayList<FleetPlannerChatItem>()
    for (item in visible) {
        if (!item.pinned && isScheduled(item)) {
            scheduled.add(item)
        } else {
            regular.add(item)
        }
    }
    return FleetPlannerChatPartition(regular = regular, scheduled = scheduled)
}

/**
 * Smart sidebar disclosure mode for `skipPermissionsEnabled` / `skipToolApprovalsEnabled`.
 * Avoids repeating "Auto-approve" on every row when global bypass is active while still
 * surfacing per-row overrides on gated hosts (and keeping the open-chat banner unchanged).
 */
enum class FleetAutoApproveDisclosure {
    NONE,
    SECTION_HEADER,
    PER_ROW,
}

/** Pure formatting helpers for Fast-Path home sidebar rows (mirrors Swift `FleetSessionRowFormatter`). */
object FleetSessionRowFormatter {
    private val shortMonths = arrayOf(
        "Jan", "Feb", "Mar", "Apr", "May", "Jun",
        "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    )

    fun autoApproveDisclosure(flags: List<Boolean>): FleetAutoApproveDisclosure {
        val enabledCount = flags.count { it }
        return when {
            enabledCount == 0 -> FleetAutoApproveDisclosure.NONE
            enabledCount == flags.size -> FleetAutoApproveDisclosure.SECTION_HEADER
            else -> FleetAutoApproveDisclosure.PER_ROW
        }
    }

    private fun pathSegments(raw: String): List<String> {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return emptyList()
        return trimmed.replace('\\', '/').split('/').filter { it.isNotEmpty() }
    }

    /**
     * Maps each raw path in [rawPaths] to its last path segment (e.g. `agents-remote-control`),
     * disambiguating collisions between *distinct* normalized paths with `parent/name`.
     */
    fun shortWorkspaceLabels(rawPaths: List<String>): Map<String, String> {
        val canonicalByBase = HashMap<String, MutableSet<String>>()
        val parsed = ArrayList<Triple<String, String, List<String>>>()
        val seenRaw = HashSet<String>()
        for (raw in rawPaths) {
            if (!seenRaw.add(raw)) continue
            val trimmed = raw.trim()
            val segs = pathSegments(trimmed)
            parsed.add(Triple(raw, trimmed, segs))
            val base = segs.lastOrNull()
            if (base != null) {
                canonicalByBase.getOrPut(base) { HashSet() }.add(segs.joinToString("/"))
            }
        }
        val result = HashMap<String, String>(parsed.size * 2)
        for ((raw, trimmed, segs) in parsed) {
            val base = segs.lastOrNull()
            result[raw] = when {
                base == null -> trimmed
                segs.size >= 2 && (canonicalByBase[base]?.size ?: 0) > 1 -> "${segs[segs.size - 2]}/$base"
                else -> base
            }
        }
        return result
    }

    fun shortWorkspaceName(raw: String): String = shortWorkspaceLabels(listOf(raw))[raw].orEmpty()

    fun shortAgentName(agent: String, displayName: String): String {
        when (agent.trim().lowercase()) {
            "agy" -> return "Antigravity"
            "claude" -> return "Claude"
            "codex" -> return "Codex"
            "gemini" -> return "Gemini"
            "opencode" -> return "OpenCode"
            "shell" -> return "Shell"
            "pi" -> return "Pi"
            "copilot" -> return "Copilot"
        }
        val trimmed = displayName.trim()
        if (trimmed.isEmpty()) return agent.trim()
        for (suffix in listOf(" CLI", " Code")) {
            if (trimmed.endsWith(suffix, ignoreCase = true)) {
                val stripped = trimmed.dropLast(suffix.length).trim()
                if (stripped.isNotEmpty()) return stripped
            }
        }
        return trimmed
    }

    fun sessionSubtitle(shortWorkspace: String, agent: String, displayName: String): String {
        val shortAgent = shortAgentName(agent = agent, displayName = displayName)
        val ws = shortWorkspace.trim()
        return when {
            ws.isEmpty() -> shortAgent
            shortAgent.isEmpty() -> ws
            else -> "$ws · $shortAgent"
        }
    }

    fun compactRelativeTime(
        fromMs: Long,
        nowMs: Long = System.currentTimeMillis(),
        timeZone: java.util.TimeZone = java.util.TimeZone.getDefault(),
    ): String {
        if (fromMs <= 0L) return ""
        val deltaMs = nowMs - fromMs
        if (deltaMs < 60_000L) return "now"
        if (deltaMs < 3_600_000L) return "${deltaMs / 60_000L}m"
        if (deltaMs < 86_400_000L) return "${deltaMs / 3_600_000L}h"
        if (deltaMs < 7L * 86_400_000L) return "${deltaMs / 86_400_000L}d"

        val cal = java.util.Calendar.getInstance(timeZone, java.util.Locale.US)
        cal.timeInMillis = nowMs
        val nowYear = cal.get(java.util.Calendar.YEAR)
        cal.timeInMillis = fromMs
        val year = cal.get(java.util.Calendar.YEAR)
        val monthIdx = cal.get(java.util.Calendar.MONTH).coerceIn(0, 11)
        val day = cal.get(java.util.Calendar.DAY_OF_MONTH)
        val month = shortMonths[monthIdx]
        return if (year == nowYear || deltaMs < 180L * 86_400_000L) {
            "$month $day"
        } else {
            "$month $year"
        }
    }
}

@Serializable
private data class FleetPlannerChatsResponseDto(
    val chats: List<ChatDto> = emptyList(),
) {
    @Serializable
    data class ChatDto(
        val id: String,
        val workspaceId: String? = null,
        val workspaceName: String? = null,
        val title: String? = null,
        val lastModelId: String? = null,
        val createdAt: Long? = null,
        val lastActivityAt: Long? = null,
        val skipToolApprovalsEnabled: Boolean? = null,
        val parentChatId: String? = null,
        val cronJobId: String? = null,
        val busy: Boolean? = null,
        val awaitingApproval: Boolean? = null,
        val pendingApprovalId: String? = null,
        val unread: Boolean? = null,
        val pinned: Boolean? = null,
        val pendingWakeTimer: JsonElement? = null,
        val pendingSubagentsCount: Int? = null,
    )
}

@Serializable
private data class FleetVaultsResponseDto(
    val vaults: List<VaultDto> = emptyList(),
) {
    @Serializable
    data class VaultDto(
        val id: String,
        val name: String,
        val pinned: Boolean? = null,
    )
}

@Serializable
private data class FleetPinResponseDto(
    val ok: Boolean = true,
    val pinned: Boolean = false,
)

/**
 * Origin-scoped, cookie-authenticated Home/Fleet client (`PA-387`, mirroring iOS PA-361).
 *
 * Enforces [OriginGuard], [SameOriginRedirectPolicy] (via [HeadlessHttpTransport]),
 * Hub `/h/<hostId>/` prefixing, HTTP `401 -> NativeFleetError.Unauthorized` handoff,
 * and fail-closed pending approval preview enrichment.
 */
class NativeFleetClient(
    private val transport: HeadlessHttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
    private val onDetectedServerKind: ((profileId: String, kind: ServerKind) -> Unit)? = null,
) : NativeFleetService {

    private val json = Json { ignoreUnknownKeys = true; isLenient = true }

    override suspend fun fetchHomeSnapshot(
        profile: ServerProfile,
        selectedHostId: String?,
    ): NativeFleetSnapshot {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)

        var hosts = emptyList<FleetHostItem>()
        var activeHostId: String? = null
        var activeHostLabel: String? = null
        val warnings = mutableListOf<String>()
        val approvalScanHosts = mutableListOf<Pair<String, String>>()
        var effectiveKind = profile.kind
        var probedHubHosts: FleetHubHostsResponseDto? = null

        if (effectiveKind == ServerKind.UNKNOWN) {
            val probeReq = NativeFleetRequestBuilder.hubHostsRequest(normalized, cookieHeader)
                ?: throw NativeFleetError.NotConfigured
            val probeResp = try {
                transport.execute(probeReq, originGuard)
            } catch (ce: CancellationException) {
                throw ce
            } catch (err: HeadlessClientError) {
                throw when (err) {
                    HeadlessClientError.CrossOriginRedirectRefused -> NativeFleetError.CrossOriginRedirectRefused
                    HeadlessClientError.SignedOut -> NativeFleetError.Unauthorized
                    else -> NativeFleetError.NetworkError(err.userMessage)
                }
            } catch (_: SameOriginRedirectException) {
                throw NativeFleetError.CrossOriginRedirectRefused
            } catch (err: Exception) {
                throw NativeFleetError.NetworkError(err.message.orEmpty())
            }

            when (probeResp.statusCode) {
                401 -> throw NativeFleetError.Unauthorized
                404 -> {
                    effectiveKind = ServerKind.STANDALONE
                    onDetectedServerKind?.invoke(profile.id, ServerKind.STANDALONE)
                }
                in 200..299 -> {
                    val decodedProbe = try {
                        json.decodeFromString<FleetHubHostsProbeDto>(
                            probeResp.body.toString(Charsets.UTF_8),
                        )
                    } catch (_: Exception) {
                        null
                    }
                    if (decodedProbe != null) {
                        effectiveKind = ServerKind.HUB
                        probedHubHosts = FleetHubHostsResponseDto(hosts = decodedProbe.hosts)
                        onDetectedServerKind?.invoke(profile.id, ServerKind.HUB)
                    }
                }
            }
        }

        if (effectiveKind == ServerKind.HUB) {
            val decodedHosts = probedHubHosts ?: run {
                val hostsReq = NativeFleetRequestBuilder.hubHostsRequest(normalized, cookieHeader)
                    ?: throw NativeFleetError.NotConfigured
                val hostsResp = perform(hostsReq, originGuard)
                try {
                    json.decodeFromString<FleetHubHostsResponseDto>(hostsResp.body.toString(Charsets.UTF_8))
                } catch (_: Exception) {
                    throw NativeFleetError.DecodingError("Could not decode Hub hosts list (HTTP ${hostsResp.statusCode}).")
                }
            }

            val countsByHostId = mutableMapOf<String, Pair<Int, Int>>()
            val summaryReq = NativeFleetRequestBuilder.hubAgentsSummaryRequest(normalized, cookieHeader)
            if (summaryReq != null) {
                try {
                    val sumResp = perform(summaryReq, originGuard)
                    val sumDto = json.decodeFromString<FleetHubAgentsSummaryResponseDto>(
                        sumResp.body.toString(Charsets.UTF_8),
                    )
                    for (entry in sumDto.hosts) {
                        val running = entry.summary?.running ?: 0
                        val needYou = entry.summary?.needYou ?: 0
                        countsByHostId[entry.hostId] = running to needYou
                        if (entry.online && needYou > 0) {
                            approvalScanHosts.add(entry.hostId to entry.label)
                        }
                    }
                } catch (err: NativeFleetError) {
                    if (err == NativeFleetError.Unauthorized || err == NativeFleetError.CrossOriginRedirectRefused) {
                        throw err
                    }
                } catch (_: Exception) {
                }
            }

            hosts = decodedHosts.hosts.map { entry ->
                val counts = countsByHostId[entry.id]
                FleetHostItem(
                    id = entry.id,
                    label = entry.label,
                    baseUrl = entry.baseUrl.orEmpty(),
                    enabled = entry.enabled ?: true,
                    isDefault = entry.isDefault ?: false,
                    online = entry.status?.online ?: false,
                    version = entry.status?.version,
                    error = entry.status?.error,
                    runningCount = counts?.first ?: 0,
                    pendingApprovalsCount = counts?.second ?: 0,
                )
            }

            val enabledHosts = hosts.filter { it.enabled }
            val chosen = enabledHosts.firstOrNull { selectedHostId != null && it.id == selectedHostId }
                ?: enabledHosts.firstOrNull { it.isDefault && it.online }
                ?: enabledHosts.firstOrNull { it.online }
                ?: enabledHosts.firstOrNull { it.isDefault }
                ?: enabledHosts.firstOrNull()

            if (chosen == null) {
                return NativeFleetSnapshot(hosts = hosts)
            }
            activeHostId = chosen.id
            activeHostLabel = chosen.label
        }

        val resolvedHostId = activeHostId
        val resolvedHostLabel = activeHostLabel

        val (projectsOutcome, sessionsOutcome, chatsOutcome, vaultsOutcome) = coroutineScope {
            val pDeferred = async { fetchOptionalProjects(normalized, resolvedHostId, cookieHeader, originGuard) }
            val sDeferred = async { fetchOptionalSessions(normalized, resolvedHostId, cookieHeader, originGuard) }
            val cDeferred = async { fetchOptionalPlannerChats(normalized, resolvedHostId, cookieHeader, originGuard) }
            val vDeferred = async { fetchOptionalVaults(normalized, resolvedHostId, cookieHeader, originGuard) }
            Quad(pDeferred.await(), sDeferred.await(), cDeferred.await(), vDeferred.await())
        }

        projectsOutcome.second?.let { warnings.add(it) }
        sessionsOutcome.second?.let { warnings.add(it) }
        chatsOutcome.second?.let { warnings.add(it) }

        if (projectsOutcome.first == null &&
            sessionsOutcome.first == null &&
            chatsOutcome.first == null &&
            warnings.isNotEmpty() &&
            hosts.isEmpty()
        ) {
            throw NativeFleetError.NetworkError(warnings.first())
        }

        val pinnedSessionIds = mutableSetOf<String>()
        val pinnedConversationIds = mutableSetOf<String>()
        projectsOutcome.first?.let { projDto ->
            collectPinnedIds(projDto.projects, pinnedSessionIds, pinnedConversationIds)
            projDto.shells.orEmpty().filter { it.pinned == true }.forEach { shell ->
                shell.sessionId?.let { pinnedSessionIds.add(it) }
                shell.conversationId?.let { pinnedConversationIds.add(it) }
            }
        }

        val rawCodingSessions = mutableListOf<FleetSessionItem>()
        val rawShellSessions = mutableListOf<FleetSessionItem>()
        val pendingApprovals = mutableListOf<FleetPendingApprovalItem>()

        sessionsOutcome.first?.sessions?.forEach { row ->
            val transport = FleetSessionTransport.fromWire(row.transport) ?: FleetSessionTransport.STRUCTURED
            val status = row.status ?: "running"
            val isLive = status == "running" || status == "starting"
            val pendingCount = maxOf(0, row.pendingApprovalsCount ?: 0)
            val isPinned = row.id in pinnedSessionIds ||
                (row.agentSessionId != null && row.agentSessionId in pinnedConversationIds)
            val updatedAt = row.lastActivityAt ?: row.startedAt ?: row.createdAt ?: 0L
            val item = FleetSessionItem(
                sessionId = row.id,
                conversationId = row.agentSessionId,
                hostId = resolvedHostId,
                hostLabel = resolvedHostLabel,
                title = row.title ?: row.agentDisplayName ?: row.agent ?: "Session",
                agent = row.agent ?: "claude",
                agentDisplayName = row.agentDisplayName ?: row.agent ?: "Agent",
                cwd = row.cwd.orEmpty(),
                workspaceLabel = row.workspaceLabel.orEmpty(),
                transport = transport,
                status = status,
                isLive = isLive,
                isBusy = row.busy ?: (row.busySince != null),
                awaitingApproval = pendingCount > 0,
                pendingApprovalsCount = pendingCount,
                pendingApprovalId = row.pendingApprovalId,
                unread = row.unread ?: false,
                pinned = isPinned,
                skipPermissionsEnabled = row.skipPermissionsEnabled ?: false,
                model = row.model,
                adopted = row.adopted ?: false,
                updatedAtMs = updatedAt,
                adoptTargetId = row.adoptTargetId,
                adoptSessionName = row.adoptSessionName,
                isResuming = row.resuming ?: false,
            )
            if (item.isTerminal) {
                rawShellSessions.add(item)
            } else {
                rawCodingSessions.add(item)
            }
        }

        val knownShellIds = rawShellSessions.map { it.sessionId }.toSet()
        projectsOutcome.first?.shells.orEmpty().forEach { row ->
            val sid = row.sessionId ?: row.id
            if (sid in knownShellIds) return@forEach
            val status = row.status ?: if (row.live == true) "running" else "exited"
            rawShellSessions.add(
                FleetSessionItem(
                    sessionId = sid,
                    conversationId = row.conversationId,
                    hostId = resolvedHostId,
                    hostLabel = resolvedHostLabel,
                    title = row.title ?: row.agentDisplayName ?: "Shell",
                    agent = row.agent ?: "shell",
                    agentDisplayName = row.agentDisplayName ?: "Shell",
                    cwd = row.cwd.orEmpty(),
                    workspaceLabel = row.cwdLabel.orEmpty(),
                    transport = FleetSessionTransport.TERMINAL,
                    status = status,
                    isLive = row.live ?: false,
                    isBusy = row.busySince != null,
                    awaitingApproval = row.awaitingApproval ?: false,
                    unread = row.unread ?: false,
                    pinned = row.pinned ?: false,
                    adopted = row.adopted ?: false,
                    updatedAtMs = row.updatedAt ?: 0L,
                    adoptTargetId = row.adoptTargetId,
                    adoptSessionName = row.adoptSessionName,
                    isResuming = row.resuming ?: false,
                ),
            )
        }

        // Collapse resumed/restarted rows sharing `agentSessionId` (or re-attached adopted
        // tmux panes sharing `adoptTargetId`), matching server `representativeSessions`.
        val codingSessions = deduplicateSessions(rawCodingSessions)
        val shellSessions = deduplicateSessions(rawShellSessions)

        for (item in codingSessions + shellSessions) {
            if (item.pendingApprovalsCount > 0) {
                pendingApprovals.add(
                    FleetPendingApprovalItem(
                        approvalId = item.pendingApprovalId,
                        sessionId = item.sessionId,
                        hostId = resolvedHostId,
                        hostLabel = resolvedHostLabel,
                        agentKind = NativeApprovalAgentKind.CODING,
                        title = item.displayTitle,
                        subtitle = item.agentDisplayName,
                        route = item.hashRoute,
                        pendingCount = item.pendingApprovalsCount,
                    ),
                )
            }
        }

        val plannerChats = mutableListOf<FleetPlannerChatItem>()
        chatsOutcome.first?.chats?.forEach { row ->
            val item = FleetPlannerChatItem(
                chatId = row.id,
                hostId = resolvedHostId,
                hostLabel = resolvedHostLabel,
                workspaceId = row.workspaceId,
                workspaceName = row.workspaceName ?: "Pocket Agent",
                title = row.title,
                lastModelId = row.lastModelId,
                isBusy = row.busy ?: false,
                awaitingApproval = row.awaitingApproval ?: false,
                pendingApprovalId = row.pendingApprovalId,
                unread = row.unread ?: false,
                pinned = row.pinned ?: false,
                skipToolApprovalsEnabled = row.skipToolApprovalsEnabled ?: false,
                parentChatId = row.parentChatId,
                cronJobId = row.cronJobId,
                lastActivityAtMs = row.lastActivityAt ?: row.createdAt ?: 0L,
                hasPendingWakeTimer = row.pendingWakeTimer != null && row.pendingWakeTimer !is JsonNull,
                pendingSubagentsCount = maxOf(0, row.pendingSubagentsCount ?: 0),
            )
            plannerChats.add(item)
            if (item.awaitingApproval) {
                pendingApprovals.add(
                    FleetPendingApprovalItem(
                        approvalId = row.pendingApprovalId,
                        sessionId = row.id,
                        hostId = resolvedHostId,
                        hostLabel = resolvedHostLabel,
                        agentKind = NativeApprovalAgentKind.POCKET,
                        title = item.displayTitle,
                        subtitle = item.workspaceName,
                        route = item.hashRoute,
                        pendingCount = 1,
                    ),
                )
            }
        }

        if (effectiveKind == ServerKind.HUB) {
            val siblingHosts = approvalScanHosts.filter { it.first != resolvedHostId }
            for ((siblingHostId, siblingLabel) in siblingHosts) {
                pendingApprovals.addAll(
                    fetchPendingApprovalsForHost(
                        baseUrlString = normalized,
                        hostId = siblingHostId,
                        hostLabel = siblingLabel,
                        cookieHeader = cookieHeader,
                        originGuard = originGuard,
                    ),
                )
            }
        }

        val enrichedApprovals = enrichPendingApprovalsWithToolPreview(
            items = pendingApprovals,
            baseUrlString = normalized,
            cookieHeader = cookieHeader,
            originGuard = originGuard,
        )

        val mappedProjects = projectsOutcome.first?.projects.orEmpty()
            .filter { it.hidden != true }
            .map { mapProject(it, resolvedHostId, resolvedHostLabel) }

        val mappedVaults = vaultsOutcome.first?.vaults.orEmpty().map { row ->
            FleetVaultItem(
                vaultId = row.id,
                name = row.name,
                hostId = resolvedHostId,
                hostLabel = resolvedHostLabel,
                pinned = row.pinned ?: false,
            )
        }

        val mappedBrowsers = projectsOutcome.first?.browsers.orEmpty().mapNotNull { row ->
            if (!NativeBrowserIdValidator.isValid(row.id)) return@mapNotNull null
            val kind = NativeBrowserScopeKind.fromWire(row.kind) ?: return@mapNotNull null
            val state = NativeBrowserState.fromWire(row.state) ?: return@mapNotNull null
            NativeBrowserTreeEntry(
                id = row.id,
                kind = kind,
                label = row.label,
                state = state,
                pendingHelp = row.pendingHelp ?: 0,
                hostId = resolvedHostId,
                hostLabel = resolvedHostLabel,
            )
        }

        return NativeFleetSnapshot(
            hosts = hosts,
            selectedHostId = resolvedHostId,
            pendingApprovals = enrichedApprovals,
            sessions = sortSessions(codingSessions),
            shells = sortSessions(shellSessions),
            plannerChats = sortPlannerChats(plannerChats),
            projects = mappedProjects,
            vaults = mappedVaults,
            browsers = mappedBrowsers,
            partialWarnings = warnings,
        )
    }

    override suspend fun setPinned(
        profile: ServerProfile,
        hostId: String?,
        kind: NativeFleetPinKind,
        id: String,
        pinned: Boolean,
        sessionId: String?,
        conversationId: String?,
    ): Boolean {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeFleetRequestBuilder.setPinRequest(
            baseUrlString = normalized,
            hostId = hostId,
            kind = kind,
            id = id,
            pinned = pinned,
            sessionId = sessionId,
            conversationId = conversationId,
            cookieHeader = cookieHeader,
        ) ?: throw NativeFleetError.NotConfigured
        val resp = perform(req, originGuard)
        return try {
            json.decodeFromString<FleetPinResponseDto>(resp.body.toString(Charsets.UTF_8)).pinned
        } catch (_: Exception) {
            pinned
        }
    }

    override suspend fun stopSession(
        profile: ServerProfile,
        hostId: String?,
        sessionId: String,
    ) {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeFleetRequestBuilder.stopSessionRequest(
            baseUrlString = normalized,
            hostId = hostId,
            sessionId = sessionId,
            cookieHeader = cookieHeader,
        ) ?: throw NativeFleetError.NotConfigured
        perform(req, originGuard)
    }

    override suspend fun reattachAdoptedSession(
        profile: ServerProfile,
        hostId: String?,
        agent: String,
        cwd: String,
        cols: Int,
        rows: Int,
        adoptTargetId: String,
    ): FleetReattachSessionResult {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = NativeFleetRequestBuilder.reattachSessionRequest(
            baseUrlString = normalized,
            hostId = hostId,
            agent = agent,
            cwd = cwd,
            cols = cols,
            rows = rows,
            adoptTargetId = adoptTargetId,
            cookieHeader = cookieHeader,
        ) ?: throw NativeFleetError.NotConfigured
        val resp = try {
            transport.execute(req, originGuard)
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: SameOriginRedirectException) {
            throw NativeFleetError.CrossOriginRedirectRefused
        } catch (err: HeadlessClientError) {
            throw mapHeadlessError(err)
        } catch (err: Exception) {
            throw NativeFleetError.NetworkError(err.message.orEmpty())
        }
        if (resp.statusCode == 401) throw NativeFleetError.Unauthorized
        if (resp.statusCode !in 200..299) {
            val (code, msg) = AdoptedTmuxSessionHelper.parseApiError(resp.body)
            val detail = msg ?: "HTTP ${resp.statusCode}"
            if (AdoptedTmuxSessionHelper.isMissingAdoptTargetError(resp.statusCode, code)) {
                throw NativeFleetError.MissingAdoptTarget(detail)
            }
            throw NativeFleetError.ServerError(resp.statusCode, detail)
        }
        return decodeReattachResult(resp.body)
    }

    override suspend fun recreateAndAttachAdoptedSession(
        profile: ServerProfile,
        hostId: String?,
        sessionName: String,
        cwd: String,
    ): FleetReattachSessionResult {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val trimmedName = sessionName.trim()
        if (trimmedName.isEmpty()) {
            throw NativeFleetError.ServerError(400, "Missing tmux session name.")
        }

        suspend fun findTarget(): AdoptedTmuxTargetInfo? {
            val listReq = NativeFleetRequestBuilder.listAdoptableRequest(
                baseUrlString = normalized,
                hostId = hostId,
                all = true,
                cookieHeader = cookieHeader,
            ) ?: throw NativeFleetError.NotConfigured
            val resp = perform(listReq, originGuard)
            @Serializable
            data class ListDto(val targets: List<AdoptedTmuxTargetInfo> = emptyList())
            val dto = json.decodeFromString<ListDto>(resp.body.toString(Charsets.UTF_8))
            return dto.targets.firstOrNull { it.sessionName == trimmedName }
        }

        var target = findTarget()
        if (target == null) {
            val createReq = NativeFleetRequestBuilder.createAdoptableSessionRequest(
                baseUrlString = normalized,
                hostId = hostId,
                name = trimmedName,
                cwd = cwd,
                cookieHeader = cookieHeader,
            ) ?: throw NativeFleetError.NotConfigured
            val resp = try {
                transport.execute(createReq, originGuard)
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: SameOriginRedirectException) {
                throw NativeFleetError.CrossOriginRedirectRefused
            } catch (err: HeadlessClientError) {
                throw mapHeadlessError(err)
            } catch (err: Exception) {
                throw NativeFleetError.NetworkError(err.message.orEmpty())
            }
            when {
                resp.statusCode == 401 -> throw NativeFleetError.Unauthorized
                resp.statusCode == 409 -> target = findTarget()
                resp.statusCode !in 200..299 -> {
                    val (_, msg) = AdoptedTmuxSessionHelper.parseApiError(resp.body)
                    throw NativeFleetError.ServerError(resp.statusCode, msg ?: "Could not recreate tmux session.")
                }
                else -> target = json.decodeFromString<AdoptedTmuxTargetInfo>(resp.body.toString(Charsets.UTF_8))
            }
        }
        val resolved = target
            ?: throw NativeFleetError.MissingAdoptTarget("Could not recreate tmux session \"$trimmedName\".")
        return reattachAdoptedSession(
            profile = profile,
            hostId = hostId,
            agent = "shell",
            cwd = resolved.cwd,
            cols = resolved.cols,
            rows = resolved.rows,
            adoptTargetId = resolved.id,
        )
    }

    private fun decodeReattachResult(body: ByteArray): FleetReattachSessionResult {
        @Serializable
        data class CreatedDto(
            val id: String,
            val title: String? = null,
            val agent: String? = null,
            val cwd: String? = null,
            val status: String? = null,
            val cols: Int? = null,
            val rows: Int? = null,
            val adopted: Boolean? = null,
            val adoptTargetId: String? = null,
            val adoptSessionName: String? = null,
            val skipPermissions: Boolean? = null,
            val skipPermissionsEnabled: Boolean? = null,
        )
        return try {
            val dto = json.decodeFromString<CreatedDto>(body.toString(Charsets.UTF_8))
            FleetReattachSessionResult(
                id = dto.id,
                title = dto.title ?: "Shell",
                agent = dto.agent ?: "shell",
                cwd = dto.cwd.orEmpty(),
                status = dto.status ?: "running",
                cols = dto.cols ?: 80,
                rows = dto.rows ?: 24,
                adopted = dto.adopted ?: true,
                adoptTargetId = dto.adoptTargetId,
                adoptSessionName = dto.adoptSessionName,
                skipPermissionsEnabled = dto.skipPermissionsEnabled ?: dto.skipPermissions ?: false,
            )
        } catch (_: Exception) {
            throw NativeFleetError.DecodingError("Could not parse re-attached session response.")
        }
    }

    private fun mapHeadlessError(err: HeadlessClientError): NativeFleetError = when (err) {
        HeadlessClientError.AppLocked -> NativeFleetError.AppLocked
        HeadlessClientError.SignedOut -> NativeFleetError.Unauthorized
        HeadlessClientError.CrossOriginRedirectRefused -> NativeFleetError.CrossOriginRedirectRefused
        HeadlessClientError.NotConfigured,
        HeadlessClientError.InvalidServerUrl,
        -> NativeFleetError.NotConfigured
        else -> NativeFleetError.NetworkError(err.userMessage)
    }

    override suspend fun resolvePendingApproval(
        profile: ServerProfile,
        item: FleetPendingApprovalItem,
        allow: Boolean,
    ): AttentionApprovalActionOutcome {
        val target = item.decisionTarget
        val approvalId = item.approvalId
        if (target == null || approvalId == null) {
            return AttentionApprovalActionOutcome.RequiresInApp(item.route)
        }
        val normalized = try {
            ServerURLNormalizer.normalize(profile.urlString)
        } catch (_: Exception) {
            return AttentionApprovalActionOutcome.Failed("Invalid server URL.")
        }
        val originGuard = OriginGuard.fromUrlString(normalized)
            ?: return AttentionApprovalActionOutcome.Failed("Invalid server origin.")
        val cookieHeader = cookieHeaderProvider(originGuard.allowedOrigin)?.trim()
        if (cookieHeader.isNullOrEmpty()) {
            return AttentionApprovalActionOutcome.NeedsReauth
        }

        val req = HttpRequest(
            url = "$normalized${target.endpointPath()}",
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json; charset=utf-8",
                "Accept" to if (target.expectsStreamingResponse) "text/event-stream, application/json" else "application/json",
                "Origin" to originGuard.allowedOrigin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = target.requestBodyJson(allow).toByteArray(Charsets.UTF_8),
        )

        val statusCode = try {
            if (target.expectsStreamingResponse) {
                transport.streamSse(req, originGuard, maxBytes = 32 * 1024, onLine = { false })
            } else {
                transport.execute(req, originGuard).statusCode
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: HeadlessClientError) {
            return if (err == HeadlessClientError.CrossOriginRedirectRefused) {
                AttentionApprovalActionOutcome.Failed("Refused unexpected cross-origin redirect.")
            } else {
                AttentionApprovalActionOutcome.Failed(err.userMessage)
            }
        } catch (_: SameOriginRedirectException) {
            return AttentionApprovalActionOutcome.Failed("Refused unexpected cross-origin redirect.")
        } catch (err: Exception) {
            return AttentionApprovalActionOutcome.Failed(err.message ?: "Approval request failed.")
        }

        return when (statusCode) {
            in 200..299 -> AttentionApprovalActionOutcome.Resolved(
                approvalId = approvalId,
                decision = if (allow) AttentionApprovalDecision.ALLOW else AttentionApprovalDecision.DENY,
            )
            401, 403 -> AttentionApprovalActionOutcome.NeedsReauth
            404 -> AttentionApprovalActionOutcome.AlreadyResolved(approvalId)
            409 -> AttentionApprovalActionOutcome.RequiresInApp(item.route)
            else -> AttentionApprovalActionOutcome.Failed("Server returned HTTP $statusCode.")
        }
    }

    // ---- Internal Helpers ----

    private fun authenticatedContext(profile: ServerProfile): Triple<String, OriginGuard, String> {
        val normalized = try {
            ServerURLNormalizer.normalize(profile.urlString)
        } catch (_: Exception) {
            throw NativeFleetError.NotConfigured
        }
        val originGuard = OriginGuard.fromUrlString(normalized) ?: throw NativeFleetError.NotConfigured
        val cookieHeader = cookieHeaderProvider(originGuard.allowedOrigin)?.trim()
        if (cookieHeader.isNullOrEmpty()) {
            throw NativeFleetError.Unauthorized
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
                HeadlessClientError.CrossOriginRedirectRefused -> NativeFleetError.CrossOriginRedirectRefused
                HeadlessClientError.SignedOut -> NativeFleetError.Unauthorized
                else -> NativeFleetError.NetworkError(err.userMessage)
            }
        } catch (_: SameOriginRedirectException) {
            throw NativeFleetError.CrossOriginRedirectRefused
        } catch (err: Exception) {
            throw NativeFleetError.NetworkError(err.message.orEmpty())
        }

        if (resp.statusCode == 401) {
            throw NativeFleetError.Unauthorized
        }
        if (resp.statusCode !in 200..299) {
            val msg = extractErrorMessage(resp.body) ?: "Server returned HTTP ${resp.statusCode}."
            throw NativeFleetError.ServerError(resp.statusCode, msg)
        }
        return resp
    }

    private fun extractErrorMessage(body: ByteArray): String? = try {
        val root = json.parseToJsonElement(body.toString(Charsets.UTF_8)) as? JsonObject
        val errObj = root?.get("error") as? JsonObject
        (errObj?.get("message") as? JsonPrimitive)?.contentOrNull
    } catch (_: Exception) {
        null
    }

    private suspend fun fetchOptionalProjects(
        baseUrlString: String,
        hostId: String?,
        cookieHeader: String,
        originGuard: OriginGuard,
    ): Pair<FleetProjectsResponseDto?, String?> {
        val req = NativeFleetRequestBuilder.projectsRequest(baseUrlString, hostId, cookieHeader)
            ?: return null to "Invalid projects URL."
        return try {
            val resp = perform(req, originGuard)
            json.decodeFromString<FleetProjectsResponseDto>(resp.body.toString(Charsets.UTF_8)) to null
        } catch (err: NativeFleetError) {
            if (err == NativeFleetError.Unauthorized || err == NativeFleetError.CrossOriginRedirectRefused) throw err
            null to "Projects unavailable: ${err.userMessage}"
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            null to "Projects unavailable: ${err.message.orEmpty()}"
        }
    }

    private suspend fun fetchOptionalSessions(
        baseUrlString: String,
        hostId: String?,
        cookieHeader: String,
        originGuard: OriginGuard,
    ): Pair<FleetSessionsResponseDto?, String?> {
        val req = NativeFleetRequestBuilder.sessionsRequest(baseUrlString, hostId, cookieHeader)
            ?: return null to "Invalid sessions URL."
        return try {
            val resp = perform(req, originGuard)
            json.decodeFromString<FleetSessionsResponseDto>(resp.body.toString(Charsets.UTF_8)) to null
        } catch (err: NativeFleetError) {
            if (err == NativeFleetError.Unauthorized || err == NativeFleetError.CrossOriginRedirectRefused) throw err
            null to "Sessions unavailable: ${err.userMessage}"
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            null to "Sessions unavailable: ${err.message.orEmpty()}"
        }
    }

    private suspend fun fetchOptionalPlannerChats(
        baseUrlString: String,
        hostId: String?,
        cookieHeader: String,
        originGuard: OriginGuard,
    ): Pair<FleetPlannerChatsResponseDto?, String?> {
        val req = NativeFleetRequestBuilder.plannerChatsRequest(baseUrlString, hostId, cookieHeader)
            ?: return null to "Invalid Pocket Agents URL."
        return try {
            val resp = perform(req, originGuard)
            json.decodeFromString<FleetPlannerChatsResponseDto>(resp.body.toString(Charsets.UTF_8)) to null
        } catch (err: NativeFleetError) {
            if (err == NativeFleetError.Unauthorized || err == NativeFleetError.CrossOriginRedirectRefused) throw err
            null to "Pocket Agents unavailable: ${err.userMessage}"
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            null to "Pocket Agents unavailable: ${err.message.orEmpty()}"
        }
    }

    private suspend fun fetchOptionalVaults(
        baseUrlString: String,
        hostId: String?,
        cookieHeader: String,
        originGuard: OriginGuard,
    ): Pair<FleetVaultsResponseDto?, String?> {
        val req = NativeFleetRequestBuilder.vaultsRequest(baseUrlString, hostId, cookieHeader)
            ?: return null to null
        return try {
            val resp = perform(req, originGuard)
            json.decodeFromString<FleetVaultsResponseDto>(resp.body.toString(Charsets.UTF_8)) to null
        } catch (err: NativeFleetError) {
            if (err == NativeFleetError.Unauthorized || err == NativeFleetError.CrossOriginRedirectRefused) throw err
            null to null
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Exception) {
            null to null
        }
    }

    private suspend fun fetchPendingApprovalsForHost(
        baseUrlString: String,
        hostId: String,
        hostLabel: String,
        cookieHeader: String,
        originGuard: OriginGuard,
    ): List<FleetPendingApprovalItem> {
        val found = mutableListOf<FleetPendingApprovalItem>()
        NativeFleetRequestBuilder.sessionsRequest(baseUrlString, hostId, cookieHeader)?.let { req ->
            try {
                val resp = perform(req, originGuard)
                val dto = json.decodeFromString<FleetSessionsResponseDto>(resp.body.toString(Charsets.UTF_8))
                val representatives = deduplicateByRepresentative(
                    items = dto.sessions,
                    groupKey = { row ->
                        sessionGroupKey(
                            hostId = hostId,
                            conversationId = row.agentSessionId,
                            adopted = row.adopted ?: false,
                            adoptTargetId = row.adoptTargetId,
                        )
                    },
                    isActive = { row ->
                        isActiveSessionStatus(row.status ?: "running", isResuming = row.resuming ?: false)
                    },
                    updatedAtMs = { row ->
                        row.lastActivityAt ?: row.startedAt ?: row.createdAt ?: 0L
                    },
                    tieBreakerId = { it.id },
                )
                for (row in representatives) {
                    val count = row.pendingApprovalsCount ?: 0
                    if (count > 0) {
                        found.add(
                            FleetPendingApprovalItem(
                                approvalId = row.pendingApprovalId,
                                sessionId = row.id,
                                hostId = hostId,
                                hostLabel = hostLabel,
                                agentKind = NativeApprovalAgentKind.CODING,
                                title = row.title ?: row.agentDisplayName ?: "Coding Session",
                                subtitle = row.agentDisplayName ?: row.agent ?: "Coding Agent",
                                route = FastPathRouteBuilder.sessionHash(row.id, hostId),
                                pendingCount = count,
                            ),
                        )
                    }
                }
            } catch (_: Exception) {
            }
        }
        NativeFleetRequestBuilder.plannerChatsRequest(baseUrlString, hostId, cookieHeader)?.let { req ->
            try {
                val resp = perform(req, originGuard)
                val dto = json.decodeFromString<FleetPlannerChatsResponseDto>(resp.body.toString(Charsets.UTF_8))
                for (row in dto.chats) {
                    if (row.awaitingApproval == true) {
                        val title = row.title?.trim()?.ifEmpty { null } ?: row.workspaceName ?: "Pocket Agent"
                        found.add(
                            FleetPendingApprovalItem(
                                approvalId = row.pendingApprovalId,
                                sessionId = row.id,
                                hostId = hostId,
                                hostLabel = hostLabel,
                                agentKind = NativeApprovalAgentKind.POCKET,
                                title = title,
                                subtitle = row.workspaceName ?: "Pocket Agent",
                                route = FastPathRouteBuilder.plannerChatHash(row.id, hostId),
                                pendingCount = 1,
                            ),
                        )
                    }
                }
            } catch (_: Exception) {
            }
        }
        return found
    }

    /**
     * Best-effort enrichment of pending approvals (capped to [MAX_INLINE_APPROVAL_ENRICHMENTS]
     * items per refresh) via `GET [/h/<hostId>]/api/sessions/:id/permissions` for coding sessions
     * and `GET [/h/<hostId>]/api/planner/chats/:id/history` for Pocket Agent chats.
     * Any row beyond the budget or failing enrichment keeps `isPreviewLoaded == false`, which
     * fail-closed disables inline Allow and leaves only Deny + Full View.
     */
    private suspend fun enrichPendingApprovalsWithToolPreview(
        items: List<FleetPendingApprovalItem>,
        baseUrlString: String,
        cookieHeader: String,
        originGuard: OriginGuard,
    ): List<FleetPendingApprovalItem> {
        if (items.isEmpty()) return items
        val enriched = items.toMutableList()
        var budget = MAX_INLINE_APPROVAL_ENRICHMENTS
        for (idx in enriched.indices) {
            if (budget <= 0) break
            val item = enriched[idx]
            if (item.isPreviewLoaded) continue
            budget -= 1

            val matched: NativeChatApprovalRequest? = when (item.agentKind) {
                NativeApprovalAgentKind.CODING -> {
                    val permReq = NativeChatRequestBuilder.sessionPermissionsRequest(
                        baseUrlString = baseUrlString,
                        hostId = item.hostId,
                        sessionId = item.sessionId,
                        cookieHeader = cookieHeader,
                    )
                    if (permReq != null) {
                        try {
                            val resp = perform(permReq, originGuard)
                            val perms = NativeChatEventParser.parsePendingPermissionsResponse(
                                resp.body.toString(Charsets.UTF_8),
                            )
                            item.approvalId?.let { targetId -> perms.firstOrNull { it.id == targetId } }
                                ?: perms.firstOrNull { !it.hasQuestions }
                                ?: perms.firstOrNull()
                        } catch (_: Exception) {
                            null
                        }
                    } else {
                        null
                    }
                }

                NativeApprovalAgentKind.POCKET -> {
                    val histReq = NativeChatRequestBuilder.plannerHistoryRequest(
                        baseUrlString = baseUrlString,
                        hostId = item.hostId,
                        chatId = item.sessionId,
                        cookieHeader = cookieHeader,
                    )
                    if (histReq != null) {
                        try {
                            val resp = perform(histReq, originGuard)
                            val events = NativeChatEventParser.parseHistoryResponse(
                                resp.body.toString(Charsets.UTF_8),
                            )
                            if (item.approvalId == null) {
                                val help = findPendingBrowserHelpEvent(events)
                                if (help != null) {
                                    enriched[idx] = item.copy(
                                        route = FastPathRouteBuilder.browserHash(
                                            browserId = help.browserId,
                                            hostId = item.hostId,
                                        ),
                                        browserId = help.browserId,
                                        browserHelpId = help.id,
                                        browserHelpReason = help.reason,
                                    )
                                    continue
                                }
                            }
                            findPendingApproval(events, item.approvalId)
                        } catch (_: Exception) {
                            null
                        }
                    } else {
                        null
                    }
                }
            }

            if (matched != null) {
                enriched[idx] = item.copy(
                    approvalId = item.approvalId ?: matched.id,
                    toolName = matched.displayName ?: matched.toolName,
                    inputPreview = matched.inputSummary,
                    isPreviewLoaded = true,
                    isInputTruncated = matched.isInputTruncated,
                    inputTotalChars = matched.inputTotalChars,
                    hasQuestions = matched.hasQuestions,
                )
            }
        }
        return enriched
    }

    private fun findPendingApproval(
        events: List<NativeChatEvent>,
        approvalId: String?,
    ): NativeChatApprovalRequest? {
        val resolvedIds = mutableSetOf<String>()
        val pending = mutableListOf<NativeChatApprovalRequest>()
        for (ev in events) {
            when (ev) {
                is NativeChatEvent.PermissionRequest -> pending.add(ev.request)
                is NativeChatEvent.PermissionResolved -> resolvedIds.add(ev.id)
                else -> Unit
            }
        }
        val unresolved = pending.filter { it.id !in resolvedIds }
        if (approvalId != null) {
            unresolved.lastOrNull { it.id == approvalId }?.let { return it }
        }
        return unresolved.lastOrNull()
    }

    private fun collectPinnedIds(
        projects: List<FleetProjectsResponseDto.ProjectDto>,
        sessions: MutableSet<String>,
        conversations: MutableSet<String>,
    ) {
        for (proj in projects) {
            proj.chats.orEmpty().filter { it.pinned == true }.forEach { chat ->
                chat.sessionId?.let { sessions.add(it) }
                chat.conversationId?.let { conversations.add(it) }
            }
            proj.worktrees?.let { collectPinnedIds(it, sessions, conversations) }
        }
    }

    private fun mapProject(
        dto: FleetProjectsResponseDto.ProjectDto,
        hostId: String?,
        hostLabel: String?,
    ): FleetProjectItem {
        val chats = dto.chats.orEmpty().map { chat ->
            FleetProjectChatRef(
                rawId = chat.id,
                sessionId = chat.sessionId,
                conversationId = chat.conversationId,
                hostId = hostId,
                title = chat.title ?: chat.agentDisplayName ?: "Chat",
                agentDisplayName = chat.agentDisplayName ?: chat.agent ?: "Agent",
                transport = FleetSessionTransport.fromWire(chat.transport),
                isLive = chat.live ?: false,
                isBusy = chat.busySince != null,
                awaitingApproval = chat.awaitingApproval ?: false,
                unread = chat.unread ?: false,
                pinned = chat.pinned ?: false,
                cwd = dto.cwd,
                updatedAtMs = chat.updatedAt ?: 0L,
            )
        }
        val worktrees = dto.worktrees.orEmpty()
            .filter { it.hidden != true }
            .map { mapProject(it, hostId, hostLabel) }
        return FleetProjectItem(
            cwd = dto.cwd,
            name = dto.name,
            workspaceLabel = dto.workspaceLabel ?: dto.name,
            hostId = hostId,
            hostLabel = hostLabel,
            isGitRepo = dto.isGitRepo ?: false,
            gitBranch = dto.gitBranch,
            gitStatus = dto.gitStatus,
            isWorkspace = dto.isWorkspace ?: true,
            browserId = dto.browserId?.takeIf { NativeBrowserIdValidator.isValid(it) },
            chats = chats,
            worktrees = worktrees,
        )
    }

    private data class Quad<A, B, C, D>(val first: A, val second: B, val third: C, val fourth: D)

    companion object {
        const val MAX_INLINE_APPROVAL_ENRICHMENTS: Int = 5

        /** Terminal session statuses matching `apps/server/src/projects/index.ts`. */
        val TERMINAL_SESSION_STATUSES: Set<String> = setOf(
            "exited",
            "killed",
            "error",
            "interrupted",
        )

        fun isActiveSessionStatus(status: String, isResuming: Boolean): Boolean =
            status.lowercase() !in TERMINAL_SESSION_STATUSES || isResuming

        /**
         * Namespaced grouping key tying resumed/restarted rows back to the same underlying
         * conversation (`agentSessionId`) or adopted tmux pane (`adoptTargetId`), scoped by
         * [hostId] so distinct Hub hosts never collide.
         */
        fun sessionGroupKey(
            hostId: String?,
            conversationId: String?,
            adopted: Boolean,
            adoptTargetId: String?,
        ): String? {
            val scope = hostId ?: "local"
            val conv = conversationId?.trim().orEmpty()
            if (conv.isNotEmpty()) return "$scope:agent:$conv"
            if (adopted) {
                val adopt = adoptTargetId?.trim().orEmpty()
                if (adopt.isNotEmpty()) return "$scope:adopt:$adopt"
            }
            return null
        }

        /**
         * Collapses rows sharing a non-null group key into a single representative (mirroring
         * `apps/server/src/projects/index.ts`'s `representativeSessions`), preferring active
         * or resuming rows over terminal rows, then the newest [updatedAtMs], then a
         * deterministic [tieBreakerId]. Ungrouped items pass through unchanged.
         */
        fun <T> deduplicateByRepresentative(
            items: List<T>,
            groupKey: (T) -> String?,
            isActive: (T) -> Boolean,
            updatedAtMs: (T) -> Long,
            tieBreakerId: (T) -> String,
            merge: (T, List<T>) -> T = { winner, _ -> winner },
        ): List<T> {
            val singles = mutableListOf<T>()
            val groups = mutableListOf<MutableList<T>>()
            val groupIndexByKey = HashMap<String, Int>()
            val slots = ArrayList<Pair<Boolean, Int>>(items.size)

            for (item in items) {
                val key = groupKey(item)
                if (key == null) {
                    slots.add(false to singles.size)
                    singles.add(item)
                    continue
                }
                val existingIdx = groupIndexByKey[key]
                if (existingIdx != null) {
                    groups[existingIdx].add(item)
                } else {
                    val newIdx = groups.size
                    groupIndexByKey[key] = newIdx
                    groups.add(mutableListOf(item))
                    slots.add(true to newIdx)
                }
            }

            val result = ArrayList<T>(slots.size)
            for ((isGroup, index) in slots) {
                if (!isGroup) {
                    result.add(singles[index])
                    continue
                }
                val group = groups[index]
                var best = group[0]
                var bestActive = isActive(best)
                var bestUpdated = updatedAtMs(best)
                var bestId = tieBreakerId(best)
                for (i in 1 until group.size) {
                    val candidate = group[i]
                    val candActive = isActive(candidate)
                    val candUpdated = updatedAtMs(candidate)
                    val candId = tieBreakerId(candidate)
                    val isBetter = when {
                        candActive != bestActive -> candActive
                        candUpdated != bestUpdated -> candUpdated > bestUpdated
                        else -> candId > bestId
                    }
                    if (isBetter) {
                        best = candidate
                        bestActive = candActive
                        bestUpdated = candUpdated
                        bestId = candId
                    }
                }
                result.add(merge(best, group))
            }
            return result
        }

        fun deduplicateSessions(items: List<FleetSessionItem>): List<FleetSessionItem> =
            deduplicateByRepresentative(
                items = items,
                groupKey = { item ->
                    sessionGroupKey(
                        hostId = item.hostId,
                        conversationId = item.conversationId,
                        adopted = item.adopted,
                        adoptTargetId = item.adoptTargetId,
                    )
                },
                isActive = { item ->
                    isActiveSessionStatus(item.status, isResuming = item.isResuming)
                },
                updatedAtMs = { it.updatedAtMs },
                tieBreakerId = { it.sessionId },
                merge = { winner, group ->
                    if (!winner.pinned && group.any { it.pinned }) {
                        winner.copy(pinned = true)
                    } else {
                        winner
                    }
                },
            )

        fun sortSessions(items: List<FleetSessionItem>): List<FleetSessionItem> =
            items.sortedWith(
                compareByDescending<FleetSessionItem> { it.pinned }
                    .thenByDescending { it.effectiveAwaitingApproval }
                    .thenByDescending { it.isLive }
                    .thenByDescending { it.isBusy }
                    .thenByDescending { it.updatedAtMs },
            )

        fun sortPlannerChats(items: List<FleetPlannerChatItem>): List<FleetPlannerChatItem> =
            items.sortedWith(
                compareByDescending<FleetPlannerChatItem> { it.pinned }
                    .thenByDescending { it.awaitingApproval }
                    .thenByDescending { it.isBusy }
                    .thenByDescending { it.lastActivityAtMs },
            )
    }
}
