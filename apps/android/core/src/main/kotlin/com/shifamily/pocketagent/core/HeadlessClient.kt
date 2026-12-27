package com.shifamily.pocketagent.core

import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import java.io.IOException
import java.util.Locale
import java.util.UUID
import kotlin.math.max

// ---- Headless App Lock, Target Hints & Transport Seams ----

/**
 * Evaluates whether headless execution (Android App Actions / Tasker explicit intents)
 * must be refused because PocketAgent's App Lock is enabled and locked.
 */
fun interface HeadlessAppLockChecker {
    fun isLockedForHeadlessExecution(): Boolean
}

class StaticHeadlessAppLockChecker(
    private val locked: Boolean,
) : HeadlessAppLockChecker {
    override fun isLockedForHeadlessExecution(): Boolean = locked
}

/** Non-secret cached Hub host and Notes vault hints available offline without booting WebView. */
data class HeadlessTargetHints(
    val hosts: List<CaptureHostOption> = emptyList(),
    val vaultsByHostKey: Map<String, List<CaptureVaultOption>> = emptyMap(),
    val lastHostId: String? = null,
    val lastVaultIdByHostKey: Map<String, String> = emptyMap(),
) {
    fun vaultsForHost(hostId: String?): List<CaptureVaultOption> =
        vaultsByHostKey[hostId.orEmpty()].orEmpty()

    fun lastVaultIdForHost(hostId: String?): String? =
        lastVaultIdByHostKey[hostId.orEmpty()]
}

fun interface HeadlessTargetHintsProvider {
    fun loadHints(profileId: String): HeadlessTargetHints?
}

/**
 * Same-origin HTTP & SSE transport seam for [HeadlessClient].
 *
 * Implementations MUST validate the initial URL against [originGuard], disable automatic
 * cookie jars, and refuse cross-origin HTTP 3xx redirects by throwing
 * [HeadlessClientError.CrossOriginRedirectRefused] (or [SameOriginRedirectException]).
 */
interface HeadlessHttpTransport {
    suspend fun execute(request: HttpRequest, originGuard: OriginGuard): HttpResponse

    suspend fun streamSse(
        request: HttpRequest,
        originGuard: OriginGuard,
        maxBytes: Int = DEFAULT_MAX_SSE_BYTES,
        onLine: (String) -> Boolean,
    ): Int

    companion object {
        const val DEFAULT_MAX_SSE_BYTES: Int = 512 * 1024
    }
}

/** Errors surfaced by [HeadlessClient] (always concise, user-safe, zero secrets). */
sealed class HeadlessClientError(val userMessage: String) : IOException(userMessage) {
    data object AppLocked : HeadlessClientError("Unlock PocketAgent to continue.")
    data object SignedOut : HeadlessClientError("Unlock PocketAgent to continue — please sign in first.")
    data object NotConfigured : HeadlessClientError("Open PocketAgent to connect a server first.")
    data object InvalidServerUrl : HeadlessClientError("The configured PocketAgent server URL is invalid.")
    data object CrossOriginRedirectRefused :
        HeadlessClientError("Refused an unexpected cross-origin redirect from the server.")

    data class InvalidInput(val detail: String) : HeadlessClientError(detail)
    data object NoVaultAvailable : HeadlessClientError(
        "No Notes vault is available yet. Open PocketAgent while online once to load your vaults.",
    )

    data class AgentNotFound(val agentName: String) :
        HeadlessClientError("No Pocket Agent named \"$agentName\" was found.")

    data class ServerError(val statusCode: Int, val detail: String) : HeadlessClientError(
        detail.ifBlank { "Server returned HTTP $statusCode." },
    )

    data class NetworkUnavailable(val detail: String) : HeadlessClientError(
        detail.ifBlank { "Could not reach your PocketAgent server." },
    )
}

/** Destinations supported by headless capture actions. */
enum class HeadlessCaptureDestination(
    val wireValue: String,
    val displayName: String,
    val captureDestination: CaptureDestination,
) {
    DAILY("daily", "Daily Note", CaptureDestination.DAILY_NOTE),
    INBOX("inbox", "Inbox", CaptureDestination.INBOX_NOTE),
    CLIP("clip", "Notes Clip", CaptureDestination.NOTES_CLIP);

    companion object {
        fun fromWire(raw: String?): HeadlessCaptureDestination? = when (raw?.trim()?.lowercase(Locale.US)) {
            "daily", "daily_note", "daily-note" -> DAILY
            "inbox", "inbox_note", "inbox-note" -> INBOX
            "clip", "notes_clip", "notes-clip" -> CLIP
            else -> null
        }
    }
}

/** Result of a headless capture action. */
sealed class HeadlessCaptureResult {
    abstract val dialog: String

    data class Sent(
        val destination: HeadlessCaptureDestination,
        val deduplicated: Boolean,
        override val dialog: String,
    ) : HeadlessCaptureResult()

    data class QueuedOffline(
        val destination: HeadlessCaptureDestination,
        val itemId: String,
        override val dialog: String,
    ) : HeadlessCaptureResult()
}

/**
 * Counts-only status summary returned by headless status checks.
 *
 * Privacy invariant: carries strictly server name/kind and numeric counts — never
 * prompts, chat titles, terminal commands, diffs, transcripts, or file paths.
 */
data class HeadlessStatusSummary(
    val serverName: String,
    val serverKind: ServerKind,
    val runningAgents: Int,
    val pendingApprovals: Int,
    val unreadCount: Int = 0,
    val queuedCount: Int = 0,
    val onlineHosts: Int = 1,
    val totalHosts: Int = 1,
) {
    val safeRunningAgents: Int = max(0, runningAgents)
    val safePendingApprovals: Int = max(0, pendingApprovals)
    val safeUnreadCount: Int = max(0, unreadCount)
    val safeQueuedCount: Int = max(0, queuedCount)
    val safeOnlineHosts: Int = max(0, onlineHosts)
    val safeTotalHosts: Int = max(0, totalHosts)

    val spokenSummary: String
        get() {
            val parts = ArrayList<String>()
            if (safeRunningAgents == 0 && safePendingApprovals == 0) {
                if (safeUnreadCount > 0) {
                    val suffix = if (safeUnreadCount == 1) "unread update" else "unread updates"
                    parts.add("No agents running, no approvals waiting, $safeUnreadCount $suffix")
                } else {
                    parts.add("All clear — no agents running and no approvals waiting")
                }
            } else {
                parts.add(
                    when (safeRunningAgents) {
                        0 -> "No agents running"
                        1 -> "1 agent running"
                        else -> "$safeRunningAgents agents running"
                    },
                )
                parts.add(
                    when (safePendingApprovals) {
                        0 -> "no approvals waiting"
                        1 -> "1 waiting for approval"
                        else -> "$safePendingApprovals waiting for approval"
                    },
                )
            }
            var sentence = parts.joinToString(", ") + "."
            if (serverKind == ServerKind.HUB && safeTotalHosts > 0 && safeOnlineHosts < safeTotalHosts) {
                val offline = safeTotalHosts - safeOnlineHosts
                sentence += if (offline == 1) " 1 host is offline." else " $offline hosts are offline."
            }
            return sentence
        }
}

/**
 * Result of a headless `AskPocketAgent` turn.
 *
 * Invariant: headless App Actions NEVER auto-approve any tool call and NEVER execute
 * raw shell commands.
 */
data class HeadlessAskResult(
    val chatId: String,
    val agentName: String,
    val snippet: String,
    val needsApproval: Boolean,
    val timedOut: Boolean = false,
    val dialog: String,
) {
    companion object {
        const val APPROVAL_NEEDED_MESSAGE: String = "Approval needed — open PocketAgent to review."
    }
}

/** Parsed outcome of a Pocket Agent SSE stream (`POST /api/planner/chats/:id/messages`). */
class HeadlessPlannerStreamOutcome {
    private val json = Json { ignoreUnknownKeys = true }

    val completedTexts: MutableList<String> = ArrayList()
    var streamingDelta: String = ""
        private set
    var needsApproval: Boolean = false
        private set
    var turnComplete: Boolean = false
        private set
    var errorNotice: String? = null
        private set

    /**
     * Consumes a single SSE line (e.g. `data: {...}`).
     * Returns `true` to keep streaming, or `false` once a terminal or approval event arrives.
     */
    fun consumeSseLine(line: String): Boolean {
        val trimmed = line.trim()
        if (!trimmed.startsWith("data:")) return true
        val payload = trimmed.removePrefix("data:").trim()
        if (payload.isEmpty()) return true
        val obj = try {
            json.parseToJsonElement(payload).jsonObject
        } catch (_: Exception) {
            return true
        }
        val kind = (obj["kind"] as? JsonPrimitive)?.contentOrNull ?: return true
        return when (kind) {
            "permission_request", "browser_help_request" -> {
                // Never auto-approve anything from a headless action; stop immediately.
                needsApproval = true
                false
            }

            "tool_use" -> {
                // Discard interim pre-tool scratchpad deltas (mirrors server SpokenTextPipeline).
                streamingDelta = ""
                true
            }

            "text_delta" -> {
                val text = (obj["text"] as? JsonPrimitive)?.contentOrNull
                if (text != null) {
                    streamingDelta += text
                }
                true
            }

            "text" -> {
                val interim = (obj["interim"] as? JsonPrimitive)?.booleanOrNull ?: false
                val text = (obj["text"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
                if (!interim && text.isNotEmpty()) {
                    completedTexts.add(text)
                    streamingDelta = ""
                }
                true
            }

            "notice" -> {
                val level = (obj["level"] as? JsonPrimitive)?.contentOrNull
                val text = (obj["text"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
                if (level == "error" && text.isNotEmpty()) {
                    errorNotice = text
                }
                true
            }

            "turn_complete" -> {
                turnComplete = true
                false
            }

            else -> true
        }
    }

    fun bestResponseText(): String =
        if (completedTexts.isNotEmpty()) {
            completedTexts.joinToString("\n\n")
        } else {
            streamingDelta.trim()
        }

    companion object {
        /** Truncates by Unicode code point so emoji / supplementary-plane chars are never split. */
        fun formatSnippet(raw: String, maxCodePoints: Int = 360): String {
            val collapsed = raw.replace("\r\n", "\n").replace('\r', '\n').trim()
            if (collapsed.isEmpty() || maxCodePoints <= 0) return ""
            val sb = StringBuilder()
            var count = 0
            var truncated = false
            var i = 0
            while (i < collapsed.length) {
                if (count >= maxCodePoints) {
                    truncated = true
                    break
                }
                val cp = collapsed.codePointAt(i)
                val step = Character.charCount(cp)
                if (Character.isValidCodePoint(cp) && cp !in 0xD800..0xDFFF) {
                    sb.appendCodePoint(cp)
                    count += 1
                }
                i += step
            }
            val result = sb.toString().trim()
            return if (truncated) "$result…" else result
        }
    }
}

/** Pure request builders for headless App Actions against existing PocketAgent API routes. */
object HeadlessRequestBuilder {
    private val json = Json { encodeDefaults = false }
    private val opaqueIdRegex = Regex("^[A-Za-z0-9_.:-]{1,128}$")

    @Serializable
    private data class CreateWorkspaceChatBody(
        val workspaceId: String? = null,
        val title: String? = null,
    )

    fun sanitizeId(raw: String?): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty() || trimmed == "." || trimmed == ".." || trimmed.contains("..")) return null
        return if (opaqueIdRegex.matches(trimmed)) trimmed else null
    }

    fun statusSummaryRequest(
        profile: ServerProfile,
        hostId: String? = null,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = normalizeBase(profile.urlString) ?: return null
        val cleanHost = if (profile.kind == ServerKind.HUB) sanitizeId(hostId) else null
        val path = if (cleanHost != null) {
            "${CaptureRequestBuilder.hostPrefix(cleanHost)}/api/agents/summary"
        } else {
            WidgetSummaryMapper.endpointPath(profile.kind)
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

    fun listPlannerWorkspacesRequest(
        baseUrlString: String,
        hostId: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = normalizeBase(baseUrlString) ?: return null
        return HttpRequest(
            url = "$normalized${CaptureRequestBuilder.hostPrefix(hostId)}/api/planner/workspaces",
            method = "GET",
            headers = mapOf(
                "Accept" to "application/json",
                "Cookie" to cookieHeader,
            ),
        )
    }

    fun createPlannerChatRequest(
        baseUrlString: String,
        hostId: String?,
        workspaceId: String?,
        title: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val normalized = normalizeBase(baseUrlString) ?: return null
        val origin = Origin.fromUrlString(normalized) ?: return null
        val body = json.encodeToString(CreateWorkspaceChatBody(workspaceId = workspaceId, title = title))
        return HttpRequest(
            url = "$normalized${CaptureRequestBuilder.hostPrefix(hostId)}/api/planner/chats",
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

    fun sendPlannerMessageRequest(
        baseUrlString: String,
        hostId: String?,
        chatId: String,
        content: String,
        cookieHeader: String,
    ): HttpRequest? = CaptureRequestBuilder.sendPlannerMessageRequest(
        baseUrlString = baseUrlString,
        hostId = hostId,
        chatId = chatId,
        content = content,
        attachmentIds = emptyList(),
        cookieHeader = cookieHeader,
    )

    private fun normalizeBase(raw: String): String? = try {
        ServerURLNormalizer.normalize(raw)
    } catch (_: ServerURLValidationError) {
        null
    }
}

/**
 * Pure Kotlin/JVM headless client powering Android App Actions & Tasker-compatible explicit intents:
 * - [checkStatus]: counts-only `GET /api/agents/summary` or `/api/hub/agents/summary`
 * - [capture]: direct note clip/capture or `OfflineCaptureQueueStore` fallback when unreachable
 * - [askPocketAgent]: starts a Pocket Agent turn, streaming SSE with bounded timeout and
 *   strictly refusing to auto-approve tool calls or run raw shell commands.
 *
 * Fail-closed: refuses every operation with zero network calls and zero queue writes whenever
 * [AppLockPolicy] is locked or the user is signed out.
 */
class HeadlessClient(
    private val transport: HeadlessHttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
    private val lockChecker: HeadlessAppLockChecker,
    private val queueStore: OfflineCaptureQueueStore? = null,
    private val hintsProvider: HeadlessTargetHintsProvider? = null,
    private val askStreamTimeoutMs: Long = DEFAULT_ASK_STREAM_TIMEOUT_MS,
) {
    private val json = Json { ignoreUnknownKeys = true }

    // ---- 1. Check Status ----

    @Throws(HeadlessClientError::class)
    suspend fun checkStatus(
        profile: ServerProfile?,
        hostId: String? = null,
        hostDisplayName: String? = null,
    ): HeadlessStatusSummary {
        val (activeProfile, originGuard, cookieHeader) = requireAuthenticatedContext(profile)
        val targetHostId = if (activeProfile.kind == ServerKind.HUB) {
            HeadlessRequestBuilder.sanitizeId(hostId)
        } else {
            null
        }
        val req = HeadlessRequestBuilder.statusSummaryRequest(
            profile = activeProfile,
            hostId = targetHostId,
            cookieHeader = cookieHeader,
        ) ?: throw HeadlessClientError.InvalidServerUrl

        val resp = executeProtected(req, originGuard)
        if (resp.statusCode == 401 || resp.statusCode == 403) {
            throw HeadlessClientError.SignedOut
        }
        if (resp.statusCode !in 200..299) {
            throw HeadlessClientError.ServerError(
                statusCode = resp.statusCode,
                detail = extractErrorMessage(resp.body) ?: "Could not fetch status.",
            )
        }

        val bodyText = resp.body.toString(Charsets.UTF_8)
        return if (activeProfile.kind == ServerKind.HUB && targetHostId == null) {
            val dto = try {
                json.decodeFromString<HubAgentSummaryResponseDto>(bodyText)
            } catch (_: Exception) {
                throw HeadlessClientError.ServerError(resp.statusCode, "Unexpected Hub status response.")
            }
            val total = dto.hosts.size
            val online = dto.hosts.count { it.online && it.status == "ok" }
            HeadlessStatusSummary(
                serverName = activeProfile.name,
                serverKind = ServerKind.HUB,
                runningAgents = dto.totals.running,
                pendingApprovals = dto.totals.needYou,
                unreadCount = dto.totals.unread,
                queuedCount = dto.totals.queued,
                onlineHosts = online,
                totalHosts = total,
            )
        } else {
            val dto = try {
                json.decodeFromString<AgentStatusSummaryDto>(bodyText)
            } catch (_: Exception) {
                throw HeadlessClientError.ServerError(resp.statusCode, "Unexpected agent status response.")
            }
            val cleanHostName = hostDisplayName?.trim()?.ifEmpty { null }
            val resolvedName = cleanHostName ?: targetHostId ?: activeProfile.name
            val effectiveKind = when {
                targetHostId != null -> ServerKind.STANDALONE
                activeProfile.kind == ServerKind.UNKNOWN -> ServerKind.STANDALONE
                else -> activeProfile.kind
            }
            HeadlessStatusSummary(
                serverName = resolvedName,
                serverKind = effectiveKind,
                runningAgents = dto.running,
                pendingApprovals = dto.needYou,
                unreadCount = dto.unread,
                queuedCount = dto.queued,
                onlineHosts = 1,
                totalHosts = 1,
            )
        }
    }

    // ---- 2. Capture to PocketAgent ----

    @Throws(HeadlessClientError::class)
    suspend fun capture(
        profile: ServerProfile?,
        text: String,
        urlString: String? = null,
        destination: HeadlessCaptureDestination = HeadlessCaptureDestination.DAILY,
        hostId: String? = null,
        vaultId: String? = null,
        nowEpochMs: Long = System.currentTimeMillis(),
    ): HeadlessCaptureResult {
        val (activeProfile, originGuard, cookieHeader) = requireAuthenticatedContext(profile)

        val extracted = SharePayloadExtractor.extract(
            urls = if (urlString != null) listOf(urlString) else emptyList(),
            texts = listOf(text),
        )
        if (destination == HeadlessCaptureDestination.CLIP && !extracted.hasValidUrl) {
            throw HeadlessClientError.InvalidInput("Notes Clip requires a valid http:// or https:// URL.")
        }
        val bodyText = if (destination == HeadlessCaptureDestination.CLIP) {
            extracted.text
        } else {
            SharePayloadExtractor.composeBodyText(
                urlString = extracted.urlString,
                sharedText = extracted.text,
                userNote = "",
                title = null,
            )
        }
        if (destination != HeadlessCaptureDestination.CLIP && bodyText.isEmpty()) {
            throw HeadlessClientError.InvalidInput("Provide text or a URL to capture.")
        }

        val explicitHostId = if (activeProfile.kind == ServerKind.HUB) {
            HeadlessRequestBuilder.sanitizeId(hostId)
        } else {
            null
        }
        val explicitVaultId = HeadlessRequestBuilder.sanitizeId(vaultId)

        val (resolvedHostId, resolvedVaultId) = if (explicitVaultId != null) {
            val h = explicitHostId ?: resolveTargetHostId(activeProfile, originGuard, cookieHeader)
            h to explicitVaultId
        } else {
            resolveHostAndVault(activeProfile, explicitHostId, originGuard, cookieHeader)
        }

        if (resolvedVaultId == null) {
            throw HeadlessClientError.NoVaultAvailable
        }

        val captureUuid = UUID.randomUUID().toString()
        val captureId = "android-headless-${captureUuid.lowercase(Locale.US)}"
        val req = when (destination) {
            HeadlessCaptureDestination.CLIP -> {
                val safeUrl = extracted.urlString
                    ?: throw HeadlessClientError.InvalidInput("Notes Clip requires a valid http:// or https:// URL.")
                CaptureRequestBuilder.clipUrlRequest(
                    baseUrlString = activeProfile.urlString,
                    hostId = resolvedHostId,
                    vaultId = resolvedVaultId,
                    urlString = safeUrl,
                    note = bodyText.ifEmpty { null },
                    cookieHeader = cookieHeader,
                )
            }

            HeadlessCaptureDestination.DAILY,
            HeadlessCaptureDestination.INBOX,
            -> CaptureRequestBuilder.noteCaptureRequest(
                baseUrlString = activeProfile.urlString,
                hostId = resolvedHostId,
                vaultId = resolvedVaultId,
                target = if (destination == HeadlessCaptureDestination.DAILY) "daily" else "inbox",
                captureId = captureId,
                text = bodyText,
                title = null,
                attachmentIds = emptyList(),
                cookieHeader = cookieHeader,
            )
        } ?: throw HeadlessClientError.InvalidServerUrl

        return try {
            val resp = executeProtected(req, originGuard)
            when {
                resp.statusCode == 401 || resp.statusCode == 403 -> throw HeadlessClientError.SignedOut
                resp.statusCode in 200..299 -> {
                    val deduped = parseJsonBoolField(resp.body, "deduplicated") == true
                    val dialog = if (deduped) {
                        "Already saved in ${destination.displayName}."
                    } else {
                        when (destination) {
                            HeadlessCaptureDestination.CLIP -> "Clipped to Notes."
                            HeadlessCaptureDestination.DAILY -> "Added to your Daily Note."
                            HeadlessCaptureDestination.INBOX -> "Saved to Notes Inbox."
                        }
                    }
                    HeadlessCaptureResult.Sent(destination = destination, deduplicated = deduped, dialog = dialog)
                }

                resp.statusCode == 408 || resp.statusCode == 429 || resp.statusCode >= 500 -> enqueueOfflineCapture(
                    profile = activeProfile,
                    hostId = resolvedHostId,
                    vaultId = resolvedVaultId,
                    destination = destination,
                    captureUuid = captureUuid,
                    captureId = captureId,
                    urlString = extracted.urlString,
                    text = bodyText,
                    nowEpochMs = nowEpochMs,
                )

                else -> throw HeadlessClientError.ServerError(
                    statusCode = resp.statusCode,
                    detail = extractErrorMessage(resp.body) ?: "Capture failed (${resp.statusCode}).",
                )
            }
        } catch (err: HeadlessClientError) {
            if (err is HeadlessClientError.NetworkUnavailable) {
                enqueueOfflineCapture(
                    profile = activeProfile,
                    hostId = resolvedHostId,
                    vaultId = resolvedVaultId,
                    destination = destination,
                    captureUuid = captureUuid,
                    captureId = captureId,
                    urlString = extracted.urlString,
                    text = bodyText,
                    nowEpochMs = nowEpochMs,
                )
            } else {
                throw err
            }
        }
    }

    // ---- 3. Ask Pocket Agent ----

    @Throws(HeadlessClientError::class)
    suspend fun askPocketAgent(
        profile: ServerProfile?,
        prompt: String,
        agentName: String? = null,
        workspaceId: String? = null,
        hostId: String? = null,
    ): HeadlessAskResult {
        val (activeProfile, originGuard, cookieHeader) = requireAuthenticatedContext(profile)
        val trimmedPrompt = prompt.trim()
        if (trimmedPrompt.isEmpty()) {
            throw HeadlessClientError.InvalidInput("Ask a question or enter a prompt.")
        }

        val resolvedHostId = if (activeProfile.kind == ServerKind.HUB) {
            HeadlessRequestBuilder.sanitizeId(hostId)
                ?: resolveTargetHostId(activeProfile, originGuard, cookieHeader)
        } else {
            null
        }

        // 1. Resolve target Pocket Agent workspace (never runs raw shell commands).
        val workspace = run {
            val cleanWsId = HeadlessRequestBuilder.sanitizeId(workspaceId)
            if (cleanWsId != null) {
                val cleanName = agentName?.trim()?.take(80)?.ifEmpty { null } ?: "Pocket Agent"
                PlannerWorkspaceSummary(id = cleanWsId, name = cleanName, isDefault = null)
            } else {
                resolvePlannerWorkspace(
                    profile = activeProfile,
                    originGuard = originGuard,
                    hostId = resolvedHostId,
                    requestedName = agentName,
                    cookieHeader = cookieHeader,
                )
            }
        }

        // 2. Create a fresh chat so headless actions never collide (409 busy) with interactive turns.
        val chatTitle = "Action: ${HeadlessPlannerStreamOutcome.formatSnippet(trimmedPrompt, maxCodePoints = 48)}"
        val createReq = HeadlessRequestBuilder.createPlannerChatRequest(
            baseUrlString = activeProfile.urlString,
            hostId = resolvedHostId,
            workspaceId = workspace?.id,
            title = chatTitle,
            cookieHeader = cookieHeader,
        ) ?: throw HeadlessClientError.InvalidServerUrl

        val createResp = executeProtected(createReq, originGuard)
        if (createResp.statusCode == 401 || createResp.statusCode == 403) {
            throw HeadlessClientError.SignedOut
        }
        if (createResp.statusCode !in 200..299) {
            throw HeadlessClientError.ServerError(
                statusCode = createResp.statusCode,
                detail = extractErrorMessage(createResp.body) ?: "Could not start Pocket Agent chat.",
            )
        }
        val chatId = parseJsonStringField(createResp.body, "id")
            ?: throw HeadlessClientError.ServerError(
                createResp.statusCode,
                "Unexpected response when creating Pocket Agent chat.",
            )

        // 3. Stream SSE reply with bounded wall-clock timeout; stop immediately on permission_request.
        val msgReq = HeadlessRequestBuilder.sendPlannerMessageRequest(
            baseUrlString = activeProfile.urlString,
            hostId = resolvedHostId,
            chatId = chatId,
            content = trimmedPrompt,
            cookieHeader = cookieHeader,
        ) ?: throw HeadlessClientError.InvalidServerUrl

        val resolvedAgentName = workspace?.name ?: "Pocket Agent"
        val outcome = HeadlessPlannerStreamOutcome()
        val outcomeLock = Any()

        val statusCode: Int? = try {
            withTimeoutOrNull(max(50L, askStreamTimeoutMs)) {
                transport.streamSse(
                    request = msgReq,
                    originGuard = originGuard,
                    maxBytes = HeadlessHttpTransport.DEFAULT_MAX_SSE_BYTES,
                ) { line ->
                    synchronized(outcomeLock) {
                        outcome.consumeSseLine(line)
                    }
                }
            }
        } catch (err: HeadlessClientError) {
            throw err
        } catch (_: SameOriginRedirectException) {
            throw HeadlessClientError.CrossOriginRedirectRefused
        } catch (err: Exception) {
            synchronized(outcomeLock) {
                if (outcome.needsApproval) {
                    return HeadlessAskResult(
                        chatId = chatId,
                        agentName = resolvedAgentName,
                        snippet = "",
                        needsApproval = true,
                        timedOut = false,
                        dialog = HeadlessAskResult.APPROVAL_NEEDED_MESSAGE,
                    )
                }
            }
            throw HeadlessClientError.NetworkUnavailable(err.message.orEmpty())
        }

        if (statusCode == null) {
            synchronized(outcomeLock) {
                if (outcome.needsApproval) {
                    return HeadlessAskResult(
                        chatId = chatId,
                        agentName = resolvedAgentName,
                        snippet = "",
                        needsApproval = true,
                        timedOut = false,
                        dialog = HeadlessAskResult.APPROVAL_NEEDED_MESSAGE,
                    )
                }
                val partialSnippet = HeadlessPlannerStreamOutcome.formatSnippet(outcome.bestResponseText())
                return HeadlessAskResult(
                    chatId = chatId,
                    agentName = resolvedAgentName,
                    snippet = partialSnippet,
                    needsApproval = false,
                    timedOut = true,
                    dialog = "$resolvedAgentName is still working — open PocketAgent to check.",
                )
            }
        }

        if (statusCode == 401 || statusCode == 403) {
            throw HeadlessClientError.SignedOut
        }
        if (statusCode !in 200..299) {
            throw HeadlessClientError.ServerError(
                statusCode = statusCode,
                detail = "Pocket Agent could not process the request (HTTP $statusCode).",
            )
        }

        synchronized(outcomeLock) {
            if (outcome.needsApproval) {
                return HeadlessAskResult(
                    chatId = chatId,
                    agentName = resolvedAgentName,
                    snippet = "",
                    needsApproval = true,
                    timedOut = false,
                    dialog = HeadlessAskResult.APPROVAL_NEEDED_MESSAGE,
                )
            }

            val snippet = HeadlessPlannerStreamOutcome.formatSnippet(outcome.bestResponseText())
            if (snippet.isNotEmpty()) {
                return HeadlessAskResult(
                    chatId = chatId,
                    agentName = resolvedAgentName,
                    snippet = snippet,
                    needsApproval = false,
                    timedOut = false,
                    dialog = snippet,
                )
            }

            val errNotice = outcome.errorNotice
            if (errNotice != null) {
                return HeadlessAskResult(
                    chatId = chatId,
                    agentName = resolvedAgentName,
                    snippet = "",
                    needsApproval = false,
                    timedOut = false,
                    dialog = "Pocket Agent reported an error: ${HeadlessPlannerStreamOutcome.formatSnippet(errNotice, 180)}",
                )
            }

            return HeadlessAskResult(
                chatId = chatId,
                agentName = resolvedAgentName,
                snippet = "",
                needsApproval = false,
                timedOut = !outcome.turnComplete,
                dialog = if (outcome.turnComplete) {
                    "$resolvedAgentName finished. Open PocketAgent to view details."
                } else {
                    "$resolvedAgentName is still working — open PocketAgent to view the reply."
                },
            )
        }
    }

    // ---- Internal Helpers ----

    private data class AuthContext(
        val profile: ServerProfile,
        val originGuard: OriginGuard,
        val cookieHeader: String,
    )

    private fun requireAuthenticatedContext(profile: ServerProfile?): AuthContext {
        if (lockChecker.isLockedForHeadlessExecution()) {
            throw HeadlessClientError.AppLocked
        }
        if (profile == null) {
            throw HeadlessClientError.NotConfigured
        }
        val originGuard = OriginGuard.fromUrlString(profile.urlString)
            ?: throw HeadlessClientError.InvalidServerUrl
        val cookieHeader = PushCookieFilter.extractSessionCookieHeader(cookieHeaderProvider(originGuard.allowedOrigin))
            ?: throw HeadlessClientError.SignedOut
        return AuthContext(profile = profile, originGuard = originGuard, cookieHeader = cookieHeader)
    }

    private suspend fun executeProtected(
        request: HttpRequest,
        originGuard: OriginGuard,
    ): HttpResponse {
        if (!originGuard.isSameOriginNavigation(request.url)) {
            throw HeadlessClientError.CrossOriginRedirectRefused
        }
        return try {
            val resp = transport.execute(request, originGuard)
            if (SameOriginRedirectPolicy.isRedirectStatus(resp.statusCode)) {
                val loc = resp.headers.entries.firstOrNull { it.key.equals("Location", ignoreCase = true) }?.value
                val decision = SameOriginRedirectPolicy.evaluateRedirect(request.url, loc, originGuard)
                if (decision is RedirectDecision.RefuseCrossOrigin) {
                    throw HeadlessClientError.CrossOriginRedirectRefused
                }
            }
            resp
        } catch (err: HeadlessClientError) {
            throw err
        } catch (_: SameOriginRedirectException) {
            throw HeadlessClientError.CrossOriginRedirectRefused
        } catch (err: Exception) {
            throw HeadlessClientError.NetworkUnavailable(err.message.orEmpty())
        }
    }

    private suspend fun resolveTargetHostId(
        profile: ServerProfile,
        originGuard: OriginGuard,
        cookieHeader: String,
    ): String? {
        if (profile.kind != ServerKind.HUB) return null
        val cached = hintsProvider?.loadHints(profile.id)
        val cachedLast = cached?.lastHostId?.takeIf { it.isNotBlank() }
        if (cachedLast != null) return cachedLast
        val cachedDefault = cached?.hosts?.firstOrNull { it.online }?.hostId
            ?: cached?.hosts?.firstOrNull()?.hostId
        if (cachedDefault != null) return cachedDefault

        val req = CaptureRequestBuilder.listHubHostsRequest(profile.urlString, cookieHeader) ?: return null
        val resp = try {
            executeProtected(req, originGuard)
        } catch (_: Exception) {
            return null
        }
        if (resp.statusCode !in 200..299) return null
        val hosts = CaptureTargetMetadataParser.parseHubHosts(resp.body.toString(Charsets.UTF_8))
        return hosts.firstOrNull { it.online }?.hostId ?: hosts.firstOrNull()?.hostId
    }

    private suspend fun resolveHostAndVault(
        profile: ServerProfile,
        explicitHostId: String?,
        originGuard: OriginGuard,
        cookieHeader: String,
    ): Pair<String?, String?> {
        val cached = hintsProvider?.loadHints(profile.id)
        val resolvedHostId = if (profile.kind == ServerKind.HUB) {
            explicitHostId ?: resolveTargetHostId(profile, originGuard, cookieHeader)
        } else {
            null
        }
        val cachedVaults = cached?.vaultsForHost(resolvedHostId).orEmpty()
        val lastVault = cached?.lastVaultIdForHost(resolvedHostId)
        if (lastVault != null && cachedVaults.any { it.id == lastVault }) {
            return resolvedHostId to lastVault
        }
        if (cachedVaults.isNotEmpty()) {
            return resolvedHostId to cachedVaults.first().id
        }

        val req = CaptureRequestBuilder.listVaultsRequest(profile.urlString, resolvedHostId, cookieHeader)
            ?: return resolvedHostId to null
        val resp = try {
            executeProtected(req, originGuard)
        } catch (_: Exception) {
            return resolvedHostId to null
        }
        if (resp.statusCode !in 200..299) return resolvedHostId to null
        val vaults = CaptureTargetMetadataParser.parseVaults(resp.body.toString(Charsets.UTF_8))
        return resolvedHostId to vaults.firstOrNull()?.id
    }

    private data class PlannerWorkspaceSummary(
        val id: String,
        val name: String,
        val isDefault: Boolean?,
    )

    private suspend fun resolvePlannerWorkspace(
        profile: ServerProfile,
        originGuard: OriginGuard,
        hostId: String?,
        requestedName: String?,
        cookieHeader: String,
    ): PlannerWorkspaceSummary? {
        val trimmedName = requestedName?.trim().orEmpty()
        val req = HeadlessRequestBuilder.listPlannerWorkspacesRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            cookieHeader = cookieHeader,
        ) ?: run {
            if (trimmedName.isNotEmpty()) throw HeadlessClientError.InvalidServerUrl
            return null
        }

        val resp = executeProtected(req, originGuard)
        if (resp.statusCode == 401 || resp.statusCode == 403) {
            throw HeadlessClientError.SignedOut
        }
        if (resp.statusCode !in 200..299) {
            if (trimmedName.isNotEmpty()) {
                throw HeadlessClientError.ServerError(
                    statusCode = resp.statusCode,
                    detail = extractErrorMessage(resp.body) ?: "Could not list Pocket Agents.",
                )
            }
            return null
        }

        val workspaces = parseWorkspaces(resp.body)
        if (trimmedName.isNotEmpty()) {
            val needle = trimmedName.lowercase(Locale.US)
            workspaces.firstOrNull { it.name.trim().lowercase(Locale.US) == needle }?.let { return it }
            val prefixMatches = workspaces.filter { it.name.lowercase(Locale.US).startsWith(needle) }
            if (prefixMatches.size == 1) return prefixMatches.first()
            val containsMatches = workspaces.filter { it.name.lowercase(Locale.US).contains(needle) }
            if (containsMatches.size == 1) return containsMatches.first()
            throw HeadlessClientError.AgentNotFound(trimmedName)
        }
        return workspaces.firstOrNull { it.isDefault == true } ?: workspaces.firstOrNull()
    }

    private fun parseWorkspaces(bodyBytes: ByteArray): List<PlannerWorkspaceSummary> = try {
        val root = json.parseToJsonElement(bodyBytes.toString(Charsets.UTF_8))
        val arr = when (root) {
            is JsonArray -> root
            is JsonObject -> (root["workspaces"] as? JsonArray) ?: emptyList()
            else -> emptyList()
        }
        arr.mapNotNull { el ->
            val obj = el as? JsonObject ?: return@mapNotNull null
            val id = (obj["id"] as? JsonPrimitive)?.contentOrNull?.trim()?.ifEmpty { null } ?: return@mapNotNull null
            val name = (obj["name"] as? JsonPrimitive)?.contentOrNull?.trim()?.ifEmpty { null } ?: id
            val isDefault = (obj["isDefault"] as? JsonPrimitive)?.booleanOrNull
            PlannerWorkspaceSummary(id = id, name = name, isDefault = isDefault)
        }
    } catch (_: Exception) {
        emptyList()
    }

    private fun enqueueOfflineCapture(
        profile: ServerProfile,
        hostId: String?,
        vaultId: String,
        destination: HeadlessCaptureDestination,
        captureUuid: String,
        captureId: String,
        urlString: String?,
        text: String,
        nowEpochMs: Long,
    ): HeadlessCaptureResult {
        val store = queueStore
            ?: throw HeadlessClientError.NetworkUnavailable("PocketAgent server is unreachable.")
        val draft = CaptureDraft(
            id = captureUuid,
            captureId = captureId,
            profileId = profile.id,
            hostId = hostId,
            vaultId = vaultId,
            destination = destination.captureDestination,
            urlString = urlString,
            text = text,
            originSerialized = profile.origin?.serialized,
            serverLabel = profile.name,
        )
        return when (val result = store.enqueue(draft, nowEpochMs = nowEpochMs)) {
            is EnqueueCaptureResult.Enqueued -> HeadlessCaptureResult.QueuedOffline(
                destination = destination,
                itemId = result.item.id,
                dialog = "Saved offline — will send to ${destination.displayName} when back online.",
            )

            is EnqueueCaptureResult.Deduplicated -> HeadlessCaptureResult.QueuedOffline(
                destination = destination,
                itemId = result.item.id,
                dialog = "Already queued offline for ${destination.displayName}.",
            )

            is EnqueueCaptureResult.Rejected -> throw HeadlessClientError.InvalidInput(result.reason.userMessage)
        }
    }

    private fun parseJsonStringField(bytes: ByteArray, key: String): String? = try {
        val obj = json.parseToJsonElement(bytes.toString(Charsets.UTF_8)).jsonObject
        (obj[key] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() }
    } catch (_: Exception) {
        null
    }

    private fun parseJsonBoolField(bytes: ByteArray, key: String): Boolean? = try {
        val obj = json.parseToJsonElement(bytes.toString(Charsets.UTF_8)).jsonObject
        (obj[key] as? JsonPrimitive)?.booleanOrNull
    } catch (_: Exception) {
        null
    }

    private fun extractErrorMessage(bytes: ByteArray): String? = try {
        val root = json.parseToJsonElement(bytes.toString(Charsets.UTF_8)).jsonObject
        val errObj = root["error"] as? JsonObject
        (errObj?.get("message") as? JsonPrimitive)?.contentOrNull?.trim()?.ifEmpty { null }
    } catch (_: Exception) {
        null
    }

    companion object {
        /** Bounded SSE streaming budget so headless Android actions return promptly without hanging. */
        const val DEFAULT_ASK_STREAM_TIMEOUT_MS: Long = 18_000L
    }
}

// ---- Android App Actions / Tasker Explicit Intent Contract Validator ----

enum class HeadlessActionKind(val actionName: String) {
    CAPTURE("com.shifamily.pocketagent.action.CAPTURE"),
    CHECK_STATUS("com.shifamily.pocketagent.action.CHECK_STATUS"),
    ASK_POCKET_AGENT("com.shifamily.pocketagent.action.ASK_POCKET_AGENT"),
    OPEN_QUICK_CAPTURE("com.shifamily.pocketagent.action.OPEN_QUICK_CAPTURE");

    companion object {
        fun fromActionName(raw: String?): HeadlessActionKind? = when (raw?.trim()) {
            CAPTURE.actionName, "actions.intent.CREATE_NOTE" -> CAPTURE
            CHECK_STATUS.actionName -> CHECK_STATUS
            ASK_POCKET_AGENT.actionName -> ASK_POCKET_AGENT
            OPEN_QUICK_CAPTURE.actionName -> OPEN_QUICK_CAPTURE
            else -> null
        }
    }
}

sealed class HeadlessActionRequest {
    data class Capture(
        val text: String,
        val urlString: String?,
        val destination: HeadlessCaptureDestination,
        val hostId: String?,
        val vaultId: String?,
        val vaultName: String? = null,
        val hostName: String? = null,
    ) : HeadlessActionRequest()

    data class CheckStatus(
        val hostId: String?,
        val hostDisplayName: String?,
    ) : HeadlessActionRequest()

    data class AskPocketAgent(
        val prompt: String,
        val agentName: String?,
        val workspaceId: String?,
        val hostId: String?,
        val hostName: String? = null,
    ) : HeadlessActionRequest()

    data class OpenQuickCapture(
        val hostId: String?,
    ) : HeadlessActionRequest()
}

sealed class HeadlessActionValidationResult {
    data class Valid(val request: HeadlessActionRequest) : HeadlessActionValidationResult()
    data class Rejected(val message: String) : HeadlessActionValidationResult()
}

/**
 * Pure JVM validator for incoming Android App Actions & Tasker-compatible explicit intents.
 *
 * Security invariants:
 * - Strictly refuses any raw shell command or approval-bypass extras (`command`, `shell`,
 *   `argv`, `exec`, `skipPermissions`, `approve`, `decision`, etc.).
 * - Validates closed action names, opaque IDs, and bounded text/prompt inputs.
 */
object HeadlessActionRequestValidator {
    const val EXTRA_TEXT = "text"
    const val EXTRA_URL = "url"
    const val EXTRA_DESTINATION = "destination"
    const val EXTRA_PROMPT = "prompt"
    const val EXTRA_AGENT_NAME = "agent_name"
    const val EXTRA_WORKSPACE_ID = "workspace_id"
    const val EXTRA_HOST_ID = "host_id"
    const val EXTRA_HOST_NAME = "host_name"
    const val EXTRA_VAULT_ID = "vault_id"
    const val EXTRA_VAULT_NAME = "vault_name"

    val FORBIDDEN_EXTRA_KEYS: Set<String> = setOf(
        "command",
        "cmd",
        "shell",
        "argv",
        "args",
        "exec",
        "executable",
        "script",
        "skippermissions",
        "skip_permissions",
        "autoapprove",
        "auto_approve",
        "approve",
        "decision",
        "allow",
        "deny",
        "force",
        "token",
        "cookie",
        "secret",
        "password",
    )

    private const val MAX_PROMPT_LENGTH = 8 * 1024

    fun validate(
        action: String?,
        extras: Map<String, String?>,
    ): HeadlessActionValidationResult {
        for (key in extras.keys) {
            if (key.trim().lowercase(Locale.US) in FORBIDDEN_EXTRA_KEYS) {
                return HeadlessActionValidationResult.Rejected(
                    "Disallowed action parameter \"$key\". PocketAgent App Actions never run shell commands or auto-approve.",
                )
            }
        }

        val kind = HeadlessActionKind.fromActionName(action)
            ?: return HeadlessActionValidationResult.Rejected("Unsupported PocketAgent action.")

        val hostId = HeadlessRequestBuilder.sanitizeId(extras[EXTRA_HOST_ID] ?: extras["hostId"])

        return when (kind) {
            HeadlessActionKind.CHECK_STATUS -> {
                val hostName = (extras[EXTRA_HOST_NAME] ?: extras["hostName"])?.trim()?.take(80)?.ifEmpty { null }
                HeadlessActionValidationResult.Valid(
                    HeadlessActionRequest.CheckStatus(hostId = hostId, hostDisplayName = hostName),
                )
            }

            HeadlessActionKind.OPEN_QUICK_CAPTURE -> {
                HeadlessActionValidationResult.Valid(HeadlessActionRequest.OpenQuickCapture(hostId = hostId))
            }

            HeadlessActionKind.CAPTURE -> {
                val rawDest = extras[EXTRA_DESTINATION]
                val destination = if (rawDest.isNullOrBlank()) {
                    HeadlessCaptureDestination.DAILY
                } else {
                    HeadlessCaptureDestination.fromWire(rawDest)
                        ?: return HeadlessActionValidationResult.Rejected(
                            "Invalid destination \"$rawDest\" (use daily, inbox, or clip).",
                        )
                }
                val text = (extras[EXTRA_TEXT] ?: extras["android.intent.extra.TEXT"] ?: "").trim()
                    .take(SharePayloadExtractor.MAX_TEXT_LENGTH)
                val url = extras[EXTRA_URL]?.trim()?.ifEmpty { null }
                val vaultId = HeadlessRequestBuilder.sanitizeId(extras[EXTRA_VAULT_ID] ?: extras["vaultId"])
                val vaultName = (extras[EXTRA_VAULT_NAME] ?: extras["vaultName"])?.trim()?.take(120)?.ifEmpty { null }
                val hostName = (extras[EXTRA_HOST_NAME] ?: extras["hostName"])?.trim()?.take(80)?.ifEmpty { null }
                if (text.isEmpty() && url == null) {
                    return HeadlessActionValidationResult.Rejected("Provide text or a URL to capture.")
                }
                HeadlessActionValidationResult.Valid(
                    HeadlessActionRequest.Capture(
                        text = text,
                        urlString = url,
                        destination = destination,
                        hostId = hostId,
                        vaultId = vaultId,
                        vaultName = vaultName,
                        hostName = hostName,
                    ),
                )
            }

            HeadlessActionKind.ASK_POCKET_AGENT -> {
                val prompt = (extras[EXTRA_PROMPT] ?: extras[EXTRA_TEXT] ?: "").trim()
                    .take(MAX_PROMPT_LENGTH)
                if (prompt.isEmpty()) {
                    return HeadlessActionValidationResult.Rejected("Provide a prompt for Pocket Agent.")
                }
                val agentName = (extras[EXTRA_AGENT_NAME] ?: extras["agentName"])?.trim()?.take(80)?.ifEmpty { null }
                val workspaceId = HeadlessRequestBuilder.sanitizeId(extras[EXTRA_WORKSPACE_ID] ?: extras["workspaceId"])
                val hostName = (extras[EXTRA_HOST_NAME] ?: extras["hostName"])?.trim()?.take(80)?.ifEmpty { null }
                HeadlessActionValidationResult.Valid(
                    HeadlessActionRequest.AskPocketAgent(
                        prompt = prompt,
                        agentName = agentName,
                        workspaceId = workspaceId,
                        hostId = hostId,
                        hostName = hostName,
                    ),
                )
            }
        }
    }
}
