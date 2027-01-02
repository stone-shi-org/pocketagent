package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import java.io.IOException
import java.util.Locale

// ---- Native Agent Mission Control / Kanban Models (PA-406, mirroring iOS PA-393, Strictly In-Memory) ----

/** The three Kanban columns rendered by `NativeMissionControlScreen`. */
enum class MissionControlColumn(
    val wireValue: String,
    val title: String,
    val compactTitle: String,
    val subtitle: String,
) {
    NEEDS_YOU("needsYou", "Needs You", "Needs You", "Pending tool approvals — pinned at top"),
    RUNNING("running", "Running", "Running", "Active turns & live work"),
    IDLE_RECENT("idleRecent", "Idle / Recent", "Idle", "Unread replies, live idle & recent"),
}

enum class MissionControlCardKind(val wireValue: String, val shortLabel: String) {
    CODING_SESSION("codingSession", "Coding"),
    TERMINAL_SESSION("terminalSession", "Terminal"),
    POCKET_AGENT("pocketAgent", "Pocket Agent");

    val approvalAgentKind: NativeApprovalAgentKind
        get() = if (this == POCKET_AGENT) NativeApprovalAgentKind.POCKET else NativeApprovalAgentKind.CODING
}

sealed class MissionControlError(val userMessage: String) : IOException(userMessage) {
    data object AppLocked : MissionControlError("Unlock PocketAgent to view Agent Mission Control.")
    data object NotConfigured : MissionControlError("No PocketAgent server is configured.")
    data object Unauthorized : MissionControlError("Sign in required to load active agents.")
    data object CrossOriginRedirectRefused :
        MissionControlError("Refused an unexpected cross-origin redirect from the server.")

    data class ServerError(val statusCode: Int, val detail: String = "") :
        MissionControlError(detail.ifBlank { "Server returned HTTP $statusCode." })

    data class NetworkError(val detail: String = "") :
        MissionControlError(detail.ifBlank { "Could not reach your PocketAgent server." })
}

/**
 * One card on the 120 Hz Native Mission Control Kanban board (coding agent session,
 * raw PTY terminal session, or Pocket Agent chat). Strictly memory-only.
 */
data class MissionControlCard(
    val kind: MissionControlCardKind,
    val itemId: String,
    val hostId: String? = null,
    val hostLabel: String? = null,
    val title: String,
    val agentId: String? = null,
    val agentDisplayName: String,
    val projectName: String? = null,
    val workspaceLabel: String = "",
    val gitBranch: String? = null,
    val cwd: String? = null,
    val model: String? = null,
    val transport: FleetSessionTransport? = null,
    val isLive: Boolean = true,
    val isBusy: Boolean = false,
    val isResuming: Boolean = false,
    val busySinceMs: Long? = null,
    val updatedAtMs: Long = 0L,
    val awaitingApproval: Boolean = false,
    val pendingApprovalsCount: Int = 0,
    val pendingApprovalId: String? = null,
    val pendingBrowserHelpId: String? = null,
    val pendingBrowserId: String? = null,
    val pendingBrowserHelpReason: String? = null,
    val approvalToolName: String? = null,
    val approvalInputPreview: String? = null,
    /**
     * Fail-closed (`false` by default): inline Allow is strictly disabled unless
     * full approval tool/input details were loaded and are not truncated/questions.
     */
    val isApprovalPreviewLoaded: Boolean = false,
    val isApprovalInputTruncated: Boolean = false,
    val approvalInputTotalChars: Int? = null,
    val approvalHasQuestions: Boolean = false,
    val unread: Boolean = false,
    val pinned: Boolean = false,
    val adopted: Boolean = false,
    val skipPermissionsEnabled: Boolean = false,
) {
    val id: String = "${hostId ?: "local"}:${kind.wireValue}:$itemId"
    val effectiveAwaitingApproval: Boolean = awaitingApproval || pendingApprovalsCount > 0
    val effectivePendingApprovalsCount: Int = maxOf(pendingApprovalsCount, if (effectiveAwaitingApproval) 1 else 0)

    val displayTitle: String
        get() = title.trim().ifEmpty { agentDisplayName }

    /**
     * Canonical Kanban bucket:
     * 1. [MissionControlColumn.NEEDS_YOU] — any pending approval (always highest priority)
     * 2. [MissionControlColumn.RUNNING] — actively mid-turn or resuming
     * 3. [MissionControlColumn.IDLE_RECENT] — unread finished turns, live idle sessions, and recent chats
     */
    val column: MissionControlColumn
        get() = when {
            effectiveAwaitingApproval -> MissionControlColumn.NEEDS_YOU
            isBusy || isResuming -> MissionControlColumn.RUNNING
            else -> MissionControlColumn.IDLE_RECENT
        }

    val fullWebHashRoute: String
        get() = when (kind) {
            MissionControlCardKind.CODING_SESSION,
            MissionControlCardKind.TERMINAL_SESSION,
            -> FastPathRouteBuilder.sessionHash(sessionId = itemId, hostId = hostId)
            MissionControlCardKind.POCKET_AGENT ->
                FastPathRouteBuilder.plannerChatHash(chatId = itemId, hostId = hostId)
        }

    val canDecideDirectly: Boolean
        get() = effectiveAwaitingApproval && !pendingApprovalId.isNullOrBlank()

    val isBrowserHelpPending: Boolean
        get() = pendingBrowserId != null && NativeBrowserIdValidator.isValid(pendingBrowserId)

    val browserOpenRequest: NativeBrowserOpenRequest?
        get() {
            val bid = pendingBrowserId?.takeIf { NativeBrowserIdValidator.isValid(it) } ?: return null
            return NativeBrowserOpenRequest(
                browserId = bid,
                hostId = hostId,
                hostLabel = hostLabel,
                label = displayTitle,
                initialHelpId = pendingBrowserHelpId,
                initialHelpReason = pendingBrowserHelpReason,
                initialChatId = if (kind == MissionControlCardKind.POCKET_AGENT) itemId else null,
                initialChatTitle = displayTitle,
            )
        }

    /**
     * Stable key binding UI expansion and approval decisions to the exact
     * `(card.id, pendingApprovalId)` pair so a background poll swapping in a new
     * approval resets expansion state and invalidates stale taps.
     */
    val approvalBindingKey: String?
        get() {
            val trimmed = pendingApprovalId?.trim().orEmpty()
            return if (trimmed.isEmpty()) null else "$id::$trimmed"
        }

    /**
     * True when the server/parser truncated the tool input (e.g. > 16 KiB) or
     * reported a larger total length than what is present in [approvalInputPreview].
     */
    val hasHiddenOrTruncatedInput: Boolean
        get() {
            if (isApprovalInputTruncated) return true
            val total = approvalInputTotalChars
            if (total != null && total > (approvalInputPreview?.length ?: 0)) return true
            return false
        }

    val approvalInputLineCount: Int
        get() {
            val preview = approvalInputPreview
            if (preview.isNullOrEmpty()) return 0
            return preview.replace("\r\n", "\n").replace('\r', '\n').count { it == '\n' } + 1
        }

    /**
     * True when the approval preview is long or multi-line enough that the collapsed
     * card hides part of it. The user must expand the card's scrollable full-input
     * view (`isInputExpanded == true`) before inline Allow unlocks.
     */
    val approvalPreviewNeedsExpansion: Boolean
        get() {
            val preview = approvalInputPreview
            if (preview.isNullOrEmpty()) return false
            return preview.length > COLLAPSED_PREVIEW_MAX_CHARS ||
                approvalInputLineCount > COLLAPSED_PREVIEW_MAX_LINES
        }

    /**
     * Strict fail-closed safety invariant: never allows inline Approve without loaded,
     * complete, non-question, fully visible approval details.
     */
    fun allowsInlineApproval(isInputExpanded: Boolean = false): Boolean {
        if (!canDecideDirectly ||
            !isApprovalPreviewLoaded ||
            approvalHasQuestions ||
            hasHiddenOrTruncatedInput
        ) {
            return false
        }
        return if (approvalPreviewNeedsExpansion) isInputExpanded else true
    }

    val decisionTarget: ApprovalDecisionTarget?
        get() {
            val approvalId = pendingApprovalId?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            return when (kind) {
                MissionControlCardKind.CODING_SESSION,
                MissionControlCardKind.TERMINAL_SESSION,
                -> ApprovalDecisionTarget.Session(
                    sessionId = itemId,
                    approvalId = approvalId,
                    hostId = hostId,
                )

                MissionControlCardKind.POCKET_AGENT -> ApprovalDecisionTarget.Planner(
                    chatId = itemId,
                    approvalId = approvalId,
                    hostId = hostId,
                )
            }
        }

    val canStop: Boolean
        get() = when (kind) {
            MissionControlCardKind.CODING_SESSION,
            MissionControlCardKind.TERMINAL_SESSION,
            -> isLive
            MissionControlCardKind.POCKET_AGENT -> isBusy || effectiveAwaitingApproval
        }

    val stopVerb: String
        get() = when {
            kind == MissionControlCardKind.TERMINAL_SESSION && adopted -> "Detach"
            kind == MissionControlCardKind.POCKET_AGENT -> "Interrupt"
            else -> "Stop"
        }

    val nativeChatTarget: FastPathTargetSelection?
        get() = when (kind) {
            MissionControlCardKind.CODING_SESSION -> FastPathTargetSelection.CodingSession(
                sessionId = itemId,
                hostId = hostId,
                title = displayTitle,
                agentDisplayName = agentDisplayName,
                cwd = cwd,
                isLive = isLive,
                skipPermissionsEnabled = skipPermissionsEnabled,
            )

            MissionControlCardKind.POCKET_AGENT -> FastPathTargetSelection.PlannerChat(
                chatId = itemId,
                hostId = hostId,
                title = displayTitle,
                workspaceName = agentDisplayName,
                skipToolApprovalsEnabled = skipPermissionsEnabled,
            )

            MissionControlCardKind.TERMINAL_SESSION -> null
        }

    val nativeTerminalTarget: FastPathTargetSelection?
        get() = if (kind == MissionControlCardKind.TERMINAL_SESSION) {
            FastPathTargetSelection.TerminalSession(
                sessionId = itemId,
                hostId = hostId,
                title = displayTitle,
                agentDisplayName = agentDisplayName,
                cwd = cwd,
                isLive = isLive,
                adopted = adopted,
                skipPermissionsEnabled = skipPermissionsEnabled,
            )
        } else {
            null
        }

    val diffViewerRequest: DiffViewerOpenRequest?
        get() {
            if (!NativeChromeValidator.isValidOpaqueId(itemId)) return null
            val safeHost = hostId?.takeIf { NativeChromeValidator.isValidOpaqueId(it) }
            return when (kind) {
                MissionControlCardKind.CODING_SESSION -> DiffViewerOpenRequest(
                    sessionId = itemId,
                    hostId = safeHost,
                    kind = DiffViewerTargetKind.SESSION,
                    initialTab = DiffViewerTab.DIFF,
                    transport = DiffViewerSessionTransport.STRUCTURED,
                )

                MissionControlCardKind.TERMINAL_SESSION -> DiffViewerOpenRequest(
                    sessionId = itemId,
                    hostId = safeHost,
                    kind = DiffViewerTargetKind.SESSION,
                    initialTab = DiffViewerTab.DIFF,
                    transport = DiffViewerSessionTransport.TERMINAL,
                )

                MissionControlCardKind.POCKET_AGENT -> DiffViewerOpenRequest(
                    sessionId = itemId,
                    hostId = safeHost,
                    kind = DiffViewerTargetKind.PLANNER_CHAT,
                    initialTab = DiffViewerTab.ARTIFACTS,
                )
            }
        }

    fun formattedElapsed(nowMs: Long = System.currentTimeMillis()): String? {
        val since = busySinceMs ?: return null
        if (since <= 0L) return null
        val deltaSec = maxOf(0L, (nowMs - since) / 1000L)
        if (deltaSec < 60L) return "${deltaSec}s"
        val mins = deltaSec / 60L
        val remSec = deltaSec % 60L
        if (mins < 60L) return String.format(Locale.US, "%dm %02ds", mins, remSec)
        val hours = mins / 60L
        val remMin = mins % 60L
        if (hours < 24L) return String.format(Locale.US, "%dh %02dm", hours, remMin)
        return "${hours / 24L}d ${hours % 24L}h"
    }

    fun formattedRelativeUpdated(nowMs: Long = System.currentTimeMillis()): String? {
        if (updatedAtMs <= 0L) return null
        val deltaSec = maxOf(0L, (nowMs - updatedAtMs) / 1000L)
        if (deltaSec < 60L) return "just now"
        if (deltaSec < 3600L) return "${deltaSec / 60L}m ago"
        if (deltaSec < 86_400L) return "${deltaSec / 3600L}h ago"
        return "${deltaSec / 86_400L}d ago"
    }

    companion object {
        const val COLLAPSED_PREVIEW_MAX_CHARS: Int = 120
        const val COLLAPSED_PREVIEW_MAX_LINES: Int = 3
    }
}

data class MissionControlSnapshot(
    val hosts: List<FleetHostItem> = emptyList(),
    val cards: List<MissionControlCard> = emptyList(),
    val partialWarnings: List<String> = emptyList(),
    val refreshedAtMs: Long = System.currentTimeMillis(),
)

// ---- Pure Bucketing & Filtering Engine ----

data class MissionControlBuckets(
    val needsYou: List<MissionControlCard> = emptyList(),
    val running: List<MissionControlCard> = emptyList(),
    val idleRecent: List<MissionControlCard> = emptyList(),
) {
    fun cardsFor(column: MissionControlColumn): List<MissionControlCard> = when (column) {
        MissionControlColumn.NEEDS_YOU -> needsYou
        MissionControlColumn.RUNNING -> running
        MissionControlColumn.IDLE_RECENT -> idleRecent
    }

    val totalCount: Int
        get() = needsYou.size + running.size + idleRecent.size

    val preferredInitialColumn: MissionControlColumn
        get() = when {
            needsYou.isNotEmpty() -> MissionControlColumn.NEEDS_YOU
            running.isNotEmpty() -> MissionControlColumn.RUNNING
            else -> MissionControlColumn.IDLE_RECENT
        }
}

object MissionControlBucketer {
    const val MAX_IDLE_RECENT_CARDS: Int = 30

    fun bucket(
        cards: List<MissionControlCard>,
        hostFilterId: String? = null,
        searchQuery: String = "",
        includeTerminals: Boolean = true,
    ): MissionControlBuckets {
        val trimmedQuery = searchQuery.trim().lowercase(Locale.US)
        val trimmedHost = hostFilterId?.trim().orEmpty()

        val filtered = cards.filter { card ->
            if (!includeTerminals && card.kind == MissionControlCardKind.TERMINAL_SESSION) return@filter false
            if (trimmedHost.isNotEmpty() && card.hostId != trimmedHost) return@filter false
            if (trimmedQuery.isNotEmpty()) {
                val haystack = listOf(
                    card.displayTitle,
                    card.agentDisplayName,
                    card.projectName.orEmpty(),
                    card.workspaceLabel,
                    card.gitBranch.orEmpty(),
                    card.model.orEmpty(),
                    card.hostLabel.orEmpty(),
                    card.approvalToolName.orEmpty(),
                ).joinToString(" ").lowercase(Locale.US)
                if (!haystack.contains(trimmedQuery)) return@filter false
            }
            true
        }

        val needsYou = mutableListOf<MissionControlCard>()
        val running = mutableListOf<MissionControlCard>()
        val idleRecent = mutableListOf<MissionControlCard>()

        for (card in filtered) {
            when (card.column) {
                MissionControlColumn.NEEDS_YOU -> needsYou.add(card)
                MissionControlColumn.RUNNING -> running.add(card)
                MissionControlColumn.IDLE_RECENT -> idleRecent.add(card)
            }
        }

        needsYou.sortWith(
            compareByDescending<MissionControlCard> { it.pinned }
                .thenByDescending { it.effectivePendingApprovalsCount }
                .thenByDescending { it.updatedAtMs },
        )

        running.sortWith(
            compareByDescending<MissionControlCard> { it.pinned }
                .thenByDescending { it.busySinceMs ?: it.updatedAtMs },
        )

        idleRecent.sortWith(
            compareByDescending<MissionControlCard> { it.unread }
                .thenByDescending { it.pinned }
                .thenByDescending { it.isLive }
                .thenByDescending { it.updatedAtMs },
        )

        return MissionControlBuckets(
            needsYou = needsYou,
            running = running,
            idleRecent = if (idleRecent.size > MAX_IDLE_RECENT_CARDS) {
                idleRecent.take(MAX_IDLE_RECENT_CARDS)
            } else {
                idleRecent
            },
        )
    }
}

// ---- Service Contract & Multi-Host Authenticated Client ----

interface NativeMissionControlService {
    suspend fun fetchBoardSnapshot(
        profile: ServerProfile,
        knownHosts: List<FleetHostItem> = emptyList(),
    ): MissionControlSnapshot

    suspend fun resolveApproval(
        profile: ServerProfile,
        card: MissionControlCard,
        expectedApprovalId: String,
        allow: Boolean,
    ): AttentionApprovalActionOutcome

    suspend fun stopCard(
        profile: ServerProfile,
        card: MissionControlCard,
    )
}

@Serializable
private data class MissionHubHostsDto(val hosts: List<EntryDto> = emptyList()) {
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
private data class MissionSessionsDto(val sessions: List<SessionDto> = emptyList()) {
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
        val resuming: Boolean? = null,
        val createdAt: Long? = null,
        val startedAt: Long? = null,
        val lastTurnEndedAt: Long? = null,
        val lastActivityAt: Long? = null,
        val pendingApprovalsCount: Int? = null,
        val pendingApprovalId: String? = null,
        val unread: Boolean? = null,
        val skipPermissionsEnabled: Boolean? = null,
        val model: String? = null,
        val adopted: Boolean? = null,
        val adoptTargetId: String? = null,
        val gitBranch: String? = null,
        val cronJobId: String? = null,
        val plannerChatId: String? = null,
    )
}

@Serializable
private data class MissionPlannerChatsDto(val chats: List<ChatDto> = emptyList()) {
    @Serializable
    data class ChatDto(
        val id: String,
        val parentChatId: String? = null,
        val cronJobId: String? = null,
        val workspaceId: String? = null,
        val workspaceName: String? = null,
        val title: String? = null,
        val lastModelId: String? = null,
        val createdAt: Long? = null,
        val lastActivityAt: Long? = null,
        val skipToolApprovalsEnabled: Boolean? = null,
        val busy: Boolean? = null,
        val awaitingApproval: Boolean? = null,
        val pendingApprovalId: String? = null,
        val unread: Boolean? = null,
        val pinned: Boolean? = null,
    )
}

@Serializable
private data class MissionProjectsDto(val projects: List<ProjectDto> = emptyList()) {
    @Serializable
    data class ChatDto(
        val sessionId: String? = null,
        val conversationId: String? = null,
        val pinned: Boolean? = null,
    )

    @Serializable
    data class ProjectDto(
        val cwd: String,
        val name: String,
        val gitBranch: String? = null,
        val chats: List<ChatDto>? = null,
        val worktrees: List<ProjectDto>? = null,
    )
}

@Serializable
private data class MissionPlannerModelsDto(val models: List<ModelDto> = emptyList()) {
    @Serializable
    data class ModelDto(
        val id: String,
        val modelId: String? = null,
        val label: String? = null,
    )
}

private data class HostFetchOutcome(
    val cards: List<MissionControlCard>,
    val warnings: List<String>,
)

/**
 * Origin-scoped, cookie-authenticated Mission Control client supporting both
 * standalone servers and multi-host Hub fleets (`PA-406`, mirroring iOS PA-393).
 */
class NativeMissionControlClient(
    private val transport: HeadlessHttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) : NativeMissionControlService {

    private val json = Json { ignoreUnknownKeys = true; isLenient = true }

    override suspend fun fetchBoardSnapshot(
        profile: ServerProfile,
        knownHosts: List<FleetHostItem>,
    ): MissionControlSnapshot {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)

        var hosts = knownHosts
        val warnings = mutableListOf<String>()
        val targets: List<Pair<String?, String?>>

        if (profile.kind == ServerKind.HUB) {
            val hostsReq = NativeFleetRequestBuilder.hubHostsRequest(normalized, cookieHeader)
            if (hostsReq != null) {
                val resp = perform(hostsReq, originGuard)
                val decoded = runCatching {
                    json.decodeFromString<MissionHubHostsDto>(resp.body.toString(Charsets.UTF_8))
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
                } else {
                    warnings.add("Hub host list could not be decoded; some hosts may be missing.")
                }
            }
            val enabledHosts = hosts.filter { it.enabled }
            val allOnlineHosts = enabledHosts.filter { it.online }
            val offlineHosts = enabledHosts.filter { !it.online }
            val onlineHosts = allOnlineHosts.take(MAX_CONCURRENT_HUB_HOSTS)
            targets = onlineHosts.map { it.id to it.label }
            if (targets.isEmpty()) {
                return MissionControlSnapshot(
                    hosts = hosts,
                    cards = emptyList(),
                    partialWarnings = if (hosts.isEmpty()) warnings else warnings + "All Hub hosts are currently offline.",
                    refreshedAtMs = clockMs(),
                )
            }
            for (offline in offlineHosts) {
                warnings.add("${offline.label}: offline — pending approvals could not be checked.")
            }
            if (allOnlineHosts.size > MAX_CONCURRENT_HUB_HOSTS) {
                warnings.add(
                    "Showing $MAX_CONCURRENT_HUB_HOSTS of ${allOnlineHosts.size} online hosts; remaining hosts were not checked.",
                )
            }
        } else {
            targets = listOf(null to null)
        }

        val outcomes = coroutineScope {
            targets.map { (hostId, hostLabel) ->
                async {
                    fetchHostCards(
                        baseUrlString = normalized,
                        hostId = hostId,
                        hostLabel = hostLabel,
                        cookieHeader = cookieHeader,
                        originGuard = originGuard,
                    )
                }
            }.awaitAll()
        }

        val collectedCards = mutableListOf<MissionControlCard>()
        for (outcome in outcomes) {
            collectedCards.addAll(outcome.cards)
            warnings.addAll(outcome.warnings)
        }

        val enriched = enrichPendingApprovalCards(
            cards = collectedCards,
            baseUrlString = normalized,
            cookieHeader = cookieHeader,
            originGuard = originGuard,
        )

        if (profile.kind == ServerKind.HUB && hosts.isNotEmpty()) {
            val runningByHost = mutableMapOf<String, Int>()
            val approvalByHost = mutableMapOf<String, Int>()
            for (card in enriched) {
                val hid = card.hostId ?: continue
                when (card.column) {
                    MissionControlColumn.NEEDS_YOU ->
                        approvalByHost[hid] = (approvalByHost[hid] ?: 0) + card.effectivePendingApprovalsCount
                    MissionControlColumn.RUNNING ->
                        runningByHost[hid] = (runningByHost[hid] ?: 0) + 1
                    MissionControlColumn.IDLE_RECENT -> Unit
                }
            }
            hosts = hosts.map { h ->
                h.copy(
                    runningCount = runningByHost[h.id] ?: 0,
                    pendingApprovalsCount = approvalByHost[h.id] ?: 0,
                )
            }
        }

        return MissionControlSnapshot(
            hosts = hosts,
            cards = enriched,
            partialWarnings = warnings,
            refreshedAtMs = clockMs(),
        )
    }

    override suspend fun resolveApproval(
        profile: ServerProfile,
        card: MissionControlCard,
        expectedApprovalId: String,
        allow: Boolean,
    ): AttentionApprovalActionOutcome {
        val trimmedExpected = expectedApprovalId.trim()
        val approvalId = card.pendingApprovalId?.trim()
        val target = card.decisionTarget
        if (trimmedExpected.isEmpty() || approvalId == null || approvalId != trimmedExpected || target == null) {
            return AttentionApprovalActionOutcome.StaleGeneration
        }
        val normalized = try {
            ServerURLNormalizer.normalize(profile.urlString)
        } catch (_: Exception) {
            return AttentionApprovalActionOutcome.NeedsReauth
        }
        val originGuard = OriginGuard.fromUrlString(normalized)
            ?: return AttentionApprovalActionOutcome.NeedsReauth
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
            409 -> AttentionApprovalActionOutcome.RequiresInApp(card.fullWebHashRoute)
            else -> AttentionApprovalActionOutcome.Failed("Server returned HTTP $statusCode.")
        }
    }

    override suspend fun stopCard(
        profile: ServerProfile,
        card: MissionControlCard,
    ) {
        val (normalized, originGuard, cookieHeader) = authenticatedContext(profile)
        val req = when (card.kind) {
            MissionControlCardKind.CODING_SESSION,
            MissionControlCardKind.TERMINAL_SESSION,
            -> NativeFleetRequestBuilder.stopSessionRequest(
                baseUrlString = normalized,
                hostId = card.hostId,
                sessionId = card.itemId,
                cookieHeader = cookieHeader,
            )

            MissionControlCardKind.POCKET_AGENT -> NativeFleetRequestBuilder.interruptPlannerChatRequest(
                baseUrlString = normalized,
                hostId = card.hostId,
                chatId = card.itemId,
                cookieHeader = cookieHeader,
            )
        } ?: throw MissionControlError.NotConfigured
        perform(req, originGuard)
    }

    // ---- Internal Helpers ----

    private suspend fun fetchHostCards(
        baseUrlString: String,
        hostId: String?,
        hostLabel: String?,
        cookieHeader: String,
        originGuard: OriginGuard,
    ): HostFetchOutcome {
        val (sessions, chats, projects) = coroutineScope {
            val s = async { fetchOptional<MissionSessionsDto>(NativeFleetRequestBuilder.sessionsRequest(baseUrlString, hostId, cookieHeader), originGuard) }
            val c = async { fetchOptional<MissionPlannerChatsDto>(NativeFleetRequestBuilder.plannerChatsRequest(baseUrlString, hostId, cookieHeader), originGuard) }
            val p = async { fetchOptional<MissionProjectsDto>(NativeFleetRequestBuilder.projectsRequest(baseUrlString, hostId, cookieHeader), originGuard) }
            Triple(s.await(), c.await(), p.await())
        }

        val sourceLabel = hostLabel?.trim()?.takeIf { it.isNotEmpty() } ?: "Server"
        val hostWarnings = mutableListOf<String>()
        when {
            sessions == null && chats == null -> {
                return HostFetchOutcome(
                    cards = emptyList(),
                    warnings = listOf("$sourceLabel: could not fetch coding sessions or Pocket Agent chats."),
                )
            }
            sessions == null -> {
                hostWarnings.add("$sourceLabel: could not fetch coding sessions; pending approvals may be hidden.")
            }
            chats == null -> {
                hostWarnings.add("$sourceLabel: could not fetch Pocket Agent chats; pending approvals may be hidden.")
            }
        }

        val plannerModelLabels: Map<String, String> = if (chats?.chats?.any { !it.lastModelId.isNullOrBlank() } == true) {
            fetchOptional<MissionPlannerModelsDto>(
                NativeSessionLauncherRequestBuilder.plannerModelsRequest(baseUrlString, hostId, cookieHeader),
                originGuard,
            )?.models.orEmpty().mapNotNull { entry ->
                val display = entry.label?.trim()?.takeIf { it.isNotEmpty() }
                    ?: entry.modelId?.trim()?.takeIf { it.isNotEmpty() }
                    ?: return@mapNotNull null
                entry.id to display
            }.toMap()
        } else {
            emptyMap()
        }

        val projectContextByCwd = mutableMapOf<String, Pair<String, String?>>()
        val pinnedSessionIds = mutableSetOf<String>()
        val pinnedConversationIds = mutableSetOf<String>()
        projects?.projects?.let { indexProjects(it, projectContextByCwd, pinnedSessionIds, pinnedConversationIds) }

        val annotatedSessions = sessions?.sessions.orEmpty().map { row ->
            val isPinned = row.id in pinnedSessionIds ||
                (row.agentSessionId != null && row.agentSessionId in pinnedConversationIds)
            row to isPinned
        }
        val representativeSessions = NativeFleetClient.deduplicateByRepresentative(
            items = annotatedSessions,
            groupKey = { (row, _) ->
                NativeFleetClient.sessionGroupKey(
                    hostId = hostId,
                    conversationId = row.agentSessionId,
                    adopted = row.adopted ?: false,
                    adoptTargetId = row.adoptTargetId,
                )
            },
            isActive = { (row, _) ->
                NativeFleetClient.isActiveSessionStatus(row.status ?: "running", isResuming = row.resuming ?: false)
            },
            updatedAtMs = { (row, _) ->
                row.lastActivityAt ?: row.startedAt ?: row.createdAt ?: 0L
            },
            tieBreakerId = { (row, _) -> row.id },
            merge = { winner, group ->
                winner.first to (winner.second || group.any { it.second })
            },
        )

        val plannerChats = chats?.chats.orEmpty()
        val plannerChatById = plannerChats.associateBy { it.id }
        val scheduledPlannerChatIds = plannerChats.mapNotNull { chat ->
            var cur: MissionPlannerChatsDto.ChatDto? = chat
            val seen = mutableSetOf<String>()
            var isScheduled = false
            while (cur != null) {
                if (!cur.cronJobId.isNullOrBlank()) {
                    isScheduled = true
                    break
                }
                if (!seen.add(cur.id)) break
                val parentId = cur.parentChatId
                cur = if (!parentId.isNullOrEmpty()) plannerChatById[parentId] else null
            }
            if (isScheduled) chat.id else null
        }.toSet()

        val cards = mutableListOf<MissionControlCard>()

        representativeSessions.forEach { (row, isPinned) ->
            if (!row.cronJobId.isNullOrBlank()) return@forEach
            if (row.plannerChatId != null && row.plannerChatId in scheduledPlannerChatIds) return@forEach

            val status = row.status ?: "running"
            val isLive = status == "running" || status == "starting"
            val isResuming = row.resuming ?: false
            val transport = FleetSessionTransport.fromWire(row.transport) ?: FleetSessionTransport.STRUCTURED
            val isTerminal = transport == FleetSessionTransport.TERMINAL || row.agent == "shell" || (row.adopted ?: false)
            if (!isLive && !isResuming && isTerminal) return@forEach

            val cwd = row.cwd.orEmpty()
            val projCtx = projectContextByCwd[cwd]
            val pendingCount = maxOf(0, row.pendingApprovalsCount ?: 0)
            val isBusy = isLive && ((row.busy ?: false) || row.busySince != null || status == "starting")
            val busySince = if (isBusy) (row.busySince ?: row.startedAt ?: row.createdAt) else null
            val updatedAt = row.lastActivityAt ?: row.lastTurnEndedAt ?: row.startedAt ?: row.createdAt ?: 0L

            cards.add(
                MissionControlCard(
                    kind = if (isTerminal) MissionControlCardKind.TERMINAL_SESSION else MissionControlCardKind.CODING_SESSION,
                    itemId = row.id,
                    hostId = hostId,
                    hostLabel = hostLabel,
                    title = row.title ?: row.agentDisplayName ?: row.agent ?: "Session",
                    agentId = row.agent,
                    agentDisplayName = row.agentDisplayName ?: row.agent ?: "Agent",
                    projectName = projCtx?.first,
                    workspaceLabel = row.workspaceLabel.orEmpty(),
                    gitBranch = row.gitBranch ?: projCtx?.second,
                    cwd = cwd.ifEmpty { null },
                    model = row.model,
                    transport = transport,
                    isLive = isLive,
                    isBusy = isBusy,
                    isResuming = isResuming,
                    busySinceMs = busySince,
                    updatedAtMs = updatedAt,
                    awaitingApproval = pendingCount > 0,
                    pendingApprovalsCount = pendingCount,
                    pendingApprovalId = row.pendingApprovalId,
                    unread = row.unread ?: false,
                    pinned = isPinned,
                    adopted = row.adopted ?: false,
                    skipPermissionsEnabled = row.skipPermissionsEnabled ?: false,
                ),
            )
        }

        plannerChats.forEach { row ->
            if (row.id in scheduledPlannerChatIds) return@forEach

            val awaiting = row.awaitingApproval ?: false
            val busy = row.busy ?: false
            val unread = row.unread ?: false
            val updatedAt = row.lastActivityAt ?: row.createdAt ?: 0L

            val resolvedModel = resolvePocketModelBadge(row.lastModelId, plannerModelLabels)
            cards.add(
                MissionControlCard(
                    kind = MissionControlCardKind.POCKET_AGENT,
                    itemId = row.id,
                    hostId = hostId,
                    hostLabel = hostLabel,
                    title = row.title?.trim()?.takeIf { it.isNotEmpty() } ?: row.workspaceName ?: "Pocket Agent",
                    agentId = row.workspaceId,
                    agentDisplayName = row.workspaceName ?: "Pocket Agent",
                    projectName = row.workspaceName,
                    workspaceLabel = row.workspaceName ?: "Pocket Agent",
                    model = resolvedModel,
                    transport = null,
                    isLive = busy || awaiting || unread,
                    isBusy = busy,
                    busySinceMs = if (busy) updatedAt else null,
                    updatedAtMs = updatedAt,
                    awaitingApproval = awaiting,
                    pendingApprovalsCount = if (awaiting) 1 else 0,
                    pendingApprovalId = row.pendingApprovalId,
                    unread = unread,
                    pinned = row.pinned ?: false,
                    adopted = false,
                    skipPermissionsEnabled = row.skipToolApprovalsEnabled ?: false,
                ),
            )
        }

        return HostFetchOutcome(cards = cards, warnings = hostWarnings)
    }

    private suspend fun enrichPendingApprovalCards(
        cards: List<MissionControlCard>,
        baseUrlString: String,
        cookieHeader: String,
        originGuard: OriginGuard,
    ): List<MissionControlCard> {
        if (cards.isEmpty()) return cards
        val result = cards.toMutableList()
        var budget = MAX_APPROVAL_ENRICHMENTS

        for (idx in result.indices) {
            if (budget <= 0) break
            val card = result[idx]
            if (!card.effectiveAwaitingApproval || card.isApprovalPreviewLoaded) continue
            val expectedApprovalId = card.pendingApprovalId?.trim().orEmpty()
            // Pocket Agent `browser_help_request` sets `awaitingApproval == true` with
            // `pendingApprovalId == null`. Enrich from `/history` so Mission Control shows
            // an inline native browser takeover card (PA-412).
            if (expectedApprovalId.isEmpty()) {
                if (card.kind != MissionControlCardKind.POCKET_AGENT || card.pendingBrowserId != null) continue
                budget -= 1
                val histReq = NativeChatRequestBuilder.plannerHistoryRequest(
                    baseUrlString = baseUrlString,
                    hostId = card.hostId,
                    chatId = card.itemId,
                    cookieHeader = cookieHeader,
                )
                if (histReq != null) {
                    val help = try {
                        val resp = perform(histReq, originGuard)
                        val events = NativeChatEventParser.parseHistoryResponse(
                            resp.body.toString(Charsets.UTF_8),
                        )
                        findPendingBrowserHelpEvent(events)
                    } catch (ce: CancellationException) {
                        throw ce
                    } catch (_: Exception) {
                        null
                    }
                    if (help != null) {
                        result[idx] = card.copy(
                            pendingBrowserHelpId = help.id,
                            pendingBrowserId = help.browserId,
                            pendingBrowserHelpReason = help.reason,
                        )
                    }
                }
                continue
            }
            budget -= 1

            val matched: NativeChatApprovalRequest? = when (card.kind) {
                MissionControlCardKind.CODING_SESSION,
                MissionControlCardKind.TERMINAL_SESSION,
                -> {
                    val permReq = NativeChatRequestBuilder.sessionPermissionsRequest(
                        baseUrlString = baseUrlString,
                        hostId = card.hostId,
                        sessionId = card.itemId,
                        cookieHeader = cookieHeader,
                    )
                    if (permReq != null) {
                        try {
                            val resp = perform(permReq, originGuard)
                            val perms = NativeChatEventParser.parsePendingPermissionsResponse(
                                resp.body.toString(Charsets.UTF_8),
                            )
                            // Strict exact-ID match only: NEVER fall back to another pending request,
                            // or a preview from request B could be shown while approving request A.
                            perms.firstOrNull { it.id == expectedApprovalId }
                        } catch (ce: CancellationException) {
                            throw ce
                        } catch (_: Exception) {
                            null
                        }
                    } else {
                        null
                    }
                }

                MissionControlCardKind.POCKET_AGENT -> {
                    val histReq = NativeChatRequestBuilder.plannerHistoryRequest(
                        baseUrlString = baseUrlString,
                        hostId = card.hostId,
                        chatId = card.itemId,
                        cookieHeader = cookieHeader,
                    )
                    if (histReq != null) {
                        try {
                            val resp = perform(histReq, originGuard)
                            val events = NativeChatEventParser.parseHistoryResponse(
                                resp.body.toString(Charsets.UTF_8),
                            )
                            findPendingApproval(events, exactApprovalId = expectedApprovalId)
                        } catch (ce: CancellationException) {
                            throw ce
                        } catch (_: Exception) {
                            null
                        }
                    } else {
                        null
                    }
                }
            }

            if (matched != null && matched.id == expectedApprovalId) {
                result[idx] = card.copy(
                    pendingApprovalId = expectedApprovalId,
                    approvalToolName = matched.displayName ?: matched.toolName,
                    approvalInputPreview = matched.inputSummary,
                    isApprovalPreviewLoaded = true,
                    isApprovalInputTruncated = matched.isInputTruncated,
                    approvalInputTotalChars = matched.inputTotalChars,
                    approvalHasQuestions = matched.hasQuestions,
                )
            }
        }
        return result
    }

    private fun indexProjects(
        projects: List<MissionProjectsDto.ProjectDto>,
        contextByCwd: MutableMap<String, Pair<String, String?>>,
        pinnedSessionIds: MutableSet<String>,
        pinnedConversationIds: MutableSet<String>,
    ) {
        for (proj in projects) {
            contextByCwd[proj.cwd] = proj.name to proj.gitBranch
            proj.chats.orEmpty().filter { it.pinned == true }.forEach { chat ->
                chat.sessionId?.let { pinnedSessionIds.add(it) }
                chat.conversationId?.let { pinnedConversationIds.add(it) }
            }
            proj.worktrees?.let { indexProjects(it, contextByCwd, pinnedSessionIds, pinnedConversationIds) }
        }
    }

    private fun authenticatedContext(profile: ServerProfile): Triple<String, OriginGuard, String> {
        val normalized = try {
            ServerURLNormalizer.normalize(profile.urlString)
        } catch (_: Exception) {
            throw MissionControlError.NotConfigured
        }
        val originGuard = OriginGuard.fromUrlString(normalized) ?: throw MissionControlError.NotConfigured
        val cookieHeader = cookieHeaderProvider(originGuard.allowedOrigin)?.trim()
        if (cookieHeader.isNullOrEmpty()) {
            throw MissionControlError.Unauthorized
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
                HeadlessClientError.CrossOriginRedirectRefused -> MissionControlError.CrossOriginRedirectRefused
                HeadlessClientError.SignedOut -> MissionControlError.Unauthorized
                else -> MissionControlError.NetworkError(err.userMessage)
            }
        } catch (_: SameOriginRedirectException) {
            throw MissionControlError.CrossOriginRedirectRefused
        } catch (err: Exception) {
            throw MissionControlError.NetworkError(err.message.orEmpty())
        }

        if (resp.statusCode == 401) {
            throw MissionControlError.Unauthorized
        }
        if (resp.statusCode !in 200..299) {
            val msg = extractErrorMessage(resp.body) ?: "Server returned HTTP ${resp.statusCode}."
            throw MissionControlError.ServerError(resp.statusCode, msg)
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
        } catch (err: MissionControlError) {
            if (err == MissionControlError.Unauthorized ||
                err == MissionControlError.CrossOriginRedirectRefused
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

    companion object {
        const val MAX_CONCURRENT_HUB_HOSTS: Int = 12
        const val MAX_APPROVAL_ENRICHMENTS: Int = 8

        private val UUID_REGEX = Regex(
            "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
        )

        /**
         * Resolves a PA-148 `PlannerChat.lastModelId` (row UUID) to its display label from
         * `/api/planner/models`, suppressing raw UUIDs when the catalog entry is unavailable
         * so cards never display an opaque UUID as a model badge.
         */
        internal fun resolvePocketModelBadge(
            lastModelId: String?,
            labelsById: Map<String, String>,
        ): String? {
            val trimmed = lastModelId?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            labelsById[trimmed]?.let { return it }
            return if (UUID_REGEX.matches(trimmed)) null else trimmed
        }

        internal fun findPendingApproval(
            events: List<NativeChatEvent>,
            exactApprovalId: String,
        ): NativeChatApprovalRequest? {
            if (exactApprovalId.isEmpty()) return null
            val resolvedIds = mutableSetOf<String>()
            val pending = mutableListOf<NativeChatApprovalRequest>()
            for (event in events) {
                when (event) {
                    is NativeChatEvent.PermissionRequest -> pending.add(event.request)
                    is NativeChatEvent.PermissionResolved -> resolvedIds.add(event.id)
                    else -> Unit
                }
            }
            // Exact ID match only — never fall back to another pending request.
            return pending
                .filter { it.id !in resolvedIds }
                .lastOrNull { it.id == exactApprovalId }
        }
    }
}

// ---- Strictly In-Memory Store Driving `NativeMissionControlScreen` ----

data class NativeMissionControlUiState(
    val hosts: List<FleetHostItem> = emptyList(),
    val allCards: List<MissionControlCard> = emptyList(),
    val selectedHostFilterId: String? = null,
    val searchQuery: String = "",
    val includeTerminals: Boolean = true,
    val isLoading: Boolean = false,
    val hasLoadedOnce: Boolean = false,
    val lastRefreshFailed: Boolean = false,
    val errorMessage: String? = null,
    val partialWarnings: List<String> = emptyList(),
    val requiresWebLogin: Boolean = false,
    val lastRefreshedAtMs: Long? = null,
    val isLocked: Boolean = false,
    val inFlightCardIds: Set<String> = emptySet(),
) {
    /**
     * True while any host or list source (`/api/sessions`, `/api/planner/chats`) failed to
     * load, or the latest board refresh errored / requires login. Used to suppress the normal
     * "all clear / empty" copy so pending approvals on an unreachable source are never hidden.
     */
    val hasIncompleteSources: Boolean
        get() = partialWarnings.isNotEmpty() || lastRefreshFailed || requiresWebLogin
    val buckets: MissionControlBuckets
        get() = if (isLocked || !AppLockPolicy.allowsMissionControlPresentation(isLocked = isLocked)) {
            MissionControlBuckets()
        } else {
            MissionControlBucketer.bucket(
                cards = allCards,
                hostFilterId = selectedHostFilterId,
                searchQuery = searchQuery,
                includeTerminals = includeTerminals,
            )
        }

    val totalNeedsYouCount: Int
        get() = if (isLocked) 0 else allCards.count { it.column == MissionControlColumn.NEEDS_YOU }

    val totalRunningCount: Int
        get() = if (isLocked) 0 else allCards.count { it.column == MissionControlColumn.RUNNING }
}

class NativeMissionControlStore(
    private val service: NativeMissionControlService,
    initialLocked: Boolean = false,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) {
    private val lock = Any()
    private val _state = MutableStateFlow(NativeMissionControlUiState(isLocked = initialLocked))

    val state: StateFlow<NativeMissionControlUiState> = _state.asStateFlow()
    val currentState: NativeMissionControlUiState get() = _state.value

    @Volatile
    var onUnauthorized: (() -> Unit)? = null

    private var stateGeneration: Long = 0L
    private var activeRefreshToken: Long = 0L
    private var mutationVersion: Long = 0L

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
        activeRefreshToken += 1
        mutationVersion += 1
        _state.value = NativeMissionControlUiState(
            isLocked = locked,
            requiresWebLogin = requiresWebLogin,
            errorMessage = errorMessage,
        )
    }

    // ---- Filter Updates ----

    fun setSelectedHostFilterId(hostId: String?) = synchronized(lock) {
        if (_state.value.isLocked) return@synchronized
        _state.value = _state.value.copy(selectedHostFilterId = hostId?.trim()?.ifEmpty { null })
    }

    fun setSearchQuery(query: String) = synchronized(lock) {
        if (_state.value.isLocked) return@synchronized
        _state.value = _state.value.copy(searchQuery = query)
    }

    fun setIncludeTerminals(include: Boolean) = synchronized(lock) {
        if (_state.value.isLocked) return@synchronized
        _state.value = _state.value.copy(includeTerminals = include)
    }

    // ---- Refresh ----

    suspend fun refresh(
        profile: ServerProfile?,
        knownHosts: List<FleetHostItem> = emptyList(),
        silent: Boolean = false,
    ) {
        val (capturedGen, myToken, startMutationVersion, effectiveHosts) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsMissionControlPresentation(isLocked = cur.isLocked) ||
                !AppLockPolicy.allowsMissionControlNetworkActivity(isLocked = cur.isLocked) ||
                profile == null
            ) {
                clearLocked(cur.isLocked)
                return
            }
            activeRefreshToken += 1
            val token = activeRefreshToken
            val hostsToPass = knownHosts.ifEmpty { cur.hosts }
            _state.value = cur.copy(
                isLoading = if (!silent || !cur.hasLoadedOnce) true else cur.isLoading,
                errorMessage = null,
                requiresWebLogin = false,
            )
            RefreshGuard(stateGeneration, token, mutationVersion, hostsToPass)
        }

        try {
            val snapshot = service.fetchBoardSnapshot(profile = profile!!, knownHosts = effectiveHosts)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen) return
                if (activeRefreshToken != myToken) return
                if (mutationVersion != startMutationVersion) {
                    _state.value = cur.copy(isLoading = false)
                    return
                }
                val validFilter = cur.selectedHostFilterId?.takeIf { filter ->
                    snapshot.hosts.any { it.id == filter }
                }
                _state.value = cur.copy(
                    hosts = snapshot.hosts,
                    allCards = snapshot.cards,
                    partialWarnings = snapshot.partialWarnings,
                    selectedHostFilterId = validFilter,
                    hasLoadedOnce = true,
                    lastRefreshFailed = false,
                    lastRefreshedAtMs = snapshot.refreshedAtMs,
                    isLoading = false,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: MissionControlError) {
            val notifyUnauth = synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen || activeRefreshToken != myToken) return
                if (err == MissionControlError.Unauthorized) {
                    clearLocked(cur.isLocked, requiresWebLogin = true, errorMessage = err.userMessage)
                    true
                } else {
                    _state.value = cur.copy(
                        isLoading = false,
                        lastRefreshFailed = true,
                        errorMessage = err.userMessage,
                    )
                    false
                }
            }
            if (notifyUnauth) onUnauthorized?.invoke()
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != capturedGen || activeRefreshToken != myToken) return
                _state.value = cur.copy(
                    isLoading = false,
                    lastRefreshFailed = true,
                    errorMessage = err.message ?: "Refresh failed.",
                )
            }
        }
    }

    // ---- Explicit Human Actions (Never Auto-Approve, Always Confirm Stop) ----

    /**
     * Resolves a pending tool approval strictly on explicit human tap, bound to the
     * exact [expectedApprovalId] that was rendered on the card.
     *
     * Safety invariants:
     * - Zero timers; never auto-approves ([explicitUserAction] must be `true`).
     * - Refuses (reloads board, sends zero network action) if the card's current
     *   `pendingApprovalId` differs from [expectedApprovalId].
     * - Refuses inline Allow unless the full tool input was visible (`allowsInlineApproval(isInputExpanded)`).
     * - HTTP 409 returns [AttentionApprovalActionOutcome.RequiresInApp].
     */
    suspend fun resolveApproval(
        cardId: String,
        expectedApprovalId: String,
        allow: Boolean,
        explicitUserAction: Boolean,
        isInputExpanded: Boolean = false,
        profile: ServerProfile?,
    ): AttentionApprovalActionOutcome {
        if (!explicitUserAction) return AttentionApprovalActionOutcome.RequiresExplicitUserAction
        val trimmedExpectedId = expectedApprovalId.trim()
        if (trimmedExpectedId.isEmpty()) return AttentionApprovalActionOutcome.NotPending

        val precheck = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || !AppLockPolicy.allowsMissionControlApprovalDecision(isLocked = cur.isLocked)) {
                return AttentionApprovalActionOutcome.DeniedWhileLocked
            }
            if (profile == null) {
                return AttentionApprovalActionOutcome.Failed("No active server configured.")
            }
            if (cardId in cur.inFlightCardIds) {
                return AttentionApprovalActionOutcome.Failed("Decision already in progress.")
            }
            val card = cur.allCards.firstOrNull { it.id == cardId }
            if (card == null || !card.effectiveAwaitingApproval) {
                return@synchronized PrecheckResult.MissingCard
            }
            if (card.pendingApprovalId?.trim() != trimmedExpectedId) {
                return@synchronized PrecheckResult.StaleApprovalId(stateGeneration)
            }
            if (allow) {
                if (!card.allowsInlineApproval(isInputExpanded = isInputExpanded)) {
                    return AttentionApprovalActionOutcome.RequiresInApp(card.fullWebHashRoute)
                }
            } else {
                if (!card.canDecideDirectly) {
                    return AttentionApprovalActionOutcome.RequiresInApp(card.fullWebHashRoute)
                }
            }
            _state.value = cur.copy(inFlightCardIds = cur.inFlightCardIds + cardId)
            PrecheckResult.Ready(card, stateGeneration)
        }

        when (precheck) {
            PrecheckResult.MissingCard -> {
                refresh(profile = profile, silent = true)
                return AttentionApprovalActionOutcome.NotPending
            }

            is PrecheckResult.StaleApprovalId -> {
                refresh(profile = profile, silent = true)
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == precheck.generation && cur.errorMessage == null) {
                        _state.value = cur.copy(
                            errorMessage = "Approval request changed before your tap — refreshed. Please review before deciding.",
                        )
                    }
                }
                return AttentionApprovalActionOutcome.StaleGeneration
            }

            is PrecheckResult.Ready -> {
                val outcome = try {
                    service.resolveApproval(
                        profile = profile!!,
                        card = precheck.card,
                        expectedApprovalId = trimmedExpectedId,
                        allow = allow,
                    )
                } finally {
                    synchronized(lock) {
                        _state.value = _state.value.copy(inFlightCardIds = _state.value.inFlightCardIds - cardId)
                    }
                }

                var shouldRefreshForRemaining = false
                var notifyUnauth = false
                synchronized(lock) {
                    val cur = _state.value
                    if (cur.isLocked || stateGeneration != precheck.generation) {
                        return AttentionApprovalActionOutcome.StaleGeneration
                    }
                    when (outcome) {
                        is AttentionApprovalActionOutcome.Resolved,
                        is AttentionApprovalActionOutcome.AlreadyResolved,
                        -> {
                            mutationVersion += 1
                            val idx = cur.allCards.indexOfFirst { it.id == cardId }
                            if (idx >= 0) {
                                val current = cur.allCards[idx]
                                if (current.pendingApprovalId?.trim() == trimmedExpectedId) {
                                    if (current.effectivePendingApprovalsCount > 1) {
                                        shouldRefreshForRemaining = true
                                    }
                                    val now = clockMs()
                                    val updated = cur.allCards.toMutableList()
                                    updated[idx] = current.copy(
                                        isBusy = if (allow) true else current.isBusy,
                                        busySinceMs = current.busySinceMs ?: now,
                                        updatedAtMs = now,
                                        awaitingApproval = false,
                                        pendingApprovalsCount = 0,
                                        pendingApprovalId = null,
                                        approvalToolName = null,
                                        approvalInputPreview = null,
                                        isApprovalPreviewLoaded = false,
                                        isApprovalInputTruncated = false,
                                        approvalInputTotalChars = null,
                                        approvalHasQuestions = false,
                                    )
                                    _state.value = cur.copy(allCards = updated, errorMessage = null)
                                } else {
                                    _state.value = cur.copy(errorMessage = null)
                                    shouldRefreshForRemaining = true
                                }
                            } else {
                                _state.value = cur.copy(errorMessage = null)
                            }
                        }

                        is AttentionApprovalActionOutcome.Failed -> {
                            _state.value = cur.copy(
                                errorMessage = outcome.message.ifBlank {
                                    if (allow) "Failed to approve request." else "Failed to deny request."
                                },
                            )
                        }

                        AttentionApprovalActionOutcome.StaleGeneration -> {
                            _state.value = cur.copy(
                                errorMessage = "Approval request changed before your tap — refreshed. Please review before deciding.",
                            )
                            shouldRefreshForRemaining = true
                        }

                        AttentionApprovalActionOutcome.NeedsReauth -> {
                            clearLocked(cur.isLocked, requiresWebLogin = true)
                            notifyUnauth = true
                        }

                        else -> Unit
                    }
                }
                if (notifyUnauth) onUnauthorized?.invoke()
                if (shouldRefreshForRemaining) refresh(profile = profile, silent = true)
                return outcome
            }
        }
    }

    /**
     * Stops a coding/terminal session or interrupts a busy Pocket Agent chat strictly
     * after explicit user confirmation in a confirmation dialog.
     */
    suspend fun stopCard(
        cardId: String,
        confirmedByUser: Boolean,
        profile: ServerProfile?,
    ): Boolean {
        if (!confirmedByUser) return false
        val (card, capturedGen) = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked ||
                !AppLockPolicy.allowsMissionControlNetworkActivity(isLocked = cur.isLocked) ||
                profile == null ||
                cardId in cur.inFlightCardIds
            ) {
                return false
            }
            val found = cur.allCards.firstOrNull { it.id == cardId }
            if (found == null || !found.canStop) return false
            _state.value = cur.copy(inFlightCardIds = cur.inFlightCardIds + cardId)
            found to stateGeneration
        }

        return try {
            service.stopCard(profile = profile!!, card = card)
            val shouldRefresh = synchronized(lock) {
                val cur = _state.value
                _state.value = cur.copy(inFlightCardIds = cur.inFlightCardIds - cardId)
                if (cur.isLocked || stateGeneration != capturedGen) {
                    false
                } else {
                    mutationVersion += 1
                    true
                }
            }
            if (shouldRefresh) {
                refresh(profile = profile, silent = true)
                true
            } else {
                false
            }
        } catch (ce: CancellationException) {
            synchronized(lock) {
                _state.value = _state.value.copy(inFlightCardIds = _state.value.inFlightCardIds - cardId)
            }
            throw ce
        } catch (err: MissionControlError) {
            val notifyUnauth = synchronized(lock) {
                val cur = _state.value
                val next = cur.copy(inFlightCardIds = cur.inFlightCardIds - cardId)
                if (cur.isLocked || stateGeneration != capturedGen) {
                    _state.value = next
                    false
                } else if (err == MissionControlError.Unauthorized) {
                    clearLocked(cur.isLocked, requiresWebLogin = true)
                    true
                } else {
                    _state.value = next.copy(errorMessage = err.userMessage)
                    false
                }
            }
            if (notifyUnauth) onUnauthorized?.invoke()
            false
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                val next = cur.copy(inFlightCardIds = cur.inFlightCardIds - cardId)
                if (!cur.isLocked && stateGeneration == capturedGen) {
                    _state.value = next.copy(errorMessage = err.message ?: "Stop failed.")
                } else {
                    _state.value = next
                }
            }
            false
        }
    }

    private data class RefreshGuard(
        val generation: Long,
        val token: Long,
        val mutationVersion: Long,
        val hosts: List<FleetHostItem>,
    )

    private sealed class PrecheckResult {
        data object MissingCard : PrecheckResult()
        data class StaleApprovalId(val generation: Long) : PrecheckResult()
        data class Ready(val card: MissionControlCard, val generation: Long) : PrecheckResult()
    }
}
