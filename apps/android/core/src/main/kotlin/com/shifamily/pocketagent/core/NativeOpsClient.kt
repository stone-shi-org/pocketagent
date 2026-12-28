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
import java.util.Locale

// ---- CI Build Log & Cron / Webhook Ops Models (PA-408, mirroring iOS PA-395, Strictly In-Memory) ----

enum class NativeOpsConsoleTab(val title: String) {
    CRON("Cron Jobs"),
    WEBHOOKS("Webhooks"),
    CI_BUILDS("CI Builds"),
}

data class OpsConsoleOpenRequest(
    val initialTab: NativeOpsConsoleTab = NativeOpsConsoleTab.CRON,
    val initialHostId: String? = null,
)

enum class OpsCiBuildState(val wireValue: String, val displayLabel: String) {
    WAITING("waiting", "Waiting"),
    QUEUED("queued", "Queued"),
    RUNNING("running", "Running"),
    PASSED("passed", "Passed"),
    FAILED("failed", "Failed"),
    CANCELLED("cancelled", "Cancelled"),
    NO_BUILD("no-build", "No Build"),
    UNKNOWN("unknown", "Unknown");

    companion object {
        fun fromWire(raw: String?): OpsCiBuildState {
            val normalized = raw?.trim()?.lowercase(Locale.US) ?: return UNKNOWN
            return entries.firstOrNull { it.wireValue == normalized } ?: UNKNOWN
        }
    }
}

/** Summary row for an agent CI build watch (`GET [/api/hub]/api/ci/agent-builds`). */
data class OpsCiBuildWatchItem(
    val watchId: String,
    val hostId: String? = null,
    val hostLabel: String? = null,
    val repoName: String,
    val branch: String,
    val sha: String,
    val state: OpsCiBuildState,
    val primaryBuildKey: String? = null,
    val primaryCiUrl: String? = null,
    val chatKind: String = "session",
    val sessionId: String? = null,
    val conversationId: String? = null,
    val chatId: String? = null,
    val chatTitle: String = "",
    val chatRoute: String = "#/",
    val pushedAtMs: Long = 0L,
    val startedAtMs: Long? = null,
    val finishedAtMs: Long? = null,
    val unseen: Boolean = false,
) {
    val id: String get() = "${hostId ?: "local"}:$watchId"
    val shortSha: String get() = sha.take(8)

    val logViewerRequest: CiLogViewerRequest
        get() = CiLogViewerRequest(
            watchId = watchId,
            hostId = hostId,
            hostLabel = hostLabel,
            repoName = repoName,
            branch = branch,
            buildKey = primaryBuildKey,
            state = state,
            chatRoute = chatRoute,
            sessionId = sessionId,
            chatId = chatId,
        )
}

/** Request identifying a CI build watch to inspect in `NativeCiLogScreen`. */
data class CiLogViewerRequest(
    val watchId: String,
    val hostId: String? = null,
    val hostLabel: String? = null,
    val repoName: String,
    val branch: String,
    val buildKey: String? = null,
    val state: OpsCiBuildState = OpsCiBuildState.FAILED,
    val chatRoute: String = "#/",
    val sessionId: String? = null,
    val chatId: String? = null,
) {
    val id: String get() = "${hostId ?: "local"}:$watchId:${buildKey.orEmpty()}"
}

/** Wire response matching `CiBuildLogsResponse` from `GET [/h/<hostId>]/api/ci/agent-builds/:id/logs`. */
@Serializable
data class CiBuildLogsResponseDto(
    val watchId: String,
    val buildKey: String,
    val kind: String = "",
    val state: String = "unknown",
    val repoName: String = "",
    val branch: String = "",
    val sha: String = "",
    val ciUrl: String? = null,
    val jobs: List<String> = emptyList(),
    val logs: String = "",
    val truncated: Boolean = false,
    val lineCount: Int = 0,
    val byteCount: Int = 0,
    val fetchedAt: Long = 0L,
) {
    val buildState: OpsCiBuildState get() = OpsCiBuildState.fromWire(state)
}

/** Wire response matching `SendCiFailureResponse` from `POST [/h/<hostId>]/api/ci/agent-builds/:id/send-failure`. */
@Serializable
data class CiSendFailureOutcomeDto(
    val ok: Boolean = false,
    val watchId: String = "",
    val buildKey: String = "",
    val chatKind: String = "session",
    val sessionId: String? = null,
    val chatId: String? = null,
    val resumed: Boolean = false,
    val delivery: String = "sent",
    val position: Int? = null,
    val truncated: Boolean = false,
    val lineCount: Int = 0,
    val byteCount: Int = 0,
    val jobs: List<String> = emptyList(),
) {
    fun targetHashRoute(hostId: String?): String {
        if (chatKind == "planner" && !chatId.isNullOrBlank()) {
            return FastPathRouteBuilder.plannerChatHash(chatId = chatId.trim(), hostId = hostId)
        }
        if (!sessionId.isNullOrBlank()) {
            return FastPathRouteBuilder.sessionHash(sessionId = sessionId.trim(), hostId = hostId)
        }
        return FastPathRouteBuilder.homeHash(hostId = hostId)
    }
}

// ---- CI Log Line Parsing, Error Jump & Excerpt Extraction ----

enum class CiLogLineSeverity {
    NORMAL,
    WARNING,
    ERROR,
}

data class CiLogLine(
    val lineNumber: Int,
    val text: String,
    val severity: CiLogLineSeverity,
)

object CiLogAnalyzer {
    private val errorNeedles: List<String> = listOf(
        "error:", "error ", "fatal:", "panic:", "fail ", "failed", "failure",
        "assertionerror", "typeerror", "referenceerror", "syntaxerror", "rangeerror",
        "exception", "traceback", "err!", "exit code ", "exited with code ",
        "command failed", "tsc exited", "npm err", "pnpm err", "✗", "✘", "× ",
    )

    private val warningNeedles: List<String> = listOf(
        "warn:", "warning:", "[warn]", "deprecated",
    )

    fun parseLines(rawLogs: String): List<CiLogLine> {
        if (rawLogs.isEmpty()) return emptyList()
        val normalized = rawLogs.replace("\r\n", "\n").replace('\r', '\n')
        return normalized.split('\n').mapIndexed { idx, text ->
            CiLogLine(
                lineNumber = idx + 1,
                text = text,
                severity = classifySeverity(text),
            )
        }
    }

    fun classifySeverity(line: String): CiLogLineSeverity {
        val lower = line.lowercase(Locale.US)
        if (lower.contains("0 errors") || lower.contains("0 failed") || lower.contains("0 failures")) {
            return CiLogLineSeverity.NORMAL
        }
        for (needle in errorNeedles) {
            if (lower.contains(needle)) return CiLogLineSeverity.ERROR
        }
        for (needle in warningNeedles) {
            if (lower.contains(needle)) return CiLogLineSeverity.WARNING
        }
        return CiLogLineSeverity.NORMAL
    }

    fun errorLineNumbers(lines: List<CiLogLine>): List<Int> =
        lines.mapNotNull { if (it.severity == CiLogLineSeverity.ERROR) it.lineNumber else null }

    fun filterLines(lines: List<CiLogLine>, query: String): List<CiLogLine> {
        val trimmed = query.trim()
        if (trimmed.isEmpty()) return lines
        return lines.filter { it.text.contains(trimmed, ignoreCase = true) }
    }

    fun extractExcerpt(
        lines: List<CiLogLine>,
        aroundLine: Int?,
        radius: Int = 8,
        maxChars: Int = 4_000,
    ): String {
        if (lines.isEmpty()) return ""
        val safeRadius = maxOf(0, radius)
        val centerIdx = aroundLine?.let { target -> lines.indexOfFirst { it.lineNumber == target } }
            ?.takeIf { it >= 0 }
            ?: lines.indexOfFirst { it.severity == CiLogLineSeverity.ERROR }.takeIf { it >= 0 }

        val selected = if (centerIdx != null) {
            val start = maxOf(0, centerIdx - safeRadius)
            val end = minOf(lines.lastIndex, centerIdx + safeRadius)
            lines.subList(start, end + 1)
        } else {
            val tailCount = minOf(lines.size, maxOf(1, safeRadius * 2 + 1))
            lines.subList(lines.size - tailCount, lines.size)
        }

        val joined = selected.joinToString("\n") { "${it.lineNumber}: ${it.text}" }
        val cap = maxOf(16, maxChars)
        if (joined.length <= cap) return joined
        return joined.substring(0, cap - 1) + "…"
    }
}

// ---- Cron Job & Webhook Ops Models (Strictly Zero Secrets) ----

/** Wire model matching `CronJob` in `packages/protocol/src/cron.ts`. */
@Serializable
data class OpsCronJobItem(
    val id: String,
    val name: String,
    val enabled: Boolean,
    val cronExpr: String,
    val timeZone: String,
    val cwd: String = "",
    val workspaceLabel: String = "",
    val agent: String = "",
    val agentDisplayName: String = "",
    val docWorkspaceId: String? = null,
    val docWorkspaceName: String? = null,
    val worktreeMode: String = "none",
    val model: String? = null,
    val skipPermissionsEnabled: Boolean = true,
    val prompt: String = "",
    val overlapPolicy: String = "skip",
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L,
    val nextRunAt: Long? = null,
    val lastRunAt: Long? = null,
    val lastError: String? = null,
    val lastRunStatus: String? = null,
)

/** Wire model matching `CronJobRun` in `packages/protocol/src/cron.ts`. */
@Serializable
data class OpsCronRunItem(
    val id: String,
    val jobId: String? = null,
    val jobName: String = "",
    val agent: String = "",
    val status: String = "",
    val trigger: String = "schedule",
    val scheduledFor: Long = 0L,
    val startedAt: Long = 0L,
    val finishedAt: Long? = null,
    val sessionId: String? = null,
    val agentSessionId: String? = null,
    val cwd: String? = null,
    val error: String? = null,
) {
    /**
     * Follows `docs/architecture/automation.md` and `CronJobEditorPage.openRun`:
     * - For Pocket Agent / planner runs (`agent == "pocketagent"`, `agent.startsWith("pocket:")`,
     *   or `sessionId` prefixed with `"planner_"`), the server records
     *   `session_id = "planner_<chatId>"` and `agent_session_id = "<chatId>"`
     *   (`apps/server/src/cron/index.ts`). Route to the unprefixed planner chat ID
     *   (preferring `agentSessionId`, falling back to `sessionId` with `"planner_"` stripped).
     * - For coding agent runs, prefer `sessionId`, fall back to `agentSessionId`, else `null`.
     */
    fun transcriptHashRoute(hostId: String?): String? {
        val trimmedSessionId = sessionId?.trim()?.ifEmpty { null }
        val trimmedAgentSessionId = agentSessionId?.trim()?.ifEmpty { null }
        val isPlannerRun = agent == "pocketagent" ||
            agent.startsWith("pocket:") ||
            trimmedSessionId?.startsWith("planner_") == true

        if (isPlannerRun) {
            val rawChatId = trimmedAgentSessionId ?: trimmedSessionId ?: return null
            val chatId = rawChatId.removePrefix("planner_")
            if (chatId.isEmpty()) return null
            return FastPathRouteBuilder.plannerChatHash(chatId = chatId, hostId = hostId)
        }

        if (trimmedSessionId != null) {
            return FastPathRouteBuilder.sessionHash(sessionId = trimmedSessionId, hostId = hostId)
        }
        if (trimmedAgentSessionId != null) {
            return FastPathRouteBuilder.conversationHash(conversationId = trimmedAgentSessionId, hostId = hostId)
        }
        return null
    }
}

@Serializable
data class OpsWebhookDeliveryCounts(
    val total: Int = 0,
    val ran: Int = 0,
    val filtered: Int = 0,
    val rejected: Int = 0,
    val queued: Int = 0,
)

/**
 * Strictly non-secret wire model matching `Webhook` in `packages/protocol/src/webhooks.ts`.
 * Deliberately omits all secret/token fields and exposes zero reveal or rotate APIs.
 */
@Serializable
data class OpsWebhookItem(
    val id: String,
    val name: String,
    val slug: String,
    val enabled: Boolean,
    val type: String = "",
    val deliveryPath: String = "",
    val authMode: String = "hmac",
    val hasToken: Boolean = false,
    val secretSetAt: Long = 0L,
    val cwd: String = "",
    val workspaceLabel: String = "",
    val hostId: String? = null,
    val agent: String = "",
    val agentDisplayName: String = "",
    val worktreeMode: String = "none",
    val model: String? = null,
    val skipPermissionsEnabled: Boolean = false,
    val conversationMode: String = "per-delivery",
    val overlapPolicy: String = "skip",
    val directoryPolicy: String = "queue",
    val maxConcurrent: Int = 2,
    val lastDeliveryAt: Long? = null,
    val lastDeliveryStatus: String? = null,
    val lastError: String? = null,
    val deliveryCounts: OpsWebhookDeliveryCounts = OpsWebhookDeliveryCounts(),
)

/** Read-only webhook delivery history row (`GET [/h/<hostId>]/api/webhooks/:id/deliveries`). */
@Serializable
data class OpsWebhookDeliveryItem(
    val id: String,
    val webhookId: String? = null,
    val webhookName: String = "",
    val agent: String = "",
    val status: String = "",
    val trigger: String = "delivery",
    val signatureState: String = "",
    val event: String? = null,
    val issueKey: String? = null,
    val projectKey: String? = null,
    val actor: String? = null,
    val reason: String? = null,
    val skipPermissionsEnabled: Boolean = false,
    val receivedAt: Long = 0L,
    val startedAt: Long? = null,
    val finishedAt: Long? = null,
    val sessionId: String? = null,
    val agentSessionId: String? = null,
    val plannerChatId: String? = null,
    val remoteHostId: String? = null,
    val error: String? = null,
) {
    fun transcriptHashRoute(defaultHostId: String?): String? {
        val effectiveHost = remoteHostId?.trim()?.ifEmpty { null } ?: defaultHostId
        val trimmedPlanner = plannerChatId?.trim()?.ifEmpty { null }
        if (trimmedPlanner != null) {
            return FastPathRouteBuilder.plannerChatHash(
                chatId = trimmedPlanner.removePrefix("planner_"),
                hostId = effectiveHost,
            )
        }
        val trimmedSession = sessionId?.trim()?.ifEmpty { null }
        if (trimmedSession != null) {
            if (trimmedSession.startsWith("planner_")) {
                val stripped = trimmedSession.removePrefix("planner_")
                if (stripped.isNotEmpty()) {
                    return FastPathRouteBuilder.plannerChatHash(chatId = stripped, hostId = effectiveHost)
                }
            }
            return FastPathRouteBuilder.sessionHash(sessionId = trimmedSession, hostId = effectiveHost)
        }
        val trimmedAgentSession = agentSessionId?.trim()?.ifEmpty { null }
        if (trimmedAgentSession != null) {
            return FastPathRouteBuilder.conversationHash(conversationId = trimmedAgentSession, hostId = effectiveHost)
        }
        return null
    }
}

// ---- Authenticated Request Builders (Zero Secret-Reveal Endpoints) ----

sealed class NativeOpsError(val userMessage: String) : Exception(userMessage) {
    data object AppLocked :
        NativeOpsError("Unlock PocketAgent to view or manage CI builds, cron jobs, and webhooks.")

    data object ConfirmationRequired :
        NativeOpsError("Explicit confirmation is required before triggering a manual job run.")

    data object HostSelectionRequired :
        NativeOpsError("Select a Hub host to inspect or manage scheduled jobs and webhooks.")

    data object NotConfigured :
        NativeOpsError("No PocketAgent server is configured.")

    data object SignedOut :
        NativeOpsError("Sign in required to load CI builds and automation status.")

    data class NotFound(val detail: String = "") :
        NativeOpsError(detail.ifBlank { "Requested build or job was not found." })

    data class Forbidden(val detail: String = "") :
        NativeOpsError(detail.ifBlank { "Operation not permitted." })

    data class Conflict(val detail: String = "") :
        NativeOpsError(detail.ifBlank { "Resource is not in a valid state for this action." })

    data class ServerError(val statusCode: Int, val detail: String = "") :
        NativeOpsError(detail.ifBlank { "Server returned HTTP $statusCode." })

    data class NetworkError(val detail: String = "") :
        NativeOpsError(detail.ifBlank { "Could not reach your PocketAgent server." })

    data class DecodingError(val detail: String = "") :
        NativeOpsError(detail.ifBlank { "Unexpected server response format." })
}

@Serializable
private data class PatchCronEnabledBody(
    val enabled: Boolean,
)

object NativeOpsRequestBuilder {
    // encodeDefaults = true ensures `{"enabled":false}` is always written verbatim.
    private val mutationJson = Json { encodeDefaults = true }

    fun ciBuildsRequest(
        baseUrlString: String,
        serverKind: ServerKind,
        hostId: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val (hostValid, cleanHost) = FileBrowserRouteParser.validateOptionalHostId(hostId)
        if (!hostValid) return null
        val path = if (serverKind == ServerKind.HUB && cleanHost == null) {
            "/api/hub/ci/agent-builds"
        } else {
            "${FastPathRouteBuilder.hostPrefix(cleanHost)}/api/ci/agent-builds"
        }
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = path,
            cookieHeader = cookieHeader,
        )
    }

    fun ciBuildLogsRequest(
        baseUrlString: String,
        hostId: String?,
        watchId: String,
        buildKey: String? = null,
        maxLines: Int = 200,
        cookieHeader: String,
    ): HttpRequest? {
        if (!FileBrowserRouteParser.isSafeSegmentId(watchId)) return null
        val (hostValid, cleanHost) = FileBrowserRouteParser.validateOptionalHostId(hostId)
        if (!hostValid) return null
        val prefix = FastPathRouteBuilder.hostPrefix(cleanHost)
        val encWatch = AttentionInboxRequestBuilder.encodeSegment(watchId)
        val clampedLines = maxLines.coerceIn(1, 500)
        val query = buildString {
            append("maxLines=").append(clampedLines)
            val trimmedKey = buildKey?.trim()
            if (!trimmedKey.isNullOrEmpty()) {
                append("&buildKey=").append(AttentionInboxRequestBuilder.encodeQueryValue(trimmedKey))
            }
        }
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/ci/agent-builds/$encWatch/logs?$query",
            cookieHeader = cookieHeader,
        )
    }

    fun sendCiFailureRequest(
        baseUrlString: String,
        hostId: String?,
        watchId: String,
        buildKey: String? = null,
        cookieHeader: String,
    ): HttpRequest? {
        val (hostValid, cleanHost) = FileBrowserRouteParser.validateOptionalHostId(hostId)
        if (!hostValid) return null
        return AttentionInboxRequestBuilder.sendCIFailureRequest(
            baseUrlString = baseUrlString,
            hostId = cleanHost,
            watchId = watchId,
            buildKey = buildKey?.trim()?.ifEmpty { null },
            cookieHeader = cookieHeader,
        )
    }

    fun cronJobsRequest(
        baseUrlString: String,
        hostId: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val (hostValid, cleanHost) = FileBrowserRouteParser.validateOptionalHostId(hostId)
        if (!hostValid) return null
        val prefix = FastPathRouteBuilder.hostPrefix(cleanHost)
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/cron/jobs",
            cookieHeader = cookieHeader,
        )
    }

    fun cronJobRunsRequest(
        baseUrlString: String,
        hostId: String?,
        jobId: String,
        limit: Int = 25,
        cookieHeader: String,
    ): HttpRequest? {
        if (!FileBrowserRouteParser.isSafeSegmentId(jobId)) return null
        val (hostValid, cleanHost) = FileBrowserRouteParser.validateOptionalHostId(hostId)
        if (!hostValid) return null
        val prefix = FastPathRouteBuilder.hostPrefix(cleanHost)
        val encJob = AttentionInboxRequestBuilder.encodeSegment(jobId)
        val clampedLimit = limit.coerceIn(1, 200)
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/cron/jobs/$encJob/runs?limit=$clampedLimit",
            cookieHeader = cookieHeader,
        )
    }

    /**
     * Minimal pause/resume PATCH body containing STRICTLY `{"enabled": <Boolean>}`.
     * Never modifies `skipPermissions` or any other job configuration field.
     */
    fun patchCronJobEnabledRequest(
        baseUrlString: String,
        hostId: String?,
        jobId: String,
        enabled: Boolean,
        cookieHeader: String,
    ): HttpRequest? {
        if (!FileBrowserRouteParser.isSafeSegmentId(jobId)) return null
        val (hostValid, cleanHost) = FileBrowserRouteParser.validateOptionalHostId(hostId)
        if (!hostValid) return null
        val normalized = normalizeBase(baseUrlString) ?: return null
        val guard = OriginGuard.fromUrlString(normalized) ?: return null
        val prefix = FastPathRouteBuilder.hostPrefix(cleanHost)
        val encJob = AttentionInboxRequestBuilder.encodeSegment(jobId)
        val fullUrl = "$normalized$prefix/api/cron/jobs/$encJob"
        if (!guard.isSameOriginNavigation(fullUrl)) return null
        val body = mutationJson.encodeToString(PatchCronEnabledBody(enabled = enabled))
        return HttpRequest(
            url = fullUrl,
            method = "PATCH",
            headers = mapOf(
                "Content-Type" to "application/json",
                "Accept" to "application/json",
                "Origin" to guard.allowedOrigin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = body.toByteArray(Charsets.UTF_8),
        )
    }

    fun triggerCronJobRunRequest(
        baseUrlString: String,
        hostId: String?,
        jobId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!FileBrowserRouteParser.isSafeSegmentId(jobId)) return null
        val (hostValid, cleanHost) = FileBrowserRouteParser.validateOptionalHostId(hostId)
        if (!hostValid) return null
        val normalized = normalizeBase(baseUrlString) ?: return null
        val guard = OriginGuard.fromUrlString(normalized) ?: return null
        val prefix = FastPathRouteBuilder.hostPrefix(cleanHost)
        val encJob = AttentionInboxRequestBuilder.encodeSegment(jobId)
        val fullUrl = "$normalized$prefix/api/cron/jobs/$encJob/run"
        if (!guard.isSameOriginNavigation(fullUrl)) return null
        return HttpRequest(
            url = fullUrl,
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json",
                "Accept" to "application/json",
                "Origin" to guard.allowedOrigin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = "{}".toByteArray(Charsets.UTF_8),
        )
    }

    fun webhooksRequest(
        baseUrlString: String,
        hostId: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val (hostValid, cleanHost) = FileBrowserRouteParser.validateOptionalHostId(hostId)
        if (!hostValid) return null
        val prefix = FastPathRouteBuilder.hostPrefix(cleanHost)
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/webhooks",
            cookieHeader = cookieHeader,
        )
    }

    fun webhookDeliveriesRequest(
        baseUrlString: String,
        hostId: String?,
        webhookId: String,
        limit: Int = 20,
        cookieHeader: String,
    ): HttpRequest? {
        if (!FileBrowserRouteParser.isSafeSegmentId(webhookId)) return null
        val (hostValid, cleanHost) = FileBrowserRouteParser.validateOptionalHostId(hostId)
        if (!hostValid) return null
        val prefix = FastPathRouteBuilder.hostPrefix(cleanHost)
        val encId = AttentionInboxRequestBuilder.encodeSegment(webhookId)
        val clampedLimit = limit.coerceIn(1, 200)
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/webhooks/$encId/deliveries?limit=$clampedLimit",
            cookieHeader = cookieHeader,
        )
    }

    private fun normalizeBase(raw: String): String? = try {
        ServerURLNormalizer.normalize(raw)
    } catch (_: ServerURLValidationError) {
        null
    }
}

// ---- Service Interface & Authenticated Client ----

interface NativeOpsService {
    suspend fun fetchCiBuilds(profile: ServerProfile, hostId: String?): List<OpsCiBuildWatchItem>

    suspend fun fetchCiBuildLogs(
        profile: ServerProfile,
        hostId: String?,
        watchId: String,
        buildKey: String? = null,
        maxLines: Int = 200,
    ): CiBuildLogsResponseDto

    suspend fun sendCiFailureToAgent(
        profile: ServerProfile,
        hostId: String?,
        watchId: String,
        buildKey: String? = null,
    ): CiSendFailureOutcomeDto

    suspend fun fetchCronJobs(profile: ServerProfile, hostId: String?): List<OpsCronJobItem>

    suspend fun fetchCronJobRuns(
        profile: ServerProfile,
        hostId: String?,
        jobId: String,
        limit: Int = 25,
    ): List<OpsCronRunItem>

    suspend fun setCronJobEnabled(
        profile: ServerProfile,
        hostId: String?,
        jobId: String,
        enabled: Boolean,
    ): OpsCronJobItem

    suspend fun triggerCronJobRun(
        profile: ServerProfile,
        hostId: String?,
        jobId: String,
    ): OpsCronRunItem

    suspend fun fetchWebhooks(profile: ServerProfile, hostId: String?): List<OpsWebhookItem>

    suspend fun fetchWebhookDeliveries(
        profile: ServerProfile,
        hostId: String?,
        webhookId: String,
        limit: Int = 20,
    ): List<OpsWebhookDeliveryItem>
}

@Serializable
private data class OpsServerErrorDto(
    val error: Body? = null,
) {
    @Serializable
    data class Body(
        val code: String? = null,
        val message: String? = null,
    )
}

@Serializable
private data class OpsCiBuildWatchDto(
    val id: String,
    val repoName: String = "",
    val branch: String = "",
    val sha: String = "",
    val pushedAt: Long = 0L,
    val chatKind: String = "session",
    val sessionId: String? = null,
    val conversationId: String? = null,
    val chatId: String? = null,
    val chatTitle: String = "",
    val state: String = "unknown",
    val primaryBuildKey: String? = null,
    val primaryCiUrl: String? = null,
    val startedAt: Long? = null,
    val finishedAt: Long? = null,
    val unseen: Boolean = false,
    val hostId: String? = null,
    val hostLabel: String? = null,
    val label: String? = null,
    val chatUrl: String? = null,
)

@Serializable
private data class OpsCiBuildsListDto(
    val items: List<OpsCiBuildWatchDto> = emptyList(),
)

@Serializable
private data class OpsCronJobListDto(
    val jobs: List<OpsCronJobItem> = emptyList(),
)

@Serializable
private data class OpsCronRunListDto(
    val runs: List<OpsCronRunItem> = emptyList(),
)

@Serializable
private data class OpsWebhookListDto(
    val webhooks: List<OpsWebhookItem> = emptyList(),
)

@Serializable
private data class OpsWebhookDeliveryListDto(
    val deliveries: List<OpsWebhookDeliveryItem> = emptyList(),
)

/**
 * Pure-JVM cookie-authenticated client for CI Build Logs and Cron/Webhook Ops (PA-408).
 *
 * - Enforces [OriginGuard] and [SameOriginRedirectPolicy] via [HttpTransport].
 * - Requires explicit Hub host selection for all `/api/cron/` and `/api/webhooks/` calls
 *   when `profile.kind == ServerKind.HUB` (while supporting Hub-aggregate CI builds).
 * - Never reveals, fetches, or rotates webhook secrets; never mutates `skipPermissions`.
 */
class NativeOpsClient(
    private val transport: HttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
) : NativeOpsService {
    private val json = Json {
        ignoreUnknownKeys = true
    }

    override suspend fun fetchCiBuilds(
        profile: ServerProfile,
        hostId: String?,
    ): List<OpsCiBuildWatchItem> {
        val (normalized, cookieHeader) = resolveAuthContext(profile)
        val req = NativeOpsRequestBuilder.ciBuildsRequest(
            baseUrlString = normalized,
            serverKind = profile.kind,
            hostId = hostId,
            cookieHeader = cookieHeader,
        ) ?: throw NativeOpsError.NotConfigured
        val response = executeSameOrigin(req)
        throwIfBadStatus(response.statusCode, response.body)
        val decoded = try {
            json.decodeFromString<OpsCiBuildsListDto>(response.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw NativeOpsError.DecodingError("Could not decode CI builds response.")
        }
        return decoded.items.map { item ->
            val itemHost = item.hostId?.trim()?.ifEmpty { null } ?: hostId?.trim()?.ifEmpty { null }
            val route = item.chatUrl?.let { DeepLinkRouter.normalizeHashRoute(it) }
                ?: when {
                    item.chatKind == "planner" && !item.chatId.isNullOrBlank() ->
                        FastPathRouteBuilder.plannerChatHash(chatId = item.chatId, hostId = itemHost)

                    !item.sessionId.isNullOrBlank() ->
                        FastPathRouteBuilder.sessionHash(sessionId = item.sessionId, hostId = itemHost)

                    !item.conversationId.isNullOrBlank() ->
                        FastPathRouteBuilder.conversationHash(conversationId = item.conversationId, hostId = itemHost)

                    else -> FastPathRouteBuilder.homeHash(hostId = itemHost)
                }
            OpsCiBuildWatchItem(
                watchId = item.id,
                hostId = itemHost,
                hostLabel = item.hostLabel ?: item.label,
                repoName = item.repoName,
                branch = item.branch,
                sha = item.sha,
                state = OpsCiBuildState.fromWire(item.state),
                primaryBuildKey = item.primaryBuildKey,
                primaryCiUrl = item.primaryCiUrl,
                chatKind = item.chatKind,
                sessionId = item.sessionId,
                conversationId = item.conversationId,
                chatId = item.chatId,
                chatTitle = item.chatTitle,
                chatRoute = route,
                pushedAtMs = item.pushedAt,
                startedAtMs = item.startedAt,
                finishedAtMs = item.finishedAt,
                unseen = item.unseen,
            )
        }
    }

    override suspend fun fetchCiBuildLogs(
        profile: ServerProfile,
        hostId: String?,
        watchId: String,
        buildKey: String?,
        maxLines: Int,
    ): CiBuildLogsResponseDto {
        val (normalized, cookieHeader) = resolveAuthContext(profile)
        val req = NativeOpsRequestBuilder.ciBuildLogsRequest(
            baseUrlString = normalized,
            hostId = hostId,
            watchId = watchId,
            buildKey = buildKey,
            maxLines = maxLines,
            cookieHeader = cookieHeader,
        ) ?: throw NativeOpsError.NotFound("Invalid CI build identifier.")
        val response = executeSameOrigin(req)
        throwIfBadStatus(response.statusCode, response.body)
        return try {
            json.decodeFromString<CiBuildLogsResponseDto>(response.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw NativeOpsError.DecodingError("Could not decode CI build logs response.")
        }
    }

    override suspend fun sendCiFailureToAgent(
        profile: ServerProfile,
        hostId: String?,
        watchId: String,
        buildKey: String?,
    ): CiSendFailureOutcomeDto {
        val (normalized, cookieHeader) = resolveAuthContext(profile)
        val req = NativeOpsRequestBuilder.sendCiFailureRequest(
            baseUrlString = normalized,
            hostId = hostId,
            watchId = watchId,
            buildKey = buildKey,
            cookieHeader = cookieHeader,
        ) ?: throw NativeOpsError.NotFound("Invalid CI build identifier.")
        val response = executeSameOrigin(req)
        throwIfBadStatus(response.statusCode, response.body)
        return try {
            json.decodeFromString<CiSendFailureOutcomeDto>(response.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw NativeOpsError.DecodingError("Could not decode send-failure response.")
        }
    }

    override suspend fun fetchCronJobs(
        profile: ServerProfile,
        hostId: String?,
    ): List<OpsCronJobItem> {
        requireExplicitHostIfHub(profile, hostId)
        val (normalized, cookieHeader) = resolveAuthContext(profile)
        val req = NativeOpsRequestBuilder.cronJobsRequest(
            baseUrlString = normalized,
            hostId = hostId,
            cookieHeader = cookieHeader,
        ) ?: throw NativeOpsError.NotConfigured
        val response = executeSameOrigin(req)
        throwIfBadStatus(response.statusCode, response.body)
        return try {
            json.decodeFromString<OpsCronJobListDto>(response.body.toString(Charsets.UTF_8)).jobs
        } catch (_: Exception) {
            throw NativeOpsError.DecodingError("Could not decode scheduled jobs list.")
        }
    }

    override suspend fun fetchCronJobRuns(
        profile: ServerProfile,
        hostId: String?,
        jobId: String,
        limit: Int,
    ): List<OpsCronRunItem> {
        requireExplicitHostIfHub(profile, hostId)
        val (normalized, cookieHeader) = resolveAuthContext(profile)
        val req = NativeOpsRequestBuilder.cronJobRunsRequest(
            baseUrlString = normalized,
            hostId = hostId,
            jobId = jobId,
            limit = limit,
            cookieHeader = cookieHeader,
        ) ?: throw NativeOpsError.NotFound("Invalid cron job identifier.")
        val response = executeSameOrigin(req)
        throwIfBadStatus(response.statusCode, response.body)
        return try {
            json.decodeFromString<OpsCronRunListDto>(response.body.toString(Charsets.UTF_8)).runs
        } catch (_: Exception) {
            throw NativeOpsError.DecodingError("Could not decode cron run history.")
        }
    }

    override suspend fun setCronJobEnabled(
        profile: ServerProfile,
        hostId: String?,
        jobId: String,
        enabled: Boolean,
    ): OpsCronJobItem {
        requireExplicitHostIfHub(profile, hostId)
        val (normalized, cookieHeader) = resolveAuthContext(profile)
        val req = NativeOpsRequestBuilder.patchCronJobEnabledRequest(
            baseUrlString = normalized,
            hostId = hostId,
            jobId = jobId,
            enabled = enabled,
            cookieHeader = cookieHeader,
        ) ?: throw NativeOpsError.NotFound("Invalid cron job identifier.")
        val response = executeSameOrigin(req)
        throwIfBadStatus(response.statusCode, response.body)
        return try {
            json.decodeFromString<OpsCronJobItem>(response.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw NativeOpsError.DecodingError("Could not decode updated cron job.")
        }
    }

    override suspend fun triggerCronJobRun(
        profile: ServerProfile,
        hostId: String?,
        jobId: String,
    ): OpsCronRunItem {
        requireExplicitHostIfHub(profile, hostId)
        val (normalized, cookieHeader) = resolveAuthContext(profile)
        val req = NativeOpsRequestBuilder.triggerCronJobRunRequest(
            baseUrlString = normalized,
            hostId = hostId,
            jobId = jobId,
            cookieHeader = cookieHeader,
        ) ?: throw NativeOpsError.NotFound("Invalid cron job identifier.")
        val response = executeSameOrigin(req)
        throwIfBadStatus(response.statusCode, response.body)
        return try {
            json.decodeFromString<OpsCronRunItem>(response.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw NativeOpsError.DecodingError("Could not decode triggered cron run.")
        }
    }

    override suspend fun fetchWebhooks(
        profile: ServerProfile,
        hostId: String?,
    ): List<OpsWebhookItem> {
        requireExplicitHostIfHub(profile, hostId)
        val (normalized, cookieHeader) = resolveAuthContext(profile)
        val req = NativeOpsRequestBuilder.webhooksRequest(
            baseUrlString = normalized,
            hostId = hostId,
            cookieHeader = cookieHeader,
        ) ?: throw NativeOpsError.NotConfigured
        val response = executeSameOrigin(req)
        throwIfBadStatus(response.statusCode, response.body)
        return try {
            json.decodeFromString<OpsWebhookListDto>(response.body.toString(Charsets.UTF_8)).webhooks
        } catch (_: Exception) {
            throw NativeOpsError.DecodingError("Could not decode webhooks list.")
        }
    }

    override suspend fun fetchWebhookDeliveries(
        profile: ServerProfile,
        hostId: String?,
        webhookId: String,
        limit: Int,
    ): List<OpsWebhookDeliveryItem> {
        requireExplicitHostIfHub(profile, hostId)
        val (normalized, cookieHeader) = resolveAuthContext(profile)
        val req = NativeOpsRequestBuilder.webhookDeliveriesRequest(
            baseUrlString = normalized,
            hostId = hostId,
            webhookId = webhookId,
            limit = limit,
            cookieHeader = cookieHeader,
        ) ?: throw NativeOpsError.NotFound("Invalid webhook identifier.")
        val response = executeSameOrigin(req)
        throwIfBadStatus(response.statusCode, response.body)
        return try {
            json.decodeFromString<OpsWebhookDeliveryListDto>(response.body.toString(Charsets.UTF_8)).deliveries
        } catch (_: Exception) {
            throw NativeOpsError.DecodingError("Could not decode webhook deliveries.")
        }
    }

    private fun requireExplicitHostIfHub(profile: ServerProfile, hostId: String?) {
        if (profile.kind == ServerKind.HUB) {
            val trimmed = hostId?.trim().orEmpty()
            if (trimmed.isEmpty()) {
                throw NativeOpsError.HostSelectionRequired
            }
        }
    }

    private fun resolveAuthContext(profile: ServerProfile): Pair<String, String> {
        val normalized = try {
            ServerURLNormalizer.normalize(profile.urlString)
        } catch (_: Exception) {
            throw NativeOpsError.NotConfigured
        }
        val originGuard = OriginGuard.fromUrlString(normalized)
            ?: throw NativeOpsError.NotConfigured
        val cookieHeader = cookieHeaderProvider(originGuard.allowedOrigin)
            ?.takeIf { it.isNotBlank() }
            ?: throw NativeOpsError.SignedOut
        return normalized to cookieHeader
    }

    private suspend fun executeSameOrigin(request: HttpRequest): HttpResponse = try {
        transport.execute(request)
    } catch (ce: CancellationException) {
        throw ce
    } catch (_: SameOriginRedirectException) {
        throw NativeOpsError.Forbidden("Refused unexpected cross-origin redirect.")
    } catch (err: Exception) {
        throw NativeOpsError.NetworkError(err.message.orEmpty())
    }

    private fun throwIfBadStatus(statusCode: Int, body: ByteArray) {
        if (statusCode in 200..299) return
        val message = try {
            json.decodeFromString<OpsServerErrorDto>(body.toString(Charsets.UTF_8))
                .error?.message.orEmpty()
        } catch (_: Exception) {
            ""
        }
        when (statusCode) {
            401 -> throw NativeOpsError.SignedOut
            403 -> throw NativeOpsError.Forbidden(message)
            404 -> throw NativeOpsError.NotFound(message)
            409 -> throw NativeOpsError.Conflict(message)
            else -> throw NativeOpsError.ServerError(statusCode = statusCode, detail = message)
        }
    }
}

// ---- Strictly Memory-Only Stores (CI Log Viewer + Cron/Webhook Ops Console) ----

sealed class CiLogSendFailureState {
    data object Idle : CiLogSendFailureState()
    data object Sending : CiLogSendFailureState()
    data class Sent(val delivery: String, val targetRoute: String) : CiLogSendFailureState()
    data class Failed(val message: String) : CiLogSendFailureState()
}

data class NativeCiLogUiState(
    val response: CiBuildLogsResponseDto? = null,
    val lines: List<CiLogLine> = emptyList(),
    val errorLineNumbers: List<Int> = emptyList(),
    val activeErrorIndex: Int = 0,
    val searchQuery: String = "",
    val isLoading: Boolean = false,
    val errorMessage: String? = null,
    val requiresWebLogin: Boolean = false,
    val sendState: CiLogSendFailureState = CiLogSendFailureState.Idle,
    val isLocked: Boolean = false,
) {
    val filteredLines: List<CiLogLine>
        get() {
            if (isLocked) return emptyList()
            return CiLogAnalyzer.filterLines(lines, searchQuery)
        }

    val currentErrorLineNumber: Int?
        get() = errorLineNumbers.getOrNull(activeErrorIndex)
}

/**
 * Strictly memory-only store driving `NativeCiLogScreen` (PA-408).
 * Zero disk persistence; immediately wiped on dismiss, App Lock, logout, or server switch.
 */
class NativeCiLogStore(
    private val service: NativeOpsService,
    initialLocked: Boolean = false,
) {
    private val lock = Any()
    private val _state = MutableStateFlow(NativeCiLogUiState(isLocked = initialLocked))
    val state: StateFlow<NativeCiLogUiState> = _state.asStateFlow()
    val currentState: NativeCiLogUiState get() = _state.value

    @Volatile
    private var isLocked: Boolean = initialLocked

    private var stateGeneration: Long = 0L

    fun updateSearchQuery(query: String) {
        synchronized(lock) {
            if (isLocked) return
            _state.value = _state.value.copy(searchQuery = query)
        }
    }

    fun jumpToNextError(): Int? = synchronized(lock) {
        val cur = _state.value
        if (isLocked || cur.errorLineNumbers.isEmpty()) return null
        val line = cur.errorLineNumbers[cur.activeErrorIndex]
        val nextIndex = (cur.activeErrorIndex + 1) % cur.errorLineNumbers.size
        _state.value = cur.copy(activeErrorIndex = nextIndex)
        line
    }

    fun copyableExcerpt(aroundLine: Int? = null): String {
        val cur = _state.value
        if (isLocked) return ""
        val source = if (cur.searchQuery.isBlank()) cur.lines else cur.filteredLines
        return CiLogAnalyzer.extractExcerpt(
            lines = source,
            aroundLine = aroundLine ?: cur.currentErrorLineNumber,
        )
    }

    fun clearAll() {
        synchronized(lock) {
            clearLocked()
        }
    }

    fun setLocked(locked: Boolean) {
        synchronized(lock) {
            isLocked = locked
            if (locked) {
                clearLocked()
            } else {
                _state.value = _state.value.copy(isLocked = false)
            }
        }
    }

    fun setAuthenticated(authenticated: Boolean) {
        if (!authenticated) {
            clearAll()
        } else {
            synchronized(lock) {
                if (!isLocked) {
                    _state.value = _state.value.copy(requiresWebLogin = false)
                }
            }
        }
    }

    fun handleServerSwitched() = clearAll()

    fun handleServerDeleted() = clearAll()

    private fun clearLocked() {
        stateGeneration += 1L
        _state.value = NativeCiLogUiState(isLocked = isLocked)
    }

    suspend fun load(
        profile: ServerProfile?,
        request: CiLogViewerRequest,
        maxLines: Int = 200,
    ) {
        if (!AppLockPolicy.allowsCiLogViewerPresentation(isLocked = isLocked)) {
            clearAll()
            return
        }
        if (profile == null) {
            synchronized(lock) {
                clearLocked()
                _state.value = _state.value.copy(errorMessage = NativeOpsError.NotConfigured.userMessage)
            }
            return
        }

        val capturedGen = synchronized(lock) {
            if (!AppLockPolicy.allowsCiLogViewerPresentation(isLocked = isLocked)) {
                clearLocked()
                return
            }
            stateGeneration += 1L
            _state.value = _state.value.copy(
                isLoading = true,
                errorMessage = null,
                requiresWebLogin = false,
            )
            stateGeneration
        }

        try {
            val result = service.fetchCiBuildLogs(
                profile = profile,
                hostId = request.hostId,
                watchId = request.watchId,
                buildKey = request.buildKey,
                maxLines = maxLines,
            )
            synchronized(lock) {
                if (stateGeneration != capturedGen || isLocked) return
                val parsed = CiLogAnalyzer.parseLines(result.logs)
                _state.value = _state.value.copy(
                    response = result,
                    lines = parsed,
                    errorLineNumbers = CiLogAnalyzer.errorLineNumbers(parsed),
                    activeErrorIndex = 0,
                    isLoading = false,
                    errorMessage = null,
                    requiresWebLogin = false,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeOpsError) {
            synchronized(lock) {
                if (stateGeneration != capturedGen || isLocked) return
                _state.value = _state.value.copy(
                    response = null,
                    lines = emptyList(),
                    errorLineNumbers = emptyList(),
                    isLoading = false,
                    requiresWebLogin = err is NativeOpsError.SignedOut,
                    errorMessage = err.userMessage,
                )
            }
        } catch (err: Exception) {
            synchronized(lock) {
                if (stateGeneration != capturedGen || isLocked) return
                _state.value = _state.value.copy(
                    response = null,
                    lines = emptyList(),
                    errorLineNumbers = emptyList(),
                    isLoading = false,
                    errorMessage = err.message?.ifBlank { null } ?: "Could not load CI build logs.",
                )
            }
        }
    }

    suspend fun sendFailureToAgent(
        profile: ServerProfile?,
        request: CiLogViewerRequest,
        explicitUserAction: Boolean,
    ): CiSendFailureOutcomeDto? {
        if (!explicitUserAction || !AppLockPolicy.allowsOpsMutation(isLocked = isLocked) || profile == null) {
            return null
        }
        val (capturedGen, effectiveBuildKey) = synchronized(lock) {
            if (!AppLockPolicy.allowsOpsMutation(isLocked = isLocked)) return null
            _state.value = _state.value.copy(sendState = CiLogSendFailureState.Sending)
            stateGeneration to (_state.value.response?.buildKey ?: request.buildKey)
        }
        return try {
            val outcome = service.sendCiFailureToAgent(
                profile = profile,
                hostId = request.hostId,
                watchId = request.watchId,
                buildKey = effectiveBuildKey,
            )
            synchronized(lock) {
                if (stateGeneration != capturedGen || isLocked) return null
                _state.value = _state.value.copy(
                    sendState = CiLogSendFailureState.Sent(
                        delivery = outcome.delivery,
                        targetRoute = outcome.targetHashRoute(hostId = request.hostId),
                    ),
                )
            }
            outcome
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeOpsError) {
            synchronized(lock) {
                if (stateGeneration != capturedGen || isLocked) return null
                _state.value = _state.value.copy(
                    sendState = CiLogSendFailureState.Failed(err.userMessage),
                )
            }
            null
        } catch (err: Exception) {
            synchronized(lock) {
                if (stateGeneration != capturedGen || isLocked) return null
                _state.value = _state.value.copy(
                    sendState = CiLogSendFailureState.Failed(
                        err.message?.ifBlank { null } ?: "Could not send failure to agent.",
                    ),
                )
            }
            null
        }
    }
}

data class NativeOpsConsoleUiState(
    val cronJobs: List<OpsCronJobItem> = emptyList(),
    val runsByJobId: Map<String, List<OpsCronRunItem>> = emptyMap(),
    val loadingRunsJobIds: Set<String> = emptySet(),
    val mutatingJobIds: Set<String> = emptySet(),
    val webhooks: List<OpsWebhookItem> = emptyList(),
    val deliveriesByWebhookId: Map<String, List<OpsWebhookDeliveryItem>> = emptyMap(),
    val loadingDeliveriesWebhookIds: Set<String> = emptySet(),
    val ciBuilds: List<OpsCiBuildWatchItem> = emptyList(),
    val searchQuery: String = "",
    val selectedHostId: String? = null,
    val requiresHostSelection: Boolean = false,
    val isLoading: Boolean = false,
    val errorMessage: String? = null,
    val requiresWebLogin: Boolean = false,
    val partialWarnings: List<String> = emptyList(),
    val actionFeedback: String? = null,
    val isLocked: Boolean = false,
) {
    private val normalizedQuery: String get() = searchQuery.trim().lowercase(Locale.US)

    val filteredCronJobs: List<OpsCronJobItem>
        get() {
            if (isLocked) return emptyList()
            val q = normalizedQuery
            if (q.isEmpty()) return cronJobs
            return cronJobs.filter { job ->
                job.name.lowercase(Locale.US).contains(q) ||
                    job.cronExpr.lowercase(Locale.US).contains(q) ||
                    job.workspaceLabel.lowercase(Locale.US).contains(q) ||
                    job.agentDisplayName.lowercase(Locale.US).contains(q)
            }
        }

    val filteredWebhooks: List<OpsWebhookItem>
        get() {
            if (isLocked) return emptyList()
            val q = normalizedQuery
            if (q.isEmpty()) return webhooks
            return webhooks.filter { hook ->
                hook.name.lowercase(Locale.US).contains(q) ||
                    hook.slug.lowercase(Locale.US).contains(q) ||
                    hook.type.lowercase(Locale.US).contains(q) ||
                    hook.workspaceLabel.lowercase(Locale.US).contains(q)
            }
        }

    val filteredCiBuilds: List<OpsCiBuildWatchItem>
        get() {
            if (isLocked) return emptyList()
            val q = normalizedQuery
            if (q.isEmpty()) return ciBuilds
            return ciBuilds.filter { build ->
                build.repoName.lowercase(Locale.US).contains(q) ||
                    build.branch.lowercase(Locale.US).contains(q) ||
                    (build.primaryBuildKey?.lowercase(Locale.US)?.contains(q) == true) ||
                    build.chatTitle.lowercase(Locale.US).contains(q)
            }
        }
}

/**
 * Strictly memory-only store driving `NativeCronWebhooksScreen` (PA-408).
 * Zero disk persistence; clears all jobs, run history, webhooks, deliveries, and
 * CI build lists immediately on dismiss, App Lock, logout, or server switch.
 */
class NativeOpsConsoleStore(
    private val service: NativeOpsService,
    initialLocked: Boolean = false,
) {
    private val lock = Any()
    private val _state = MutableStateFlow(NativeOpsConsoleUiState(isLocked = initialLocked))
    val state: StateFlow<NativeOpsConsoleUiState> = _state.asStateFlow()
    val currentState: NativeOpsConsoleUiState get() = _state.value

    @Volatile
    private var isLocked: Boolean = initialLocked

    private var stateGeneration: Long = 0L

    fun updateSearchQuery(query: String) {
        synchronized(lock) {
            if (isLocked) return
            _state.value = _state.value.copy(searchQuery = query)
        }
    }

    fun clearActionFeedback() {
        synchronized(lock) {
            _state.value = _state.value.copy(actionFeedback = null)
        }
    }

    fun clearAll(resetSelectedHost: Boolean = true) {
        synchronized(lock) {
            clearLocked(resetSelectedHost = resetSelectedHost)
        }
    }

    fun setLocked(locked: Boolean) {
        synchronized(lock) {
            isLocked = locked
            if (locked) {
                clearLocked(resetSelectedHost = true)
            } else {
                _state.value = _state.value.copy(isLocked = false)
            }
        }
    }

    fun setAuthenticated(authenticated: Boolean) {
        if (!authenticated) {
            clearAll(resetSelectedHost = true)
        } else {
            synchronized(lock) {
                if (!isLocked) {
                    _state.value = _state.value.copy(requiresWebLogin = false)
                }
            }
        }
    }

    fun handleServerSwitched() = clearAll(resetSelectedHost = true)

    fun handleServerDeleted() = clearAll(resetSelectedHost = true)

    private fun clearLocked(resetSelectedHost: Boolean) {
        stateGeneration += 1L
        val keepHost = if (resetSelectedHost) null else _state.value.selectedHostId
        _state.value = NativeOpsConsoleUiState(
            selectedHostId = keepHost,
            isLocked = isLocked,
        )
    }

    suspend fun refresh(profile: ServerProfile?, hostId: String?) {
        if (!AppLockPolicy.allowsOpsConsolePresentation(isLocked = isLocked)) {
            clearAll()
            return
        }
        if (profile == null) {
            synchronized(lock) {
                clearLocked(resetSelectedHost = false)
                _state.value = _state.value.copy(errorMessage = NativeOpsError.NotConfigured.userMessage)
            }
            return
        }

        val effectiveHostId = hostId?.trim()?.ifEmpty { null }
        val needsHost = requiresHostSelection(profile = profile, hostId = effectiveHostId)

        val capturedGen = synchronized(lock) {
            if (!AppLockPolicy.allowsOpsConsolePresentation(isLocked = isLocked)) {
                clearLocked(resetSelectedHost = false)
                return
            }
            val hostChanged = _state.value.selectedHostId != effectiveHostId
            stateGeneration += 1L
            _state.value = _state.value.copy(
                selectedHostId = effectiveHostId,
                requiresHostSelection = needsHost,
                isLoading = true,
                errorMessage = null,
                requiresWebLogin = false,
                partialWarnings = emptyList(),
                cronJobs = if (needsHost || hostChanged) emptyList() else _state.value.cronJobs,
                runsByJobId = if (needsHost || hostChanged) emptyMap() else _state.value.runsByJobId,
                webhooks = if (needsHost || hostChanged) emptyList() else _state.value.webhooks,
                deliveriesByWebhookId = if (needsHost || hostChanged) emptyMap() else _state.value.deliveriesByWebhookId,
            )
            stateGeneration
        }

        if (needsHost) {
            // Never hit Hub-local `/api/cron/jobs` or `/api/webhooks` when no backend host is selected;
            // still refresh Hub-aggregate CI builds.
            val buildsOutcome = runCatchingCancellable {
                service.fetchCiBuilds(profile = profile, hostId = null)
            }
            synchronized(lock) {
                if (stateGeneration != capturedGen || isLocked) return
                buildsOutcome.fold(
                    onSuccess = { items ->
                        _state.value = _state.value.copy(
                            ciBuilds = items,
                            errorMessage = null,
                            requiresWebLogin = false,
                            isLoading = false,
                        )
                    },
                    onFailure = { err ->
                        _state.value = _state.value.copy(
                            ciBuilds = emptyList(),
                            errorMessage = "CI builds: ${errorMessageFor(err)}",
                            requiresWebLogin = err is NativeOpsError.SignedOut,
                            isLoading = false,
                        )
                    },
                )
            }
            return
        }

        val (jobsOutcome, hooksOutcome, buildsOutcome) = coroutineScope {
            val jobsDeferred = async {
                runCatchingCancellable { service.fetchCronJobs(profile = profile, hostId = effectiveHostId) }
            }
            val hooksDeferred = async {
                runCatchingCancellable { service.fetchWebhooks(profile = profile, hostId = effectiveHostId) }
            }
            val buildsDeferred = async {
                runCatchingCancellable { service.fetchCiBuilds(profile = profile, hostId = effectiveHostId) }
            }
            Triple(jobsDeferred.await(), hooksDeferred.await(), buildsDeferred.await())
        }

        synchronized(lock) {
            if (stateGeneration != capturedGen || isLocked) return
            val warnings = ArrayList<String>(3)
            var anySucceeded = false
            var sawSignedOut = false

            val jobs = jobsOutcome.fold(
                onSuccess = { anySucceeded = true; it },
                onFailure = { err ->
                    if (err is NativeOpsError.SignedOut) sawSignedOut = true
                    warnings.add("Cron jobs: ${errorMessageFor(err)}")
                    emptyList()
                },
            )
            val hooks = hooksOutcome.fold(
                onSuccess = { anySucceeded = true; it },
                onFailure = { err ->
                    if (err is NativeOpsError.SignedOut) sawSignedOut = true
                    warnings.add("Webhooks: ${errorMessageFor(err)}")
                    emptyList()
                },
            )
            val builds = buildsOutcome.fold(
                onSuccess = { anySucceeded = true; it },
                onFailure = { err ->
                    if (err is NativeOpsError.SignedOut) sawSignedOut = true
                    warnings.add("CI builds: ${errorMessageFor(err)}")
                    emptyList()
                },
            )

            _state.value = _state.value.copy(
                cronJobs = jobs,
                webhooks = hooks,
                ciBuilds = builds,
                isLoading = false,
                requiresWebLogin = !anySucceeded && sawSignedOut,
                errorMessage = if (!anySucceeded) warnings.firstOrNull() else null,
                partialWarnings = if (!anySucceeded) warnings.drop(1) else warnings,
            )
        }
    }

    suspend fun loadRuns(jobId: String, profile: ServerProfile?) {
        if (!AppLockPolicy.allowsOpsConsolePresentation(isLocked = isLocked) || profile == null) return
        val (capturedGen, hostId) = synchronized(lock) {
            val host = _state.value.selectedHostId
            if (!AppLockPolicy.allowsOpsConsolePresentation(isLocked = isLocked) ||
                requiresHostSelection(profile = profile, hostId = host)
            ) {
                return
            }
            _state.value = _state.value.copy(loadingRunsJobIds = _state.value.loadingRunsJobIds + jobId)
            stateGeneration to host
        }
        try {
            val runs = service.fetchCronJobRuns(
                profile = profile,
                hostId = hostId,
                jobId = jobId,
                limit = 25,
            )
            synchronized(lock) {
                if (stateGeneration != capturedGen || isLocked) return
                _state.value = _state.value.copy(
                    runsByJobId = _state.value.runsByJobId + (jobId to runs),
                    loadingRunsJobIds = _state.value.loadingRunsJobIds - jobId,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            synchronized(lock) {
                if (stateGeneration != capturedGen || isLocked) return
                _state.value = _state.value.copy(
                    loadingRunsJobIds = _state.value.loadingRunsJobIds - jobId,
                    actionFeedback = "Could not load run history: ${errorMessageFor(err)}",
                )
            }
        }
    }

    suspend fun loadDeliveries(webhookId: String, profile: ServerProfile?) {
        if (!AppLockPolicy.allowsOpsConsolePresentation(isLocked = isLocked) || profile == null) return
        val (capturedGen, hostId) = synchronized(lock) {
            val host = _state.value.selectedHostId
            if (!AppLockPolicy.allowsOpsConsolePresentation(isLocked = isLocked) ||
                requiresHostSelection(profile = profile, hostId = host)
            ) {
                return
            }
            _state.value = _state.value.copy(
                loadingDeliveriesWebhookIds = _state.value.loadingDeliveriesWebhookIds + webhookId,
            )
            stateGeneration to host
        }
        try {
            val deliveries = service.fetchWebhookDeliveries(
                profile = profile,
                hostId = hostId,
                webhookId = webhookId,
                limit = 20,
            )
            synchronized(lock) {
                if (stateGeneration != capturedGen || isLocked) return
                _state.value = _state.value.copy(
                    deliveriesByWebhookId = _state.value.deliveriesByWebhookId + (webhookId to deliveries),
                    loadingDeliveriesWebhookIds = _state.value.loadingDeliveriesWebhookIds - webhookId,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            synchronized(lock) {
                if (stateGeneration != capturedGen || isLocked) return
                _state.value = _state.value.copy(
                    loadingDeliveriesWebhookIds = _state.value.loadingDeliveriesWebhookIds - webhookId,
                    actionFeedback = "Could not load deliveries: ${errorMessageFor(err)}",
                )
            }
        }
    }

    /**
     * Pauses or resumes a scheduled job via `PATCH [/h/<hostId>]/api/cron/jobs/:id`
     * with strictly `{"enabled": enabled}` — never mutating `skipPermissions`.
     */
    suspend fun toggleCronJobEnabled(
        jobId: String,
        enabled: Boolean,
        profile: ServerProfile?,
    ): Boolean {
        if (!AppLockPolicy.allowsOpsMutation(isLocked = isLocked) || profile == null) return false
        val (capturedGen, hostId) = synchronized(lock) {
            val host = _state.value.selectedHostId
            if (!AppLockPolicy.allowsOpsMutation(isLocked = isLocked) ||
                requiresHostSelection(profile = profile, hostId = host)
            ) {
                return false
            }
            _state.value = _state.value.copy(mutatingJobIds = _state.value.mutatingJobIds + jobId)
            stateGeneration to host
        }
        return try {
            val updated = service.setCronJobEnabled(
                profile = profile,
                hostId = hostId,
                jobId = jobId,
                enabled = enabled,
            )
            synchronized(lock) {
                if (stateGeneration != capturedGen || isLocked) return false
                val updatedList = _state.value.cronJobs.map { if (it.id == jobId) updated else it }
                _state.value = _state.value.copy(
                    cronJobs = updatedList,
                    mutatingJobIds = _state.value.mutatingJobIds - jobId,
                    actionFeedback = if (updated.enabled) {
                        "Resumed \"${updated.name}\"."
                    } else {
                        "Paused \"${updated.name}\"."
                    },
                )
            }
            true
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            synchronized(lock) {
                if (stateGeneration != capturedGen || isLocked) return false
                _state.value = _state.value.copy(
                    mutatingJobIds = _state.value.mutatingJobIds - jobId,
                    actionFeedback = errorMessageFor(err),
                )
            }
            false
        }
    }

    /**
     * Triggers an immediate manual run via `POST [/h/<hostId>]/api/cron/jobs/:id/run`.
     * Strictly refuses unless `explicitUserConfirmed == true` and unlocked.
     */
    suspend fun triggerManualCronRun(
        jobId: String,
        explicitUserConfirmed: Boolean,
        profile: ServerProfile?,
    ): OpsCronRunItem? {
        if (!explicitUserConfirmed ||
            !AppLockPolicy.allowsOpsMutation(isLocked = isLocked) ||
            profile == null
        ) {
            return null
        }
        val (capturedGen, hostId) = synchronized(lock) {
            val host = _state.value.selectedHostId
            if (!AppLockPolicy.allowsOpsMutation(isLocked = isLocked) ||
                requiresHostSelection(profile = profile, hostId = host)
            ) {
                return null
            }
            _state.value = _state.value.copy(mutatingJobIds = _state.value.mutatingJobIds + jobId)
            stateGeneration to host
        }
        return try {
            val run = service.triggerCronJobRun(
                profile = profile,
                hostId = hostId,
                jobId = jobId,
            )
            synchronized(lock) {
                if (stateGeneration != capturedGen || isLocked) return null
                val existing = _state.value.runsByJobId[jobId].orEmpty().filterNot { it.id == run.id }
                _state.value = _state.value.copy(
                    runsByJobId = _state.value.runsByJobId + (jobId to (listOf(run) + existing)),
                    mutatingJobIds = _state.value.mutatingJobIds - jobId,
                    actionFeedback = "Triggered \"${run.jobName.ifBlank { jobId }}\" (${run.status}).",
                )
            }
            run
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: Exception) {
            synchronized(lock) {
                if (stateGeneration != capturedGen || isLocked) return null
                _state.value = _state.value.copy(
                    mutatingJobIds = _state.value.mutatingJobIds - jobId,
                    actionFeedback = errorMessageFor(err),
                )
            }
            null
        }
    }

    private suspend fun <T> runCatchingCancellable(block: suspend () -> T): Result<T> = try {
        Result.success(block())
    } catch (ce: CancellationException) {
        throw ce
    } catch (t: Throwable) {
        Result.failure(t)
    }

    private fun errorMessageFor(err: Throwable): String =
        (err as? NativeOpsError)?.userMessage
            ?: err.message?.ifBlank { null }
            ?: "Unexpected error."

    companion object {
        /**
         * Hub profiles do not host per-machine cron jobs or webhooks directly;
         * require an explicit backend host ID before querying or mutating them.
         */
        fun requiresHostSelection(profile: ServerProfile?, hostId: String?): Boolean {
            if (profile == null || profile.kind != ServerKind.HUB) return false
            return hostId?.trim().isNullOrEmpty()
        }
    }
}
