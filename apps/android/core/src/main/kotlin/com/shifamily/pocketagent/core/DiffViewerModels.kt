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
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import java.net.URLDecoder
import java.util.UUID

// ---- Native Diff & Artifact Reviewer Models (PA-388, mirroring iOS DiffViewerModels.swift) ----

enum class DiffViewerTargetKind(val wireValue: String) {
    SESSION("session"),
    PLANNER_CHAT("planner");

    companion object {
        fun fromWire(raw: String?): DiffViewerTargetKind? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

enum class DiffViewerTab(val wireValue: String) {
    DIFF("diff"),
    ARTIFACTS("artifacts");

    companion object {
        fun fromWire(raw: String?): DiffViewerTab? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

enum class DiffViewerSessionTransport(val wireValue: String) {
    STRUCTURED("structured"),
    TERMINAL("terminal");

    companion object {
        fun fromWire(raw: String?): DiffViewerSessionTransport? =
            entries.firstOrNull { it.wireValue == raw }
    }
}

/**
 * Outcome returned by the host shell when `NativeDiffViewerScreen` attempts to
 * deliver a line-level "Ask Agent" reference. Ensures the viewer never claims
 * delivery succeeded or silently dismisses when nothing could be delivered.
 */
sealed class DiffViewerAskAgentDeliveryOutcome {
    data object DeliveredToNativeComposer : DiffViewerAskAgentDeliveryOutcome()
    data object DispatchedToWebView : DiffViewerAskAgentDeliveryOutcome()
    data class Unavailable(val reason: String) : DiffViewerAskAgentDeliveryOutcome()
}

/** Validated `openDiffViewer` JS -> Kotlin bridge or `pocketagent://diff` deep-link request. */
data class DiffViewerOpenRequest(
    val sessionId: String,
    val hostId: String? = null,
    val initialPath: String? = null,
    val kind: DiffViewerTargetKind = DiffViewerTargetKind.SESSION,
    val initialTab: DiffViewerTab = if (kind == DiffViewerTargetKind.PLANNER_CHAT) {
        DiffViewerTab.ARTIFACTS
    } else {
        DiffViewerTab.DIFF
    },
    val transport: DiffViewerSessionTransport? = null,
) {
    val id: String
        get() = "${kind.wireValue}:${transport?.wireValue ?: "any"}:${hostId ?: "local"}:$sessionId:${initialPath.orEmpty()}:${initialTab.wireValue}"
}

/** Strict allowlist validator for `openDiffViewer` bridge messages and `pocketagent://diff` links. */
object DiffViewerRequestValidator {
    val ALLOWED_TOP_LEVEL_KEYS: Set<String> = setOf(
        "type",
        "sessionId",
        "hostId",
        "initialPath",
        "kind",
        "initialTab",
        "transport",
    )
    const val MAX_INITIAL_PATH_BYTES: Int = 512

    @Throws(BridgeMessageError::class)
    fun decodeOpenRequest(obj: JsonObject): DiffViewerOpenRequest {
        for (key in obj.keys.sorted()) {
            if (key !in ALLOWED_TOP_LEVEL_KEYS) {
                throw BridgeMessageError.DisallowedField(key)
            }
        }
        val rawSessionId = obj.strictString("sessionId")
            ?: throw BridgeMessageError.InvalidField("sessionId")
        val sessionId = rawSessionId.trim()
        if (!NativeChromeValidator.isValidOpaqueId(sessionId)) {
            throw BridgeMessageError.InvalidField("sessionId")
        }

        val hostId = if ("hostId" in obj && obj["hostId"] !is JsonNull) {
            val rawHost = obj.strictString("hostId")
                ?: throw BridgeMessageError.InvalidField("hostId")
            val trimmed = rawHost.trim()
            if (trimmed.isEmpty()) {
                null
            } else {
                if (!NativeChromeValidator.isValidOpaqueId(trimmed)) {
                    throw BridgeMessageError.InvalidField("hostId")
                }
                trimmed
            }
        } else {
            null
        }

        val initialPath = if ("initialPath" in obj && obj["initialPath"] !is JsonNull) {
            val rawPath = obj.strictString("initialPath")
                ?: throw BridgeMessageError.InvalidField("initialPath")
            validateOptionalRelativePath(rawPath)
        } else {
            null
        }

        val kind = if ("kind" in obj && obj["kind"] !is JsonNull) {
            val rawKind = obj.strictString("kind")
                ?: throw BridgeMessageError.InvalidField("kind")
            DiffViewerTargetKind.fromWire(rawKind)
                ?: throw BridgeMessageError.InvalidField("kind")
        } else {
            DiffViewerTargetKind.SESSION
        }

        val initialTab = if ("initialTab" in obj && obj["initialTab"] !is JsonNull) {
            val rawTab = obj.strictString("initialTab")
                ?: throw BridgeMessageError.InvalidField("initialTab")
            DiffViewerTab.fromWire(rawTab)
                ?: throw BridgeMessageError.InvalidField("initialTab")
        } else {
            if (kind == DiffViewerTargetKind.PLANNER_CHAT) DiffViewerTab.ARTIFACTS else DiffViewerTab.DIFF
        }

        val transport = if ("transport" in obj && obj["transport"] !is JsonNull) {
            val rawTransport = obj.strictString("transport")
                ?: throw BridgeMessageError.InvalidField("transport")
            DiffViewerSessionTransport.fromWire(rawTransport)
                ?: throw BridgeMessageError.InvalidField("transport")
        } else {
            null
        }

        return DiffViewerOpenRequest(
            sessionId = sessionId,
            hostId = hostId,
            initialPath = initialPath,
            kind = kind,
            initialTab = initialTab,
            transport = transport,
        )
    }

    @Throws(BridgeMessageError::class)
    fun validateOptionalRelativePath(raw: String): String? {
        val trimmed = raw.trim().replace('\\', '/')
        if (trimmed.isEmpty()) return null
        if (trimmed.toByteArray(Charsets.UTF_8).size > MAX_INITIAL_PATH_BYTES ||
            trimmed.startsWith("/") ||
            trimmed.any { it.code < 0x20 || it.code == 0x7F || it == '\u0000' }
        ) {
            throw BridgeMessageError.InvalidField("initialPath")
        }
        val segments = trimmed.split('/')
        if (segments.any { it == ".." }) {
            throw BridgeMessageError.InvalidField("initialPath")
        }
        return trimmed
    }

    /** Parses a `pocketagent://diff?...` query parameter map into a validated [DiffViewerOpenRequest]. */
    fun fromDeepLinkParams(params: Map<String, String>): DiffViewerOpenRequest? {
        val rawSession = (params["session"] ?: params["sessionId"])?.trim() ?: return null
        if (!NativeChromeValidator.isValidOpaqueId(rawSession)) return null

        val rawHost = (params["host"] ?: params["hostId"])?.trim()?.ifEmpty { null }
        if (rawHost != null && !NativeChromeValidator.isValidOpaqueId(rawHost)) return null

        val rawPath = (params["path"] ?: params["initialPath"])
        val cleanPath = if (rawPath != null) {
            try {
                validateOptionalRelativePath(rawPath)
            } catch (_: BridgeMessageError) {
                return null
            }
        } else {
            null
        }

        val rawKind = params["kind"]?.trim()?.lowercase()
        val kind = if (rawKind.isNullOrEmpty()) {
            DiffViewerTargetKind.SESSION
        } else {
            DiffViewerTargetKind.fromWire(rawKind) ?: return null
        }

        val rawTab = (params["tab"] ?: params["initialTab"])?.trim()?.lowercase()
        val tab = if (rawTab.isNullOrEmpty()) {
            if (kind == DiffViewerTargetKind.PLANNER_CHAT) DiffViewerTab.ARTIFACTS else DiffViewerTab.DIFF
        } else {
            DiffViewerTab.fromWire(rawTab) ?: return null
        }

        val rawTransport = params["transport"]?.trim()?.lowercase()
        val transport = if (rawTransport.isNullOrEmpty()) {
            null
        } else {
            DiffViewerSessionTransport.fromWire(rawTransport) ?: return null
        }

        return DiffViewerOpenRequest(
            sessionId = rawSession,
            hostId = rawHost,
            initialPath = cleanPath,
            kind = kind,
            initialTab = tab,
            transport = transport,
        )
    }

    private fun JsonObject.strictString(key: String): String? {
        val el = this[key] as? JsonPrimitive ?: return null
        if (!el.isString) return null
        return el.contentOrNull
    }
}

/**
 * Extracts an active coding session or planner chat [DiffViewerOpenRequest] from a
 * PocketAgent `#/...` hash route (e.g. `#/s/<id>`, `#/h/<hostId>/s/<id>`,
 * `#/planner/<id>`, `#/h/<hostId>/planner/<id>`) so native header / tabletop Diff
 * buttons can jump directly into `NativeDiffViewerScreen`.
 */
object SessionRouteExtractor {
    fun extractDiffRequestFromHash(hashRoute: String?): DiffViewerOpenRequest? {
        val normalized = hashRoute?.let { DeepLinkRouter.normalizeHashRoute(it) } ?: return null
        val path = normalized.removePrefix("#").substringBefore('?')
        val segments = path.split('/').filter { it.isNotEmpty() }
        if (segments.isEmpty()) return null

        var hostId: String? = null
        var rest = segments
        if (rest.size >= 2 && rest[0] == "h") {
            val decodedHost = decodeSegment(rest[1])
            if (!NativeChromeValidator.isValidOpaqueId(decodedHost)) return null
            hostId = decodedHost
            rest = rest.drop(2)
        }
        if (rest.size < 2) return null

        return when (rest[0]) {
            "s", "sessions", "session", "terminal" -> {
                val sessionId = decodeSegment(rest[1])
                if (!NativeChromeValidator.isValidOpaqueId(sessionId)) return null
                DiffViewerOpenRequest(
                    sessionId = sessionId,
                    hostId = hostId,
                    kind = DiffViewerTargetKind.SESSION,
                    initialTab = DiffViewerTab.DIFF,
                )
            }

            "planner", "chat" -> {
                val chatId = decodeSegment(rest[1])
                if (!NativeChromeValidator.isValidOpaqueId(chatId)) return null
                DiffViewerOpenRequest(
                    sessionId = chatId,
                    hostId = hostId,
                    kind = DiffViewerTargetKind.PLANNER_CHAT,
                    initialTab = DiffViewerTab.ARTIFACTS,
                )
            }

            else -> null
        }
    }

    private fun decodeSegment(raw: String): String = try {
        URLDecoder.decode(raw, Charsets.UTF_8.name())
    } catch (_: Exception) {
        raw
    }
}

/**
 * Native -> Web event dispatched on `pocketagent:native-diff-ask-agent` when the user
 * taps "Ask Agent about this line" inside `NativeDiffViewerScreen`.
 * Strictly pre-fills the composer/PromptBox — NEVER auto-sends.
 */
data class DiffViewerAskAgentPayload(
    val sessionId: String,
    val hostId: String? = null,
    val kind: DiffViewerTargetKind = DiffViewerTargetKind.SESSION,
    val filePath: String,
    val lineNumber: Int? = null,
    val promptText: String,
) {
    fun toSafeJavaScriptJson(): String {
        val obj = buildJsonObject {
            put("sessionId", sessionId)
            hostId?.let { put("hostId", it) }
            put("kind", kind.wireValue)
            put("filePath", filePath)
            lineNumber?.let { put("lineNumber", it) }
            put("promptText", promptText)
        }
        return Json.encodeToString(obj)
            .replace("\u2028", "\\u2028")
            .replace("\u2029", "\\u2029")
    }
}

// ---- Session & Planner Artifact Models ----

data class DiffViewerArtifactItem(
    val name: String,
    val size: Int,
    val modifiedAtMs: Long,
    val kind: String,
    val summary: String? = null,
    val scratch: Boolean = false,
    val mimeType: String? = null,
    val fileUrlString: String,
) {
    val id: String get() = name
    val safeSize: Int get() = maxOf(0, size)
    val displayName: String get() = name.substringAfterLast('/')
}

object DiffViewerArtifactMimeMapper {
    private val extensionToMime: Map<String, String> = mapOf(
        "pdf" to "application/pdf",
        "png" to "image/png",
        "jpg" to "image/jpeg",
        "jpeg" to "image/jpeg",
        "webp" to "image/webp",
        "gif" to "image/gif",
        "heic" to "image/heic",
        "heif" to "image/heif",
        "tif" to "image/tiff",
        "tiff" to "image/tiff",
        "bmp" to "image/bmp",
        "md" to "text/markdown",
        "markdown" to "text/markdown",
        "txt" to "text/plain",
        "log" to "text/plain",
        "diff" to "text/plain",
        "patch" to "text/plain",
        "kt" to "text/plain",
        "kts" to "text/plain",
        "java" to "text/plain",
        "swift" to "text/plain",
        "ts" to "text/plain",
        "tsx" to "text/plain",
        "js" to "text/plain",
        "jsx" to "text/plain",
        "py" to "text/plain",
        "rs" to "text/plain",
        "go" to "text/plain",
        "sh" to "text/plain",
        "yml" to "text/plain",
        "yaml" to "text/plain",
        "csv" to "text/csv",
        "json" to "application/json",
        "docx" to "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" to "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx" to "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    )

    fun inferQuickLookMimeType(name: String, kind: String? = null): String? {
        val ext = name.substringAfterLast('.', "").lowercase()
        extensionToMime[ext]?.let { return it }
        return when (kind?.lowercase()) {
            "markdown" -> "text/markdown"
            "text" -> "text/plain"
            else -> null
        }
    }
}

// ---- Strictly Memory-Only Diff Cache (Zero Disk Persistence) ----

data class DiffViewerCacheEntry(
    val cwd: String,
    val statusText: String,
    val document: GitDiffDocument,
    val artifacts: List<DiffViewerArtifactItem>,
    val artifactsSupported: Boolean,
    val fetchedAtMs: Long = System.currentTimeMillis(),
)

/**
 * Strictly in-memory cache for fetched session diffs and artifacts.
 *
 * Never written to disk, SharedPreferences, AppSearch, backups, or logs, and cleared
 * immediately on dismiss, App Lock, logout, server switch, or server deletion.
 */
class DiffViewerMemoryCache(
    private val maxEntries: Int = MAX_ENTRIES,
) {
    private val lock = Any()
    private val entries = LinkedHashMap<String, DiffViewerCacheEntry>()

    fun key(profileId: String, request: DiffViewerOpenRequest): String =
        "$profileId:${request.kind.wireValue}:${request.hostId ?: "local"}:${request.sessionId}"

    fun get(key: String): DiffViewerCacheEntry? = synchronized(lock) { entries[key] }

    fun set(key: String, entry: DiffViewerCacheEntry) {
        synchronized(lock) {
            entries.remove(key)
            entries[key] = entry
            val cap = maxOf(1, maxEntries)
            while (entries.size > cap) {
                val oldest = entries.keys.firstOrNull() ?: break
                entries.remove(oldest)
            }
        }
    }

    fun clearAll() {
        synchronized(lock) {
            entries.clear()
        }
    }

    val count: Int
        get() = synchronized(lock) { entries.size }

    companion object {
        const val MAX_ENTRIES: Int = 8
    }
}

// ---- Authenticated API Client (Same-Origin, Cookie-Backed) ----

sealed class DiffViewerClientError(val userMessage: String) : Exception(userMessage) {
    data object AppLocked : DiffViewerClientError("Unlock PocketAgent to review diffs.")
    data object NotConfigured : DiffViewerClientError("No PocketAgent server is configured.")
    data object SignedOut : DiffViewerClientError("Sign in required to load session diffs.")
    data class NotFound(val detail: String) :
        DiffViewerClientError(detail.ifBlank { "Session or working directory no longer exists." })

    data class Forbidden(val detail: String) :
        DiffViewerClientError(detail.ifBlank { "Working directory is outside allowed workspace roots." })

    data class GitUnavailable(val detail: String) :
        DiffViewerClientError(detail.ifBlank { "This session directory is not a Git repository." })

    data class ServerError(val statusCode: Int, val detail: String) :
        DiffViewerClientError(detail.ifBlank { "Server returned HTTP $statusCode." })

    data class NetworkError(val detail: String) :
        DiffViewerClientError(detail.ifBlank { "Could not reach your PocketAgent server." })
}

data class DiffViewerArtifactsResult(
    val supported: Boolean,
    val items: List<DiffViewerArtifactItem>,
)

interface DiffViewerService {
    suspend fun fetchDiff(
        profile: ServerProfile,
        request: DiffViewerOpenRequest,
        maxChars: Int = 120_000,
    ): SessionDiffResponseDto

    suspend fun fetchArtifacts(
        profile: ServerProfile,
        request: DiffViewerOpenRequest,
    ): DiffViewerArtifactsResult
}

@Serializable
private data class DiffServerErrorEnvelopeDto(
    val error: Body? = null,
) {
    @Serializable
    data class Body(
        val code: String? = null,
        val message: String? = null,
    )
}

@Serializable
private data class SessionArtifactsResponseDto(
    val supported: Boolean = false,
    val artifacts: List<Item> = emptyList(),
) {
    @Serializable
    data class Item(
        val name: String,
        val size: Int = 0,
        val modifiedAt: Long = 0L,
        val kind: String = "other",
        val summary: String? = null,
        val scratch: Boolean? = null,
    )
}

@Serializable
private data class PlannerArtifactsResponseDto(
    val artifacts: List<Item> = emptyList(),
) {
    @Serializable
    data class Item(
        val name: String,
        val size: Int = 0,
        val modifiedAt: Long? = null,
        val mtimeMs: Long? = null,
        val kind: String? = null,
        val mimeType: String? = null,
    )
}

/**
 * Pure-JVM authenticated client consuming the existing backend endpoints:
 * - `GET [/h/<hostId>]/api/sessions/:id/diff?maxChars=...`
 * - `GET [/h/<hostId>]/api/sessions/:id/artifacts`
 * - `GET [/h/<hostId>]/api/planner/chats/:id/artifacts`
 *
 * Enforces `OriginGuard` and `SameOriginRedirectPolicy` via [SameOriginHttpTransport].
 */
class SessionDiffApiClient(
    private val transport: HttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
) : DiffViewerService {
    private val json = Json { ignoreUnknownKeys = true }

    override suspend fun fetchDiff(
        profile: ServerProfile,
        request: DiffViewerOpenRequest,
        maxChars: Int,
    ): SessionDiffResponseDto {
        val normalized = try {
            ServerURLNormalizer.normalize(profile.urlString)
        } catch (_: Exception) {
            throw DiffViewerClientError.NotConfigured
        }
        val originGuard = OriginGuard.fromUrlString(normalized)
            ?: throw DiffViewerClientError.NotConfigured
        val cookieHeader = cookieHeaderProvider(originGuard.allowedOrigin)
            ?.takeIf { it.isNotBlank() }
            ?: throw DiffViewerClientError.SignedOut

        val clampedMax = maxChars.coerceIn(500, 200_000)
        val prefix = CaptureRequestBuilder.hostPrefix(request.hostId)
        val encodedId = AttentionInboxRequestBuilder.encodeSegment(request.sessionId)
        val path = "$prefix/api/sessions/$encodedId/diff?maxChars=$clampedMax"

        val httpRequest = AttentionInboxRequestBuilder.getRequest(
            baseUrlString = normalized,
            path = path,
            cookieHeader = cookieHeader,
        ) ?: throw DiffViewerClientError.NotConfigured

        val response = executeSameOrigin(httpRequest)
        throwIfBadStatus(response.statusCode, response.body)

        return try {
            json.decodeFromString<SessionDiffResponseDto>(response.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw DiffViewerClientError.ServerError(
                statusCode = response.statusCode,
                detail = "Could not decode diff response from server.",
            )
        }
    }

    override suspend fun fetchArtifacts(
        profile: ServerProfile,
        request: DiffViewerOpenRequest,
    ): DiffViewerArtifactsResult {
        val normalized = try {
            ServerURLNormalizer.normalize(profile.urlString)
        } catch (_: Exception) {
            throw DiffViewerClientError.NotConfigured
        }
        val originGuard = OriginGuard.fromUrlString(normalized)
            ?: throw DiffViewerClientError.NotConfigured
        val cookieHeader = cookieHeaderProvider(originGuard.allowedOrigin)
            ?.takeIf { it.isNotBlank() }
            ?: throw DiffViewerClientError.SignedOut

        val prefix = CaptureRequestBuilder.hostPrefix(request.hostId)
        val encodedId = AttentionInboxRequestBuilder.encodeSegment(request.sessionId)
        val (path, fileBasePath) = when (request.kind) {
            DiffViewerTargetKind.SESSION ->
                "$prefix/api/sessions/$encodedId/artifacts" to "$prefix/api/sessions/$encodedId/artifacts/file"

            DiffViewerTargetKind.PLANNER_CHAT ->
                "$prefix/api/planner/chats/$encodedId/artifacts" to "$prefix/api/planner/chats/$encodedId/artifacts/file"
        }

        val httpRequest = AttentionInboxRequestBuilder.getRequest(
            baseUrlString = normalized,
            path = path,
            cookieHeader = cookieHeader,
        ) ?: throw DiffViewerClientError.NotConfigured

        val response = executeSameOrigin(httpRequest)
        if (response.statusCode == 404) {
            return DiffViewerArtifactsResult(supported = false, items = emptyList())
        }
        throwIfBadStatus(response.statusCode, response.body)

        return when (request.kind) {
            DiffViewerTargetKind.SESSION -> {
                val decoded = try {
                    json.decodeFromString<SessionArtifactsResponseDto>(response.body.toString(Charsets.UTF_8))
                } catch (_: Exception) {
                    return DiffViewerArtifactsResult(supported = false, items = emptyList())
                }
                val items = decoded.artifacts.map { item ->
                    val encodedName = AttentionInboxRequestBuilder.encodeQueryValue(item.name)
                    DiffViewerArtifactItem(
                        name = item.name,
                        size = item.size,
                        modifiedAtMs = item.modifiedAt,
                        kind = item.kind,
                        summary = item.summary,
                        scratch = item.scratch == true,
                        mimeType = DiffViewerArtifactMimeMapper.inferQuickLookMimeType(item.name, item.kind),
                        fileUrlString = "$normalized$fileBasePath?name=$encodedName",
                    )
                }
                DiffViewerArtifactsResult(supported = decoded.supported, items = items)
            }

            DiffViewerTargetKind.PLANNER_CHAT -> {
                val decoded = try {
                    json.decodeFromString<PlannerArtifactsResponseDto>(response.body.toString(Charsets.UTF_8))
                } catch (_: Exception) {
                    return DiffViewerArtifactsResult(supported = false, items = emptyList())
                }
                val items = decoded.artifacts.map { item ->
                    val encodedName = AttentionInboxRequestBuilder.encodeQueryValue(item.name)
                    val resolvedKind = item.kind ?: "other"
                    val resolvedMime = item.mimeType
                        ?: DiffViewerArtifactMimeMapper.inferQuickLookMimeType(item.name, resolvedKind)
                    DiffViewerArtifactItem(
                        name = item.name,
                        size = item.size,
                        modifiedAtMs = item.modifiedAt ?: item.mtimeMs ?: 0L,
                        kind = resolvedKind,
                        summary = null,
                        scratch = false,
                        mimeType = resolvedMime,
                        fileUrlString = "$normalized$fileBasePath?name=$encodedName",
                    )
                }
                DiffViewerArtifactsResult(supported = true, items = items)
            }
        }
    }

    private suspend fun executeSameOrigin(request: HttpRequest): HttpResponse = try {
        transport.execute(request)
    } catch (ce: CancellationException) {
        throw ce
    } catch (_: SameOriginRedirectException) {
        throw DiffViewerClientError.Forbidden("Refused unexpected cross-origin redirect.")
    } catch (err: Exception) {
        throw DiffViewerClientError.NetworkError(err.message.orEmpty())
    }

    private fun throwIfBadStatus(statusCode: Int, body: ByteArray) {
        if (statusCode in 200..299) return
        val detail = try {
            json.decodeFromString<DiffServerErrorEnvelopeDto>(body.toString(Charsets.UTF_8))
                .error?.message.orEmpty()
        } catch (_: Exception) {
            ""
        }
        when (statusCode) {
            401 -> throw DiffViewerClientError.SignedOut
            403 -> throw DiffViewerClientError.Forbidden(detail)
            404 -> throw DiffViewerClientError.NotFound(detail)
            422 -> throw DiffViewerClientError.GitUnavailable(detail)
            else -> throw DiffViewerClientError.ServerError(statusCode = statusCode, detail = detail)
        }
    }
}

// ---- Strictly In-Memory Store Backing NativeDiffViewerScreen ----

data class DiffViewerUiState(
    val loadedProfileId: String? = null,
    val loadedRequest: DiffViewerOpenRequest? = null,
    val document: GitDiffDocument = GitDiffDocument.EMPTY,
    val cwd: String = "",
    val statusText: String = "",
    val artifacts: List<DiffViewerArtifactItem> = emptyList(),
    val artifactsSupported: Boolean = false,
    val isLoadingDiff: Boolean = false,
    val isLoadingArtifacts: Boolean = false,
    val diffError: String? = null,
    val artifactsError: String? = null,
    val wipedBySecurityBoundary: Boolean = false,
) {
    /**
     * Returns true strictly when this state corresponds to the requested server profile and
     * session/host/kind identity, preventing cross-session diff display or Ask Agent confusion.
     */
    fun matchesRequest(profileId: String?, request: DiffViewerOpenRequest): Boolean {
        val loaded = loadedRequest ?: return false
        if (profileId != null && loadedProfileId != profileId) return false
        return loaded.sessionId == request.sessionId &&
            loaded.hostId == request.hostId &&
            loaded.kind == request.kind
    }
}

/**
 * Pure-JVM, strictly memory-only store backing a single `NativeDiffViewerScreen` instance (PA-388).
 *
 * Each window/viewer obtains its own isolated store via [DiffViewerStoreRegistry] so two open
 * viewers never overwrite each other's files, Ask Agent payloads, or dismiss states.
 *
 * Never persists diff text, file paths, or artifact lists to disk, SharedPreferences,
 * AppSearch, or logs. Clears immediately on dismiss, App Lock, logout, server switch,
 * or server deletion, using monotonic generation tokens so in-flight responses from
 * before lock/dismiss/switch can never repopulate state or cache.
 */
class DiffViewerStore(
    private val service: DiffViewerService,
    initialLocked: Boolean = false,
    private val cache: DiffViewerMemoryCache = DiffViewerMemoryCache(),
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) {
    private val lock = Any()
    private val _state = MutableStateFlow(DiffViewerUiState())
    val state: StateFlow<DiffViewerUiState> = _state.asStateFlow()

    @Volatile
    private var isLocked: Boolean = initialLocked

    @Volatile
    private var generation: Long = 0L

    val cachedEntryCount: Int
        get() = cache.count

    val locked: Boolean
        get() = isLocked

    fun setLocked(locked: Boolean) {
        synchronized(lock) {
            isLocked = locked
            if (locked) {
                wipeLocked(securityBoundary = true)
            }
        }
    }

    fun handleLogout() {
        synchronized(lock) {
            wipeLocked(securityBoundary = true)
        }
    }

    fun handleServerSwitched() {
        synchronized(lock) {
            wipeLocked(securityBoundary = true)
        }
    }

    fun handleServerDeleted() {
        synchronized(lock) {
            wipeLocked(securityBoundary = true)
        }
    }

    fun clearAll() {
        synchronized(lock) {
            wipeLocked(securityBoundary = false)
        }
    }

    private fun wipeLocked(securityBoundary: Boolean) {
        generation += 1L
        cache.clearAll()
        _state.value = DiffViewerUiState(wipedBySecurityBoundary = securityBoundary)
    }

    /**
     * Builds a validated [DiffViewerAskAgentPayload] strictly bound to the currently loaded
     * request's `sessionId`/`hostId`/`kind` and verifying that [file] and [line] actually belong
     * to the currently displayed diff for [expectedRequest]. Returns `null` if locked, wiped,
     * mismatched, or stale — preventing any cross-session Ask Agent mismatch.
     */
    fun buildAskAgentPayload(
        file: GitDiffFile,
        line: GitDiffLine,
        expectedRequest: DiffViewerOpenRequest,
        expectedProfileId: String? = null,
        limits: GitDiffLimits = GitDiffLimits.DEFAULT,
    ): DiffViewerAskAgentPayload? {
        if (!AppLockPolicy.allowsDiffViewerPresentation(isLocked = isLocked)) return null
        val snapshot = _state.value
        if (snapshot.wipedBySecurityBoundary) return null
        if (!snapshot.matchesRequest(expectedProfileId, expectedRequest)) return null
        val loadedReq = snapshot.loadedRequest ?: return null
        val matchedFile = snapshot.document.files.firstOrNull { it.id == file.id && it.newPath == file.newPath }
            ?: return null
        val matchedLine = matchedFile.hunks.asSequence()
            .flatMap { it.lines.asSequence() }
            .firstOrNull { it.id == line.id }
            ?: return null
        val anchorLine = matchedLine.anchorLineNumber
        val promptText = GitDiffPromptFormatter.askAgentPrompt(
            filePath = matchedFile.newPath,
            lineNumber = anchorLine,
            snippet = matchedLine.text,
            limits = limits,
        )
        return DiffViewerAskAgentPayload(
            sessionId = loadedReq.sessionId,
            hostId = loadedReq.hostId,
            kind = loadedReq.kind,
            filePath = matchedFile.newPath,
            lineNumber = anchorLine,
            promptText = promptText,
        )
    }

    suspend fun load(
        profile: ServerProfile?,
        request: DiffViewerOpenRequest,
        isLockedOverride: Boolean? = null,
        forceRefresh: Boolean = false,
    ) {
        val lockedNow = isLockedOverride ?: isLocked
        if (!AppLockPolicy.allowsDiffViewerPresentation(isLocked = lockedNow)) {
            synchronized(lock) {
                wipeLocked(securityBoundary = true)
            }
            return
        }
        if (profile == null) {
            synchronized(lock) {
                wipeLocked(securityBoundary = false)
                _state.value = DiffViewerUiState(
                    loadedRequest = request,
                    diffError = DiffViewerClientError.NotConfigured.userMessage,
                )
            }
            return
        }

        val cacheKey = cache.key(profileId = profile.id, request = request)
        if (!forceRefresh) {
            val cached = cache.get(cacheKey)
            if (cached != null) {
                synchronized(lock) {
                    if (isLocked) return
                    _state.value = DiffViewerUiState(
                        loadedProfileId = profile.id,
                        loadedRequest = request,
                        document = cached.document,
                        cwd = cached.cwd,
                        statusText = cached.statusText,
                        artifacts = cached.artifacts,
                        artifactsSupported = cached.artifactsSupported,
                        wipedBySecurityBoundary = false,
                    )
                }
                return
            }
        }

        val shouldLoadDiff = request.kind == DiffViewerTargetKind.SESSION
        val capturedGen = synchronized(lock) {
            if (isLocked) return
            generation += 1L
            val previous = _state.value
            val sameTarget = previous.matchesRequest(profile.id, request) && !previous.wipedBySecurityBoundary
            _state.value = if (sameTarget) {
                previous.copy(
                    loadedProfileId = profile.id,
                    loadedRequest = request,
                    isLoadingDiff = shouldLoadDiff,
                    isLoadingArtifacts = true,
                    diffError = null,
                    artifactsError = null,
                    wipedBySecurityBoundary = false,
                )
            } else {
                DiffViewerUiState(
                    loadedProfileId = profile.id,
                    loadedRequest = request,
                    isLoadingDiff = shouldLoadDiff,
                    isLoadingArtifacts = true,
                    wipedBySecurityBoundary = false,
                )
            }
            generation
        }

        val (diffOutcome, artifactsOutcome) = coroutineScope {
            val diffDeferred = if (shouldLoadDiff) {
                async {
                    runCatching { service.fetchDiff(profile = profile, request = request, maxChars = 120_000) }
                }
            } else {
                null
            }
            val artifactsDeferred = async {
                runCatching { service.fetchArtifacts(profile = profile, request = request) }
            }
            diffDeferred?.await() to artifactsDeferred.await()
        }

        synchronized(lock) {
            if (generation != capturedGen || isLocked) return
            var parsedDoc = GitDiffDocument.EMPTY
            var resolvedCwd = ""
            var resolvedStatus = ""
            var diffSucceeded = !shouldLoadDiff
            var diffErr: String? = null

            if (diffOutcome != null) {
                diffOutcome.fold(
                    onSuccess = { dto ->
                        resolvedCwd = dto.cwd
                        resolvedStatus = dto.status
                        parsedDoc = GitDiffParser.parse(
                            rawDiff = dto.diff,
                            statusFiles = dto.files,
                            serverTruncated = dto.truncated,
                        )
                        diffSucceeded = true
                    },
                    onFailure = { err ->
                        if (err is CancellationException) throw err
                        diffErr = (err as? DiffViewerClientError)?.userMessage
                            ?: err.message?.ifBlank { null }
                            ?: "Could not load session diff."
                    },
                )
            }

            var loadedArtifacts = emptyList<DiffViewerArtifactItem>()
            var loadedSupported = false
            var artifactsSucceeded = false
            var artifactsErr: String? = null

            artifactsOutcome.fold(
                onSuccess = { res ->
                    loadedSupported = res.supported
                    loadedArtifacts = res.items
                    artifactsSucceeded = true
                },
                onFailure = { err ->
                    if (err is CancellationException) throw err
                    artifactsErr = (err as? DiffViewerClientError)?.userMessage
                        ?: err.message?.ifBlank { null }
                        ?: "Could not load artifacts."
                },
            )

            _state.value = DiffViewerUiState(
                loadedProfileId = profile.id,
                loadedRequest = request,
                document = parsedDoc,
                cwd = resolvedCwd,
                statusText = resolvedStatus,
                artifacts = loadedArtifacts,
                artifactsSupported = loadedSupported,
                isLoadingDiff = false,
                isLoadingArtifacts = false,
                diffError = diffErr,
                artifactsError = artifactsErr,
                wipedBySecurityBoundary = false,
            )

            if (diffSucceeded || artifactsSucceeded) {
                cache.set(
                    key = cacheKey,
                    entry = DiffViewerCacheEntry(
                        cwd = resolvedCwd,
                        statusText = resolvedStatus,
                        document = parsedDoc,
                        artifacts = loadedArtifacts,
                        artifactsSupported = loadedSupported,
                        fetchedAtMs = clockMs(),
                    ),
                )
            }
        }
    }
}

/**
 * Process-scoped registry issuing isolated per-window / per-viewer [DiffViewerStore] instances
 * and fanning out security-boundary wipes (App Lock, logout, server switch, server deletion)
 * to every active store simultaneously (PA-388).
 *
 * Callers release their store via [releaseStore] on viewer dismiss or activity teardown so
 * dismissed viewers are immediately wiped and unregistered with zero leaks and zero impact on
 * other open windows.
 */
class DiffViewerStoreRegistry(
    private val service: DiffViewerService,
    initialLocked: Boolean = false,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) {
    private val lock = Any()
    private val stores = LinkedHashMap<String, DiffViewerStore>()

    @Volatile
    private var isLocked: Boolean = initialLocked

    val activeStoreCount: Int
        get() = synchronized(lock) { stores.size }

    val locked: Boolean
        get() = isLocked

    /**
     * Creates and registers an isolated [DiffViewerStore] owned by [ownerId].
     * If an older store was still registered under the same [ownerId], wipes and replaces it.
     */
    fun acquireStore(ownerId: String = "diff-${UUID.randomUUID()}"): DiffViewerStore {
        val replaced: DiffViewerStore?
        val created = synchronized(lock) {
            val fresh = DiffViewerStore(
                service = service,
                initialLocked = isLocked,
                cache = DiffViewerMemoryCache(),
                clockMs = clockMs,
            )
            replaced = stores.put(ownerId, fresh)
            fresh
        }
        replaced?.clearAll()
        return created
    }

    /** Registers an externally constructed [DiffViewerStore] under [ownerId] and syncs lock state. */
    fun registerExternalStore(ownerId: String, store: DiffViewerStore) {
        val replaced: DiffViewerStore?
        val lockedNow: Boolean
        synchronized(lock) {
            lockedNow = isLocked
            replaced = stores.put(ownerId, store)
        }
        if (replaced != null && replaced !== store) {
            replaced.clearAll()
        }
        store.setLocked(lockedNow)
    }

    /**
     * Unregisters and wipes ONLY the store identified by [ownerId], leaving all other live
     * window/viewer stores untouched.
     */
    fun releaseStore(ownerId: String): Boolean {
        val removed = synchronized(lock) { stores.remove(ownerId) } ?: return false
        removed.clearAll()
        return true
    }

    fun setLocked(locked: Boolean) {
        val snapshot = synchronized(lock) {
            isLocked = locked
            stores.values.toList()
        }
        for (store in snapshot) {
            store.setLocked(locked)
        }
    }

    fun handleLogout() {
        val snapshot = synchronized(lock) { stores.values.toList() }
        for (store in snapshot) {
            store.handleLogout()
        }
    }

    fun handleServerSwitched() {
        val snapshot = synchronized(lock) { stores.values.toList() }
        for (store in snapshot) {
            store.handleServerSwitched()
        }
    }

    fun handleServerDeleted() {
        val snapshot = synchronized(lock) { stores.values.toList() }
        for (store in snapshot) {
            store.handleServerDeleted()
        }
    }

    fun clearAll() {
        val snapshot = synchronized(lock) { stores.values.toList() }
        for (store in snapshot) {
            store.clearAll()
        }
    }
}
