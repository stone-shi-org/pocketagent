package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.io.IOException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.Base64
import java.util.UUID

// ---- Document Workspaces Path Sanitization & MIME Policy (PA-414, mirrors iOS PA-402) ----

object NativeDocWorkspacePathPolicy {
    private val FORBIDDEN_SEGMENTS: Set<String> = setOf(
        ".obsidian",
        ".git",
        ".worktrees",
        ".annotations",
    )

    /**
     * Sanitizes a relative POSIX path inside a document workspace.
     *
     * Rejects empty strings, leading slashes (absolute paths), backslashes, `..` or `.`
     * traversal segments, control/null/newline characters, unpaired UTF-16 surrogates,
     * `.obsidian/`, `.git/`, `.worktrees/`, `.annotations/`, `.pocketagent*`, and paths
     * longer than 1024 UTF-8 bytes.
     */
    fun sanitizeRelativePath(raw: String): String? {
        if (AppSearchRequestValidator.hasUnpairedSurrogate(raw)) return null
        val trimmed = raw.trim()
        if (trimmed.isEmpty() ||
            AppSearchRequestValidator.utf8ByteLength(trimmed) > 1024 ||
            trimmed.startsWith("/") ||
            trimmed.contains('\\') ||
            trimmed.any { it == '\u0000' || it == '\n' || it == '\r' || Character.isISOControl(it) }
        ) {
            return null
        }
        val segments = trimmed.split('/')
        if (segments.isEmpty()) return null
        for (seg in segments) {
            if (seg.isEmpty() || seg == "." || seg == "..") return null
            val lower = seg.lowercase()
            if (lower in FORBIDDEN_SEGMENTS || lower.startsWith(".pocketagent")) return null
        }
        return segments.joinToString("/")
    }

    /** Maps a sanitized filename/path to its MIME type for `NativeArtifactViewerScreen`. */
    fun mimeType(path: String): String? = when (NativeNotesPathPolicy.fileExtension(path)) {
        "pdf" -> "application/pdf"
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "webp" -> "image/webp"
        "gif" -> "image/gif"
        "heic" -> "image/heic"
        "heif" -> "image/heif"
        "tiff", "tif" -> "image/tiff"
        "bmp" -> "image/bmp"
        "docx" -> "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        "xlsx" -> "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        "pptx" -> "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        "md", "markdown" -> "text/markdown"
        "csv" -> "text/csv"
        "json" -> "application/json"
        "txt", "log" -> "text/plain"
        else -> null
    }

    /** True when the file is allowed in `NativeArtifactViewerScreen` (PDF, image, text, Office). */
    fun supportsQuickLook(path: String): Boolean {
        val mime = mimeType(path) ?: return false
        return QuickLookMimeAllowlist.normalize(mime) != null
    }

    /** True when Jetpack Ink markup should be enabled in `NativeArtifactViewerScreen`. */
    fun supportsInkMarkup(path: String): Boolean {
        val mime = mimeType(path) ?: return false
        return QuickLookMimeAllowlist.supportsMarkup(mime)
    }

    /** True when the file renders directly as PDF/image/text rather than needing extracted preview/Open-With. */
    fun isOfficeDocument(path: String): Boolean {
        val mime = mimeType(path) ?: return false
        return mime in QuickLookMimeAllowlist.OFFICE_MIME_TYPES
    }
}

// ---- Document Workspaces Domain Models ----

data class NativeDocWorkspace(
    val workspaceId: String,
    val name: String,
    val path: String = "",
    val kind: String = "documents",
    val indexEnabled: Boolean = true,
    val indexMode: String = "keyword",
    val autoApproveEdits: Boolean = false,
    val hasBrief: Boolean = false,
    val hostId: String? = null,
    val hostLabel: String? = null,
) {
    val id: String = "${hostId ?: "local"}:$workspaceId"
    val isNotesVault: Boolean get() = kind.equals("notes", ignoreCase = true)
}

enum class NativeDocFileKind(val wireValue: String) {
    PDF("pdf"),
    DOCX("docx"),
    XLSX("xlsx"),
    PPTX("pptx"),
    TEXT("text"),
    OTHER("other");

    companion object {
        fun fromWire(value: String?): NativeDocFileKind =
            entries.firstOrNull { it.wireValue.equals(value, ignoreCase = true) } ?: OTHER
    }
}

data class NativeDocFileEntry(
    val path: String,
    val name: String = NativeNotesPathPolicy.baseName(path),
    val isDir: Boolean,
    val size: Int = 0,
    val mtimeMs: Double = 0.0,
    val kind: NativeDocFileKind = NativeDocFileKind.OTHER,
    val extractStatus: String = "none",
    val extractError: String? = null,
    val pages: Int? = null,
    val totalPages: Int? = null,
    val truncated: Boolean = false,
) {
    val id: String get() = path
    val parentFolderPath: String get() = NativeNotesPathPolicy.parentDir(path)
    val supportsQuickLook: Boolean get() = !isDir && NativeDocWorkspacePathPolicy.supportsQuickLook(path)
    val supportsMarkup: Boolean get() = !isDir && NativeDocWorkspacePathPolicy.supportsInkMarkup(path)
}

data class NativeDocWorkspaceFilesSnapshot(
    val workspace: NativeDocWorkspace,
    val entries: List<NativeDocFileEntry>,
    val hasBrief: Boolean = false,
    val truncated: Boolean = false,
)

data class NativeDocSearchHit(
    val path: String,
    val kind: NativeDocFileKind,
    val version: String = "",
    val ordinal: Int = 0,
    val location: String = "",
    val snippet: String = "",
    val score: Double = 0.5,
    val matchType: String = "keyword",
) {
    val id: String get() = "$path:$ordinal:$location"
    val fileName: String get() = NativeNotesPathPolicy.baseName(path)
}

data class NativeDocSearchResponse(
    val query: String,
    val mode: String,
    val degradedReason: String? = null,
    val hits: List<NativeDocSearchHit>,
)

data class NativeDocPreviewSheet(
    val name: String,
    val rows: List<List<String>>,
    val totalRows: Int,
    val totalCols: Int,
)

data class NativeDocFilePreview(
    val path: String,
    val name: String,
    val size: Int,
    val kind: NativeDocFileKind,
    val previewKind: String,
    val text: String? = null,
    val sheets: List<NativeDocPreviewSheet> = emptyList(),
    val truncated: Boolean = false,
    val extractError: String? = null,
)

// ---- Request Builder (Existing /api/doc-workspaces* Endpoints) ----

object NativeDocWorkspacesRequestBuilder {
    fun listWorkspacesRequest(
        baseUrlString: String,
        hostId: String?,
        cookieHeader: String,
    ): HttpRequest? = AttentionInboxRequestBuilder.getRequest(
        baseUrlString = baseUrlString,
        path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/doc-workspaces",
        cookieHeader = cookieHeader,
    )

    fun listFilesRequest(
        baseUrlString: String,
        hostId: String?,
        workspaceId: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(workspaceId)) return null
        val encId = AttentionInboxRequestBuilder.encodeSegment(workspaceId)
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/doc-workspaces/$encId/files",
            cookieHeader = cookieHeader,
        )
    }

    fun searchRequest(
        baseUrlString: String,
        hostId: String?,
        workspaceId: String,
        query: String,
        pathPrefix: String? = null,
        limit: Int = 25,
        cookieHeader: String,
    ): HttpRequest? {
        val trimmedQuery = query.trim()
        if (trimmedQuery.isEmpty() || !OfflineNoteRequestValidator.isValidOpaqueId(workspaceId)) return null
        val items = ArrayList<String>().apply {
            add("q=${AttentionInboxRequestBuilder.encodeQueryValue(trimmedQuery.take(200))}")
            add("limit=${limit.coerceIn(1, 50)}")
        }
        if (!pathPrefix.isNullOrEmpty()) {
            val cleanPrefix = NativeDocWorkspacePathPolicy.sanitizeRelativePath(pathPrefix) ?: return null
            items.add("path=${AttentionInboxRequestBuilder.encodeQueryValue(cleanPrefix)}")
        }
        val encId = AttentionInboxRequestBuilder.encodeSegment(workspaceId)
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/doc-workspaces/$encId/search?${items.joinToString("&")}",
            cookieHeader = cookieHeader,
        )
    }

    fun previewFileRequest(
        baseUrlString: String,
        hostId: String?,
        workspaceId: String,
        path: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(workspaceId)) return null
        val cleanPath = NativeDocWorkspacePathPolicy.sanitizeRelativePath(path) ?: return null
        val encId = AttentionInboxRequestBuilder.encodeSegment(workspaceId)
        val encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanPath)
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "${FastPathRouteBuilder.hostPrefix(hostId)}/api/doc-workspaces/$encId/files/preview?path=$encPath",
            cookieHeader = cookieHeader,
        )
    }

    /**
     * Builds a validated same-origin `GET [/h/<hostId>]/api/doc-workspaces/:id/files/download?path=...&inline=1`
     * URL string for `NativeArtifactViewerScreen`, strictly sanitizing [path] first.
     */
    fun downloadUrlString(
        baseUrlString: String,
        hostId: String?,
        workspaceId: String,
        path: String,
        inline: Boolean = true,
    ): String? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(workspaceId)) return null
        val cleanPath = NativeDocWorkspacePathPolicy.sanitizeRelativePath(path) ?: return null
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: ServerURLValidationError) {
            return null
        }
        val encId = AttentionInboxRequestBuilder.encodeSegment(workspaceId)
        val encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanPath)
        val inlineParam = if (inline) "&inline=1" else ""
        return "$normalized${FastPathRouteBuilder.hostPrefix(hostId)}/api/doc-workspaces/$encId/files/download?path=$encPath$inlineParam"
    }

    /**
     * Builds a [QuickLookRequest] validated against [OriginGuard] and [QuickLookMimeAllowlist],
     * enabling Jetpack Ink markup strictly on PDFs & supported raster images.
     */
    fun buildQuickLookRequest(
        baseUrlString: String,
        hostId: String?,
        workspaceId: String,
        path: String,
        requestId: String = "docws_${UUID.randomUUID().toString().replace("-", "").take(12)}",
    ): QuickLookRequest? {
        val cleanPath = NativeDocWorkspacePathPolicy.sanitizeRelativePath(path) ?: return null
        val mimeType = NativeDocWorkspacePathPolicy.mimeType(cleanPath) ?: return null
        if (QuickLookMimeAllowlist.normalize(mimeType) == null) return null
        val originGuard = OriginGuard.fromUrlString(baseUrlString) ?: return null
        val urlString = downloadUrlString(baseUrlString, hostId, workspaceId, cleanPath, inline = true) ?: return null
        val validatedUrl = try {
            QuickLookRequestValidator.validateSameOriginUrl(urlString, originGuard)
        } catch (_: BridgeMessageError) {
            return null
        }
        val safeFilename = try {
            QuickLookRequestValidator.sanitizeFilename(NativeNotesPathPolicy.baseName(cleanPath), mimeType)
        } catch (_: BridgeMessageError) {
            return null
        }
        return QuickLookRequest(
            requestId = requestId,
            url = validatedUrl,
            filename = safeFilename,
            mimeType = mimeType,
            allowMarkup = QuickLookMimeAllowlist.supportsMarkup(mimeType),
        )
    }
}

/**
 * Validated marked-up PDF/image copy produced by `NativeArtifactViewerScreen` for
 * export/share via `FileProvider`. Strictly temporary — NEVER written into the
 * Document Workspace or Obsidian vault.
 */
data class NativeDocMarkupExport(
    val filename: String,
    val mimeType: String,
    val bytes: ByteArray,
) {
    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is NativeDocMarkupExport) return false
        return filename == other.filename && mimeType == other.mimeType && bytes.contentEquals(other.bytes)
    }

    override fun hashCode(): Int {
        var result = filename.hashCode()
        result = 31 * result + mimeType.hashCode()
        result = 31 * result + bytes.contentHashCode()
        return result
    }
}

object NativeDocWorkspacesMarkupExportHelper {
    /**
     * Extracts and validates an annotated markup result from [QuickLookResultPayload],
     * enforcing [QuickLookMimeAllowlist.supportsMarkup], [QuickLookLimits.MAX_ANNOTATED_RETURN_BYTES],
     * and [QuickLookRequestValidator.sanitizeFilename].
     *
     * Returns `null` when the preview was cancelled/unmodified or the payload is invalid.
     */
    fun extractMarkedUpExport(payload: QuickLookResultPayload): NativeDocMarkupExport? {
        if (payload.status != "done" || !payload.annotated) return null
        val b64 = payload.dataBase64?.takeIf { it.isNotBlank() } ?: return null
        val normalizedMime = QuickLookMimeAllowlist.normalize(payload.mimeType) ?: return null
        if (!QuickLookMimeAllowlist.supportsMarkup(normalizedMime)) return null
        // Pre-check upper bound before decoding to avoid allocating oversized buffers.
        val estimatedMaxBytes = ((b64.length.toLong() + 3L) / 4L) * 3L
        if (estimatedMaxBytes > QuickLookLimits.MAX_ANNOTATED_RETURN_BYTES.toLong() + 3L) return null
        val decoded = try {
            Base64.getDecoder().decode(b64)
        } catch (_: IllegalArgumentException) {
            return null
        }
        if (decoded.isEmpty() || decoded.size > QuickLookLimits.MAX_ANNOTATED_RETURN_BYTES) return null
        val safeFilename = try {
            QuickLookRequestValidator.sanitizeFilename(
                payload.filename?.takeIf { it.isNotBlank() } ?: "marked-up",
                normalizedMime,
            )
        } catch (_: BridgeMessageError) {
            return null
        }
        return NativeDocMarkupExport(
            filename = safeFilename,
            mimeType = normalizedMime,
            bytes = decoded,
        )
    }

    /**
     * Stages a validated marked-up copy strictly inside an isolated per-preview temporary
     * directory via [QuickLookTempStaging] so the user can Share / Open-With via `FileProvider`
     * without ever writing back into the Document Workspace.
     */
    fun stageMarkedUpExport(
        payload: QuickLookResultPayload,
        staging: QuickLookTempStaging,
    ): Pair<StagedQuickLookFile, String>? {
        val export = extractMarkedUpExport(payload) ?: return null
        val staged = try {
            staging.stage(export.bytes, export.filename, export.mimeType)
        } catch (_: Exception) {
            return null
        }
        return staged to export.mimeType
    }
}

// ---- Service Interface & Concrete Client ----

interface NativeDocWorkspacesService {
    suspend fun listWorkspaces(
        profile: ServerProfile,
        hostId: String?,
        hostLabel: String?,
    ): List<NativeDocWorkspace>

    suspend fun listFiles(
        profile: ServerProfile,
        workspaceId: String,
        hostId: String?,
        hostLabel: String?,
    ): NativeDocWorkspaceFilesSnapshot

    suspend fun search(
        profile: ServerProfile,
        workspaceId: String,
        query: String,
        pathPrefix: String?,
        hostId: String?,
    ): NativeDocSearchResponse

    suspend fun previewFile(
        profile: ServerProfile,
        workspaceId: String,
        path: String,
        hostId: String?,
    ): NativeDocFilePreview
}

@Serializable
private data class DocWorkspaceDto(
    val id: String,
    val name: String,
    val path: String? = null,
    val kind: String? = null,
    val indexEnabled: Boolean? = null,
    val indexMode: String? = null,
    val autoApproveEdits: Boolean? = null,
    val hasBrief: Boolean? = null,
)

@Serializable
private data class DocWorkspaceListDto(val workspaces: List<DocWorkspaceDto> = emptyList())

@Serializable
private data class DocFileEntryDto(
    val path: String,
    val name: String,
    val isDir: Boolean = false,
    val size: Int? = null,
    val mtimeMs: Double? = null,
    val kind: String? = null,
    val extractStatus: String? = null,
    val extractError: String? = null,
    val pages: Int? = null,
    val totalPages: Int? = null,
    val truncated: Boolean? = null,
)

@Serializable
private data class DocWorkspaceFilesDto(
    val workspace: DocWorkspaceDto,
    val entries: List<DocFileEntryDto> = emptyList(),
    val hasBrief: Boolean? = null,
    val truncated: Boolean? = null,
)

@Serializable
private data class DocSearchHitDto(
    val path: String,
    val kind: String? = null,
    val version: String? = null,
    val ordinal: Int? = null,
    val location: String? = null,
    val snippet: String? = null,
    val score: Double? = null,
    val matchType: String? = null,
)

@Serializable
private data class DocSearchResponseDto(
    val query: String = "",
    val mode: String = "keyword",
    val degradedReason: String? = null,
    val hits: List<DocSearchHitDto> = emptyList(),
)

@Serializable
private data class DocPreviewSheetDto(
    val name: String,
    val rows: List<List<String>> = emptyList(),
    val totalRows: Int = 0,
    val totalCols: Int = 0,
)

@Serializable
private data class DocFilePreviewDto(
    val path: String,
    val name: String,
    val size: Int? = null,
    val kind: String? = null,
    val previewKind: String,
    val text: String? = null,
    val sheets: List<DocPreviewSheetDto>? = null,
    val truncated: Boolean? = null,
    val extractError: String? = null,
)

@Serializable
private data class DocWorkspaceErrorEnvelopeDto(
    val error: Inner? = null,
) {
    @Serializable
    data class Inner(
        val code: String? = null,
        val message: String? = null,
    )
}

class NativeDocWorkspacesClient(
    private val transport: HttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
) : NativeDocWorkspacesService {
    private val json = Json { ignoreUnknownKeys = true }

    override suspend fun listWorkspaces(
        profile: ServerProfile,
        hostId: String?,
        hostLabel: String?,
    ): List<NativeDocWorkspace> {
        val (guard, cookie) = authContext(profile)
        val req = NativeDocWorkspacesRequestBuilder.listWorkspacesRequest(profile.urlString, hostId, cookie)
            ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        val decoded = decodeOrThrow<DocWorkspaceListDto>(resp.body, "Could not decode document workspaces.")
        return decoded.workspaces
            .map { mapWorkspace(it, hostId, hostLabel) }
            .filterNot { it.isNotesVault }
    }

    override suspend fun listFiles(
        profile: ServerProfile,
        workspaceId: String,
        hostId: String?,
        hostLabel: String?,
    ): NativeDocWorkspaceFilesSnapshot {
        val (guard, cookie) = authContext(profile)
        val req = NativeDocWorkspacesRequestBuilder.listFilesRequest(profile.urlString, hostId, workspaceId, cookie)
            ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        val decoded = decodeOrThrow<DocWorkspaceFilesDto>(resp.body, "Could not decode workspace files.")
        val entries = decoded.entries.mapNotNull { dto ->
            val cleanPath = NativeDocWorkspacePathPolicy.sanitizeRelativePath(dto.path) ?: return@mapNotNull null
            NativeDocFileEntry(
                path = cleanPath,
                name = dto.name.ifBlank { NativeNotesPathPolicy.baseName(cleanPath) },
                isDir = dto.isDir,
                size = (dto.size ?: 0).coerceAtLeast(0),
                mtimeMs = dto.mtimeMs ?: 0.0,
                kind = NativeDocFileKind.fromWire(dto.kind),
                extractStatus = dto.extractStatus ?: "none",
                extractError = dto.extractError,
                pages = dto.pages,
                totalPages = dto.totalPages,
                truncated = dto.truncated ?: false,
            )
        }
        return NativeDocWorkspaceFilesSnapshot(
            workspace = mapWorkspace(decoded.workspace, hostId, hostLabel),
            entries = entries,
            hasBrief = decoded.hasBrief ?: false,
            truncated = decoded.truncated ?: false,
        )
    }

    override suspend fun search(
        profile: ServerProfile,
        workspaceId: String,
        query: String,
        pathPrefix: String?,
        hostId: String?,
    ): NativeDocSearchResponse {
        val (guard, cookie) = authContext(profile)
        val req = NativeDocWorkspacesRequestBuilder.searchRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            workspaceId = workspaceId,
            query = query,
            pathPrefix = pathPrefix,
            cookieHeader = cookie,
        ) ?: return NativeDocSearchResponse(query = query, mode = "keyword", hits = emptyList())
        val resp = perform(req, guard)
        checkStatus(resp)
        val decoded = decodeOrThrow<DocSearchResponseDto>(resp.body, "Could not decode workspace search results.")
        val hits = decoded.hits.mapNotNull { hit ->
            val cleanPath = NativeDocWorkspacePathPolicy.sanitizeRelativePath(hit.path) ?: return@mapNotNull null
            NativeDocSearchHit(
                path = cleanPath,
                kind = NativeDocFileKind.fromWire(hit.kind),
                version = hit.version.orEmpty(),
                ordinal = hit.ordinal ?: 0,
                location = hit.location.orEmpty(),
                snippet = hit.snippet.orEmpty(),
                score = hit.score ?: 0.5,
                matchType = hit.matchType ?: "keyword",
            )
        }
        return NativeDocSearchResponse(
            query = decoded.query,
            mode = decoded.mode,
            degradedReason = decoded.degradedReason,
            hits = hits,
        )
    }

    override suspend fun previewFile(
        profile: ServerProfile,
        workspaceId: String,
        path: String,
        hostId: String?,
    ): NativeDocFilePreview {
        val cleanPath = NativeDocWorkspacePathPolicy.sanitizeRelativePath(path)
            ?: throw NativeNotesError.ForbiddenPath(path)
        val (guard, cookie) = authContext(profile)
        val req = NativeDocWorkspacesRequestBuilder.previewFileRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            workspaceId = workspaceId,
            path = cleanPath,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.ForbiddenPath(path)
        val resp = perform(req, guard)
        checkStatus(resp)
        val decoded = decodeOrThrow<DocFilePreviewDto>(resp.body, "Could not decode document preview.")
        return NativeDocFilePreview(
            path = cleanPath,
            name = decoded.name.ifBlank { NativeNotesPathPolicy.baseName(cleanPath) },
            size = (decoded.size ?: 0).coerceAtLeast(0),
            kind = NativeDocFileKind.fromWire(decoded.kind),
            previewKind = decoded.previewKind,
            text = decoded.text,
            sheets = decoded.sheets.orEmpty().map {
                NativeDocPreviewSheet(it.name, it.rows, it.totalRows, it.totalCols)
            },
            truncated = decoded.truncated ?: false,
            extractError = decoded.extractError,
        )
    }

    private fun mapWorkspace(dto: DocWorkspaceDto, hostId: String?, hostLabel: String?) = NativeDocWorkspace(
        workspaceId = dto.id,
        name = dto.name,
        path = dto.path.orEmpty(),
        kind = dto.kind ?: "documents",
        indexEnabled = dto.indexEnabled ?: true,
        indexMode = dto.indexMode ?: "keyword",
        autoApproveEdits = dto.autoApproveEdits ?: false,
        hasBrief = dto.hasBrief ?: false,
        hostId = hostId,
        hostLabel = hostLabel,
    )

    private fun authContext(profile: ServerProfile): Pair<OriginGuard, String> {
        val origin = profile.origin ?: throw NativeNotesError.NotConfigured
        val guard = OriginGuard.fromUrlString(profile.urlString) ?: throw NativeNotesError.NotConfigured
        val cookie = cookieHeaderProvider(origin)?.takeIf { it.isNotBlank() }
            ?: throw NativeNotesError.Unauthorized
        return guard to cookie
    }

    private suspend fun perform(request: HttpRequest, guard: OriginGuard): HttpResponse {
        if (!guard.isSameOriginNavigation(request.url)) {
            throw NativeNotesError.CrossOriginRedirectRefused
        }
        return try {
            transport.execute(request)
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: SameOriginRedirectException) {
            throw NativeNotesError.CrossOriginRedirectRefused
        } catch (e: SocketTimeoutException) {
            throw NativeNotesError.Offline(e.message ?: "Request timed out.")
        } catch (e: UnknownHostException) {
            throw NativeNotesError.Offline(e.message ?: "Server host could not be resolved.")
        } catch (e: IOException) {
            throw NativeNotesError.Offline(e.message ?: "Network connection unavailable.")
        } catch (e: Exception) {
            throw NativeNotesError.Offline(e.message ?: "Network error.")
        }
    }

    private fun checkStatus(resp: HttpResponse) {
        if (resp.statusCode == 401 || resp.statusCode == 403) {
            throw NativeNotesError.Unauthorized
        }
        if (resp.statusCode !in 200..299) {
            val env = try {
                json.decodeFromString<DocWorkspaceErrorEnvelopeDto>(resp.body.toString(Charsets.UTF_8))
            } catch (_: Exception) {
                null
            }
            throw NativeNotesError.ServerError(
                resp.statusCode,
                env?.error?.message ?: "Document workspace request failed (HTTP ${resp.statusCode}).",
            )
        }
    }

    private inline fun <reified T> decodeOrThrow(body: ByteArray, message: String): T = try {
        json.decodeFromString<T>(body.toString(Charsets.UTF_8))
    } catch (_: Exception) {
        throw NativeNotesError.DecodingError(message)
    }
}

// ---- Strictly Memory-Only Document Workspaces Browser Store ----

data class NativeDocBreadcrumb(
    val label: String,
    val path: String,
)

data class NativeDocWorkspacesUiState(
    val workspaces: List<NativeDocWorkspace> = emptyList(),
    val activeWorkspace: NativeDocWorkspace? = null,
    val allEntries: List<NativeDocFileEntry> = emptyList(),
    val currentFolderPath: String = "",
    val searchQuery: String = "",
    val searchHits: List<NativeDocSearchHit> = emptyList(),
    val activeInlinePreview: NativeDocFilePreview? = null,
    val isLoadingWorkspaces: Boolean = false,
    val isLoadingFiles: Boolean = false,
    val isSearching: Boolean = false,
    val isLoadingPreview: Boolean = false,
    val errorMessage: String? = null,
    val isLocked: Boolean = false,
    val isAuthenticated: Boolean = true,
) {
    fun filteredWorkspaces(query: String): List<NativeDocWorkspace> {
        if (isLocked) return emptyList()
        val q = query.trim().lowercase()
        if (q.isEmpty()) return workspaces
        return workspaces.filter {
            it.name.lowercase().contains(q) || it.path.lowercase().contains(q)
        }
    }

    /** Direct children (folders first, then files) inside [currentFolderPath]. */
    val currentFolderEntries: List<NativeDocFileEntry>
        get() {
            if (isLocked) return emptyList()
            val targetParent = currentFolderPath
            val directDirs = LinkedHashMap<String, NativeDocFileEntry>()
            val directFiles = ArrayList<NativeDocFileEntry>()

            for (entry in allEntries) {
                val parent = entry.parentFolderPath
                if (parent == targetParent) {
                    if (entry.isDir) directDirs[entry.path] = entry else directFiles.add(entry)
                } else if (targetParent.isEmpty() || entry.path.startsWith("$targetParent/")) {
                    val tail = if (targetParent.isEmpty()) entry.path else entry.path.drop(targetParent.length + 1)
                    val slash = tail.indexOf('/')
                    if (slash > 0) {
                        val seg = tail.substring(0, slash)
                        val dirPath = if (targetParent.isEmpty()) seg else "$targetParent/$seg"
                        directDirs.putIfAbsent(dirPath, NativeDocFileEntry(path = dirPath, name = seg, isDir = true))
                    }
                }
            }
            val sortedDirs = directDirs.values.sortedWith(
                compareBy<NativeDocFileEntry> { it.name.lowercase() }.thenBy { it.path },
            )
            val sortedFiles = directFiles.sortedWith(
                compareBy<NativeDocFileEntry> { it.name.lowercase() }.thenBy { it.path },
            )
            return sortedDirs + sortedFiles
        }

    /** Instant local filename filter over loaded entries while full-text search runs. */
    val localFilenameMatches: List<NativeDocFileEntry>
        get() {
            if (isLocked) return emptyList()
            val q = searchQuery.trim().lowercase()
            if (q.isEmpty()) return emptyList()
            return allEntries
                .filter { !it.isDir && (it.name.lowercase().contains(q) || it.path.lowercase().contains(q)) }
                .sortedWith(compareBy<NativeDocFileEntry> { it.name.lowercase() }.thenBy { it.path })
        }

    val breadcrumbSegments: List<NativeDocBreadcrumb>
        get() {
            if (currentFolderPath.isEmpty()) return emptyList()
            val parts = currentFolderPath.split('/')
            val out = ArrayList<NativeDocBreadcrumb>(parts.size)
            var acc = ""
            for (part in parts) {
                acc = if (acc.isEmpty()) part else "$acc/$part"
                out.add(NativeDocBreadcrumb(label = part, path = acc))
            }
            return out
        }
}

class NativeDocWorkspacesStore(
    private val service: NativeDocWorkspacesService,
    initialLocked: Boolean = false,
    private val scope: CoroutineScope? = null,
) {
    private val lock = Any()
    private val _state = MutableStateFlow(NativeDocWorkspacesUiState(isLocked = initialLocked))
    val state: StateFlow<NativeDocWorkspacesUiState> = _state.asStateFlow()
    val currentState: NativeDocWorkspacesUiState get() = _state.value

    @Volatile
    var onUnauthorized: (() -> Unit)? = null

    private var stateGeneration: Long = 0L
    private var workspacesRequestGeneration: Long = 0L
    private var filesRequestGeneration: Long = 0L
    private var searchRequestGeneration: Long = 0L
    private var previewRequestGeneration: Long = 0L
    private var searchJob: Job? = null

    fun clearAll() = synchronized(lock) { clearLocked() }

    fun setLocked(locked: Boolean) = synchronized(lock) {
        if (locked) {
            stateGeneration += 1L
            workspacesRequestGeneration += 1L
            filesRequestGeneration += 1L
            searchRequestGeneration += 1L
            previewRequestGeneration += 1L
            searchJob?.cancel()
            searchJob = null
            _state.value = NativeDocWorkspacesUiState(
                isLocked = true,
                isAuthenticated = _state.value.isAuthenticated,
            )
        } else {
            _state.value = _state.value.copy(isLocked = false)
        }
    }

    fun setAuthenticated(authenticated: Boolean) = synchronized(lock) {
        if (!authenticated) {
            stateGeneration += 1L
            workspacesRequestGeneration += 1L
            filesRequestGeneration += 1L
            searchRequestGeneration += 1L
            previewRequestGeneration += 1L
            searchJob?.cancel()
            searchJob = null
            _state.value = NativeDocWorkspacesUiState(
                isLocked = _state.value.isLocked,
                isAuthenticated = false,
            )
        } else {
            _state.value = _state.value.copy(isAuthenticated = true)
        }
    }

    fun handleServerSwitched() = clearAll()
    fun handleServerDeleted() = clearAll()

    fun dismissInlinePreview() = synchronized(lock) {
        previewRequestGeneration += 1L
        _state.value = _state.value.copy(activeInlinePreview = null, isLoadingPreview = false)
    }

    fun dismissError() = synchronized(lock) {
        _state.value = _state.value.copy(errorMessage = null)
    }

    fun updateSearchQuery(query: String) = synchronized(lock) {
        if (!_state.value.isLocked) {
            _state.value = _state.value.copy(searchQuery = query)
        }
    }

    fun navigateToFolder(path: String) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked) return@synchronized
        if (path.isEmpty()) {
            _state.value = cur.copy(currentFolderPath = "")
        } else {
            val clean = NativeDocWorkspacePathPolicy.sanitizeRelativePath(path) ?: return@synchronized
            _state.value = cur.copy(currentFolderPath = clean)
        }
    }

    fun navigateUp() = synchronized(lock) {
        val cur = _state.value
        if (cur.currentFolderPath.isEmpty()) return@synchronized
        _state.value = cur.copy(currentFolderPath = NativeNotesPathPolicy.parentDir(cur.currentFolderPath))
    }

    suspend fun refreshWorkspaces(
        profile: ServerProfile?,
        hostId: String?,
        hostLabel: String? = null,
    ) {
        val resolvedProfile = profile ?: run {
            clearAll()
            return
        }
        val (startGen, wsGen) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsDocWorkspacesNetworkActivity(isLocked = cur.isLocked) || !cur.isAuthenticated) {
                clearLocked()
                return
            }
            workspacesRequestGeneration += 1L
            _state.value = cur.copy(isLoadingWorkspaces = true, errorMessage = null)
            stateGeneration to workspacesRequestGeneration
        }

        try {
            val list = service.listWorkspaces(resolvedProfile, hostId, hostLabel)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != startGen || workspacesRequestGeneration != wsGen) return
                _state.value = cur.copy(
                    workspaces = list.sortedWith(
                        compareBy<NativeDocWorkspace> { it.name.lowercase() }.thenBy { it.workspaceId },
                    ),
                    isLoadingWorkspaces = false,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                val notify = synchronized(lock) {
                    if (_state.value.isLocked || stateGeneration != startGen || workspacesRequestGeneration != wsGen) return
                    clearLocked(authenticated = false)
                    true
                }
                if (notify) onUnauthorized?.invoke()
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen && workspacesRequestGeneration == wsGen) {
                        _state.value = cur.copy(isLoadingWorkspaces = false, errorMessage = err.userMessage)
                    }
                }
            }
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen && workspacesRequestGeneration == wsGen) {
                    _state.value = cur.copy(
                        isLoadingWorkspaces = false,
                        errorMessage = err.message ?: "Could not load document workspaces.",
                    )
                }
            }
        }
    }

    suspend fun openWorkspace(
        profile: ServerProfile?,
        workspaceId: String,
        workspaceName: String,
        hostId: String?,
        hostLabel: String? = null,
    ) {
        val resolvedProfile = profile ?: run {
            clearAll()
            return
        }
        val (startGen, filesGen) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsDocWorkspacesPresentation(isLocked = cur.isLocked) ||
                !AppLockPolicy.allowsDocWorkspacesNetworkActivity(isLocked = cur.isLocked) ||
                !cur.isAuthenticated
            ) {
                clearLocked()
                return
            }
            val same = cur.activeWorkspace?.workspaceId == workspaceId && cur.activeWorkspace.hostId == hostId
            filesRequestGeneration += 1L
            if (!same) {
                searchJob?.cancel()
                searchJob = null
                searchRequestGeneration += 1L
                previewRequestGeneration += 1L
            }
            _state.value = cur.copy(
                activeWorkspace = NativeDocWorkspace(
                    workspaceId = workspaceId,
                    name = workspaceName,
                    hostId = hostId,
                    hostLabel = hostLabel,
                ),
                allEntries = if (same) cur.allEntries else emptyList(),
                currentFolderPath = if (same) cur.currentFolderPath else "",
                searchQuery = if (same) cur.searchQuery else "",
                searchHits = if (same) cur.searchHits else emptyList(),
                isSearching = if (same) cur.isSearching else false,
                activeInlinePreview = if (same) cur.activeInlinePreview else null,
                isLoadingPreview = if (same) cur.isLoadingPreview else false,
                isLoadingFiles = true,
                errorMessage = null,
            )
            stateGeneration to filesRequestGeneration
        }

        try {
            val snap = service.listFiles(resolvedProfile, workspaceId, hostId, hostLabel)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked ||
                    stateGeneration != startGen ||
                    filesRequestGeneration != filesGen ||
                    cur.activeWorkspace?.workspaceId != workspaceId ||
                    cur.activeWorkspace.hostId != hostId
                ) {
                    return
                }
                _state.value = cur.copy(
                    activeWorkspace = snap.workspace,
                    allEntries = snap.entries,
                    isLoadingFiles = false,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                val notify = synchronized(lock) {
                    if (_state.value.isLocked || stateGeneration != startGen || filesRequestGeneration != filesGen) return
                    clearLocked(authenticated = false)
                    true
                }
                if (notify) onUnauthorized?.invoke()
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == startGen && filesRequestGeneration == filesGen) {
                        _state.value = cur.copy(isLoadingFiles = false, errorMessage = err.userMessage)
                    }
                }
            }
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == startGen && filesRequestGeneration == filesGen) {
                    _state.value = cur.copy(
                        isLoadingFiles = false,
                        errorMessage = err.message ?: "Could not load workspace files.",
                    )
                }
            }
        }
    }

    fun scheduleSearch(profile: ServerProfile?, coroutineScope: CoroutineScope? = scope) {
        val ctx = synchronized(lock) {
            searchJob?.cancel()
            searchJob = null
            searchRequestGeneration += 1L
            val cur = _state.value
            val query = cur.searchQuery.trim()
            if (!AppLockPolicy.allowsDocWorkspacesNetworkActivity(isLocked = cur.isLocked) ||
                profile == null ||
                cur.activeWorkspace == null ||
                query.length < 2 ||
                coroutineScope == null
            ) {
                _state.value = cur.copy(searchHits = emptyList(), isSearching = false)
                return
            }
            _state.value = cur.copy(isSearching = true)
            SearchCtx(profile, cur.activeWorkspace, query, stateGeneration, searchRequestGeneration)
        }

        val job = coroutineScope?.launch {
            delay(220L)
            try {
                val res = service.search(ctx.profile, ctx.workspace.workspaceId, ctx.query, null, ctx.workspace.hostId)
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked &&
                        stateGeneration == ctx.startGen &&
                        searchRequestGeneration == ctx.searchGen &&
                        cur.activeWorkspace?.workspaceId == ctx.workspace.workspaceId &&
                        cur.activeWorkspace.hostId == ctx.workspace.hostId &&
                        cur.searchQuery.trim() == ctx.query
                    ) {
                        _state.value = cur.copy(searchHits = res.hits, isSearching = false)
                    }
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: Exception) {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked &&
                        stateGeneration == ctx.startGen &&
                        searchRequestGeneration == ctx.searchGen
                    ) {
                        _state.value = cur.copy(isSearching = false)
                    }
                }
            }
        }
        synchronized(lock) {
            if (stateGeneration == ctx.startGen &&
                searchRequestGeneration == ctx.searchGen &&
                !_state.value.isLocked
            ) {
                searchJob = job
            } else {
                job?.cancel()
            }
        }
    }

    suspend fun loadInlinePreview(profile: ServerProfile?, path: String) {
        val cleanPath = NativeDocWorkspacePathPolicy.sanitizeRelativePath(path) ?: run {
            synchronized(lock) {
                if (!_state.value.isLocked) {
                    _state.value = _state.value.copy(
                        errorMessage = NativeNotesError.ForbiddenPath(path).userMessage,
                    )
                }
            }
            return
        }
        val ctx = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsDocWorkspacesNetworkActivity(isLocked = cur.isLocked)) return
            val p = profile ?: return
            val active = cur.activeWorkspace ?: return
            previewRequestGeneration += 1L
            _state.value = cur.copy(isLoadingPreview = true, errorMessage = null)
            PreviewCtx(p, active, stateGeneration, previewRequestGeneration)
        }

        try {
            val preview = service.previewFile(ctx.profile, ctx.workspace.workspaceId, cleanPath, ctx.workspace.hostId)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked ||
                    stateGeneration != ctx.startGen ||
                    previewRequestGeneration != ctx.previewGen ||
                    cur.activeWorkspace?.workspaceId != ctx.workspace.workspaceId ||
                    cur.activeWorkspace.hostId != ctx.workspace.hostId
                ) {
                    return
                }
                _state.value = cur.copy(activeInlinePreview = preview, isLoadingPreview = false)
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                val notify = synchronized(lock) {
                    if (_state.value.isLocked ||
                        stateGeneration != ctx.startGen ||
                        previewRequestGeneration != ctx.previewGen
                    ) {
                        return
                    }
                    clearLocked(authenticated = false)
                    true
                }
                if (notify) onUnauthorized?.invoke()
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked &&
                        stateGeneration == ctx.startGen &&
                        previewRequestGeneration == ctx.previewGen
                    ) {
                        _state.value = cur.copy(isLoadingPreview = false, errorMessage = err.userMessage)
                    }
                }
            }
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked &&
                    stateGeneration == ctx.startGen &&
                    previewRequestGeneration == ctx.previewGen
                ) {
                    _state.value = cur.copy(
                        isLoadingPreview = false,
                        errorMessage = err.message ?: "Could not load document preview.",
                    )
                }
            }
        }
    }

    private fun clearLocked(authenticated: Boolean = _state.value.isAuthenticated) {
        stateGeneration += 1L
        workspacesRequestGeneration += 1L
        filesRequestGeneration += 1L
        searchRequestGeneration += 1L
        previewRequestGeneration += 1L
        searchJob?.cancel()
        searchJob = null
        _state.value = NativeDocWorkspacesUiState(
            isLocked = _state.value.isLocked,
            isAuthenticated = authenticated,
        )
    }

    private data class SearchCtx(
        val profile: ServerProfile,
        val workspace: NativeDocWorkspace,
        val query: String,
        val startGen: Long,
        val searchGen: Long,
    )

    private data class PreviewCtx(
        val profile: ServerProfile,
        val workspace: NativeDocWorkspace,
        val startGen: Long,
        val previewGen: Long,
    )
}
