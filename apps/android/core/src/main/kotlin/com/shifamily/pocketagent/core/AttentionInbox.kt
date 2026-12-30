package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import java.net.URLEncoder
import java.util.Locale

// ---- Attention & Triage Inbox Models (PA-384, Strictly In-Memory) ----

/** Optional section hint when opening the native Attention & Triage Inbox. */
enum class AttentionInboxSection(val wireValue: String) {
    APPROVALS("approvals"),
    CI("ci"),
    DIGEST("digest");

    companion object {
        fun fromWire(raw: String?): AttentionInboxSection? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

/** Validated `openAttentionInbox` JS -> Kotlin bridge request. */
data class AttentionInboxOpenRequest(
    val section: AttentionInboxSection? = null,
)

/** Strict allowlist validator for `openAttentionInbox` bridge requests. */
object AttentionInboxRequestValidator {
    val ALLOWED_TOP_LEVEL_KEYS: Set<String> = setOf("type", "section")

    @Throws(BridgeMessageError::class)
    fun decodeOpenRequest(obj: JsonObject): AttentionInboxOpenRequest {
        for (key in obj.keys.sorted()) {
            if (key !in ALLOWED_TOP_LEVEL_KEYS) {
                throw BridgeMessageError.DisallowedField(key)
            }
        }
        val rawSection = obj["section"]
        if (rawSection == null || rawSection is JsonNull) {
            return AttentionInboxOpenRequest(section = null)
        }
        val sectionPrimitive = rawSection as? JsonPrimitive
            ?: throw BridgeMessageError.InvalidField("section")
        if (!sectionPrimitive.isString) {
            throw BridgeMessageError.InvalidField("section")
        }
        val section = AttentionInboxSection.fromWire(sectionPrimitive.contentOrNull)
            ?: throw BridgeMessageError.InvalidField("section")
        return AttentionInboxOpenRequest(section = section)
    }
}

/**
 * Native -> Web event kind dispatched on `pocketagent:attention-inbox-action` after a
 * native inbox triage action mutates server state so the open SPA refreshes.
 */
enum class AttentionInboxWebEventKind(val wireValue: String) {
    APPROVAL_RESOLVED("approval-resolved"),
    CI_FAILURE_SENT("ci-failure-sent"),
    CI_FAILURES_SEEN("ci-failures-seen"),
    DIGEST_TOGGLED("digest-toggled"),
}

/**
 * Strictly opaque payload dispatched on `pocketagent:attention-inbox-action`
 * (never secrets, commands, diffs, prompts, or note bodies).
 */
data class AttentionInboxWebEventPayload(
    val kind: AttentionInboxWebEventKind,
    val approvalId: String? = null,
    val watchId: String? = null,
    val hostId: String? = null,
    val vaultId: String? = null,
    val path: String? = null,
) {
    fun toSafeJavaScriptJson(): String {
        val obj = buildJsonObject {
            put("kind", kind.wireValue)
            approvalId?.let { put("approvalId", it) }
            watchId?.let { put("watchId", it) }
            hostId?.let { put("hostId", it) }
            vaultId?.let { put("vaultId", it) }
            path?.let { put("path", it) }
        }
        return Json.encodeToString(obj)
            .replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029")
    }
}

/** Explicit human approval decision submitted from the Attention & Triage Inbox. */
enum class AttentionApprovalDecision(val wireValue: String) {
    ALLOW("allow"),
    DENY("deny"),
}

/**
 * A live blocking tool approval across the active server or Hub fleet.
 * Kept strictly in memory (never persisted to disk or SharedPreferences).
 */
data class AttentionApprovalItem(
    val approvalId: String?,
    val sessionId: String,
    val hostId: String? = null,
    val hostLabel: String? = null,
    val agentKind: NativeApprovalAgentKind,
    val title: String,
    val route: String,
    val pendingCount: Int = 1,
) {
    val id: String = "${hostId ?: "local"}:${agentKind.wireValue}:$sessionId:${approvalId ?: "prompt"}"
    val safePendingCount: Int = maxOf(1, pendingCount)

    /**
     * True when a direct `approvalId` is available for swipe Allow / Deny.
     * Interactive `AskUserQuestion` prompts have `approvalId == null` and open in WebView.
     */
    val canSwipeDecide: Boolean
        get() = approvalId != null

    val decisionTarget: ApprovalDecisionTarget?
        get() {
            val safeApprovalId = approvalId ?: return null
            return when (agentKind) {
                NativeApprovalAgentKind.CODING -> ApprovalDecisionTarget.Session(
                    sessionId = sessionId,
                    approvalId = safeApprovalId,
                    hostId = hostId,
                )

                NativeApprovalAgentKind.POCKET -> ApprovalDecisionTarget.Planner(
                    chatId = sessionId,
                    approvalId = safeApprovalId,
                    hostId = hostId,
                )
            }
        }
}

/** State of the one-tap "Send failure to agent" action on a failed CI build row. */
sealed class AttentionCISendState {
    data object Idle : AttentionCISendState()
    data object Sending : AttentionCISendState()
    data class Sent(val delivery: String, val targetRoute: String) : AttentionCISendState()
    data class Failed(val message: String) : AttentionCISendState()
}

/** A failed Bamboo or Forgejo agent CI build watch (PA-260..262). */
data class AttentionCIFailureItem(
    val watchId: String,
    val hostId: String? = null,
    val hostLabel: String? = null,
    val repoName: String,
    val branch: String,
    val buildKey: String? = null,
    val chatTitle: String,
    val chatKind: String = "session",
    val sessionId: String? = null,
    val conversationId: String? = null,
    val chatId: String? = null,
    val chatRoute: String,
    val finishedAtMs: Long? = null,
    val sendState: AttentionCISendState = AttentionCISendState.Idle,
) {
    val id: String = "${hostId ?: "local"}:$watchId"
}

/** A due Knowledge Studio Learning Path review lesson. */
data class AttentionDueReviewItem(
    val vaultId: String,
    val vaultName: String,
    val hostId: String? = null,
    val path: String,
    val title: String,
    val trackTitle: String,
    val mastery: Int,
    val overdueDays: Int,
    val nextReview: String? = null,
    val route: String,
) {
    val id: String = "${hostId ?: "local"}:$vaultId:$path"
    val clampedMastery: Int = mastery.coerceIn(0, 4)
    val clampedOverdueDays: Int = maxOf(0, overdueDays)
}

/** One triage checkbox parsed from a Knowledge Studio `inbox/digest-*.md` note. */
data class AttentionDigestCheckboxItem(
    /** Exact 1-based line number inside the Markdown digest file (for `POST /tasks/toggle`). */
    val line: Int,
    val checked: Boolean,
    val label: String,
    val section: String? = null,
    val url: String? = null,
)

/** Latest Knowledge Studio `inbox/digest-*.md` file loaded strictly in memory. */
data class AttentionDigestDocument(
    val vaultId: String,
    val vaultName: String,
    val hostId: String? = null,
    val path: String,
    val version: String,
    val route: String,
    val items: List<AttentionDigestCheckboxItem>,
) {
    val checkedCount: Int
        get() = items.count { it.checked }

    val uncheckedCount: Int
        get() = items.count { !it.checked }
}

/**
 * A pending `browser_help_request` surfaced inside `AttentionInboxScreen` & `BubbleActivity`
 * (`PA-412`, mirroring iOS PA-400) so the user can jump straight into `NativeBrowserScreen`.
 */
data class AttentionBrowserHelpItem(
    val browserId: String,
    val helpId: String? = null,
    val chatId: String? = null,
    val chatTitle: String,
    val reason: String,
    val label: String,
    val hostId: String? = null,
    val hostLabel: String? = null,
    val pendingCount: Int = 1,
) {
    val id: String = "${hostId ?: "local"}:$browserId:${helpId ?: "pending"}"
    val safePendingCount: Int = maxOf(1, pendingCount)
    val route: String = FastPathRouteBuilder.browserHash(browserId = browserId, hostId = hostId)

    val openRequest: NativeBrowserOpenRequest
        get() = NativeBrowserOpenRequest(
            browserId = browserId,
            hostId = hostId,
            hostLabel = hostLabel,
            label = label,
            initialHelpId = helpId,
            initialHelpReason = reason,
            initialChatId = chatId,
            initialChatTitle = chatTitle,
        )
}

/** Aggregated strictly in-memory snapshot returned by [AttentionInboxService]. */
data class AttentionInboxSnapshot(
    val approvals: List<AttentionApprovalItem> = emptyList(),
    val browserHelps: List<AttentionBrowserHelpItem> = emptyList(),
    val ciFailures: List<AttentionCIFailureItem> = emptyList(),
    val dueReviews: List<AttentionDueReviewItem> = emptyList(),
    val digest: AttentionDigestDocument? = null,
    val partialErrors: List<String> = emptyList(),
)

// ---- Action Outcomes ----

sealed class AttentionApprovalActionOutcome {
    data class Resolved(val approvalId: String, val decision: AttentionApprovalDecision) : AttentionApprovalActionOutcome()
    data class AlreadyResolved(val approvalId: String) : AttentionApprovalActionOutcome()
    data class RequiresInApp(val route: String) : AttentionApprovalActionOutcome()
    data object DeniedWhileLocked : AttentionApprovalActionOutcome()
    data object RequiresExplicitUserAction : AttentionApprovalActionOutcome()
    data object NotPending : AttentionApprovalActionOutcome()
    data object StaleGeneration : AttentionApprovalActionOutcome()
    data object NeedsReauth : AttentionApprovalActionOutcome()
    data class Failed(val message: String) : AttentionApprovalActionOutcome()
}

sealed class AttentionCISendOutcome {
    data class Sent(val watchId: String, val delivery: String, val targetRoute: String) : AttentionCISendOutcome()
    data object DeniedWhileLocked : AttentionCISendOutcome()
    data object NotFound : AttentionCISendOutcome()
    data object StaleGeneration : AttentionCISendOutcome()
    data object NeedsReauth : AttentionCISendOutcome()
    data class Failed(val message: String) : AttentionCISendOutcome()
}

sealed class AttentionCIMarkSeenOutcome {
    data class Marked(val markedCount: Int) : AttentionCIMarkSeenOutcome()
    data object DeniedWhileLocked : AttentionCIMarkSeenOutcome()
    data object StaleGeneration : AttentionCIMarkSeenOutcome()
    data object NeedsReauth : AttentionCIMarkSeenOutcome()
    data class Failed(val message: String) : AttentionCIMarkSeenOutcome()
}

sealed class AttentionDigestToggleOutcome {
    data class Toggled(val line: Int, val checked: Boolean, val newVersion: String) : AttentionDigestToggleOutcome()
    data object ConflictReloaded : AttentionDigestToggleOutcome()
    data object DeniedWhileLocked : AttentionDigestToggleOutcome()
    data object NoActiveDigest : AttentionDigestToggleOutcome()
    data object StaleGeneration : AttentionDigestToggleOutcome()
    data object NeedsReauth : AttentionDigestToggleOutcome()
    data class Failed(val message: String) : AttentionDigestToggleOutcome()
}

// ---- Knowledge Studio Digest Markdown Parser ----

@Serializable
data class AttentionVaultTreeEntry(
    val path: String,
    val name: String,
    val isDir: Boolean = false,
    val mtimeMs: Double = 0.0,
)

/**
 * Mirrors `findDigestEntries` and `parseDigestChecklistItems` in
 * `apps/web/src/notes/knowledge-helpers.ts` and iOS `AttentionDigestParser`
 * so exact 1-based line numbers toggle cleanly via `POST /api/notes/vaults/:id/tasks/toggle`.
 */
object AttentionDigestParser {
    fun findLatestDigestPath(
        entries: List<AttentionVaultTreeEntry>,
        inboxFolder: String = "inbox",
    ): String? {
        val cleanInbox = inboxFolder.trim('/')
        val prefix = if (cleanInbox.isEmpty()) "" else "$cleanInbox/"

        val matching = entries.filter { entry ->
            if (entry.isDir) return@filter false
            if (prefix.isNotEmpty() && !entry.path.startsWith(prefix)) return@filter false
            val basename = entry.path.removePrefix(prefix)
            if (basename.contains('/')) return@filter false
            val lower = basename.lowercase(Locale.US)
            lower.startsWith("digest-") && lower.endsWith(".md")
        }

        return matching.sortedWith(
            compareByDescending<AttentionVaultTreeEntry> { it.name }
                .thenByDescending { it.mtimeMs },
        ).firstOrNull()?.path
    }

    fun parseChecklistItems(markdown: String): List<AttentionDigestCheckboxItem> {
        val normalized = markdown.replace("\r\n", "\n").replace('\r', '\n')
        val lines = normalized.split('\n')
        val items = ArrayList<AttentionDigestCheckboxItem>()

        var inFrontmatter = lines.firstOrNull()?.trim() == "---"
        var inFence = false
        var currentSection: String? = null

        for ((index, rawLine) in lines.withIndex()) {
            val trimmed = rawLine.trim()
            if (inFrontmatter) {
                if (index > 0 && (trimmed == "---" || trimmed == "...")) {
                    inFrontmatter = false
                }
                continue
            }
            if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
                inFence = !inFence
                continue
            }
            if (inFence) continue

            val heading = parseHeading(trimmed)
            if (heading != null) {
                currentSection = heading
                continue
            }

            val parsed = parseCheckboxLine(rawLine, lineNumber = index + 1, section = currentSection)
            if (parsed != null) {
                items.add(parsed)
            }
        }
        return items
    }

    private fun parseHeading(trimmed: String): String? {
        var hashes = 0
        while (hashes < trimmed.length && trimmed[hashes] == '#') {
            hashes += 1
        }
        if (hashes !in 1..6) return null
        if (hashes >= trimmed.length) return null
        val sep = trimmed[hashes]
        if (sep != ' ' && sep != '\t') return null
        val title = trimmed.substring(hashes).trim()
        return title.ifEmpty { null }
    }

    private fun parseCheckboxLine(
        rawLine: String,
        lineNumber: Int,
        section: String?,
    ): AttentionDigestCheckboxItem? {
        var cursor = 0
        while (cursor < rawLine.length && (rawLine[cursor] == ' ' || rawLine[cursor] == '\t')) {
            cursor += 1
        }
        if (cursor >= rawLine.length) return null

        val ch = rawLine[cursor]
        if (ch == '-' || ch == '*' || ch == '+') {
            cursor += 1
        } else if (ch.isDigit()) {
            while (cursor < rawLine.length && rawLine[cursor].isDigit()) {
                cursor += 1
            }
            if (cursor >= rawLine.length || (rawLine[cursor] != '.' && rawLine[cursor] != ')')) {
                return null
            }
            cursor += 1
        } else {
            return null
        }

        var sawSpace = false
        while (cursor < rawLine.length && (rawLine[cursor] == ' ' || rawLine[cursor] == '\t')) {
            sawSpace = true
            cursor += 1
        }
        if (!sawSpace || cursor >= rawLine.length || rawLine[cursor] != '[') return null
        cursor += 1
        if (cursor >= rawLine.length) return null

        val statusChar: Char
        if (rawLine[cursor] == ']') {
            statusChar = ' '
        } else {
            statusChar = rawLine[cursor]
            cursor += 1
            if (cursor >= rawLine.length || rawLine[cursor] != ']') return null
        }
        cursor += 1

        var sawPostSpace = false
        while (cursor < rawLine.length && (rawLine[cursor] == ' ' || rawLine[cursor] == '\t')) {
            sawPostSpace = true
            cursor += 1
        }
        if (!sawPostSpace) return null

        val text = rawLine.substring(cursor).trim()
        if (text.isEmpty()) return null

        val checked = statusChar == 'x' || statusChar == 'X'
        val (label, url) = extractMarkdownLink(text)
        return AttentionDigestCheckboxItem(
            line = lineNumber,
            checked = checked,
            label = sanitizeDisplayText(label, maxCodePoints = 160),
            section = section?.let { sanitizeDisplayText(it, maxCodePoints = 80) },
            url = url,
        )
    }

    private fun extractMarkdownLink(text: String): Pair<String, String?> {
        val openBracket = text.indexOf('[')
        if (openBracket < 0) return text to null
        val closeBracket = text.indexOf(']', startIndex = openBracket + 1)
        if (closeBracket < 0 || closeBracket + 1 >= text.length || text[closeBracket + 1] != '(') {
            return text to null
        }
        val closeParen = text.indexOf(')', startIndex = closeBracket + 2)
        if (closeParen < 0) return text to null

        val rawLabel = text.substring(openBracket + 1, closeBracket).trim()
        val rawUrl = text.substring(closeBracket + 2, closeParen).trim()
        val lower = rawUrl.lowercase(Locale.US)
        if ((!lower.startsWith("http://") && !lower.startsWith("https://")) ||
            rawUrl.any { it.isWhitespace() }
        ) {
            return text to null
        }
        return (rawLabel.ifEmpty { text }) to rawUrl
    }

    fun sanitizeDisplayText(raw: String, maxCodePoints: Int): String {
        if (maxCodePoints <= 0) return ""
        val sb = StringBuilder()
        var count = 0
        var lastSpace = true
        var i = 0
        while (i < raw.length) {
            val cp = raw.codePointAt(i)
            val step = Character.charCount(cp)
            i += step
            if (!Character.isValidCodePoint(cp) || cp in 0xD800..0xDFFF) continue
            if (cp == 0 || cp < 0x20 || cp == 0x7f || cp in 0x80..0x9f) continue
            if (Character.isWhitespace(cp)) {
                if (!lastSpace && count < maxCodePoints) {
                    sb.append(' ')
                    count += 1
                    lastSpace = true
                }
                continue
            }
            if (count >= maxCodePoints) break
            sb.appendCodePoint(cp)
            count += 1
            lastSpace = false
        }
        return sb.toString().trim()
    }
}

// ---- Service Seam & Request Builders ----

interface AttentionInboxService {
    suspend fun fetchSnapshot(
        profile: ServerProfile,
        activeHostId: String?,
        asOfDate: String,
    ): AttentionInboxSnapshot

    suspend fun submitApprovalDecision(
        profile: ServerProfile,
        item: AttentionApprovalItem,
        decision: AttentionApprovalDecision,
    ): AttentionApprovalActionOutcome

    suspend fun sendCIFailureToAgent(
        profile: ServerProfile,
        item: AttentionCIFailureItem,
    ): AttentionCISendOutcome

    suspend fun markCIFailuresSeen(
        profile: ServerProfile,
        items: List<AttentionCIFailureItem>?,
    ): AttentionCIMarkSeenOutcome = AttentionCIMarkSeenOutcome.Marked(items?.size ?: 0)

    suspend fun toggleDigestCheckbox(
        profile: ServerProfile,
        digest: AttentionDigestDocument,
        line: Int,
    ): AttentionDigestToggleOutcome
}

object AttentionInboxRequestBuilder {
    private val json = Json { encodeDefaults = false }

    @Serializable
    private data class SendFailureBody(
        val buildKey: String? = null,
    )

    @Serializable
    private data class StandaloneMarkSeenBody(
        val ids: List<String>,
    )

    @Serializable
    private data class HubMarkSeenItem(
        val hostId: String,
        val id: String,
    )

    @Serializable
    private data class HubMarkSeenBody(
        val items: List<HubMarkSeenItem>? = null,
        val ids: List<String>? = null,
    )

    @Serializable
    private data class ToggleTaskBody(
        val path: String,
        val line: Int,
        val baseVersion: String,
    )

    fun getRequest(
        baseUrlString: String,
        path: String,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = normalizeBase(baseUrlString) ?: return null
        val guard = OriginGuard.fromUrlString(normalized) ?: return null
        val fullUrl = "$normalized$path"
        if (!guard.isSameOriginNavigation(fullUrl)) return null
        return HttpRequest(
            url = fullUrl,
            method = "GET",
            headers = mapOf(
                "Accept" to "application/json",
                "Cookie" to cookieHeader,
            ),
        )
    }

    fun sendCIFailureRequest(
        baseUrlString: String,
        hostId: String?,
        watchId: String,
        buildKey: String?,
        cookieHeader: String,
    ): HttpRequest? {
        if (!NativeChromeValidator.isValidOpaqueId(watchId)) return null
        val normalized = normalizeBase(baseUrlString) ?: return null
        val origin = Origin.fromUrlString(normalized) ?: return null
        val prefix = CaptureRequestBuilder.hostPrefix(hostId)
        val encodedWatch = encodeSegment(watchId)
        val body = json.encodeToString(SendFailureBody(buildKey = buildKey))
        return HttpRequest(
            url = "$normalized$prefix/api/ci/agent-builds/$encodedWatch/send-failure",
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json",
                "Accept" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = body.toByteArray(Charsets.UTF_8),
        )
    }

    /**
     * Builds `POST /api/ci/agent-builds/seen` (standalone: `{"ids":[...]}` or `{}`)
     * or `POST /api/hub/ci/agent-builds/seen` (Hub: `{"items":[{"hostId":...,"id":...}]}` or `{}`).
     */
    fun markCIFailuresSeenRequest(
        baseUrlString: String,
        serverKind: ServerKind,
        items: List<AttentionCIFailureItem>?,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = normalizeBase(baseUrlString) ?: return null
        val origin = Origin.fromUrlString(normalized) ?: return null
        val path = if (serverKind == ServerKind.HUB) {
            "/api/hub/ci/agent-builds/seen"
        } else {
            "/api/ci/agent-builds/seen"
        }
        val bodyStr = if (!items.isNullOrEmpty()) {
            if (serverKind == ServerKind.HUB) {
                val hubItems = ArrayList<HubMarkSeenItem>()
                val fallbackIds = ArrayList<String>()
                for (item in items) {
                    if (!NativeChromeValidator.isValidOpaqueId(item.watchId)) return null
                    val hostId = item.hostId
                    if (!hostId.isNullOrEmpty()) {
                        if (!NativeChromeValidator.isValidOpaqueId(hostId)) return null
                        hubItems.add(HubMarkSeenItem(hostId = hostId, id = item.watchId))
                    } else {
                        fallbackIds.add(item.watchId)
                    }
                }
                json.encodeToString(
                    HubMarkSeenBody(
                        items = hubItems.takeIf { it.isNotEmpty() },
                        ids = fallbackIds.takeIf { it.isNotEmpty() },
                    ),
                )
            } else {
                val ids = ArrayList<String>(items.size)
                for (item in items) {
                    if (!NativeChromeValidator.isValidOpaqueId(item.watchId)) return null
                    ids.add(item.watchId)
                }
                json.encodeToString(StandaloneMarkSeenBody(ids = ids))
            }
        } else {
            "{}"
        }
        return HttpRequest(
            url = "$normalized$path",
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json",
                "Accept" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = bodyStr.toByteArray(Charsets.UTF_8),
        )
    }

    fun toggleDigestTaskRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        notePath: String,
        line: Int,
        baseVersion: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (line < 1 || notePath.isEmpty() || baseVersion.length < 8) return null
        val normalized = normalizeBase(baseUrlString) ?: return null
        val origin = Origin.fromUrlString(normalized) ?: return null
        val prefix = CaptureRequestBuilder.hostPrefix(hostId)
        val encodedVault = encodeSegment(vaultId)
        val body = json.encodeToString(
            ToggleTaskBody(path = notePath, line = line, baseVersion = baseVersion),
        )
        return HttpRequest(
            url = "$normalized$prefix/api/notes/vaults/$encodedVault/tasks/toggle",
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json",
                "Accept" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = body.toByteArray(Charsets.UTF_8),
        )
    }

    fun buildNoteHashRoute(
        vaultId: String,
        notePath: String,
        hostId: String?,
    ): String {
        val encodedVault = encodeSegment(vaultId)
        val encodedPath = notePath
            .split('/')
            .filter { it.isNotEmpty() }
            .joinToString("/") { encodeSegment(it) }
        val route = "#/notes/$encodedVault/$encodedPath"
        return if (!hostId.isNullOrEmpty()) {
            "#/h/${encodeSegment(hostId)}/notes/$encodedVault/$encodedPath"
        } else {
            route
        }
    }

    fun buildSessionHashRoute(
        agentKind: NativeApprovalAgentKind,
        sessionId: String,
        hostId: String?,
    ): String {
        val encodedId = encodeSegment(sessionId)
        val leaf = if (agentKind == NativeApprovalAgentKind.POCKET) "planner/$encodedId" else "s/$encodedId"
        return if (!hostId.isNullOrEmpty()) {
            "#/h/${encodeSegment(hostId)}/$leaf"
        } else {
            "#/$leaf"
        }
    }

    fun encodeSegment(value: String): String =
        URLEncoder.encode(value, Charsets.UTF_8.name())
            .replace("+", "%20")
            .replace("%7E", "~")

    fun encodeQueryValue(value: String): String =
        URLEncoder.encode(value, Charsets.UTF_8.name())
            .replace("+", "%20")

    private fun normalizeBase(raw: String): String? = try {
        ServerURLNormalizer.normalize(raw)
    } catch (_: ServerURLValidationError) {
        null
    }
}

// ---- Private Wire DTOs ----

@Serializable
private data class InboxSessionsResponseDto(
    val sessions: List<Item> = emptyList(),
) {
    @Serializable
    data class Item(
        val id: String,
        val title: String? = null,
        val cwd: String? = null,
        val agentId: String? = null,
        val pendingApprovalsCount: Int? = null,
        val pendingApprovalId: String? = null,
    )
}

@Serializable
private data class InboxPlannerChatsResponseDto(
    val chats: List<Item> = emptyList(),
) {
    @Serializable
    data class Item(
        val id: String,
        val title: String? = null,
        val awaitingApproval: Boolean? = null,
        val pendingApprovalId: String? = null,
    )
}

@Serializable
private data class InboxCIBuildWatchDto(
    val id: String,
    val repoName: String = "",
    val branch: String = "",
    val chatKind: String = "session",
    val sessionId: String? = null,
    val conversationId: String? = null,
    val chatId: String? = null,
    val chatTitle: String = "",
    val state: String = "",
    val unseen: Boolean? = null,
    val seenAt: Long? = null,
    val primaryBuildKey: String? = null,
    val finishedAt: Long? = null,
    val hostId: String? = null,
    val hostLabel: String? = null,
    val label: String? = null,
    val chatUrl: String? = null,
)

@Serializable
private data class InboxMarkCISeenResponseDto(
    val ok: Boolean = false,
    val marked: Int? = null,
)

@Serializable
private data class InboxCIBuildsListDto(
    val items: List<InboxCIBuildWatchDto> = emptyList(),
)

@Serializable
private data class InboxSendCIFailureResponseDto(
    val ok: Boolean = false,
    val watchId: String = "",
    val chatKind: String = "session",
    val sessionId: String? = null,
    val chatId: String? = null,
    val delivery: String = "sent",
)

@Serializable
private data class InboxVaultKnowledgeFoldersDto(
    val inbox: String? = null,
)

@Serializable
private data class InboxVaultKnowledgeConfigDto(
    val enabled: Boolean? = null,
    val folders: InboxVaultKnowledgeFoldersDto? = null,
)

@Serializable
private data class InboxVaultDto(
    val id: String,
    val name: String,
    val inboxDir: String? = null,
)

@Serializable
private data class InboxVaultListDto(
    val vaults: List<InboxVaultDto> = emptyList(),
)

@Serializable
private data class InboxVaultConfigDataDto(
    val knowledge: InboxVaultKnowledgeConfigDto? = null,
)

/**
 * Mirrors `VaultConfigResponse` returned by `GET /api/notes/vaults/:id/config`
 * (`packages/protocol/src/notes-config.ts`). Knowledge Studio config lives here,
 * NOT on `NoteVaultInfo` (`GET /api/notes/vaults`).
 */
@Serializable
private data class InboxVaultConfigResponseDto(
    val vaultId: String? = null,
    val exists: Boolean? = null,
    val config: InboxVaultConfigDataDto? = null,
)

@Serializable
private data class InboxVaultTreeDto(
    val entries: List<AttentionVaultTreeEntry> = emptyList(),
)

@Serializable
private data class InboxNoteDocumentDto(
    val path: String,
    val content: String,
    val version: String,
)

@Serializable
private data class InboxLearningLessonDto(
    val path: String,
    val title: String,
    val trackTitle: String = "",
    val mastery: Int = 0,
    val overdueDays: Int = 0,
    val nextReview: String? = null,
)

@Serializable
private data class InboxLearningStatusDto(
    val dueForReview: List<InboxLearningLessonDto> = emptyList(),
)

@Serializable
private data class InboxToggleTaskResponseDto(
    val ok: Boolean = false,
    val version: String = "",
    val line: Int = 0,
    val statusChar: String = " ",
)

/**
 * Pure Kotlin/JVM HTTP client powering [AttentionInboxStore] over existing
 * PocketAgent standalone & Hub endpoints with `OriginGuard`, [SameOriginRedirectPolicy],
 * and [NativePushRequestBuilder] / [ApprovalActionOutcome] reuse.
 */
class AttentionInboxClient(
    private val transport: HttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
) : AttentionInboxService {

    private val json = Json { ignoreUnknownKeys = true }

    override suspend fun fetchSnapshot(
        profile: ServerProfile,
        activeHostId: String?,
        asOfDate: String,
    ): AttentionInboxSnapshot = coroutineScope {
        val origin = profile.origin ?: throw HeadlessClientError.InvalidServerUrl
        val cookieHeader = PushCookieFilter.extractSessionCookieHeader(cookieHeaderProvider(origin))
            ?: throw HeadlessClientError.SignedOut

        val partialErrors = ArrayList<String>()
        var hubHosts: List<HubAgentSummaryHostDto> = emptyList()
        var standaloneSummary: AgentStatusSummaryDto? = null

        val summaryPath = WidgetSummaryMapper.endpointPath(profile.kind)
        val summaryReq = AttentionInboxRequestBuilder.getRequest(
            baseUrlString = profile.urlString,
            path = summaryPath,
            cookieHeader = cookieHeader,
        )
        if (summaryReq != null) {
            try {
                val resp = transport.execute(summaryReq)
                if (resp.statusCode == 401 || resp.statusCode == 403) {
                    throw HeadlessClientError.SignedOut
                }
                if (resp.statusCode in 200..299) {
                    val bodyStr = resp.body.toString(Charsets.UTF_8)
                    if (profile.kind == ServerKind.HUB) {
                        val decoded = try {
                            json.decodeFromString<HubAgentSummaryResponseDto>(bodyStr)
                        } catch (_: Exception) {
                            null
                        }
                        if (decoded != null) {
                            hubHosts = decoded.hosts
                        } else {
                            partialErrors.add("Could not load Hub agent status.")
                        }
                    } else {
                        val decoded = try {
                            json.decodeFromString<AgentStatusSummaryDto>(bodyStr)
                        } catch (_: Exception) {
                            null
                        }
                        if (decoded != null) {
                            standaloneSummary = decoded
                        } else {
                            partialErrors.add("Could not load agent status summary.")
                        }
                    }
                } else {
                    partialErrors.add(
                        if (profile.kind == ServerKind.HUB) {
                            "Could not load Hub agent status."
                        } else {
                            "Could not load agent status summary."
                        },
                    )
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (signedOut: HeadlessClientError.SignedOut) {
                throw signedOut
            } catch (_: Exception) {
                partialErrors.add(
                    if (profile.kind == ServerKind.HUB) {
                        "Could not load Hub agent status."
                    } else {
                        "Could not load agent status summary."
                    },
                )
            }
        }

        val notesHostId: String? = if (profile.kind == ServerKind.HUB) {
            if (!activeHostId.isNullOrEmpty() && hubHosts.any { it.hostId == activeHostId && it.online }) {
                activeHostId
            } else {
                hubHosts.firstOrNull { it.online && it.status == "ok" }?.hostId ?: activeHostId
            }
        } else {
            null
        }

        val approvalsDeferred = async {
            fetchApprovals(
                profile = profile,
                cookieHeader = cookieHeader,
                hubHosts = hubHosts,
                standaloneSummary = standaloneSummary,
            )
        }
        val ciDeferred = async {
            fetchCIFailures(profile = profile, cookieHeader = cookieHeader)
        }
        val knowledgeDeferred = async {
            fetchKnowledgeStudio(
                profile = profile,
                cookieHeader = cookieHeader,
                hostId = notesHostId,
                asOfDate = asOfDate,
            )
        }

        val (approvals, browserHelps, approvalsErr) = approvalsDeferred.await()
        val (ciFailures, ciErr) = ciDeferred.await()
        val (dueReviews, digest, knowledgeWarnings) = knowledgeDeferred.await()

        approvalsErr?.let { partialErrors.add(it) }
        ciErr?.let { partialErrors.add(it) }
        partialErrors.addAll(knowledgeWarnings)

        AttentionInboxSnapshot(
            approvals = approvals,
            browserHelps = browserHelps,
            ciFailures = ciFailures,
            dueReviews = dueReviews,
            digest = digest,
            partialErrors = partialErrors,
        )
    }

    override suspend fun submitApprovalDecision(
        profile: ServerProfile,
        item: AttentionApprovalItem,
        decision: AttentionApprovalDecision,
    ): AttentionApprovalActionOutcome {
        val target = item.decisionTarget
        val approvalId = item.approvalId
        if (target == null || approvalId == null) {
            return AttentionApprovalActionOutcome.RequiresInApp(item.route)
        }
        val origin = profile.origin ?: return AttentionApprovalActionOutcome.Failed("Invalid server URL.")
        val cookieHeader = PushCookieFilter.extractSessionCookieHeader(cookieHeaderProvider(origin))
            ?: return AttentionApprovalActionOutcome.NeedsReauth

        val request = NativePushRequestBuilder.approvalDecisionRequest(
            baseUrlString = profile.urlString,
            target = target,
            allow = decision == AttentionApprovalDecision.ALLOW,
            cookieHeader = cookieHeader,
        ) ?: return AttentionApprovalActionOutcome.Failed("Could not build approval request.")

        return try {
            val response = transport.execute(request)
            when (ApprovalActionOutcome.fromHttpStatus(response.statusCode, verifiedServerIdentity = true)) {
                ApprovalActionOutcome.RESOLVED ->
                    AttentionApprovalActionOutcome.Resolved(approvalId = approvalId, decision = decision)

                ApprovalActionOutcome.ALREADY_RESOLVED ->
                    AttentionApprovalActionOutcome.AlreadyResolved(approvalId = approvalId)

                ApprovalActionOutcome.REQUIRES_IN_APP ->
                    AttentionApprovalActionOutcome.RequiresInApp(route = item.route)

                ApprovalActionOutcome.NEEDS_REAUTH ->
                    AttentionApprovalActionOutcome.NeedsReauth

                else ->
                    AttentionApprovalActionOutcome.Failed("Server returned HTTP ${response.statusCode}.")
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: SameOriginRedirectException) {
            AttentionApprovalActionOutcome.Failed("Refused an unexpected cross-origin redirect.")
        } catch (err: Exception) {
            AttentionApprovalActionOutcome.Failed(err.message?.ifBlank { null } ?: "Could not reach server.")
        }
    }

    override suspend fun sendCIFailureToAgent(
        profile: ServerProfile,
        item: AttentionCIFailureItem,
    ): AttentionCISendOutcome {
        val origin = profile.origin ?: return AttentionCISendOutcome.Failed("Invalid server URL.")
        val cookieHeader = PushCookieFilter.extractSessionCookieHeader(cookieHeaderProvider(origin))
            ?: return AttentionCISendOutcome.NeedsReauth

        val request = AttentionInboxRequestBuilder.sendCIFailureRequest(
            baseUrlString = profile.urlString,
            hostId = item.hostId,
            watchId = item.watchId,
            buildKey = item.buildKey,
            cookieHeader = cookieHeader,
        ) ?: return AttentionCISendOutcome.Failed("Could not build send-failure request.")

        return try {
            val response = transport.execute(request)
            if (response.statusCode == 401 || response.statusCode == 403) {
                return AttentionCISendOutcome.NeedsReauth
            }
            if (response.statusCode == 404) {
                return AttentionCISendOutcome.NotFound
            }
            if (response.statusCode !in 200..299) {
                return AttentionCISendOutcome.Failed(
                    extractErrorMessage(response.body)
                        ?: "Could not send failure (HTTP ${response.statusCode}).",
                )
            }
            val dto = try {
                json.decodeFromString<InboxSendCIFailureResponseDto>(response.body.toString(Charsets.UTF_8))
            } catch (_: Exception) {
                return AttentionCISendOutcome.Failed("Unexpected send-failure response.")
            }
            val route = when {
                dto.chatKind == "planner" && !dto.chatId.isNullOrEmpty() ->
                    AttentionInboxRequestBuilder.buildSessionHashRoute(
                        agentKind = NativeApprovalAgentKind.POCKET,
                        sessionId = dto.chatId,
                        hostId = item.hostId,
                    )

                !dto.sessionId.isNullOrEmpty() ->
                    AttentionInboxRequestBuilder.buildSessionHashRoute(
                        agentKind = NativeApprovalAgentKind.CODING,
                        sessionId = dto.sessionId,
                        hostId = item.hostId,
                    )

                else -> item.chatRoute
            }
            AttentionCISendOutcome.Sent(
                watchId = dto.watchId.ifEmpty { item.watchId },
                delivery = dto.delivery,
                targetRoute = route,
            )
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: SameOriginRedirectException) {
            AttentionCISendOutcome.Failed("Refused an unexpected cross-origin redirect.")
        } catch (err: Exception) {
            AttentionCISendOutcome.Failed(err.message?.ifBlank { null } ?: "Could not send CI failure.")
        }
    }

    override suspend fun markCIFailuresSeen(
        profile: ServerProfile,
        items: List<AttentionCIFailureItem>?,
    ): AttentionCIMarkSeenOutcome {
        val origin = profile.origin ?: return AttentionCIMarkSeenOutcome.Failed("Invalid server URL.")
        val cookieHeader = PushCookieFilter.extractSessionCookieHeader(cookieHeaderProvider(origin))
            ?: return AttentionCIMarkSeenOutcome.NeedsReauth

        val request = AttentionInboxRequestBuilder.markCIFailuresSeenRequest(
            baseUrlString = profile.urlString,
            serverKind = profile.kind,
            items = items,
            cookieHeader = cookieHeader,
        ) ?: return AttentionCIMarkSeenOutcome.Failed("Could not build mark-seen request.")

        return try {
            val response = transport.execute(request)
            if (response.statusCode == 401 || response.statusCode == 403) {
                return AttentionCIMarkSeenOutcome.NeedsReauth
            }
            if (response.statusCode !in 200..299) {
                return AttentionCIMarkSeenOutcome.Failed(
                    extractErrorMessage(response.body)
                        ?: "Could not dismiss CI builds (HTTP ${response.statusCode}).",
                )
            }
            val dto = try {
                json.decodeFromString<InboxMarkCISeenResponseDto>(response.body.toString(Charsets.UTF_8))
            } catch (_: Exception) {
                null
            }
            AttentionCIMarkSeenOutcome.Marked(markedCount = dto?.marked ?: (items?.size ?: 0))
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: SameOriginRedirectException) {
            AttentionCIMarkSeenOutcome.Failed("Refused an unexpected cross-origin redirect.")
        } catch (err: Exception) {
            AttentionCIMarkSeenOutcome.Failed(err.message?.ifBlank { null } ?: "Could not dismiss CI builds.")
        }
    }

    override suspend fun toggleDigestCheckbox(
        profile: ServerProfile,
        digest: AttentionDigestDocument,
        line: Int,
    ): AttentionDigestToggleOutcome {
        val origin = profile.origin ?: return AttentionDigestToggleOutcome.Failed("Invalid server URL.")
        val cookieHeader = PushCookieFilter.extractSessionCookieHeader(cookieHeaderProvider(origin))
            ?: return AttentionDigestToggleOutcome.NeedsReauth

        val request = AttentionInboxRequestBuilder.toggleDigestTaskRequest(
            baseUrlString = profile.urlString,
            hostId = digest.hostId,
            vaultId = digest.vaultId,
            notePath = digest.path,
            line = line,
            baseVersion = digest.version,
            cookieHeader = cookieHeader,
        ) ?: return AttentionDigestToggleOutcome.Failed("Could not build digest checkbox request.")

        return try {
            val response = transport.execute(request)
            if (response.statusCode == 401 || response.statusCode == 403) {
                return AttentionDigestToggleOutcome.NeedsReauth
            }
            if (response.statusCode == 409) {
                return AttentionDigestToggleOutcome.ConflictReloaded
            }
            if (response.statusCode !in 200..299) {
                return AttentionDigestToggleOutcome.Failed(
                    extractErrorMessage(response.body)
                        ?: "Could not toggle checkbox (HTTP ${response.statusCode}).",
                )
            }
            val dto = try {
                json.decodeFromString<InboxToggleTaskResponseDto>(response.body.toString(Charsets.UTF_8))
            } catch (_: Exception) {
                return AttentionDigestToggleOutcome.Failed("Unexpected digest checkbox response.")
            }
            if (!dto.ok || dto.version.isEmpty()) {
                return AttentionDigestToggleOutcome.Failed("Could not toggle checkbox.")
            }
            val checked = dto.statusChar == "x" || dto.statusChar == "X"
            AttentionDigestToggleOutcome.Toggled(
                line = if (dto.line >= 1) dto.line else line,
                checked = checked,
                newVersion = dto.version,
            )
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: SameOriginRedirectException) {
            AttentionDigestToggleOutcome.Failed("Refused an unexpected cross-origin redirect.")
        } catch (err: Exception) {
            AttentionDigestToggleOutcome.Failed(err.message?.ifBlank { null } ?: "Could not toggle checkbox.")
        }
    }

    // ---- Private Fetch Helpers ----

    private data class ApprovalFetchTarget(
        val hostId: String?,
        val hostLabel: String?,
        val fetchCoding: Boolean,
        val fetchPocket: Boolean,
    )

    private suspend fun fetchApprovals(
        profile: ServerProfile,
        cookieHeader: String,
        hubHosts: List<HubAgentSummaryHostDto>,
        standaloneSummary: AgentStatusSummaryDto?,
    ): Triple<List<AttentionApprovalItem>, List<AttentionBrowserHelpItem>, String?> {
        val targets = ArrayList<ApprovalFetchTarget>()
        if (profile.kind == ServerKind.HUB) {
            for (host in hubHosts) {
                if (host.status != "ok" || !host.online) continue
                val codingNeed = host.summary?.byKind?.coding?.needYou ?: 0
                val pocketNeed = host.summary?.byKind?.pocket?.needYou ?: 0
                if (codingNeed > 0 || pocketNeed > 0) {
                    targets.add(
                        ApprovalFetchTarget(
                            hostId = host.hostId,
                            hostLabel = host.label.ifBlank { null },
                            fetchCoding = codingNeed > 0,
                            fetchPocket = pocketNeed > 0,
                        ),
                    )
                }
            }
        } else {
            val fetchCoding = standaloneSummary == null ||
                standaloneSummary.byKind.coding.needYou > 0 ||
                (standaloneSummary.needYou > 0 && standaloneSummary.byKind.pocket.needYou == 0)
            val fetchPocket = standaloneSummary == null ||
                standaloneSummary.byKind.pocket.needYou > 0 ||
                (standaloneSummary.needYou > 0 && standaloneSummary.byKind.coding.needYou == 0)
            if (fetchCoding || fetchPocket) {
                targets.add(
                    ApprovalFetchTarget(
                        hostId = null,
                        hostLabel = null,
                        fetchCoding = fetchCoding,
                        fetchPocket = fetchPocket,
                    ),
                )
            }
        }

        val items = ArrayList<AttentionApprovalItem>()
        val browserHelps = ArrayList<AttentionBrowserHelpItem>()
        val seenBrowserKeys = HashSet<String>()
        var firstError: String? = null

        for (target in targets) {
            val prefix = CaptureRequestBuilder.hostPrefix(target.hostId)

            if (target.fetchCoding) {
                val req = AttentionInboxRequestBuilder.getRequest(
                    baseUrlString = profile.urlString,
                    path = "$prefix/api/sessions",
                    cookieHeader = cookieHeader,
                )
                if (req != null) {
                    try {
                        val resp = transport.execute(req)
                        if (resp.statusCode == 401 || resp.statusCode == 403) {
                            throw HeadlessClientError.SignedOut
                        }
                        if (resp.statusCode in 200..299) {
                            val decoded = try {
                                json.decodeFromString<InboxSessionsResponseDto>(resp.body.toString(Charsets.UTF_8))
                            } catch (_: Exception) {
                                null
                            }
                            if (decoded != null) {
                                for (session in decoded.sessions) {
                                    val count = session.pendingApprovalsCount ?: 0
                                    if (count <= 0) continue
                                    val label = AttentionDigestParser.sanitizeDisplayText(
                                        session.title ?: session.agentId ?: "Coding Agent",
                                        maxCodePoints = 100,
                                    )
                                    items.add(
                                        AttentionApprovalItem(
                                            approvalId = session.pendingApprovalId,
                                            sessionId = session.id,
                                            hostId = target.hostId,
                                            hostLabel = target.hostLabel,
                                            agentKind = NativeApprovalAgentKind.CODING,
                                            title = label.ifEmpty { "Coding Agent" },
                                            route = AttentionInboxRequestBuilder.buildSessionHashRoute(
                                                agentKind = NativeApprovalAgentKind.CODING,
                                                sessionId = session.id,
                                                hostId = target.hostId,
                                            ),
                                            pendingCount = count,
                                        ),
                                    )
                                }
                            } else {
                                firstError = firstError ?: "Could not decode coding session approvals."
                            }
                        } else {
                            firstError = firstError
                                ?: "Could not load coding session approvals (HTTP ${resp.statusCode})."
                        }
                    } catch (ce: CancellationException) {
                        throw ce
                    } catch (signedOut: HeadlessClientError.SignedOut) {
                        throw signedOut
                    } catch (_: Exception) {
                        firstError = firstError ?: "Could not load coding session approvals."
                    }
                }
            }

            if (target.fetchPocket) {
                val req = AttentionInboxRequestBuilder.getRequest(
                    baseUrlString = profile.urlString,
                    path = "$prefix/api/planner/chats",
                    cookieHeader = cookieHeader,
                )
                if (req != null) {
                    try {
                        val resp = transport.execute(req)
                        if (resp.statusCode == 401 || resp.statusCode == 403) {
                            throw HeadlessClientError.SignedOut
                        }
                        if (resp.statusCode in 200..299) {
                            val decoded = try {
                                json.decodeFromString<InboxPlannerChatsResponseDto>(resp.body.toString(Charsets.UTF_8))
                            } catch (_: Exception) {
                                null
                            }
                            if (decoded != null) {
                                for (chat in decoded.chats) {
                                    if (chat.awaitingApproval != true) continue
                                    val displayTitle = AttentionDigestParser.sanitizeDisplayText(
                                        chat.title ?: "Pocket Agent",
                                        maxCodePoints = 100,
                                    ).ifEmpty { "Pocket Agent" }
                                    val route = AttentionInboxRequestBuilder.buildSessionHashRoute(
                                        agentKind = NativeApprovalAgentKind.POCKET,
                                        sessionId = chat.id,
                                        hostId = target.hostId,
                                    )
                                    // Pocket Agent `browser_help_request` sets `awaitingApproval == true`
                                    // with `pendingApprovalId == null`. Inspect `/history` to surface an
                                    // actionable native browser takeover card (PA-412).
                                    if (chat.pendingApprovalId == null) {
                                        val histReq = NativeChatRequestBuilder.plannerHistoryRequest(
                                            baseUrlString = profile.urlString,
                                            hostId = target.hostId,
                                            chatId = chat.id,
                                            cookieHeader = cookieHeader,
                                        )
                                        if (histReq != null) {
                                            val help = try {
                                                val histResp = transport.execute(histReq)
                                                if (histResp.statusCode in 200..299) {
                                                    val events = NativeChatEventParser.parseHistoryResponse(
                                                        histResp.body.toString(Charsets.UTF_8),
                                                    )
                                                    findPendingBrowserHelpEvent(events)
                                                } else {
                                                    null
                                                }
                                            } catch (ce: CancellationException) {
                                                throw ce
                                            } catch (_: Exception) {
                                                null
                                            }
                                            if (help != null) {
                                                val key = "${target.hostId ?: "local"}:${help.browserId}"
                                                seenBrowserKeys.add(key)
                                                browserHelps.add(
                                                    AttentionBrowserHelpItem(
                                                        browserId = help.browserId,
                                                        helpId = help.id,
                                                        chatId = chat.id,
                                                        chatTitle = displayTitle,
                                                        reason = help.reason,
                                                        label = displayTitle,
                                                        hostId = target.hostId,
                                                        hostLabel = target.hostLabel,
                                                        pendingCount = 1,
                                                    ),
                                                )
                                                continue
                                            }
                                        }
                                    }
                                    items.add(
                                        AttentionApprovalItem(
                                            approvalId = chat.pendingApprovalId,
                                            sessionId = chat.id,
                                            hostId = target.hostId,
                                            hostLabel = target.hostLabel,
                                            agentKind = NativeApprovalAgentKind.POCKET,
                                            title = displayTitle,
                                            route = route,
                                            pendingCount = 1,
                                        ),
                                    )
                                }
                            } else {
                                firstError = firstError ?: "Could not decode Pocket Agent approvals."
                            }
                        } else {
                            firstError = firstError
                                ?: "Could not load Pocket Agent approvals (HTTP ${resp.statusCode})."
                        }
                    } catch (ce: CancellationException) {
                        throw ce
                    } catch (signedOut: HeadlessClientError.SignedOut) {
                        throw signedOut
                    } catch (_: Exception) {
                        firstError = firstError ?: "Could not load Pocket Agent approvals."
                    }
                }

                val browsersReq = NativeBrowserRequestBuilder.listBrowsersRequest(
                    baseUrlString = profile.urlString,
                    hostId = target.hostId,
                    cookieHeader = cookieHeader,
                )
                if (browsersReq != null) {
                    try {
                        val bResp = transport.execute(browsersReq)
                        if (bResp.statusCode in 200..299) {
                            val bList = NativeBrowserJsonDecoder.parseListResponse(
                                bResp.body.toString(Charsets.UTF_8),
                            )
                            for (browser in bList?.browsers.orEmpty()) {
                                if (browser.safePendingHelp <= 0) continue
                                val key = "${target.hostId ?: "local"}:${browser.id}"
                                if (!seenBrowserKeys.add(key)) continue
                                browserHelps.add(
                                    AttentionBrowserHelpItem(
                                        browserId = browser.id,
                                        helpId = null,
                                        chatId = null,
                                        chatTitle = browser.label,
                                        reason = "An agent is waiting for you to complete an action in this shared browser.",
                                        label = browser.label,
                                        hostId = target.hostId,
                                        hostLabel = target.hostLabel,
                                        pendingCount = browser.safePendingHelp,
                                    ),
                                )
                            }
                        }
                    } catch (ce: CancellationException) {
                        throw ce
                    } catch (_: Exception) {
                        // Best-effort fallback; do not override primary approvals error.
                    }
                }
            }
        }

        return Triple(items, browserHelps, firstError)
    }

    private suspend fun fetchCIFailures(
        profile: ServerProfile,
        cookieHeader: String,
    ): Pair<List<AttentionCIFailureItem>, String?> {
        val path = if (profile.kind == ServerKind.HUB) "/api/hub/ci/agent-builds" else "/api/ci/agent-builds"
        val req = AttentionInboxRequestBuilder.getRequest(
            baseUrlString = profile.urlString,
            path = path,
            cookieHeader = cookieHeader,
        ) ?: return emptyList<AttentionCIFailureItem>() to null

        return try {
            val resp = transport.execute(req)
            if (resp.statusCode == 401 || resp.statusCode == 403) {
                throw HeadlessClientError.SignedOut
            }
            if (resp.statusCode == 404) {
                return emptyList<AttentionCIFailureItem>() to null
            }
            if (resp.statusCode !in 200..299) {
                return emptyList<AttentionCIFailureItem>() to
                    "Could not load failed CI builds (HTTP ${resp.statusCode})."
            }
            val decoded = try {
                json.decodeFromString<InboxCIBuildsListDto>(resp.body.toString(Charsets.UTF_8))
            } catch (_: Exception) {
                return emptyList<AttentionCIFailureItem>() to "Could not decode failed CI builds."
            }
            val failed = decoded.items
                .asSequence()
                .filter { it.state == "failed" && (it.unseen ?: (it.seenAt == null)) }
                .take(25)
                .map { watch ->
                    val route = when {
                        !watch.chatUrl.isNullOrBlank() ->
                            DeepLinkRouter.normalizeHashRoute(watch.chatUrl) ?: fallbackCIRoute(watch)

                        else -> fallbackCIRoute(watch)
                    }
                    AttentionCIFailureItem(
                        watchId = watch.id,
                        hostId = watch.hostId,
                        hostLabel = watch.hostLabel ?: watch.label,
                        repoName = AttentionDigestParser.sanitizeDisplayText(watch.repoName, maxCodePoints = 80),
                        branch = AttentionDigestParser.sanitizeDisplayText(watch.branch, maxCodePoints = 80),
                        buildKey = watch.primaryBuildKey,
                        chatTitle = AttentionDigestParser.sanitizeDisplayText(watch.chatTitle, maxCodePoints = 100),
                        chatKind = watch.chatKind,
                        sessionId = watch.sessionId,
                        conversationId = watch.conversationId,
                        chatId = watch.chatId,
                        chatRoute = route,
                        finishedAtMs = watch.finishedAt,
                    )
                }
                .toList()
            failed to null
        } catch (ce: CancellationException) {
            throw ce
        } catch (signedOut: HeadlessClientError.SignedOut) {
            throw signedOut
        } catch (_: Exception) {
            emptyList<AttentionCIFailureItem>() to "Could not load failed CI builds."
        }
    }

    private fun fallbackCIRoute(watch: InboxCIBuildWatchDto): String = when {
        watch.chatKind == "planner" && !watch.chatId.isNullOrEmpty() ->
            AttentionInboxRequestBuilder.buildSessionHashRoute(
                agentKind = NativeApprovalAgentKind.POCKET,
                sessionId = watch.chatId,
                hostId = watch.hostId,
            )

        !watch.sessionId.isNullOrEmpty() ->
            AttentionInboxRequestBuilder.buildSessionHashRoute(
                agentKind = NativeApprovalAgentKind.CODING,
                sessionId = watch.sessionId,
                hostId = watch.hostId,
            )

        !watch.conversationId.isNullOrEmpty() -> {
            val enc = AttentionInboxRequestBuilder.encodeSegment(watch.conversationId)
            if (!watch.hostId.isNullOrEmpty()) {
                "#/h/${AttentionInboxRequestBuilder.encodeSegment(watch.hostId)}/c/$enc"
            } else {
                "#/c/$enc"
            }
        }

        !watch.hostId.isNullOrEmpty() ->
            "#/h/${AttentionInboxRequestBuilder.encodeSegment(watch.hostId)}"

        else -> "#/"
    }

    private suspend fun fetchKnowledgeStudio(
        profile: ServerProfile,
        cookieHeader: String,
        hostId: String?,
        asOfDate: String,
    ): Triple<List<AttentionDueReviewItem>, AttentionDigestDocument?, List<String>> {
        val prefix = CaptureRequestBuilder.hostPrefix(hostId)
        val vaultsReq = AttentionInboxRequestBuilder.getRequest(
            baseUrlString = profile.urlString,
            path = "$prefix/api/notes/vaults",
            cookieHeader = cookieHeader,
        ) ?: return Triple(emptyList(), null, emptyList())

        val vaults: List<InboxVaultDto> = try {
            val resp = transport.execute(vaultsReq)
            if (resp.statusCode == 401 || resp.statusCode == 403) {
                throw HeadlessClientError.SignedOut
            }
            if (resp.statusCode == 404) {
                return Triple(emptyList(), null, emptyList())
            }
            if (resp.statusCode !in 200..299) {
                return Triple(
                    emptyList(),
                    null,
                    listOf("Could not load Knowledge Studio vaults (HTTP ${resp.statusCode})."),
                )
            }
            try {
                json.decodeFromString<InboxVaultListDto>(resp.body.toString(Charsets.UTF_8)).vaults
            } catch (_: Exception) {
                return Triple(emptyList(), null, listOf("Could not decode Knowledge Studio vaults."))
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (signedOut: HeadlessClientError.SignedOut) {
            throw signedOut
        } catch (_: Exception) {
            return Triple(emptyList(), null, listOf("Could not load Knowledge Studio vaults."))
        }

        if (vaults.isEmpty()) {
            return Triple(emptyList(), null, emptyList())
        }

        // Inspect each vault's `GET /api/notes/vaults/:id/config` (up to 25 vaults in order)
        // to find the vault with `config.knowledge.enabled == true` and its custom inbox folder.
        var selectedVault: InboxVaultDto? = null
        var selectedKnowledgeConfig: InboxVaultKnowledgeConfigDto? = null
        var firstVaultKnowledgeConfig: InboxVaultKnowledgeConfigDto? = null
        var configSuccessCount = 0
        var configErrorCount = 0

        for ((index, vault) in vaults.take(25).withIndex()) {
            val encVault = AttentionInboxRequestBuilder.encodeSegment(vault.id)
            val cfgReq = AttentionInboxRequestBuilder.getRequest(
                baseUrlString = profile.urlString,
                path = "$prefix/api/notes/vaults/$encVault/config",
                cookieHeader = cookieHeader,
            ) ?: continue
            try {
                val cfgResp = transport.execute(cfgReq)
                if (cfgResp.statusCode == 401 || cfgResp.statusCode == 403) {
                    throw HeadlessClientError.SignedOut
                }
                if (cfgResp.statusCode !in 200..299) {
                    configErrorCount += 1
                    continue
                }
                val parsedCfg = try {
                    json.decodeFromString<InboxVaultConfigResponseDto>(cfgResp.body.toString(Charsets.UTF_8))
                } catch (_: Exception) {
                    configErrorCount += 1
                    continue
                }
                configSuccessCount += 1
                val knowledge = parsedCfg.config?.knowledge
                if (index == 0) {
                    firstVaultKnowledgeConfig = knowledge
                }
                if (knowledge?.enabled == true) {
                    selectedVault = vault
                    selectedKnowledgeConfig = knowledge
                    break
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (signedOut: HeadlessClientError.SignedOut) {
                throw signedOut
            } catch (_: Exception) {
                configErrorCount += 1
            }
        }

        val warnings = ArrayList<String>()
        if (selectedVault == null) {
            if (configSuccessCount == 0 && configErrorCount > 0) {
                return Triple(emptyList(), null, listOf("Could not load Knowledge Studio vault configuration."))
            }
            selectedVault = vaults.first()
            selectedKnowledgeConfig = firstVaultKnowledgeConfig
            if (configErrorCount > 0) {
                warnings.add("Some vault configurations could not be checked.")
            }
        }

        val targetVault = selectedVault
        val encodedVault = AttentionInboxRequestBuilder.encodeSegment(targetVault.id)
        val rawInboxFolder = selectedKnowledgeConfig?.folders?.inbox?.trim().orEmpty()
        val inboxFolder = rawInboxFolder.ifEmpty { "inbox" }

        var dueReviews: List<AttentionDueReviewItem> = emptyList()
        val learningReq = AttentionInboxRequestBuilder.getRequest(
            baseUrlString = profile.urlString,
            path = "$prefix/api/notes/vaults/$encodedVault/learning/status?asOf=${AttentionInboxRequestBuilder.encodeQueryValue(asOfDate)}",
            cookieHeader = cookieHeader,
        )
        if (learningReq != null) {
            try {
                val resp = transport.execute(learningReq)
                if (resp.statusCode == 401 || resp.statusCode == 403) {
                    throw HeadlessClientError.SignedOut
                }
                if (resp.statusCode in 200..299) {
                    val decoded = try {
                        json.decodeFromString<InboxLearningStatusDto>(resp.body.toString(Charsets.UTF_8))
                    } catch (_: Exception) {
                        null
                    }
                    if (decoded != null) {
                        dueReviews = decoded.dueForReview.take(20).map { lesson ->
                            AttentionDueReviewItem(
                                vaultId = targetVault.id,
                                vaultName = targetVault.name,
                                hostId = hostId,
                                path = lesson.path,
                                title = AttentionDigestParser.sanitizeDisplayText(lesson.title, maxCodePoints = 120),
                                trackTitle = AttentionDigestParser.sanitizeDisplayText(lesson.trackTitle, maxCodePoints = 80),
                                mastery = lesson.mastery,
                                overdueDays = lesson.overdueDays,
                                nextReview = lesson.nextReview,
                                route = AttentionInboxRequestBuilder.buildNoteHashRoute(
                                    vaultId = targetVault.id,
                                    notePath = lesson.path,
                                    hostId = hostId,
                                ),
                            )
                        }
                    } else {
                        warnings.add("Could not decode due learning reviews.")
                    }
                } else if (resp.statusCode != 404) {
                    warnings.add("Could not load due learning reviews (HTTP ${resp.statusCode}).")
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (signedOut: HeadlessClientError.SignedOut) {
                throw signedOut
            } catch (_: Exception) {
                warnings.add("Could not load due learning reviews.")
            }
        }

        var digestDoc: AttentionDigestDocument? = null
        val treeReq = AttentionInboxRequestBuilder.getRequest(
            baseUrlString = profile.urlString,
            path = "$prefix/api/notes/vaults/$encodedVault/tree",
            cookieHeader = cookieHeader,
        )
        if (treeReq != null) {
            try {
                val treeResp = transport.execute(treeReq)
                if (treeResp.statusCode == 401 || treeResp.statusCode == 403) {
                    throw HeadlessClientError.SignedOut
                }
                if (treeResp.statusCode !in 200..299) {
                    warnings.add("Could not load vault files for daily digest (HTTP ${treeResp.statusCode}).")
                    return Triple(dueReviews, null, warnings)
                }
                val tree = try {
                    json.decodeFromString<InboxVaultTreeDto>(treeResp.body.toString(Charsets.UTF_8))
                } catch (_: Exception) {
                    warnings.add("Could not decode vault files for daily digest.")
                    return Triple(dueReviews, null, warnings)
                }
                val latestPath = AttentionDigestParser.findLatestDigestPath(tree.entries, inboxFolder = inboxFolder)
                if (latestPath != null) {
                    val noteReq = AttentionInboxRequestBuilder.getRequest(
                        baseUrlString = profile.urlString,
                        path = "$prefix/api/notes/vaults/$encodedVault/note?path=${AttentionInboxRequestBuilder.encodeQueryValue(latestPath)}",
                        cookieHeader = cookieHeader,
                    )
                    if (noteReq != null) {
                        val noteResp = transport.execute(noteReq)
                        if (noteResp.statusCode == 401 || noteResp.statusCode == 403) {
                            throw HeadlessClientError.SignedOut
                        }
                        if (noteResp.statusCode in 200..299) {
                            val note = try {
                                json.decodeFromString<InboxNoteDocumentDto>(noteResp.body.toString(Charsets.UTF_8))
                            } catch (_: Exception) {
                                null
                            }
                            if (note != null) {
                                val items = AttentionDigestParser.parseChecklistItems(note.content)
                                digestDoc = AttentionDigestDocument(
                                    vaultId = targetVault.id,
                                    vaultName = targetVault.name,
                                    hostId = hostId,
                                    path = note.path,
                                    version = note.version,
                                    route = AttentionInboxRequestBuilder.buildNoteHashRoute(
                                        vaultId = targetVault.id,
                                        notePath = note.path,
                                        hostId = hostId,
                                    ),
                                    items = items,
                                )
                            } else {
                                warnings.add("Could not decode daily digest note.")
                            }
                        } else {
                            warnings.add("Could not load daily digest note (HTTP ${noteResp.statusCode}).")
                        }
                    }
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (signedOut: HeadlessClientError.SignedOut) {
                throw signedOut
            } catch (_: Exception) {
                warnings.add("Could not load daily digest.")
            }
        }

        return Triple(dueReviews, digestDoc, warnings)
    }

    private fun extractErrorMessage(body: ByteArray): String? = try {
        val root = json.parseToJsonElement(body.toString(Charsets.UTF_8)).jsonObject
        val errorObj = root["error"] as? JsonObject
        (errorObj?.get("message") as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
    } catch (_: Exception) {
        null
    }
}
