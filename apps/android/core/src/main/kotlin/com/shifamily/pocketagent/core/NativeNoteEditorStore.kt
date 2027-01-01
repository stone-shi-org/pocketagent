package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.IOException
import java.net.SocketTimeoutException
import java.net.UnknownHostException

// ---- Native Markdown Quick-Editor Models & Policy (PA-414, mirrors iOS PA-402) ----

/**
 * Parked optimistic-concurrency conflict (`HTTP 409 version_conflict`) from
 * `PUT [/h/<hostId>]/api/notes/vaults/:id/note`.
 *
 * The quick-editor NEVER silently overwrites stale edits; it parks the conflict here
 * until the user explicitly chooses to reload the server copy or confirm saving their
 * edits on top of the latest `baseVersion`.
 */
data class NativeNoteEditorConflict(
    val path: String,
    val expectedBaseVersion: String,
    val currentVersion: String?,
    val actorLabel: String?,
    val message: String,
    val localDraft: String,
    val serverContent: String? = null,
    val serverVersion: String? = currentVersion,
) {
    val resolvedServerVersion: String?
        get() {
            val sv = serverVersion?.trim()
            if (!sv.isNullOrEmpty() && sv.length >= 8) return sv
            val cv = currentVersion?.trim()
            if (!cv.isNullOrEmpty() && cv.length >= 8) return cv
            return null
        }
}

/**
 * Exact payload persisted by a successful `PUT /api/notes/vaults/:id/note` save,
 * carrying the `(vaultId, hostId, path)` identity and exact text sent on the wire so
 * concurrent typing during an in-flight save is never misreported as saved (`PA-414`).
 */
data class NativeNoteSavedSnapshot(
    val vaultId: String,
    val hostId: String?,
    val path: String,
    val content: String,
    val version: String,
    val size: Int,
    val mtimeMs: Double,
    val unchanged: Boolean,
)

sealed class NativeNoteSaveOutcome {
    data class Saved(val snapshot: NativeNoteSavedSnapshot) : NativeNoteSaveOutcome()
    data class VersionConflict(val conflict: NativeNoteEditorConflict) : NativeNoteSaveOutcome()
    data class ForbiddenPath(val path: String) : NativeNoteSaveOutcome()
    data object Unauthorized : NativeNoteSaveOutcome()
    data class Offline(val message: String) : NativeNoteSaveOutcome()
    data class Failed(val message: String) : NativeNoteSaveOutcome()
}

/**
 * Pure decision rules keeping CJK / IME marked-text composition intact inside
 * `NativeNoteEditorScreen`'s `TextFieldValue` host (`PA-414`).
 */
object NativeMarkdownIMESyncPolicy {
    /**
     * Returns `true` only when the editor UI may safely replace its local text buffer
     * from store state without clobbering active IME composition (`composition != null`).
     */
    fun shouldApplyExternalTextUpdate(
        hasComposingText: Boolean,
        editorText: String,
        storeText: String,
    ): Boolean = !hasComposingText && editorText != storeText

    /**
     * Returns `true` only when the editor UI may safely overwrite selection from an external
     * toolbar or store update without disturbing active IME composition or internal edits.
     */
    fun shouldApplyExternalSelection(
        hasComposingText: Boolean,
        isEditingInternally: Boolean,
    ): Boolean = !hasComposingText && !isEditingInternally

    /**
     * Returns `true` only when live `[[wikilink]]` autocomplete / selection publication
     * should run. Deferring while composing prevents mid-composition CJK candidate clobbers.
     */
    fun shouldPublishSelectionChange(
        hasComposingText: Boolean,
        isEditingInternally: Boolean,
    ): Boolean = !hasComposingText && !isEditingInternally
}

/** Formatting actions exposed by `NativeNoteEditorScreen`'s quick toolbar. */
sealed class NativeMarkdownToolbarAction {
    data class Heading(val level: Int) : NativeMarkdownToolbarAction()
    data object TaskCheckbox : NativeMarkdownToolbarAction()
    data object BulletList : NativeMarkdownToolbarAction()
    data class CodeFence(val language: String = "") : NativeMarkdownToolbarAction()
    data object Bold : NativeMarkdownToolbarAction()
    data object Italic : NativeMarkdownToolbarAction()
    data object InlineCode : NativeMarkdownToolbarAction()
    data object WikilinkTrigger : NativeMarkdownToolbarAction()
}

/** Autocomplete suggestion for `[[wikilink]]` insertion built from the cached vault index. */
data class NativeWikilinkSuggestion(
    val path: String,
    val title: String,
    val insertTarget: String,
    val matchedAlias: String? = null,
    val folderHint: String = "",
) {
    val id: String get() = path
}

/** Result of applying a formatting toolbar action or wikilink completion (UTF-16 offsets). */
data class NativeMarkdownEditResult(
    val text: String,
    val selectionLocationUtf16: Int,
    val selectionLengthUtf16: Int,
)

/** Active `[[query` token surrounding the editor caret for live wikilink autocomplete. */
data class NativeActiveWikilinkToken(
    /** UTF-16 offset of the opening `[[`. */
    val openBracketsUtf16: Int,
    /** UTF-16 offset of the caret (end of typed query). */
    val cursorUtf16: Int,
    /** Query text typed after `[[` (without brackets). */
    val query: String,
)

// ---- Pure Markdown Formatting & Wikilink Autocomplete Engine ----

object NativeMarkdownEditorFormatter {
    fun apply(
        action: NativeMarkdownToolbarAction,
        text: String,
        selectionLocationUtf16: Int,
        selectionLengthUtf16: Int,
    ): NativeMarkdownEditResult {
        val total = text.length
        val loc = selectionLocationUtf16.coerceIn(0, total)
        val len = selectionLengthUtf16.coerceIn(0, total - loc)
        val end = loc + len
        val selectedText = if (len > 0) text.substring(loc, end) else ""

        return when (action) {
            is NativeMarkdownToolbarAction.Heading -> {
                val clamped = action.level.coerceIn(1, 6)
                val prefix = "#".repeat(clamped) + " "
                toggleLinePrefix(prefix, stripExistingHeadings = true, text = text, loc = loc, len = len)
            }

            NativeMarkdownToolbarAction.TaskCheckbox ->
                toggleLinePrefix("- [ ] ", stripExistingHeadings = false, text = text, loc = loc, len = len)

            NativeMarkdownToolbarAction.BulletList ->
                toggleLinePrefix("- ", stripExistingHeadings = false, text = text, loc = loc, len = len)

            is NativeMarkdownToolbarAction.CodeFence -> {
                val lang = action.language.trim()
                val needsLeadingNewline = loc > 0 && text[loc - 1] != '\n'
                val leading = if (needsLeadingNewline) "\n" else ""
                val opener = "$leading```$lang\n"
                val closer = "\n```\n"
                val replacement = "$opener$selectedText$closer"
                val updated = text.replaceRange(loc, end, replacement)
                val newCaret = loc + opener.length + selectedText.length
                NativeMarkdownEditResult(updated, newCaret, 0)
            }

            NativeMarkdownToolbarAction.Bold ->
                wrapSelection(marker = "**", text = text, loc = loc, end = end, selectedText = selectedText)

            NativeMarkdownToolbarAction.Italic ->
                wrapSelection(marker = "*", text = text, loc = loc, end = end, selectedText = selectedText)

            NativeMarkdownToolbarAction.InlineCode ->
                wrapSelection(marker = "`", text = text, loc = loc, end = end, selectedText = selectedText)

            NativeMarkdownToolbarAction.WikilinkTrigger -> {
                if (len > 0) {
                    val replacement = "[[$selectedText]]"
                    val updated = text.replaceRange(loc, end, replacement)
                    NativeMarkdownEditResult(updated, loc + replacement.length, 0)
                } else {
                    val updated = text.replaceRange(loc, end, "[[")
                    NativeMarkdownEditResult(updated, loc + 2, 0)
                }
            }
        }
    }

    private fun wrapSelection(
        marker: String,
        text: String,
        loc: Int,
        end: Int,
        selectedText: String,
    ): NativeMarkdownEditResult {
        val replacement = "$marker$selectedText$marker"
        val updated = text.replaceRange(loc, end, replacement)
        val newCaret = loc + marker.length + selectedText.length
        return NativeMarkdownEditResult(updated, newCaret, 0)
    }

    private fun lineBounds(text: String, offset: Int): Pair<Int, Int> {
        val clamped = offset.coerceIn(0, text.length)
        var start = clamped
        while (start > 0 && text[start - 1] != '\n') {
            start -= 1
        }
        var end = clamped
        while (end < text.length && text[end] != '\n') {
            end += 1
        }
        if (end < text.length && text[end] == '\n') {
            end += 1
        }
        return start to end
    }

    private fun toggleLinePrefix(
        prefix: String,
        stripExistingHeadings: Boolean,
        text: String,
        loc: Int,
        len: Int,
    ): NativeMarkdownEditResult {
        val (lineStart, lineEnd) = lineBounds(text, loc)
        val lineText = text.substring(lineStart, lineEnd)
        val replacementLine: String
        val delta: Int

        if (lineText.startsWith(prefix)) {
            replacementLine = lineText.drop(prefix.length)
            delta = -prefix.length
        } else if (stripExistingHeadings) {
            var hashCount = 0
            while (hashCount < lineText.length && hashCount < 6 && lineText[hashCount] == '#') {
                hashCount += 1
            }
            if (hashCount > 0 && hashCount < lineText.length && lineText[hashCount] == ' ') {
                val removedLen = hashCount + 1
                replacementLine = prefix + lineText.substring(removedLen)
                delta = prefix.length - removedLen
            } else {
                replacementLine = prefix + lineText
                delta = prefix.length
            }
        } else {
            replacementLine = prefix + lineText
            delta = prefix.length
        }

        val updated = text.replaceRange(lineStart, lineEnd, replacementLine)
        val newLoc = (loc + delta).coerceIn(lineStart, updated.length)
        val newLen = len.coerceIn(0, updated.length - newLoc)
        return NativeMarkdownEditResult(updated, newLoc, newLen)
    }

    /**
     * Detects an unclosed `[[...` wikilink query immediately preceding [cursorUtf16]
     * on the current line (ignoring closed `]]` or newlines).
     */
    fun activeWikilinkToken(text: String, cursorUtf16: Int): NativeActiveWikilinkToken? {
        val clamped = cursorUtf16.coerceIn(0, text.length)
        if (clamped < 2) return null
        val (lineStart, _) = lineBounds(text, clamped)
        if (clamped < lineStart + 2) return null
        val prefix = text.substring(lineStart, clamped)
        val openRel = prefix.lastIndexOf("[[")
        if (openRel < 0) return null
        val afterOpen = prefix.substring(openRel + 2)
        if (afterOpen.contains("]]") || afterOpen.contains('\n') || afterOpen.contains('\r')) {
            return null
        }
        return NativeActiveWikilinkToken(
            openBracketsUtf16 = lineStart + openRel,
            cursorUtf16 = clamped,
            query = afterOpen,
        )
    }

    /**
     * Inserts [suggestion] replacing the active `[[query` token and closing with `]]`
     * (avoiding duplicate `]]` if already immediately after the cursor).
     */
    fun completeWikilink(
        suggestion: NativeWikilinkSuggestion,
        token: NativeActiveWikilinkToken,
        text: String,
    ): NativeMarkdownEditResult {
        val total = text.length
        val start = token.openBracketsUtf16.coerceIn(0, total)
        val end = token.cursorUtf16.coerceIn(start, total)
        val hasClosing = end + 2 <= total && text.substring(end, end + 2) == "]]"
        val replaceEnd = if (hasClosing) end + 2 else end
        val replacement = "[[${suggestion.insertTarget}]]"
        val updated = text.replaceRange(start, replaceEnd, replacement)
        return NativeMarkdownEditResult(updated, start + replacement.length, 0)
    }

    /**
     * Computes ranked `[[wikilink]]` autocomplete suggestions from the cached vault tree
     * entries and aliases, strictly excluding `.obsidian/` and hidden system files.
     */
    fun wikilinkSuggestions(
        query: String,
        entries: List<NativeVaultTreeEntry>,
        aliasesByPath: Map<String, List<String>> = emptyMap(),
        currentNotePath: String? = null,
        limit: Int = 8,
    ): List<NativeWikilinkSuggestion> {
        val q = query.trim().lowercase()
        val safeMarkdownFiles = entries.filter { entry ->
            !entry.isDir &&
                NativeNotesPathPolicy.isMarkdownPath(entry.path) &&
                !NativeNotesPathPolicy.isForbiddenSystemPath(entry.path)
        }

        val stemCounts = HashMap<String, Int>()
        for (entry in safeMarkdownFiles) {
            val key = entry.displayTitle.lowercase()
            stemCounts[key] = (stemCounts[key] ?: 0) + 1
        }

        data class Scored(val score: Int, val suggestion: NativeWikilinkSuggestion)
        val scored = ArrayList<Scored>()
        for (entry in safeMarkdownFiles) {
            if (currentNotePath != null && entry.path == currentNotePath) continue
            val title = entry.displayTitle
            val titleLower = title.lowercase()
            val pathNoExt = NativeNotesPathPolicy.stripMarkdownExtension(entry.path)
            val pathLower = pathNoExt.lowercase()
            val aliases = aliasesByPath[entry.path].orEmpty()
            val folder = NativeNotesPathPolicy.parentDir(entry.path)
            val insertTarget = if ((stemCounts[titleLower] ?: 0) <= 1) title else pathNoExt

            var matchedAlias: String? = null
            val score = when {
                q.isEmpty() -> when {
                    entry.pinned -> 90
                    entry.starred -> 80
                    else -> 50
                }
                titleLower == q -> 100
                titleLower.startsWith(q) -> 88
                else -> {
                    val aliasPrefix = aliases.firstOrNull { it.lowercase().startsWith(q) }
                    if (aliasPrefix != null) {
                        matchedAlias = aliasPrefix
                        82
                    } else if (titleLower.contains(q)) {
                        72
                    } else {
                        val aliasContains = aliases.firstOrNull { it.lowercase().contains(q) }
                        if (aliasContains != null) {
                            matchedAlias = aliasContains
                            68
                        } else if (pathLower.contains(q)) {
                            55
                        } else {
                            continue
                        }
                    }
                }
            }

            scored.add(
                Scored(
                    score = score,
                    suggestion = NativeWikilinkSuggestion(
                        path = entry.path,
                        title = title,
                        insertTarget = insertTarget,
                        matchedAlias = matchedAlias,
                        folderHint = folder,
                    ),
                ),
            )
        }

        scored.sortWith(
            compareByDescending<Scored> { it.score }
                .thenBy { it.suggestion.title.lowercase() }
                .thenBy { it.suggestion.path },
        )
        return scored.take(limit.coerceAtLeast(1)).map { it.suggestion }
    }

    /** Inserts dictated text cleanly at the current UTF-16 selection range. */
    fun insertDictatedText(
        dictated: String,
        text: String,
        selectionLocationUtf16: Int,
        selectionLengthUtf16: Int,
    ): NativeMarkdownEditResult {
        val clean = dictated.trim()
        val total = text.length
        val loc = selectionLocationUtf16.coerceIn(0, total)
        val len = selectionLengthUtf16.coerceIn(0, total - loc)
        if (clean.isEmpty()) {
            return NativeMarkdownEditResult(text, loc + len, 0)
        }
        val needsSpaceBefore = loc > 0 && !text[loc - 1].isWhitespace()
        val needsSpaceAfter = (loc + len) < total && !text[loc + len].isWhitespace()
        val replacement = buildString {
            if (needsSpaceBefore) append(' ')
            append(clean)
            if (needsSpaceAfter) append(' ')
        }
        val updated = text.replaceRange(loc, loc + len, replacement)
        return NativeMarkdownEditResult(updated, loc + replacement.length, 0)
    }

    /**
     * Inserts an uploaded vault attachment embed (e.g. `![[image.png]]`) cleanly at the
     * current UTF-16 selection range in Quick Editor (`PA-456`).
     */
    fun insertAttachmentEmbed(
        embedText: String,
        text: String,
        selectionLocationUtf16: Int,
        selectionLengthUtf16: Int,
    ): NativeMarkdownEditResult {
        val trimmed = embedText.trim()
        val total = text.length
        val loc = selectionLocationUtf16.coerceIn(0, total)
        val len = selectionLengthUtf16.coerceIn(0, total - loc)
        if (trimmed.isEmpty()) {
            return NativeMarkdownEditResult(text, loc + len, 0)
        }
        val needsLeadingNewline = loc > 0 && text[loc - 1] != '\n'
        val needsTrailingNewline = (loc + len) < total && text[loc + len] != '\n'
        val replacement = buildString {
            if (needsLeadingNewline) append('\n')
            append(trimmed)
            if (needsTrailingNewline) append('\n')
        }
        val updated = text.replaceRange(loc, loc + len, replacement)
        return NativeMarkdownEditResult(updated, loc + replacement.length, 0)
    }
}

// ---- Authenticated Save-Note Request Builder (PUT /api/notes/vaults/:id/note) ----

object NativeNoteEditorRequestBuilder {
    const val MAX_EDITABLE_NOTE_BYTES: Int = 5 * 1024 * 1024
    const val MIN_BASE_VERSION_LENGTH: Int = 8
    const val MAX_BASE_VERSION_LENGTH: Int = 128

    /**
     * Builds `PUT [/h/<hostId>]/api/notes/vaults/:id/note` with strict `.obsidian/` write
     * refusal, Markdown-only enforcement, and mandatory `baseVersion` (8..128 chars).
     */
    fun saveNoteRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        path: String,
        content: String,
        baseVersion: String,
        cookieHeader: String,
    ): HttpRequest? {
        if (!OfflineNoteRequestValidator.isValidOpaqueId(vaultId)) return null
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return null
        if (!NativeNotesPathPolicy.isMarkdownPath(cleanPath)) return null
        val trimmedVersion = baseVersion.trim()
        if (trimmedVersion.length !in MIN_BASE_VERSION_LENGTH..MAX_BASE_VERSION_LENGTH) return null
        val contentBytes = content.toByteArray(Charsets.UTF_8)
        if (contentBytes.size > MAX_EDITABLE_NOTE_BYTES) return null

        val normalized = try {
            ServerURLNormalizer.normalize(baseUrlString)
        } catch (_: ServerURLValidationError) {
            return null
        }
        val origin = Origin.fromUrlString(normalized) ?: return null
        val guard = OriginGuard.fromUrlString(normalized) ?: return null
        val prefix = FastPathRouteBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        val fullUrl = "$normalized$prefix/api/notes/vaults/$encVault/note"
        if (!guard.isSameOriginNavigation(fullUrl)) return null

        val bodyJson = buildJsonObject {
            put("path", cleanPath)
            put("content", content)
            put("baseVersion", trimmedVersion)
        }.toString()

        return HttpRequest(
            url = fullUrl,
            method = "PUT",
            headers = mapOf(
                "Content-Type" to "application/json",
                "Accept" to "application/json",
                "Origin" to origin.serialized,
                "Cookie" to cookieHeader,
            ),
            body = bodyJson.toByteArray(Charsets.UTF_8),
        )
    }
}

// ---- Service Interface & Concrete Client ----

interface NativeNoteEditorService {
    suspend fun saveNote(
        profile: ServerProfile,
        vaultId: String,
        path: String,
        content: String,
        baseVersion: String,
        hostId: String?,
    ): NativeNoteSaveOutcome

    suspend fun fetchLatestNote(
        profile: ServerProfile,
        vaultId: String,
        vaultName: String?,
        path: String,
        hostId: String?,
    ): NativeNoteDocument
}

@Serializable
private data class NativeSaveNoteResponseDto(
    val ok: Boolean = false,
    val path: String = "",
    val version: String = "",
    val size: Int? = null,
    val mtimeMs: Double? = null,
    val unchanged: Boolean? = null,
)

@Serializable
private data class NativeEditorErrorEnvelopeDto(
    val error: Inner? = null,
) {
    @Serializable
    data class ConflictDetail(
        val currentVersion: String? = null,
        val actorLabel: String? = null,
        val actor: String? = null,
    )

    @Serializable
    data class Inner(
        val code: String? = null,
        val message: String? = null,
        val conflict: ConflictDetail? = null,
    )
}

class NativeNoteEditorClient(
    private val transport: HttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
) : NativeNoteEditorService {
    private val json = Json { ignoreUnknownKeys = true }
    private val notesClient = NativeNotesClient(transport = transport, cookieHeaderProvider = cookieHeaderProvider)

    override suspend fun saveNote(
        profile: ServerProfile,
        vaultId: String,
        path: String,
        content: String,
        baseVersion: String,
        hostId: String?,
    ): NativeNoteSaveOutcome {
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path)
        if (cleanPath == null || !NativeNotesPathPolicy.isMarkdownPath(cleanPath)) {
            return NativeNoteSaveOutcome.ForbiddenPath(path)
        }
        val origin = profile.origin ?: return NativeNoteSaveOutcome.Failed("No PocketAgent server is configured.")
        val guard = OriginGuard.fromUrlString(profile.urlString)
            ?: return NativeNoteSaveOutcome.Failed("No PocketAgent server is configured.")
        val cookie = cookieHeaderProvider(origin)?.takeIf { it.isNotBlank() }
            ?: return NativeNoteSaveOutcome.Unauthorized
        val req = NativeNoteEditorRequestBuilder.saveNoteRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            path = cleanPath,
            content = content,
            baseVersion = baseVersion,
            cookieHeader = cookie,
        ) ?: return NativeNoteSaveOutcome.Failed("Invalid note save request or missing baseVersion.")

        if (!guard.isSameOriginNavigation(req.url)) {
            return NativeNoteSaveOutcome.Failed("Refused an unexpected cross-origin redirect from the server.")
        }

        val resp = try {
            transport.execute(req)
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: SameOriginRedirectException) {
            return NativeNoteSaveOutcome.Failed("Refused an unexpected cross-origin redirect from the server.")
        } catch (e: SocketTimeoutException) {
            return NativeNoteSaveOutcome.Offline(e.message ?: "Request timed out.")
        } catch (e: UnknownHostException) {
            return NativeNoteSaveOutcome.Offline(e.message ?: "Server host could not be resolved.")
        } catch (e: IOException) {
            return NativeNoteSaveOutcome.Offline(e.message ?: "Network connection unavailable.")
        } catch (e: Exception) {
            return NativeNoteSaveOutcome.Offline(e.message ?: "Network error.")
        }

        if (resp.statusCode == 401 || resp.statusCode == 403) {
            return NativeNoteSaveOutcome.Unauthorized
        }
        val bodyStr = resp.body.toString(Charsets.UTF_8)
        if (resp.statusCode == 409) {
            val env = parseError(bodyStr)
            return NativeNoteSaveOutcome.VersionConflict(
                NativeNoteEditorConflict(
                    path = cleanPath,
                    expectedBaseVersion = baseVersion,
                    currentVersion = env?.error?.conflict?.currentVersion,
                    actorLabel = env?.error?.conflict?.actorLabel ?: env?.error?.conflict?.actor,
                    message = env?.error?.message
                        ?: "This note changed on the server since you opened it.",
                    localDraft = content,
                ),
            )
        }
        if (resp.statusCode !in 200..299) {
            val env = parseError(bodyStr)
            return NativeNoteSaveOutcome.Failed(
                env?.error?.message ?: "Could not save note (HTTP ${resp.statusCode}).",
            )
        }
        val dto = try {
            json.decodeFromString<NativeSaveNoteResponseDto>(bodyStr)
        } catch (_: Exception) {
            null
        }
        if (dto == null || !dto.ok || dto.version.isBlank()) {
            val env = parseError(bodyStr)
            return NativeNoteSaveOutcome.Failed(
                env?.error?.message ?: "Unexpected server response while saving note.",
            )
        }
        return NativeNoteSaveOutcome.Saved(
            NativeNoteSavedSnapshot(
                vaultId = vaultId,
                hostId = hostId,
                path = dto.path.ifBlank { cleanPath },
                content = content,
                version = dto.version,
                size = dto.size ?: content.toByteArray(Charsets.UTF_8).size,
                mtimeMs = dto.mtimeMs ?: clockMs().toDouble(),
                unchanged = dto.unchanged ?: false,
            ),
        )
    }

    override suspend fun fetchLatestNote(
        profile: ServerProfile,
        vaultId: String,
        vaultName: String?,
        path: String,
        hostId: String?,
    ): NativeNoteDocument = notesClient.readNote(
        profile = profile,
        vaultId = vaultId,
        vaultName = vaultName,
        path = path,
        hostId = hostId,
    )

    private fun parseError(bodyStr: String): NativeEditorErrorEnvelopeDto? = try {
        json.decodeFromString<NativeEditorErrorEnvelopeDto>(bodyStr)
    } catch (_: Exception) {
        null
    }
}

// ---- Strictly Memory-Only Native Markdown Quick-Editor Store ----

data class NativeNoteEditorUiState(
    val isEditing: Boolean = false,
    val vaultId: String? = null,
    val vaultName: String? = null,
    val hostId: String? = null,
    val notePath: String? = null,
    val baseVersion: String = "",
    val originalContent: String = "",
    val draftText: String = "",
    val isSaving: Boolean = false,
    val isReloadingConflict: Boolean = false,
    val isAutosaveEnabled: Boolean = false,
    val isAutosavePending: Boolean = false,
    val parkedConflict: NativeNoteEditorConflict? = null,
    val statusMessage: String? = null,
    val errorMessage: String? = null,
    val isLocked: Boolean = false,
    val isAuthenticated: Boolean = true,
) {
    val isDirty: Boolean
        get() = isEditing && draftText != originalContent

    val hasUnsavedChanges: Boolean
        get() = isEditing && (isDirty || parkedConflict != null)

    fun matches(vaultId: String, hostId: String?, path: String): Boolean {
        if (!isEditing) return false
        val normalized = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: path
        return this.vaultId == vaultId && this.hostId == hostId && this.notePath == normalized
    }

    fun matches(document: NativeNoteDocument): Boolean =
        matches(vaultId = document.vaultId, hostId = document.hostId, path = document.path)

    fun hasUnsavedDraftOutside(vaultId: String, hostId: String?): Boolean =
        hasUnsavedChanges && (this.vaultId != vaultId || this.hostId != hostId)

    fun hasUnsavedDraftOutside(document: NativeNoteDocument): Boolean =
        hasUnsavedChanges && !matches(document)

    /**
     * Human-readable summary of the currently held unsaved draft (e.g. `"plan (Vault A)"`
     * or `"plan (Vault A · dev01)"`) for Resume/Discard banners and confirmation prompts.
     */
    val unsavedDraftSummary: String?
        get() {
            val path = notePath ?: return null
            if (!hasUnsavedChanges) return null
            val title = NativeNotesPathPolicy.displayTitle(path)
            val scopeParts = listOfNotNull(
                vaultName?.trim()?.takeIf { it.isNotEmpty() },
                hostId?.trim()?.takeIf { it.isNotEmpty() },
            )
            return if (scopeParts.isEmpty()) title else "$title (${scopeParts.joinToString(" · ")})"
        }

    val canSave: Boolean
        get() = !isLocked &&
            isAuthenticated &&
            isEditing &&
            !isSaving &&
            parkedConflict == null &&
            baseVersion.isNotEmpty() &&
            notePath != null &&
            isDirty
}

/**
 * Thread-safe, strictly memory-only `StateFlow` store driving `NativeNoteEditorScreen`
 * (`PA-414`, mirroring iOS PA-402 including Round 1 & Round 2 fixes).
 *
 * Invariants:
 * - **Strictly memory-only**: unsaved edits, drafts, and conflict copies live only in RAM
 *   and are wiped immediately on App Lock, logout, server switch, or server delete.
 * - **Vault/host isolation**: strictly matches `(vaultId, hostId, path)` so drafts never
 *   bleed across vaults or Hub hosts. Clean sessions clear on vault/host switch, while
 *   dirty drafts and parked `409` conflicts survive for explicit Resume/Discard banners.
 * - **Never silently overwrites stale edits**: HTTP `409` conflicts park in `parkedConflict`
 *   and require explicit user reload or confirmed keep-mine save against latest `baseVersion`.
 * - **Wire-snapshot saves**: records the exact text sent in the `PUT` so concurrent typing
 *   during an in-flight save keeps `isDirty == true`.
 * - **Never writes `.obsidian/`**: refuses protected/system or non-Markdown paths.
 */
class NativeNoteEditorStore(
    private val service: NativeNoteEditorService,
    initialLocked: Boolean = false,
) {
    private val lock = Any()
    private val _state = MutableStateFlow(NativeNoteEditorUiState(isLocked = initialLocked))
    val state: StateFlow<NativeNoteEditorUiState> = _state.asStateFlow()
    val currentState: NativeNoteEditorUiState get() = _state.value

    @Volatile
    var onUnauthorized: (() -> Unit)? = null

    private var stateGeneration: Long = 0L
    private var autosaveNonce: Long = 0L
    private var autosaveJob: Job? = null

    fun setAutosaveEnabled(enabled: Boolean) = synchronized(lock) {
        if (!enabled) {
            autosaveNonce += 1L
            autosaveJob?.cancel()
            autosaveJob = null
        }
        _state.value = _state.value.copy(
            isAutosaveEnabled = enabled,
            isAutosavePending = if (enabled) _state.value.isAutosavePending else false,
        )
    }

    fun cancelPendingAutosave() = synchronized(lock) {
        autosaveNonce += 1L
        autosaveJob?.cancel()
        autosaveJob = null
        if (_state.value.isAutosavePending) {
            _state.value = _state.value.copy(isAutosavePending = false)
        }
    }

    /**
     * Schedules an opt-in debounced autosave when `isAutosaveEnabled == true`.
     * Strictly respects `baseVersion` conflict detection (stops cleanly on 409 conflict,
     * manual save, App Lock, logout, server switch, or edit exit — never silently overwrites).
     * Drops the debounce `autosaveJob` reference BEFORE invoking `save(profile)` so
     * `performSave` only cancels *waiting* debounce timers and never cancels this running save.
     */
    fun scheduleAutosaveIfEnabled(
        scope: CoroutineScope,
        profile: ServerProfile?,
        debounceMs: Long = 1_500L,
        onSaved: ((NativeNoteSavedSnapshot) -> Unit)? = null,
    ) {
        val (startGen, capturedNonce) = synchronized(lock) {
            autosaveNonce += 1L
            autosaveJob?.cancel()
            autosaveJob = null
            val cur = _state.value
            if (!cur.isAutosaveEnabled ||
                cur.isLocked ||
                !cur.isAuthenticated ||
                !cur.isEditing ||
                !cur.isDirty ||
                cur.parkedConflict != null ||
                cur.baseVersion.isEmpty() ||
                profile == null
            ) {
                if (cur.isAutosavePending) {
                    _state.value = cur.copy(isAutosavePending = false)
                }
                return
            }
            _state.value = cur.copy(isAutosavePending = true)
            stateGeneration to autosaveNonce
        }

        val job = scope.launch(start = CoroutineStart.LAZY) {
            if (debounceMs > 0L) delay(debounceMs)
            val shouldRun = synchronized(lock) {
                if (autosaveNonce != capturedNonce) return@synchronized false
                // Drop the debounce job handle BEFORE entering `save(profile)` so
                // `performSave` cannot cancel this running coroutine.
                autosaveJob = null
                val cur = _state.value
                val ok = !cur.isLocked &&
                    cur.isAuthenticated &&
                    stateGeneration == startGen &&
                    cur.isAutosaveEnabled &&
                    cur.isEditing &&
                    cur.isDirty &&
                    cur.parkedConflict == null &&
                    !cur.isSaving
                _state.value = cur.copy(isAutosavePending = false)
                ok
            }
            if (!shouldRun) return@launch
            val outcome = save(profile)
            val stillValid = synchronized(lock) {
                !_state.value.isLocked && stateGeneration == startGen
            }
            if (stillValid && outcome is NativeNoteSaveOutcome.Saved) {
                onSaved?.invoke(outcome.snapshot)
            }
        }
        val shouldStart = synchronized(lock) {
            if (stateGeneration == startGen && autosaveNonce == capturedNonce) {
                autosaveJob = job
                true
            } else {
                false
            }
        }
        if (shouldStart) {
            job.start()
        } else {
            job.cancel()
        }
    }

    fun clearAll() = synchronized(lock) {
        clearLocked()
    }

    fun setLocked(locked: Boolean) = synchronized(lock) {
        if (locked) {
            autosaveNonce += 1L
            autosaveJob?.cancel()
            autosaveJob = null
            stateGeneration += 1L
            _state.value = NativeNoteEditorUiState(
                isLocked = true,
                isAuthenticated = _state.value.isAuthenticated,
            )
        } else {
            _state.value = _state.value.copy(isLocked = false)
        }
    }

    fun setAuthenticated(authenticated: Boolean) = synchronized(lock) {
        if (!authenticated) {
            autosaveNonce += 1L
            autosaveJob?.cancel()
            autosaveJob = null
            stateGeneration += 1L
            _state.value = NativeNoteEditorUiState(
                isLocked = _state.value.isLocked,
                isAuthenticated = false,
            )
        } else {
            _state.value = _state.value.copy(isAuthenticated = true)
        }
    }

    fun handleServerSwitched() = clearAll()
    fun handleServerDeleted() = clearAll()
    fun exitEditMode() = clearAll()

    fun dismissMessages() = synchronized(lock) {
        _state.value = _state.value.copy(statusMessage = null, errorMessage = null)
    }

    fun updateDraftText(text: String) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || !cur.isEditing) return@synchronized
        _state.value = cur.copy(draftText = text)
    }

    /**
     * Silently syncs a clean (undirtied, no parked conflict) quick-editor session with a
     * freshly reloaded remote SSE update (`PA-456`). Never touches dirty drafts.
     */
    fun syncCleanExternalUpdate(document: NativeNoteDocument) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked ||
            !cur.isAuthenticated ||
            !cur.matches(document) ||
            cur.isDirty ||
            cur.parkedConflict != null ||
            cur.isSaving
        ) {
            return@synchronized
        }
        _state.value = cur.copy(
            baseVersion = document.version,
            originalContent = document.content,
            draftText = document.content,
        )
    }

    /**
     * Explicitly reloads the remote server copy after the user chooses **Reload** on
     * SSE's non-destructive "Updated remotely — Reload / Compare" banner (`PA-456`).
     */
    fun applyRemoteReload(document: NativeNoteDocument) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || !cur.isAuthenticated || !cur.matches(document)) return@synchronized
        _state.value = cur.copy(
            baseVersion = document.version,
            originalContent = document.content,
            draftText = document.content,
            parkedConflict = null,
            errorMessage = null,
            statusMessage = "Reloaded latest version from server.",
        )
    }

    /**
     * Explicitly confirms overwriting a remote SSE update with the user's local draft,
     * using the freshly fetched [serverVersion] as `baseVersion` (`PA-456`).
     */
    suspend fun overwriteRemoteUpdateWithMine(
        profile: ServerProfile?,
        serverVersion: String,
        explicitConfirmation: Boolean,
    ): NativeNoteSaveOutcome {
        if (!explicitConfirmation) {
            return NativeNoteSaveOutcome.Failed(
                "Explicit confirmation is required before overwriting a remote update.",
            )
        }
        val trimmedVersion = serverVersion.trim()
        if (trimmedVersion.length < NativeNoteEditorRequestBuilder.MIN_BASE_VERSION_LENGTH) {
            return NativeNoteSaveOutcome.Failed("Missing latest server version.")
        }
        val params = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNoteEditorMutation(isLocked = cur.isLocked) || !cur.isAuthenticated) {
                clearLocked()
                return NativeNoteSaveOutcome.Failed("Unlock PocketAgent before saving edits.")
            }
            val resolvedProfile = profile ?: return NativeNoteSaveOutcome.Failed("No note is open for editing.")
            val vId = cur.vaultId ?: return NativeNoteSaveOutcome.Failed("No note is open for editing.")
            val path = cur.notePath ?: return NativeNoteSaveOutcome.Failed("No note is open for editing.")
            if (cur.isSaving) return NativeNoteSaveOutcome.Failed("Save already in progress.")
            SaveParams(
                profile = resolvedProfile,
                vaultId = vId,
                vaultName = cur.vaultName,
                hostId = cur.hostId,
                path = path,
                content = cur.draftText,
                expectedVersion = trimmedVersion,
            )
        }
        return performSave(params)
    }

    /** Remaps the open editor's `notePath` when the open file or its ancestor folder is renamed (`PA-456`). */
    fun remapOpenPathAfterRename(
        fromPath: String,
        toPath: String,
        vaultId: String,
        hostId: String?,
    ) = synchronized(lock) {
        val cur = _state.value
        if (cur.isLocked || !cur.isEditing || cur.vaultId != vaultId || cur.hostId != hostId) {
            return@synchronized
        }
        val currentPath = cur.notePath ?: return@synchronized
        val remapped = NativeNotesTreePathHelper.remapPathOnRename(currentPath, fromPath, toPath)
            ?: return@synchronized
        if (remapped != currentPath) {
            _state.value = cur.copy(notePath = remapped)
        }
    }

    /**
     * Clears a clean (no unsaved edits, no parked conflict) editor session whenever the user
     * switches to a different vault or Hub host. Dirty drafts and parked `409` conflicts are
     * preserved so edits are never silently lost; `(vaultId, hostId, path)` matching prevents
     * cross-vault display or writes while letting the user resume or explicitly discard them.
     */
    fun handleVaultScopeChanged(vaultId: String, hostId: String?) = synchronized(lock) {
        val cur = _state.value
        if (!cur.isEditing) return@synchronized
        if (cur.vaultId != vaultId || cur.hostId != hostId) {
            if (!cur.hasUnsavedChanges) {
                clearLocked()
            }
        }
    }

    /**
     * Clears a clean editor session when switching Hub hosts, while preserving dirty drafts
     * and parked `409` conflicts in memory for explicit Resume/Discard banners.
     */
    fun handleHostChanged(newHostId: String?) = synchronized(lock) {
        val cur = _state.value
        if (!cur.isEditing) return@synchronized
        if (cur.hostId != newHostId) {
            if (!cur.hasUnsavedChanges) {
                clearLocked()
            }
        }
    }

    fun beginEditing(
        document: NativeNoteDocument,
        discardExistingDirtyDraft: Boolean = false,
    ): Boolean = synchronized(lock) {
        val cur = _state.value
        if (!AppLockPolicy.allowsNoteEditorPresentation(isLocked = cur.isLocked) || !cur.isAuthenticated) {
            clearLocked()
            return@synchronized false
        }
        // Re-opening Quick Edit on the exact same (vault, host, path) preserves the active draft.
        if (cur.matches(document)) {
            return@synchronized true
        }
        // Never silently replace a dirty draft or parked 409 conflict on another note.
        if (cur.isEditing && cur.hasUnsavedChanges && !discardExistingDirtyDraft) {
            val existingTitle = cur.unsavedDraftSummary ?: "another note"
            _state.value = cur.copy(
                errorMessage = "Unsaved edits in \"$existingTitle\" must be saved or explicitly discarded before editing another note.",
            )
            return@synchronized false
        }
        if (document.isOfflineFallback) {
            _state.value = cur.copy(errorMessage = "Reconnect to edit this note safely.")
            return@synchronized false
        }
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(document.path)
        if (cleanPath == null || !NativeNotesPathPolicy.isMarkdownPath(cleanPath)) {
            _state.value = cur.copy(errorMessage = NativeNotesError.ForbiddenPath(document.path).userMessage)
            return@synchronized false
        }
        if (document.version.trim().length < NativeNoteEditorRequestBuilder.MIN_BASE_VERSION_LENGTH) {
            _state.value = cur.copy(errorMessage = "Reload this note before editing (missing version).")
            return@synchronized false
        }

        stateGeneration += 1L
        _state.value = NativeNoteEditorUiState(
            isEditing = true,
            vaultId = document.vaultId,
            vaultName = document.vaultName,
            hostId = document.hostId,
            notePath = cleanPath,
            baseVersion = document.version,
            originalContent = document.content,
            draftText = document.content,
            isLocked = cur.isLocked,
            isAuthenticated = cur.isAuthenticated,
        )
        true
    }

    suspend fun save(profile: ServerProfile?): NativeNoteSaveOutcome {
        val params = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNoteEditorMutation(isLocked = cur.isLocked) || !cur.isAuthenticated) {
                clearLocked()
                return NativeNoteSaveOutcome.Failed("Unlock PocketAgent before saving edits.")
            }
            if (cur.parkedConflict != null) {
                return NativeNoteSaveOutcome.Failed("Resolve the version conflict before saving.")
            }
            val resolvedProfile = profile
                ?: return NativeNoteSaveOutcome.Failed("No note is open for editing.")
            val vId = cur.vaultId ?: return NativeNoteSaveOutcome.Failed("No note is open for editing.")
            val path = cur.notePath ?: return NativeNoteSaveOutcome.Failed("No note is open for editing.")
            val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path)
            if (cleanPath == null || !NativeNotesPathPolicy.isMarkdownPath(cleanPath)) {
                _state.value = cur.copy(errorMessage = NativeNotesError.ForbiddenPath(path).userMessage)
                return NativeNoteSaveOutcome.ForbiddenPath(path)
            }
            if (cur.isSaving) {
                return NativeNoteSaveOutcome.Failed("Save already in progress.")
            }
            SaveParams(
                profile = resolvedProfile,
                vaultId = vId,
                vaultName = cur.vaultName,
                hostId = cur.hostId,
                path = cleanPath,
                content = cur.draftText,
                expectedVersion = cur.baseVersion,
            )
        }
        return performSave(params)
    }

    /** Discards local unsaved edits and reloads the authoritative server copy for a parked 409 conflict. */
    suspend fun resolveConflictReloadServer(profile: ServerProfile?): NativeNoteDocument? {
        val ctx = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNoteEditorMutation(isLocked = cur.isLocked)) return null
            val resolvedProfile = profile ?: return null
            val vId = cur.vaultId ?: return null
            val path = cur.notePath ?: return null
            _state.value = cur.copy(isReloadingConflict = true, errorMessage = null)
            ReloadParams(resolvedProfile, vId, cur.vaultName, cur.hostId, path, stateGeneration)
        }

        return try {
            val latest = service.fetchLatestNote(
                profile = ctx.profile,
                vaultId = ctx.vaultId,
                vaultName = ctx.vaultName,
                path = ctx.path,
                hostId = ctx.hostId,
            )
            synchronized(lock) {
                val cur = _state.value
                if (cur.isLocked || stateGeneration != ctx.startGen) return null
                _state.value = cur.copy(
                    baseVersion = latest.version,
                    originalContent = latest.content,
                    draftText = latest.content,
                    parkedConflict = null,
                    isReloadingConflict = false,
                    statusMessage = "Reloaded latest version from server.",
                )
            }
            latest
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            if (err == NativeNotesError.Unauthorized) {
                val notify = synchronized(lock) {
                    if (_state.value.isLocked || stateGeneration != ctx.startGen) return null
                    clearLocked(authenticated = false)
                    true
                }
                if (notify) onUnauthorized?.invoke()
            } else {
                synchronized(lock) {
                    val cur = _state.value
                    if (!cur.isLocked && stateGeneration == ctx.startGen) {
                        _state.value = cur.copy(isReloadingConflict = false, errorMessage = err.userMessage)
                    }
                }
            }
            null
        } catch (err: Exception) {
            synchronized(lock) {
                val cur = _state.value
                if (!cur.isLocked && stateGeneration == ctx.startGen) {
                    _state.value = cur.copy(
                        isReloadingConflict = false,
                        errorMessage = err.message ?: "Could not reload latest note.",
                    )
                }
            }
            null
        }
    }

    /**
     * Explicitly confirms keeping the user's draft and re-saving against the latest
     * server `baseVersion` after inspecting a parked HTTP 409 conflict.
     */
    suspend fun resolveConflictKeepMine(
        profile: ServerProfile?,
        explicitConfirmation: Boolean,
    ): NativeNoteSaveOutcome {
        if (!explicitConfirmation) {
            return NativeNoteSaveOutcome.Failed(
                "Explicit confirmation is required before overwriting a conflicted note.",
            )
        }
        val snapshot = synchronized(lock) {
            val cur = _state.value
            if (!AppLockPolicy.allowsNoteEditorMutation(isLocked = cur.isLocked) || !cur.isAuthenticated) {
                clearLocked()
                return NativeNoteSaveOutcome.Failed("Unlock PocketAgent before saving edits.")
            }
            val resolvedProfile = profile
                ?: return NativeNoteSaveOutcome.Failed("No active version conflict to resolve.")
            val vId = cur.vaultId
                ?: return NativeNoteSaveOutcome.Failed("No active version conflict to resolve.")
            val path = cur.notePath
                ?: return NativeNoteSaveOutcome.Failed("No active version conflict to resolve.")
            val conflict = cur.parkedConflict
                ?: return NativeNoteSaveOutcome.Failed("No active version conflict to resolve.")
            if (cur.isSaving) {
                return NativeNoteSaveOutcome.Failed("Save already in progress.")
            }
            KeepMineParams(
                profile = resolvedProfile,
                vaultId = vId,
                vaultName = cur.vaultName,
                hostId = cur.hostId,
                path = path,
                content = cur.draftText,
                conflict = conflict,
                startGen = stateGeneration,
            )
        }

        var refreshedVersion = snapshot.conflict.resolvedServerVersion
        if (refreshedVersion == null) {
            val latest = try {
                service.fetchLatestNote(
                    profile = snapshot.profile,
                    vaultId = snapshot.vaultId,
                    vaultName = snapshot.vaultName,
                    path = snapshot.path,
                    hostId = snapshot.hostId,
                )
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: Exception) {
                null
            }
            val stillValid = synchronized(lock) { !_state.value.isLocked && stateGeneration == snapshot.startGen }
            if (!stillValid) return NativeNoteSaveOutcome.Failed("Cancelled while locked.")
            refreshedVersion = latest?.version
        }

        val targetVersion = refreshedVersion ?: run {
            synchronized(lock) {
                if (!_state.value.isLocked && stateGeneration == snapshot.startGen) {
                    _state.value = _state.value.copy(
                        errorMessage = "Could not load latest server version to complete save.",
                    )
                }
            }
            return NativeNoteSaveOutcome.Failed("Missing latest server version.")
        }

        return performSave(
            SaveParams(
                profile = snapshot.profile,
                vaultId = snapshot.vaultId,
                vaultName = snapshot.vaultName,
                hostId = snapshot.hostId,
                path = snapshot.path,
                content = snapshot.content,
                expectedVersion = targetVersion,
            ),
        )
    }

    private suspend fun performSave(params: SaveParams): NativeNoteSaveOutcome {
        val startGen = synchronized(lock) {
            autosaveNonce += 1L
            autosaveJob?.cancel()
            autosaveJob = null
            val cur = _state.value
            if (cur.isLocked) return NativeNoteSaveOutcome.Failed("Unlock PocketAgent before saving edits.")
            _state.value = cur.copy(isSaving = true, isAutosavePending = false, errorMessage = null, statusMessage = null)
            stateGeneration
        }

        val outcome = try {
            service.saveNote(
                profile = params.profile,
                vaultId = params.vaultId,
                path = params.path,
                content = params.content,
                baseVersion = params.expectedVersion,
                hostId = params.hostId,
            )
        } finally {
            synchronized(lock) {
                val cur = _state.value
                if (stateGeneration == startGen && cur.isSaving) {
                    _state.value = cur.copy(isSaving = false)
                }
            }
        }

        val shouldFetchConflictCopy = synchronized(lock) {
            val cur = _state.value
            if (cur.isLocked || stateGeneration != startGen) {
                return NativeNoteSaveOutcome.Failed("Save discarded due to lock or server switch.")
            }
            when (outcome) {
                is NativeNoteSaveOutcome.Saved -> {
                    val snap = outcome.snapshot
                    // Record strictly the exact text sent in the PUT so keystrokes typed
                    // while the request was in flight keep `isDirty == true`.
                    val msg = if (cur.draftText == snap.content) {
                        "Saved."
                    } else {
                        "Saved earlier snapshot — newer edits not yet saved."
                    }
                    _state.value = cur.copy(
                        isSaving = false,
                        baseVersion = snap.version,
                        originalContent = snap.content,
                        parkedConflict = null,
                        statusMessage = msg,
                    )
                    false
                }

                is NativeNoteSaveOutcome.VersionConflict -> {
                    _state.value = cur.copy(
                        isSaving = false,
                        parkedConflict = outcome.conflict,
                        errorMessage = null,
                    )
                    true
                }

                NativeNoteSaveOutcome.Unauthorized -> {
                    clearLocked(authenticated = false)
                    false
                }

                is NativeNoteSaveOutcome.ForbiddenPath -> {
                    _state.value = cur.copy(
                        isSaving = false,
                        errorMessage = NativeNotesError.ForbiddenPath(outcome.path).userMessage,
                    )
                    false
                }

                is NativeNoteSaveOutcome.Offline -> {
                    _state.value = cur.copy(
                        isSaving = false,
                        errorMessage = "Offline — edits kept in memory. ${outcome.message}",
                    )
                    false
                }

                is NativeNoteSaveOutcome.Failed -> {
                    _state.value = cur.copy(
                        isSaving = false,
                        errorMessage = outcome.message,
                    )
                    false
                }
            }
        }

        if (outcome is NativeNoteSaveOutcome.Unauthorized) {
            onUnauthorized?.invoke()
            return outcome
        }

        if (shouldFetchConflictCopy) {
            val latest = try {
                service.fetchLatestNote(
                    profile = params.profile,
                    vaultId = params.vaultId,
                    vaultName = params.vaultName,
                    path = params.path,
                    hostId = params.hostId,
                )
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: Exception) {
                null
            }
            if (latest != null) {
                synchronized(lock) {
                    val cur = _state.value
                    val parked = cur.parkedConflict
                    if (!cur.isLocked && stateGeneration == startGen && parked != null) {
                        _state.value = cur.copy(
                            parkedConflict = parked.copy(
                                serverContent = latest.content,
                                serverVersion = latest.version,
                            ),
                        )
                    }
                }
            }
        }

        return outcome
    }

    private fun clearLocked(authenticated: Boolean = _state.value.isAuthenticated) {
        autosaveNonce += 1L
        autosaveJob?.cancel()
        autosaveJob = null
        stateGeneration += 1L
        _state.value = NativeNoteEditorUiState(
            isLocked = _state.value.isLocked,
            isAuthenticated = authenticated,
        )
    }

    private data class SaveParams(
        val profile: ServerProfile,
        val vaultId: String,
        val vaultName: String?,
        val hostId: String?,
        val path: String,
        val content: String,
        val expectedVersion: String,
    )

    private data class ReloadParams(
        val profile: ServerProfile,
        val vaultId: String,
        val vaultName: String?,
        val hostId: String?,
        val path: String,
        val startGen: Long,
    )

    private data class KeepMineParams(
        val profile: ServerProfile,
        val vaultId: String,
        val vaultName: String?,
        val hostId: String?,
        val path: String,
        val content: String,
        val conflict: NativeNoteEditorConflict,
        val startGen: Long,
    )
}
