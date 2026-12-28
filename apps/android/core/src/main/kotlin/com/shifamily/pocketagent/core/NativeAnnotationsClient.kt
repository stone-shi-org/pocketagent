package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.IOException
import java.net.SocketTimeoutException
import java.net.UnknownHostException

// ---- Personal Note Annotations Domain Models (PA-281 / PA-414, mirrors iOS PA-402) ----

enum class NativeNoteAnnotationKind(val wireValue: String, val displayName: String) {
    HIGHLIGHT("highlight", "Highlight"),
    REMARK("remark", "Remark"),
    CALLOUT("callout", "Callout"),
    INK("ink", "Ink");

    companion object {
        fun fromWire(value: String?): NativeNoteAnnotationKind? =
            entries.firstOrNull { it.wireValue == value }
    }
}

enum class NativeNoteAnnotationAnchorType(val wireValue: String) {
    TEXT("text"),
    IMAGE("image"),
    BLOCK("block");

    companion object {
        fun fromWire(value: String?): NativeNoteAnnotationAnchorType? =
            entries.firstOrNull { it.wireValue == value }
    }
}

enum class NativeNoteAnnotationColor(val wireValue: String, val displayName: String) {
    YELLOW("yellow", "Yellow"),
    GREEN("green", "Green"),
    BLUE("blue", "Blue"),
    PINK("pink", "Pink"),
    PURPLE("purple", "Purple");

    companion object {
        fun fromWire(value: String?): NativeNoteAnnotationColor? =
            entries.firstOrNull { it.wireValue == value }
    }
}

enum class NativeNoteAnnotationCalloutStyle(val wireValue: String, val displayName: String) {
    DEFINITION("definition", "Definition"),
    NOTE("note", "Note"),
    TIP("tip", "Tip"),
    WARNING("warning", "Warning"),
    QUESTION("question", "Question");

    companion object {
        fun fromWire(value: String?): NativeNoteAnnotationCalloutStyle? =
            entries.firstOrNull { it.wireValue == value }
    }
}

enum class NativeNoteAnnotationDisplayMode(val wireValue: String, val displayName: String) {
    POPOVER("popover", "Popover"),
    INLINE("inline", "Inline");

    companion object {
        fun fromWire(value: String?): NativeNoteAnnotationDisplayMode? =
            entries.firstOrNull { it.wireValue == value }
    }
}

enum class NativeNoteAnnotationSidecarState(val wireValue: String) {
    OK("ok"),
    INVALID("invalid");

    companion object {
        fun fromWire(value: String?): NativeNoteAnnotationSidecarState? =
            entries.firstOrNull { it.wireValue == value }
    }
}

data class NativeNoteAnnotationQuote(
    val exact: String,
    val prefix: String = "",
    val suffix: String = "",
)

data class NativeNoteAnnotation(
    val id: String,
    val kind: NativeNoteAnnotationKind,
    val anchorType: NativeNoteAnnotationAnchorType = NativeNoteAnnotationAnchorType.TEXT,
    val color: NativeNoteAnnotationColor = NativeNoteAnnotationColor.YELLOW,
    val calloutStyle: NativeNoteAnnotationCalloutStyle? = null,
    val displayMode: NativeNoteAnnotationDisplayMode = NativeNoteAnnotationDisplayMode.POPOVER,
    val matchAll: Boolean = false,
    val title: String? = null,
    val body: String = "",
    val quote: NativeNoteAnnotationQuote,
    val startOffset: Int = 0,
    val endOffset: Int = 0,
    val headingAnchor: String? = null,
    val targetRef: String? = null,
    val source: String = "user",
    val chatId: String? = null,
    val aiModel: String? = null,
    val createdAt: String = "",
    val updatedAt: String = "",
) {
    val isEditableNatively: Boolean
        get() = kind != NativeNoteAnnotationKind.INK
}

data class NativeNoteAnnotationsList(
    val path: String,
    val annotations: List<NativeNoteAnnotation>,
    val version: String?,
    val state: NativeNoteAnnotationSidecarState,
    val error: String? = null,
) {
    val isReadOnly: Boolean
        get() = state == NativeNoteAnnotationSidecarState.INVALID
}

data class NativeAnnotationDraft(
    val kind: NativeNoteAnnotationKind = NativeNoteAnnotationKind.HIGHLIGHT,
    val color: NativeNoteAnnotationColor = NativeNoteAnnotationColor.YELLOW,
    val calloutStyle: NativeNoteAnnotationCalloutStyle? = null,
    val displayMode: NativeNoteAnnotationDisplayMode = NativeNoteAnnotationDisplayMode.POPOVER,
    val title: String = "",
    val body: String = "",
    val quoteExact: String = "",
    val quotePrefix: String = "",
    val quoteSuffix: String = "",
    val startOffset: Int = 0,
    val endOffset: Int = 0,
    val headingAnchor: String? = null,
) {
    val validationError: String?
        get() {
            val trimmedQuote = quoteExact.trim()
            if (trimmedQuote.isEmpty()) return "Select or enter an anchor quote from the note."
            if (trimmedQuote.length > 4_000) return "Anchor quote must be 4,000 characters or fewer."
            if (kind == NativeNoteAnnotationKind.INK) return "Ink annotations are created in Full Editor / Ink."
            if ((kind == NativeNoteAnnotationKind.REMARK || kind == NativeNoteAnnotationKind.CALLOUT) &&
                body.trim().isEmpty()
            ) {
                return "Enter a note body for ${kind.displayName.lowercase()} annotations."
            }
            if (body.length > 20_000) return "Annotation body is too long."
            if (title.trim().length > 160) return "Title must be 160 characters or fewer."
            return null
        }

    companion object {
        fun fromExisting(annotation: NativeNoteAnnotation): NativeAnnotationDraft = NativeAnnotationDraft(
            kind = annotation.kind,
            color = annotation.color,
            calloutStyle = annotation.calloutStyle,
            displayMode = annotation.displayMode,
            title = annotation.title.orEmpty(),
            body = annotation.body,
            quoteExact = annotation.quote.exact,
            quotePrefix = annotation.quote.prefix,
            quoteSuffix = annotation.quote.suffix,
            startOffset = annotation.startOffset,
            endOffset = annotation.endOffset,
            headingAnchor = annotation.headingAnchor,
        )
    }
}

sealed class NativeAnnotationActionOutcome {
    data class Saved(val annotation: NativeNoteAnnotation, val version: String) : NativeAnnotationActionOutcome()
    data class Deleted(val id: String, val version: String) : NativeAnnotationActionOutcome()
    data class ReadOnlyInvalidSidecar(val message: String) : NativeAnnotationActionOutcome()
    data class VersionConflict(val message: String) : NativeAnnotationActionOutcome()
    data class ForbiddenPath(val path: String) : NativeAnnotationActionOutcome()
    data object Unauthorized : NativeAnnotationActionOutcome()
    data object DeniedWhileLocked : NativeAnnotationActionOutcome()
    data class Failed(val message: String) : NativeAnnotationActionOutcome()
}

// ---- Ask Vault AI Quoted Anchor Formatter (Strictly Pre-Fill, Never Auto-Sends) ----

data class NativeAnnotationAnchorContext(
    val prefix: String,
    val suffix: String,
    val startOffset: Int,
    val endOffset: Int,
)

object NativeAnnotationsAskAIFormatter {
    const val MAX_QUOTE_CHARS: Int = 1_600

    /**
     * Formats a pre-fill prompt quoting the note path, exact anchor, and optional personal
     * remark for 1-tap **"Ask Vault AI"** (strictly pre-filled, never auto-sent).
     */
    fun formatQuotedPrompt(
        noteTitle: String,
        notePath: String,
        annotation: NativeNoteAnnotation,
    ): String {
        val trimmedQuote = annotation.quote.exact.trim()
        val clippedQuote = if (trimmedQuote.length > MAX_QUOTE_CHARS) {
            trimmedQuote.take(MAX_QUOTE_CHARS) + "…"
        } else {
            trimmedQuote
        }
        val quotedLines = clippedQuote.lines().joinToString("\n") { "> $it" }

        val parts = ArrayList<String>()
        val headerTitle = noteTitle.trim()
        if (headerTitle.isNotEmpty()) {
            parts.add("From note \"$headerTitle\" (`$notePath`):")
        } else {
            parts.add("From note `$notePath`:")
        }
        if (clippedQuote.isNotEmpty()) {
            parts.add(quotedLines)
        }
        val body = annotation.body.trim()
        if (body.isNotEmpty()) {
            parts.add("My ${annotation.kind.displayName.lowercase()}: $body")
        }
        parts.add("Can you explain or expand on this passage?")
        return parts.joinToString("\n\n")
    }

    /** Computes text offsets and context prefix/suffix for [quote] inside [markdown]. */
    fun anchorContext(quote: String, markdown: String): NativeAnnotationAnchorContext {
        val trimmed = quote.trim()
        if (trimmed.isEmpty()) return NativeAnnotationAnchorContext("", "", 0, 0)
        val idx = markdown.indexOf(trimmed)
        if (idx < 0) return NativeAnnotationAnchorContext("", "", 0, trimmed.length)
        val end = idx + trimmed.length
        val prefixStart = (idx - 64).coerceAtLeast(0)
        val suffixEnd = (end + 64).coerceAtMost(markdown.length)
        return NativeAnnotationAnchorContext(
            prefix = markdown.substring(prefixStart, idx),
            suffix = markdown.substring(end, suffixEnd),
            startOffset = idx,
            endOffset = end,
        )
    }

    /**
     * Strict host + vault match check for 1-tap "Ask Vault AI" pre-fill.
     *
     * Never allows falling back to an unrelated workspace or a different host so note quotes
     * cannot accidentally be pre-filled into the wrong chat.
     */
    fun matchesVaultChat(
        chatHostId: String?,
        chatWorkspaceId: String?,
        targetHostId: String?,
        targetVaultId: String,
    ): Boolean {
        val cleanTargetVault = targetVaultId.trim()
        if (cleanTargetVault.isEmpty()) return false
        val normalizedChatHost = chatHostId?.trim()?.takeIf { it.isNotEmpty() }
        val normalizedTargetHost = targetHostId?.trim()?.takeIf { it.isNotEmpty() }
        val normalizedChatWorkspace = chatWorkspaceId?.trim()?.takeIf { it.isNotEmpty() }
        return normalizedChatHost == normalizedTargetHost && normalizedChatWorkspace == cleanTargetVault
    }
}

// ---- Sidecar JSON Decoder & Request Builder ----

object NativeAnnotationsDecoder {
    private val json = Json { ignoreUnknownKeys = true }

    @Serializable
    private data class QuoteDto(
        val exact: String? = null,
        val prefix: String? = null,
        val suffix: String? = null,
    )

    @Serializable
    private data class AnnotationDto(
        val id: String,
        val kind: String,
        val anchorType: String? = null,
        val color: String? = null,
        val calloutStyle: String? = null,
        val displayMode: String? = null,
        val matchAll: Boolean? = null,
        val title: String? = null,
        val body: String? = null,
        val quote: QuoteDto? = null,
        val startOffset: Int? = null,
        val endOffset: Int? = null,
        val headingAnchor: String? = null,
        val targetRef: String? = null,
        val source: String? = null,
        val chatId: String? = null,
        val aiModel: String? = null,
        val createdAt: String? = null,
        val updatedAt: String? = null,
        val deleted: Boolean? = null,
    )

    @Serializable
    private data class ListResponseDto(
        val path: String,
        val annotations: List<AnnotationDto>? = null,
        val version: String? = null,
        val state: String? = null,
        val error: String? = null,
    )

    @Serializable
    private data class MutationResponseDto(
        val annotation: AnnotationDto,
        val version: String,
    )

    @Serializable
    private data class DeleteResponseDto(
        val ok: Boolean = false,
        val id: String = "",
        val version: String = "",
    )

    fun decodeListResponse(rawJson: String): NativeNoteAnnotationsList {
        val dto = try {
            json.decodeFromString<ListResponseDto>(rawJson)
        } catch (_: Exception) {
            throw NativeNotesError.DecodingError("Could not decode note annotations.")
        }
        // Fail closed to read-only INVALID on missing or unknown future sidecar state values.
        val state = NativeNoteAnnotationSidecarState.fromWire(dto.state)
            ?: NativeNoteAnnotationSidecarState.INVALID
        val items = dto.annotations.orEmpty().mapNotNull(::mapAnnotation)
        return NativeNoteAnnotationsList(
            path = dto.path,
            annotations = items,
            version = dto.version,
            state = state,
            error = dto.error,
        )
    }

    fun decodeMutationResponse(rawJson: String): Pair<NativeNoteAnnotation, String> {
        val dto = try {
            json.decodeFromString<MutationResponseDto>(rawJson)
        } catch (_: Exception) {
            throw NativeNotesError.DecodingError("Could not decode annotation.")
        }
        val mapped = mapAnnotation(dto.annotation)
            ?: throw NativeNotesError.DecodingError("Could not decode annotation.")
        return mapped to dto.version
    }

    fun decodeDeleteResponse(rawJson: String): Pair<String, String> {
        val dto = try {
            json.decodeFromString<DeleteResponseDto>(rawJson)
        } catch (_: Exception) {
            throw NativeNotesError.DecodingError("Could not decode annotation delete response.")
        }
        if (!dto.ok || dto.id.isBlank()) {
            throw NativeNotesError.DecodingError("Annotation delete returned ok=false.")
        }
        return dto.id to dto.version
    }

    private fun mapAnnotation(dto: AnnotationDto): NativeNoteAnnotation? {
        if (dto.deleted == true) return null
        val kind = NativeNoteAnnotationKind.fromWire(dto.kind) ?: return null
        val anchorType = NativeNoteAnnotationAnchorType.fromWire(dto.anchorType)
            ?: NativeNoteAnnotationAnchorType.TEXT
        val color = NativeNoteAnnotationColor.fromWire(dto.color)
            ?: NativeNoteAnnotationColor.YELLOW
        val calloutStyle = NativeNoteAnnotationCalloutStyle.fromWire(dto.calloutStyle)
        val displayMode = NativeNoteAnnotationDisplayMode.fromWire(dto.displayMode)
            ?: NativeNoteAnnotationDisplayMode.POPOVER
        val start = (dto.startOffset ?: 0).coerceAtLeast(0)
        val end = (dto.endOffset ?: start).coerceAtLeast(start)
        return NativeNoteAnnotation(
            id = dto.id,
            kind = kind,
            anchorType = anchorType,
            color = color,
            calloutStyle = calloutStyle,
            displayMode = displayMode,
            matchAll = dto.matchAll ?: false,
            title = dto.title,
            body = dto.body.orEmpty(),
            quote = NativeNoteAnnotationQuote(
                exact = dto.quote?.exact.orEmpty(),
                prefix = dto.quote?.prefix.orEmpty(),
                suffix = dto.quote?.suffix.orEmpty(),
            ),
            startOffset = start,
            endOffset = end,
            headingAnchor = dto.headingAnchor,
            targetRef = dto.targetRef,
            source = dto.source ?: "user",
            chatId = dto.chatId,
            aiModel = dto.aiModel,
            createdAt = dto.createdAt.orEmpty(),
            updatedAt = dto.updatedAt.orEmpty(),
        )
    }
}

object NativeAnnotationsRequestBuilder {
    fun listForNoteRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        path: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return null
        if (!NativeNotesPathPolicy.isMarkdownPath(cleanPath)) return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanPath)
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = baseUrlString,
            path = "$prefix/api/notes/vaults/$encVault/annotations?path=$encPath",
            cookieHeader = cookieHeader,
        )
    }

    fun createRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        path: String,
        baseVersion: String?,
        draft: NativeAnnotationDraft,
        cookieHeader: String,
    ): HttpRequest? {
        if (draft.validationError != null) return null
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return null
        if (!NativeNotesPathPolicy.isMarkdownPath(cleanPath)) return null
        val (normalized, origin, guard) = resolveOrigin(baseUrlString) ?: return null

        val trimmedTitle = draft.title.trim()
        val effectiveCalloutStyle = if (draft.kind == NativeNoteAnnotationKind.CALLOUT) {
            (draft.calloutStyle ?: NativeNoteAnnotationCalloutStyle.NOTE).wireValue
        } else {
            null
        }
        val effectiveDisplayMode = if (draft.kind == NativeNoteAnnotationKind.CALLOUT) {
            draft.displayMode.wireValue
        } else {
            NativeNoteAnnotationDisplayMode.POPOVER.wireValue
        }
        val start = draft.startOffset.coerceAtLeast(0)
        val end = draft.endOffset.coerceAtLeast(start)

        // Explicitly serialize `baseVersion` (including JSON `null` for the first annotation).
        val bodyJson = buildJsonObject {
            put("path", cleanPath)
            if (baseVersion == null) put("baseVersion", JsonNull) else put("baseVersion", baseVersion)
            put("kind", draft.kind.wireValue)
            put("anchorType", NativeNoteAnnotationAnchorType.TEXT.wireValue)
            put("color", draft.color.wireValue)
            if (effectiveCalloutStyle != null) put("calloutStyle", effectiveCalloutStyle)
            put("displayMode", effectiveDisplayMode)
            if (trimmedTitle.isNotEmpty()) put("title", trimmedTitle)
            put("body", draft.body)
            put(
                "quote",
                buildJsonObject {
                    put("exact", draft.quoteExact.trim())
                    put("prefix", draft.quotePrefix.take(120))
                    put("suffix", draft.quoteSuffix.take(120))
                },
            )
            put("startOffset", start)
            put("endOffset", end)
            draft.headingAnchor?.takeIf { it.isNotEmpty() }?.let { put("headingAnchor", it) }
            put("source", "user")
        }.toString()

        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val fullUrl = "$normalized$prefix/api/notes/vaults/$encVault/annotations"
        if (!guard.isSameOriginNavigation(fullUrl)) return null

        return HttpRequest(
            url = fullUrl,
            method = "POST",
            headers = mapOf(
                "Content-Type" to "application/json",
                "Accept" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = bodyJson.toByteArray(Charsets.UTF_8),
        )
    }

    fun updateRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        annotationId: String,
        path: String,
        baseVersion: String,
        draft: NativeAnnotationDraft,
        cookieHeader: String,
    ): HttpRequest? {
        if (draft.validationError != null) return null
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        if (!OfflineNoteRequestValidator.isValidOpaqueId(annotationId)) return null
        if (baseVersion.trim().length < 8) return null
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return null
        if (!NativeNotesPathPolicy.isMarkdownPath(cleanPath)) return null
        val (normalized, origin, guard) = resolveOrigin(baseUrlString) ?: return null

        val trimmedTitle = draft.title.trim()
        val effectiveCalloutStyle = if (draft.kind == NativeNoteAnnotationKind.CALLOUT) {
            (draft.calloutStyle ?: NativeNoteAnnotationCalloutStyle.NOTE).wireValue
        } else {
            null
        }
        val effectiveDisplayMode = if (draft.kind == NativeNoteAnnotationKind.CALLOUT) {
            draft.displayMode.wireValue
        } else {
            NativeNoteAnnotationDisplayMode.POPOVER.wireValue
        }

        val bodyJson = buildJsonObject {
            put("path", cleanPath)
            put("baseVersion", baseVersion.trim())
            put("kind", draft.kind.wireValue)
            put("color", draft.color.wireValue)
            if (effectiveCalloutStyle != null) {
                put("calloutStyle", effectiveCalloutStyle)
            } else {
                put("calloutStyle", JsonNull)
            }
            put("displayMode", effectiveDisplayMode)
            if (trimmedTitle.isNotEmpty()) put("title", trimmedTitle) else put("title", JsonNull)
            put("body", draft.body)
        }.toString()

        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val encAnn = AttentionInboxRequestBuilder.encodeSegment(annotationId)
        val fullUrl = "$normalized$prefix/api/notes/vaults/$encVault/annotations/$encAnn"
        if (!guard.isSameOriginNavigation(fullUrl)) return null

        return HttpRequest(
            url = fullUrl,
            method = "PATCH",
            headers = mapOf(
                "Content-Type" to "application/json",
                "Accept" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = bodyJson.toByteArray(Charsets.UTF_8),
        )
    }

    fun deleteRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        annotationId: String,
        path: String,
        baseVersion: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        if (!OfflineNoteRequestValidator.isValidOpaqueId(annotationId)) return null
        if (baseVersion.trim().length < 8) return null
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return null
        if (!NativeNotesPathPolicy.isMarkdownPath(cleanPath)) return null
        val (normalized, origin, guard) = resolveOrigin(baseUrlString) ?: return null

        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val encAnn = AttentionInboxRequestBuilder.encodeSegment(annotationId)
        val encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanPath)
        val encVersion = AttentionInboxRequestBuilder.encodeQueryValue(baseVersion.trim())
        val fullUrl = "$normalized$prefix/api/notes/vaults/$encVault/annotations/$encAnn?path=$encPath&baseVersion=$encVersion"
        if (!guard.isSameOriginNavigation(fullUrl)) return null

        return HttpRequest(
            url = fullUrl,
            method = "DELETE",
            headers = mapOf(
                "Accept" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
        )
    }

    private fun resolveOrigin(baseUrlString: String): Triple<String, Origin, OriginGuard>? {
        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: ServerURLValidationError) {
            return null
        }
        val origin = Origin.fromUrlString(normalized) ?: return null
        val guard = OriginGuard.fromUrlString(normalized) ?: return null
        return Triple(normalized, origin, guard)
    }
}

// ---- Service Interface & Concrete Client ----

interface NativeAnnotationsService {
    suspend fun listAnnotations(
        profile: ServerProfile,
        vaultId: String,
        path: String,
        hostId: String?,
    ): NativeNoteAnnotationsList

    suspend fun createAnnotation(
        profile: ServerProfile,
        vaultId: String,
        path: String,
        baseVersion: String?,
        draft: NativeAnnotationDraft,
        hostId: String?,
    ): NativeAnnotationActionOutcome

    suspend fun updateAnnotation(
        profile: ServerProfile,
        vaultId: String,
        annotationId: String,
        path: String,
        baseVersion: String,
        draft: NativeAnnotationDraft,
        hostId: String?,
    ): NativeAnnotationActionOutcome

    suspend fun deleteAnnotation(
        profile: ServerProfile,
        vaultId: String,
        annotationId: String,
        path: String,
        baseVersion: String,
        hostId: String?,
    ): NativeAnnotationActionOutcome
}

@Serializable
private data class NativeAnnotationErrorEnvelopeDto(
    val error: Inner? = null,
) {
    @Serializable
    data class Inner(
        val code: String? = null,
        val message: String? = null,
    )
}

class NativeAnnotationsClient(
    private val transport: HttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
) : NativeAnnotationsService {
    private val json = Json { ignoreUnknownKeys = true }

    override suspend fun listAnnotations(
        profile: ServerProfile,
        vaultId: String,
        path: String,
        hostId: String?,
    ): NativeNoteAnnotationsList {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path)
        if (cleanPath == null || !NativeNotesPathPolicy.isMarkdownPath(cleanPath)) {
            throw NativeNotesError.ForbiddenPath(path)
        }
        val (guard, cookie) = authContext(profile)
        val req = NativeAnnotationsRequestBuilder.listForNoteRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            path = cleanPath,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.ForbiddenPath(path)
        val resp = perform(req, guard)
        if (resp.statusCode == 401 || resp.statusCode == 403) {
            throw NativeNotesError.Unauthorized
        }
        val bodyStr = resp.body.toString(Charsets.UTF_8)
        if (resp.statusCode !in 200..299) {
            val env = parseError(bodyStr)
            throw NativeNotesError.ServerError(
                resp.statusCode,
                env?.error?.message ?: "Could not load annotations (HTTP ${resp.statusCode}).",
            )
        }
        return NativeAnnotationsDecoder.decodeListResponse(bodyStr)
    }

    override suspend fun createAnnotation(
        profile: ServerProfile,
        vaultId: String,
        path: String,
        baseVersion: String?,
        draft: NativeAnnotationDraft,
        hostId: String?,
    ): NativeAnnotationActionOutcome {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path)
        if (cleanPath == null || !NativeNotesPathPolicy.isMarkdownPath(cleanPath)) {
            return NativeAnnotationActionOutcome.ForbiddenPath(path)
        }
        draft.validationError?.let { return NativeAnnotationActionOutcome.Failed(it) }
        return runMutation {
            val (guard, cookie) = authContext(profile)
            val req = NativeAnnotationsRequestBuilder.createRequest(
                baseUrlString = profile.urlString,
                hostId = hostId,
                vaultId = vaultId,
                path = cleanPath,
                baseVersion = baseVersion,
                draft = draft,
                cookieHeader = cookie,
            ) ?: return@runMutation NativeAnnotationActionOutcome.Failed("Could not construct annotation request.")
            val resp = perform(req, guard)
            val bodyStr = resp.body.toString(Charsets.UTF_8)
            mapMutationError(resp.statusCode, bodyStr)?.let { return@runMutation it }
            val (ann, ver) = NativeAnnotationsDecoder.decodeMutationResponse(bodyStr)
            NativeAnnotationActionOutcome.Saved(ann, ver)
        }
    }

    override suspend fun updateAnnotation(
        profile: ServerProfile,
        vaultId: String,
        annotationId: String,
        path: String,
        baseVersion: String,
        draft: NativeAnnotationDraft,
        hostId: String?,
    ): NativeAnnotationActionOutcome {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path)
        if (cleanPath == null || !NativeNotesPathPolicy.isMarkdownPath(cleanPath)) {
            return NativeAnnotationActionOutcome.ForbiddenPath(path)
        }
        draft.validationError?.let { return NativeAnnotationActionOutcome.Failed(it) }
        return runMutation {
            val (guard, cookie) = authContext(profile)
            val req = NativeAnnotationsRequestBuilder.updateRequest(
                baseUrlString = profile.urlString,
                hostId = hostId,
                vaultId = vaultId,
                annotationId = annotationId,
                path = cleanPath,
                baseVersion = baseVersion,
                draft = draft,
                cookieHeader = cookie,
            ) ?: return@runMutation NativeAnnotationActionOutcome.Failed("Could not construct annotation update request.")
            val resp = perform(req, guard)
            val bodyStr = resp.body.toString(Charsets.UTF_8)
            mapMutationError(resp.statusCode, bodyStr)?.let { return@runMutation it }
            val (ann, ver) = NativeAnnotationsDecoder.decodeMutationResponse(bodyStr)
            NativeAnnotationActionOutcome.Saved(ann, ver)
        }
    }

    override suspend fun deleteAnnotation(
        profile: ServerProfile,
        vaultId: String,
        annotationId: String,
        path: String,
        baseVersion: String,
        hostId: String?,
    ): NativeAnnotationActionOutcome {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path)
        if (cleanPath == null || !NativeNotesPathPolicy.isMarkdownPath(cleanPath)) {
            return NativeAnnotationActionOutcome.ForbiddenPath(path)
        }
        return runMutation {
            val (guard, cookie) = authContext(profile)
            val req = NativeAnnotationsRequestBuilder.deleteRequest(
                baseUrlString = profile.urlString,
                hostId = hostId,
                vaultId = vaultId,
                annotationId = annotationId,
                path = cleanPath,
                baseVersion = baseVersion,
                cookieHeader = cookie,
            ) ?: return@runMutation NativeAnnotationActionOutcome.Failed("Could not construct annotation delete request.")
            val resp = perform(req, guard)
            val bodyStr = resp.body.toString(Charsets.UTF_8)
            mapMutationError(resp.statusCode, bodyStr)?.let { return@runMutation it }
            val (id, ver) = NativeAnnotationsDecoder.decodeDeleteResponse(bodyStr)
            NativeAnnotationActionOutcome.Deleted(id, ver)
        }
    }

    private suspend inline fun runMutation(
        block: suspend () -> NativeAnnotationActionOutcome,
    ): NativeAnnotationActionOutcome = try {
        block()
    } catch (ce: CancellationException) {
        throw ce
    } catch (err: NativeNotesError) {
        if (err == NativeNotesError.Unauthorized) {
            NativeAnnotationActionOutcome.Unauthorized
        } else {
            NativeAnnotationActionOutcome.Failed(err.userMessage)
        }
    } catch (err: Exception) {
        NativeAnnotationActionOutcome.Failed(err.message ?: "Annotation request failed.")
    }

    private fun mapMutationError(statusCode: Int, bodyStr: String): NativeAnnotationActionOutcome? {
        if (statusCode == 401 || statusCode == 403) return NativeAnnotationActionOutcome.Unauthorized
        if (statusCode in 200..299) return null
        val env = parseError(bodyStr)
        val code = env?.error?.code.orEmpty()
        val msg = env?.error?.message ?: "Annotation request failed (HTTP $statusCode)."
        if (code == "invalid_sidecar") return NativeAnnotationActionOutcome.ReadOnlyInvalidSidecar(msg)
        if (statusCode == 409 || code == "version_conflict") {
            return NativeAnnotationActionOutcome.VersionConflict(msg)
        }
        return NativeAnnotationActionOutcome.Failed(msg)
    }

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

    private fun parseError(bodyStr: String): NativeAnnotationErrorEnvelopeDto? = try {
        json.decodeFromString<NativeAnnotationErrorEnvelopeDto>(bodyStr)
    } catch (_: Exception) {
        null
    }
}

// ---- Strictly Memory-Only Personal Annotations Store ----

data class NativeAnnotationsUiState(
    val notePath: String? = null,
    val vaultId: String? = null,
    val hostId: String? = null,
    val annotations: List<NativeNoteAnnotation> = emptyList(),
    val sidecarVersion: String? = null,
    val sidecarState: NativeNoteAnnotationSidecarState = NativeNoteAnnotationSidecarState.OK,
    val sidecarError: String? = null,
    val isLoading: Boolean = false,
    val isMutating: Boolean = false,
    val errorMessage: String? = null,
    val statusMessage: String? = null,
    val isLocked: Boolean = false,
    val isAuthenticated: Boolean = true,
) {
    /**
     * True when the note's `.annotations/<path>.json` sidecar is corrupt or from a newer
     * schema version (`state == INVALID`) and must NEVER be overwritten.
     */
    val isSidecarReadOnly: Boolean
        get() = sidecarState == NativeNoteAnnotationSidecarState.INVALID

    val canMutateAnnotations: Boolean
        get() = !isLocked &&
            isAuthenticated &&
            !isSidecarReadOnly &&
            !isMutating &&
            notePath != null &&
            vaultId != null

    fun matches(vaultId: String, hostId: String?, path: String): Boolean =
        this.vaultId == vaultId && this.hostId == hostId && this.notePath == path
}

class NativeAnnotationsStore(
    private val service: NativeAnnotationsService,
    initialLocked: Boolean = false,
) {
    private val lock = Any()
    private val _state = MutableStateFlow(NativeAnnotationsUiState(isLocked = initialLocked))
    val state: StateFlow<NativeAnnotationsUiState> = _state.asStateFlow()
    val currentState: NativeAnnotationsUiState get() = _state.value

    @Volatile
    var onUnauthorized: (() -> Unit)? = null

    private var stateGeneration: Long = 0L
    private var noteScopeGeneration: Long = 0L
    private var loadRequestGeneration: Long = 0L

    fun clearAll() = synchronized(lock) { clearLocked() }

    fun setLocked(locked: Boolean) = synchronized(lock) {
        if (locked) {
            stateGeneration += 1L
            noteScopeGeneration += 1L
            loadRequestGeneration += 1L
            _state.value = NativeAnnotationsUiState(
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
            noteScopeGeneration += 1L
            loadRequestGeneration += 1L
            _state.value = NativeAnnotationsUiState(
                isLocked = _state.value.isLocked,
                isAuthenticated = false,
            )
        } else {
            _state.value = _state.value.copy(isAuthenticated = true)
        }
    }

    fun handleServerSwitched() = clearAll()
    fun handleServerDeleted() = clearAll()

    fun dismissMessages() = synchronized(lock) {
        _state.value = _state.value.copy(errorMessage = null, statusMessage = null)
    }

    suspend fun load(
        profile: ServerProfile?,
        vaultId: String,
        path: String,
        hostId: String?,
    ) {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path)
        val resolvedProfile = profile
        if (resolvedProfile == null || cleanPath == null || !NativeNotesPathPolicy.isMarkdownPath(cleanPath)) {
            clearAll()
            return
        }
        val (startGen, startScopeGen, startLoadGen) = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsAnnotationsPresentation(isLocked = cur.isLocked) || !cur.isAuthenticated) {
                clearLocked()
                return
            }
            val same = cur.matches(vaultId, hostId, cleanPath)
            if (!same) {
                noteScopeGeneration += 1L
            }
            loadRequestGeneration += 1L
            _state.value = cur.copy(
                notePath = cleanPath,
                vaultId = vaultId,
                hostId = hostId,
                annotations = if (same) cur.annotations else emptyList(),
                sidecarVersion = if (same) cur.sidecarVersion else null,
                sidecarState = if (same) cur.sidecarState else NativeNoteAnnotationSidecarState.OK,
                sidecarError = if (same) cur.sidecarError else null,
                isLoading = true,
                isMutating = if (same) cur.isMutating else false,
                errorMessage = null,
                statusMessage = if (same) cur.statusMessage else null,
            )
            Triple(stateGeneration, noteScopeGeneration, loadRequestGeneration)
        }

        try {
            val list = service.listAnnotations(resolvedProfile, vaultId, cleanPath, hostId)
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked ||
                    stateGeneration != startGen ||
                    noteScopeGeneration != startScopeGen ||
                    loadRequestGeneration != startLoadGen ||
                    !cur.matches(vaultId, hostId, cleanPath)
                ) {
                    return
                }
                _state.value = cur.copy(
                    annotations = list.annotations,
                    sidecarVersion = list.version,
                    sidecarState = list.state,
                    sidecarError = list.error,
                    isLoading = false,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                val notify = synchronized(lock) {
                    if (_state.value.isLocked ||
                        stateGeneration != startGen ||
                        noteScopeGeneration != startScopeGen ||
                        loadRequestGeneration != startLoadGen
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
                        stateGeneration == startGen &&
                        noteScopeGeneration == startScopeGen &&
                        loadRequestGeneration == startLoadGen &&
                        cur.matches(vaultId, hostId, cleanPath)
                    ) {
                        _state.value = cur.copy(isLoading = false, errorMessage = err.userMessage)
                    }
                }
            }
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked &&
                    stateGeneration == startGen &&
                    noteScopeGeneration == startScopeGen &&
                    loadRequestGeneration == startLoadGen &&
                    cur.matches(vaultId, hostId, cleanPath)
                ) {
                    _state.value = cur.copy(
                        isLoading = false,
                        errorMessage = err.message ?: "Could not load annotations.",
                    )
                }
            }
        }
    }

    suspend fun createAnnotation(
        draft: NativeAnnotationDraft,
        profile: ServerProfile?,
    ): NativeAnnotationActionOutcome {
        val ctx = beginMutation(profile, requireVersion = false) ?: return mutationRejection(profile, requireVersion = false)
        val outcome = service.createAnnotation(
            profile = ctx.profile,
            vaultId = ctx.vaultId,
            path = ctx.notePath,
            baseVersion = ctx.sidecarVersion,
            draft = draft,
            hostId = ctx.hostId,
        )
        return finishMutation(ctx, outcome)
    }

    suspend fun updateAnnotation(
        id: String,
        draft: NativeAnnotationDraft,
        profile: ServerProfile?,
    ): NativeAnnotationActionOutcome {
        val ctx = beginMutation(profile, requireVersion = true) ?: return mutationRejection(profile, requireVersion = true)
        val version = ctx.sidecarVersion ?: return NativeAnnotationActionOutcome.Failed("Reload annotations before editing.")
        val outcome = service.updateAnnotation(
            profile = ctx.profile,
            vaultId = ctx.vaultId,
            annotationId = id,
            path = ctx.notePath,
            baseVersion = version,
            draft = draft,
            hostId = ctx.hostId,
        )
        return finishMutation(ctx, outcome)
    }

    suspend fun deleteAnnotation(
        id: String,
        profile: ServerProfile?,
    ): NativeAnnotationActionOutcome {
        val ctx = beginMutation(profile, requireVersion = true) ?: return mutationRejection(profile, requireVersion = true)
        val version = ctx.sidecarVersion ?: return NativeAnnotationActionOutcome.Failed("Reload annotations before deleting.")
        val outcome = service.deleteAnnotation(
            profile = ctx.profile,
            vaultId = ctx.vaultId,
            annotationId = id,
            path = ctx.notePath,
            baseVersion = version,
            hostId = ctx.hostId,
        )
        return finishMutation(ctx, outcome)
    }

    private fun beginMutation(profile: ServerProfile?, requireVersion: Boolean): MutationCtx? = synchronized(lock) {
        val cur = _state.value
        if (!AppLockPolicy.allowsAnnotationsMutation(isLocked = cur.isLocked) || !cur.isAuthenticated) {
            return@synchronized null
        }
        if (cur.isSidecarReadOnly) {
            _state.value = cur.copy(
                errorMessage = cur.sidecarError ?: "Annotation sidecar is invalid and read-only.",
            )
            return@synchronized null
        }
        if (cur.isMutating) return@synchronized null
        val resolvedProfile = profile ?: return@synchronized null
        val vId = cur.vaultId ?: return@synchronized null
        val path = cur.notePath ?: return@synchronized null
        if (requireVersion && cur.sidecarVersion == null) return@synchronized null
        _state.value = cur.copy(isMutating = true, errorMessage = null, statusMessage = null)
        MutationCtx(resolvedProfile, vId, path, cur.hostId, cur.sidecarVersion, stateGeneration, noteScopeGeneration)
    }

    private fun mutationRejection(profile: ServerProfile?, requireVersion: Boolean): NativeAnnotationActionOutcome {
        val cur = _state.value
        if (!AppLockPolicy.allowsAnnotationsMutation(isLocked = cur.isLocked) || !cur.isAuthenticated) {
            return NativeAnnotationActionOutcome.DeniedWhileLocked
        }
        if (cur.isSidecarReadOnly) {
            return NativeAnnotationActionOutcome.ReadOnlyInvalidSidecar(
                cur.sidecarError ?: "Annotation sidecar is invalid and read-only.",
            )
        }
        if (cur.isMutating) {
            return NativeAnnotationActionOutcome.Failed("Another annotation save is already in progress.")
        }
        if (profile == null || cur.vaultId == null || cur.notePath == null) {
            return NativeAnnotationActionOutcome.Failed("No note is open.")
        }
        if (requireVersion && cur.sidecarVersion == null) {
            return NativeAnnotationActionOutcome.Failed("Reload annotations before modifying.")
        }
        return NativeAnnotationActionOutcome.Failed("Could not update annotation.")
    }

    private suspend fun finishMutation(
        ctx: MutationCtx,
        outcome: NativeAnnotationActionOutcome,
    ): NativeAnnotationActionOutcome {
        var shouldReloadConflict: String? = null
        var notifyUnauthorized = false
        synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked) {
                return NativeAnnotationActionOutcome.DeniedWhileLocked
            }
            if (stateGeneration != ctx.startGen ||
                noteScopeGeneration != ctx.startScopeGen ||
                !cur.matches(ctx.vaultId, ctx.hostId, ctx.notePath)
            ) {
                // User switched note/vault/host or server while mutation was in flight:
                // drop stale mutation result without mutating the active view.
                return outcome
            }
            when (outcome) {
                is NativeAnnotationActionOutcome.Saved -> {
                    val updated = cur.annotations.toMutableList()
                    val idx = updated.indexOfFirst { it.id == outcome.annotation.id }
                    if (idx >= 0) {
                        updated[idx] = outcome.annotation
                    } else {
                        updated.add(outcome.annotation)
                        updated.sortBy { it.id }
                    }
                    _state.value = cur.copy(
                        annotations = updated,
                        sidecarVersion = outcome.version,
                        sidecarState = NativeNoteAnnotationSidecarState.OK,
                        isMutating = false,
                        statusMessage = "Saved ${outcome.annotation.kind.displayName.lowercase()}.",
                    )
                }

                is NativeAnnotationActionOutcome.Deleted -> {
                    _state.value = cur.copy(
                        annotations = cur.annotations.filterNot { it.id == outcome.id },
                        sidecarVersion = outcome.version,
                        isMutating = false,
                        statusMessage = "Deleted annotation.",
                    )
                }

                is NativeAnnotationActionOutcome.ReadOnlyInvalidSidecar -> {
                    _state.value = cur.copy(
                        sidecarState = NativeNoteAnnotationSidecarState.INVALID,
                        sidecarError = outcome.message,
                        isMutating = false,
                        errorMessage = outcome.message,
                    )
                }

                is NativeAnnotationActionOutcome.VersionConflict -> {
                    _state.value = cur.copy(isMutating = false)
                    shouldReloadConflict = outcome.message
                }

                NativeAnnotationActionOutcome.Unauthorized -> {
                    clearLocked(authenticated = false)
                    notifyUnauthorized = true
                }

                is NativeAnnotationActionOutcome.ForbiddenPath -> {
                    _state.value = cur.copy(
                        isMutating = false,
                        errorMessage = NativeNotesError.ForbiddenPath(outcome.path).userMessage,
                    )
                }

                NativeAnnotationActionOutcome.DeniedWhileLocked -> {
                    _state.value = cur.copy(isMutating = false)
                }

                is NativeAnnotationActionOutcome.Failed -> {
                    _state.value = cur.copy(isMutating = false, errorMessage = outcome.message)
                }
            }
        }
        if (notifyUnauthorized) {
            onUnauthorized?.invoke()
        } else if (shouldReloadConflict != null) {
            load(ctx.profile, ctx.vaultId, ctx.notePath, ctx.hostId)
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked &&
                    stateGeneration == ctx.startGen &&
                    noteScopeGeneration == ctx.startScopeGen &&
                    cur.matches(ctx.vaultId, ctx.hostId, ctx.notePath)
                ) {
                    _state.value = cur.copy(errorMessage = "$shouldReloadConflict Reloaded latest annotations.")
                }
            }
        }
        return outcome
    }

    private fun clearLocked(authenticated: Boolean = _state.value.isAuthenticated) {
        stateGeneration += 1L
        noteScopeGeneration += 1L
        loadRequestGeneration += 1L
        _state.value = NativeAnnotationsUiState(
            isLocked = _state.value.isLocked,
            isAuthenticated = authenticated,
        )
    }

    private data class MutationCtx(
        val profile: ServerProfile,
        val vaultId: String,
        val notePath: String,
        val hostId: String?,
        val sidecarVersion: String?,
        val startGen: Long,
        val startScopeGen: Long,
    )
}
