package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.IOException
import java.net.SocketTimeoutException
import java.net.UnknownHostException

// ---- PA-459 Native Notes 5/5 (Tier 2) Pure-JVM Core Models, Parsers & Clients ----
//
// Zero backend changes: strictly consumes existing server routes (standalone and Hub `/h/<hostId>`):
//   - POST [/h/<hostId>]/api/notes/vaults/:id/translate (SSE)
//   - GET  [/h/<hostId>]/api/notes/vaults/:id/learning/status?path=...&asOf=...
//   - PATCH [/h/<hostId>]/api/notes/vaults/:id/learning/mastery
//   - GET  [/h/<hostId>]/api/notes/vaults/:id/health?limit=...
//   - GET  [/h/<hostId>]/api/doc-workspaces/:id/files/versions?path=...
//   - GET  [/h/<hostId>]/api/doc-workspaces/:id/versions/compare?before=...&after=...
//   - POST [/h/<hostId>]/api/doc-workspaces/:id/versions/:versionId/restore
//   - GET/PATCH [/h/<hostId>]/api/notes/vaults/:id
//   - GET/PATCH [/h/<hostId>]/api/notes/vaults/:id/config
//   - POST [/h/<hostId>]/api/notes/vaults/:id/index/retry & /rescan
//   - GET  [/h/<hostId>]/api/notes/vaults/:id/chats
//   - POST [/h/<hostId>]/api/planner/chats

// ---- 1. Inline Annotation Highlight Matcher ----

data class NativeNoteInlineAnnotationSpan(
    val annotation: NativeNoteAnnotation,
    val startIndex: Int,
    val endIndex: Int,
) {
    val length: Int get() = (endIndex - startIndex).coerceAtLeast(0)
}

/**
 * Matches personal `Highlight` / `Remark` / `Callout` annotations against rendered plain text
 * using quote text + prefix/suffix context scoring, skipping `INK` and preventing overlaps.
 */
object NativeNoteInlineAnnotationMatcher {
    fun matchAll(
        plainText: String,
        annotations: List<NativeNoteAnnotation>,
    ): List<NativeNoteInlineAnnotationSpan> {
        if (plainText.isEmpty() || annotations.isEmpty()) return emptyList()
        val lowerPlain = plainText.lowercase()
        val candidates = mutableListOf<NativeNoteInlineAnnotationSpan>()

        for (ann in annotations) {
            if (ann.kind == NativeNoteAnnotationKind.INK) continue
            val needle = ann.quote.exact.trim()
            if (needle.isEmpty() || needle.length > plainText.length) continue
            val match = findBestRange(
                plainText = plainText,
                lowerPlain = lowerPlain,
                needle = needle,
                prefix = ann.quote.prefix,
                suffix = ann.quote.suffix,
            ) ?: continue
            candidates += NativeNoteInlineAnnotationSpan(
                annotation = ann,
                startIndex = match.first,
                endIndex = match.second,
            )
        }

        candidates.sortWith(compareBy<NativeNoteInlineAnnotationSpan> { it.startIndex }.thenByDescending { it.length })
        val resolved = mutableListOf<NativeNoteInlineAnnotationSpan>()
        var cursor = 0
        for (span in candidates) {
            if (span.startIndex >= cursor) {
                resolved += span
                cursor = span.endIndex
            }
        }
        return resolved
    }

    private fun findBestRange(
        plainText: String,
        lowerPlain: String,
        needle: String,
        prefix: String,
        suffix: String,
    ): Pair<Int, Int>? {
        val exactHits = findAllOccurrences(plainText, needle)
        val hits = exactHits.ifEmpty { findAllOccurrences(lowerPlain, needle.lowercase()) }
        if (hits.isEmpty()) return null
        if (hits.size == 1) return hits.first()

        val normPrefix = prefix.trim().lowercase()
        val normSuffix = suffix.trim().lowercase()
        var best = hits.first()
        var bestScore = Int.MIN_VALUE
        for (hit in hits) {
            var score = 0
            if (normPrefix.isNotEmpty()) {
                val pStart = (hit.first - normPrefix.length - 8).coerceAtLeast(0)
                val before = plainText.substring(pStart, hit.first).lowercase()
                if (before.endsWith(normPrefix)) score += 100
                else if (before.contains(normPrefix.takeLast(12))) score += 30
            }
            if (normSuffix.isNotEmpty()) {
                val sEnd = (hit.second + normSuffix.length + 8).coerceAtMost(plainText.length)
                val after = plainText.substring(hit.second, sEnd).lowercase()
                if (after.startsWith(normSuffix)) score += 100
                else if (after.contains(normSuffix.take(12))) score += 30
            }
            if (score > bestScore) {
                bestScore = score
                best = hit
            }
        }
        return best
    }

    private fun findAllOccurrences(haystack: String, needle: String): List<Pair<Int, Int>> {
        if (needle.isEmpty()) return emptyList()
        val results = mutableListOf<Pair<Int, Int>>()
        var from = 0
        while (from <= haystack.length - needle.length) {
            val idx = haystack.indexOf(needle, from)
            if (idx < 0) break
            results += idx to (idx + needle.length)
            from = idx + 1
        }
        return results
    }
}

// ---- 2. Fast AI Selection Translate (14 Server Languages + SSE Parser) ----

data class NativeTranslateTargetLanguage(
    val code: String,
    val label: String,
    val nativeLabel: String,
)

/**
 * Exact 14 target languages supported by `packages/protocol/src/note-translate.ts`
 * and `POST [/h/<hostId>]/api/notes/vaults/:id/translate`.
 */
object NativeTranslateCatalog {
    const val MAX_TEXT_CHARS: Int = 8_000
    const val MAX_CONTEXT_CHARS: Int = 2_000
    const val MAX_TITLE_CHARS: Int = 200
    const val MAX_TARGET_LANG_CHARS: Int = 40
    const val DEFAULT_TARGET_CODE: String = "zh-CN"

    val languages: List<NativeTranslateTargetLanguage> = listOf(
        NativeTranslateTargetLanguage("zh-CN", "Simplified Chinese", "简体中文"),
        NativeTranslateTargetLanguage("zh-TW", "Traditional Chinese", "繁體中文"),
        NativeTranslateTargetLanguage("en", "English", "English"),
        NativeTranslateTargetLanguage("ja", "Japanese", "日本語"),
        NativeTranslateTargetLanguage("ko", "Korean", "한국어"),
        NativeTranslateTargetLanguage("es", "Spanish", "Español"),
        NativeTranslateTargetLanguage("fr", "French", "Français"),
        NativeTranslateTargetLanguage("de", "German", "Deutsch"),
        NativeTranslateTargetLanguage("pt", "Portuguese", "Português"),
        NativeTranslateTargetLanguage("hi", "Hindi", "हिन्दी"),
        NativeTranslateTargetLanguage("ar", "Arabic", "العربية"),
        NativeTranslateTargetLanguage("ru", "Russian", "Русский"),
        NativeTranslateTargetLanguage("vi", "Vietnamese", "Tiếng Việt"),
        NativeTranslateTargetLanguage("it", "Italian", "Italiano"),
    )

    fun canonicalCode(raw: String?): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        return languages.firstOrNull { it.code.equals(trimmed, ignoreCase = true) }?.code
    }

    fun resolveLabel(code: String): String {
        val found = languages.firstOrNull { it.code.equals(code, ignoreCase = true) }
        return found?.let { "${it.nativeLabel} (${it.label})" } ?: code
    }
}

data class NativeNoteTranslateContext(
    val articleTitle: String? = null,
    val sectionHeading: String? = null,
    val surroundingText: String? = null,
)

sealed class NativeNoteTranslateSseEvent {
    data class Delta(val text: String) : NativeNoteTranslateSseEvent()
    data class Done(val model: String, val slot: String?) : NativeNoteTranslateSseEvent()
    data class Error(val message: String) : NativeNoteTranslateSseEvent()
}

data class NativeNoteTranslateParsedOutput(
    val detectedLanguage: String?,
    val translation: String,
    val pendingHeader: Boolean,
)

object NativeNoteTranslateParser {
    private val json = Json { ignoreUnknownKeys = true }

    @Serializable
    private data class TranslateSseFrameDto(
        val delta: String? = null,
        val done: Boolean? = null,
        val model: String? = null,
        val slot: String? = null,
        val error: String? = null,
    )

    /**
     * Parses streaming `From: <Language>\n---\n<translation>` output emitted by `POST .../translate`.
     */
    fun parseStreamOutput(raw: String): NativeNoteTranslateParsedOutput {
        if (raw.isEmpty()) {
            return NativeNoteTranslateParsedOutput(null, "", pendingHeader = true)
        }
        val normalized = raw.replace("\r\n", "\n").replace("\r", "\n")
        val trimmedStart = normalized.trimStart('\n', ' ', '\t')
        val firstNewline = trimmedStart.indexOf('\n')
        if (firstNewline < 0) {
            val lower = trimmedStart.lowercase()
            if (lower.startsWith("from:") || "from:".startsWith(lower)) {
                return NativeNoteTranslateParsedOutput(null, "", pendingHeader = true)
            }
            return NativeNoteTranslateParsedOutput(null, raw, pendingHeader = false)
        }

        val firstLine = trimmedStart.substring(0, firstNewline).trim()
        val colonIdx = firstLine.indexOf(':')
        if (colonIdx < 0) {
            return NativeNoteTranslateParsedOutput(null, raw, pendingHeader = false)
        }
        val key = firstLine.substring(0, colonIdx).trim().lowercase()
        if (key != "from") {
            return NativeNoteTranslateParsedOutput(null, raw, pendingHeader = false)
        }
        val rawLang = firstLine.substring(colonIdx + 1).trim()
        if (rawLang.isEmpty()) {
            return NativeNoteTranslateParsedOutput(null, raw, pendingHeader = false)
        }
        val detectedLang = rawLang.take(NativeTranslateCatalog.MAX_TARGET_LANG_CHARS)

        var rest = trimmedStart.substring(firstNewline + 1)
        val secondNewline = rest.indexOf('\n')
        if (secondNewline < 0) {
            val restTrimmed = rest.trim()
            return if (restTrimmed.isEmpty() || "---".startsWith(restTrimmed)) {
                NativeNoteTranslateParsedOutput(detectedLang, "", pendingHeader = true)
            } else {
                NativeNoteTranslateParsedOutput(detectedLang, restTrimmed, pendingHeader = false)
            }
        }
        val secondLine = rest.substring(0, secondNewline).trim()
        if (secondLine.length >= 2 && secondLine.all { it == '-' }) {
            rest = rest.substring(secondNewline + 1)
        }
        rest = rest.trimStart('\n')
        return NativeNoteTranslateParsedOutput(detectedLang, rest, pendingHeader = false)
    }

    fun extractMarkdownSurroundingContext(
        markdown: String,
        selectionStart: Int,
        selectionEnd: Int,
    ): String? {
        if (markdown.isEmpty()) return null
        val total = markdown.length
        val from = selectionStart.coerceIn(0, total)
        val to = selectionEnd.coerceIn(from, total)
        val prevBreak = markdown.lastIndexOf("\n\n", startIndex = (from - 1).coerceAtLeast(0))
        val blockStart = if (prevBreak < 0 || prevBreak >= from) 0 else prevBreak + 2
        val nextBreak = markdown.indexOf("\n\n", startIndex = to)
        val blockEnd = if (nextBreak < 0) total else nextBreak
        if (blockEnd <= blockStart) return null
        val collapsed = markdown.substring(blockStart, blockEnd)
            .split(Regex("\\s+"))
            .filter { it.isNotEmpty() }
            .joinToString(" ")
        if (collapsed.isEmpty()) return null
        return collapsed.take(NativeTranslateCatalog.MAX_CONTEXT_CHARS)
    }

    fun extractMarkdownSurroundingContext(
        markdown: String,
        selectedText: String,
        articleTitle: String? = null,
    ): NativeNoteTranslateContext {
        val trimmed = selectedText.trim()
        var surrounding: String? = null
        if (trimmed.isNotEmpty() && markdown.isNotEmpty()) {
            val idx = markdown.indexOf(trimmed)
            if (idx >= 0) {
                surrounding = extractMarkdownSurroundingContext(markdown, idx, idx + trimmed.length)
            }
        }
        return NativeNoteTranslateContext(
            articleTitle = articleTitle,
            sectionHeading = null,
            surroundingText = surrounding,
        )
    }

    fun parseSseJsonPayload(jsonString: String): NativeNoteTranslateSseEvent? {
        val dto = try {
            json.decodeFromString<TranslateSseFrameDto>(jsonString)
        } catch (_: Exception) {
            return null
        }
        if (!dto.error.isNullOrEmpty()) return NativeNoteTranslateSseEvent.Error(dto.error)
        if (dto.delta != null) return NativeNoteTranslateSseEvent.Delta(dto.delta)
        if (dto.done == true) return NativeNoteTranslateSseEvent.Done(dto.model.orEmpty(), dto.slot)
        return null
    }
}

// ---- 3. Knowledge Studio Reader Enhancements (Lesson Header Strip & Vault Health) ----

data class NativeMasteryLevelMeta(
    val level: Int,
    val badge: String,
    val label: String,
    val shortLabel: String,
    val defaultIntervalDays: Int,
) {
    companion object {
        val allLevels: List<NativeMasteryLevelMeta> = listOf(
            NativeMasteryLevelMeta(0, "L0", "Unseen", "Unseen", 1),
            NativeMasteryLevelMeta(1, "L1", "Intuition", "Intuition", 1),
            NativeMasteryLevelMeta(2, "L2", "Core Mechanics", "Mechanics", 3),
            NativeMasteryLevelMeta(3, "L3", "Applied / Coded", "Applied", 7),
            NativeMasteryLevelMeta(4, "L4", "Teach-ready", "Teach", 21),
        )

        val pickerLevels: List<NativeMasteryLevelMeta> = allLevels.drop(1) // L1-L4

        fun meta(level: Int?): NativeMasteryLevelMeta = allLevels[(level ?: 0).coerceIn(0, 4)]

        fun suggestedNextReviewDate(
            mastery: Int,
            asOfDate: String = StudyCardScheduler.formatLocalIsoDate(),
        ): String = StudyCardScheduler.addDays(meta(mastery).defaultIntervalDays, asOfDate)
    }
}

data class NativeLearningLinkedNoteSummary(
    val path: String,
    val title: String,
    val docType: String? = null,
    val lastVerified: String? = null,
)

data class NativeLearningNoteContext(
    val path: String,
    val title: String,
    val docType: String? = null,
    val track: String? = null,
    val trackTitle: String? = null,
    val order: Int? = null,
    val mastery: Int? = null,
    val lastReviewed: String? = null,
    val nextReview: String? = null,
    val due: Boolean = false,
    val overdueDays: Int = 0,
    val unlocked: Boolean = true,
    val prereqs: List<StudyCardPrereq> = emptyList(),
    val dependentLessons: List<NativeLearningLinkedNoteSummary> = emptyList(),
    val referencingPages: List<NativeLearningLinkedNoteSummary> = emptyList(),
    val referencedLessons: List<StudyCardPrereq> = emptyList(),
) {
    val shouldShowLessonHeaderStrip: Boolean
        get() = docType == "lesson" ||
            mastery != null ||
            prereqs.isNotEmpty() ||
            dependentLessons.isNotEmpty() ||
            referencedLessons.isNotEmpty() ||
            referencingPages.isNotEmpty()

    val isLesson: Boolean
        get() = docType == "lesson" || mastery != null
}

data class NativeMasteryUpdateResult(
    val path: String,
    val version: String,
    val mastery: Int,
    val lastReviewed: String?,
    val nextReview: String?,
)

sealed class NativeMasteryUpdateOutcome {
    data class Updated(val result: NativeMasteryUpdateResult) : NativeMasteryUpdateOutcome()
    data class VersionConflict(
        val currentVersion: String?,
        val actorLabel: String?,
        val message: String,
    ) : NativeMasteryUpdateOutcome()
    data object Unauthorized : NativeMasteryUpdateOutcome()
    data object DeniedWhileLocked : NativeMasteryUpdateOutcome()
    data class Failed(val message: String) : NativeMasteryUpdateOutcome()
}

data class NativeVaultHealthStats(
    val totalNotes: Int = 0,
    val unresolvedLinkCount: Int = 0,
    val orphanCount: Int = 0,
    val deadEndCount: Int = 0,
    val staleCount: Int = 0,
    val uningestedRawCount: Int = 0,
)

data class NativeVaultHealthUnresolvedLink(
    val sourcePath: String,
    val raw: String,
    val target: String,
    val line: Int,
) {
    val id: String get() = "$sourcePath:$line:$target"
}

data class NativeVaultHealthOrphanItem(
    val path: String,
    val title: String,
    val docType: String? = null,
    val lastVerified: String? = null,
)

data class NativeVaultHealthStaleItem(
    val path: String,
    val title: String,
    val docType: String? = null,
    val lastVerified: String? = null,
    val ageDays: Int? = null,
    val reason: String = "stale",
)

data class NativeVaultHealthRawItem(
    val path: String,
    val name: String,
    val size: Int = 0,
    val mtimeMs: Double = 0.0,
)

data class NativeVaultHealthHubItem(
    val path: String,
    val title: String,
    val inboundCount: Int = 0,
)

data class NativeVaultHealthSnapshot(
    val generatedAt: Long = 0L,
    val staleDays: Int = 90,
    val stats: NativeVaultHealthStats = NativeVaultHealthStats(),
    val unresolvedLinks: List<NativeVaultHealthUnresolvedLink> = emptyList(),
    val orphans: List<NativeVaultHealthOrphanItem> = emptyList(),
    val deadEnds: List<NativeVaultHealthOrphanItem> = emptyList(),
    val staleNotes: List<NativeVaultHealthStaleItem> = emptyList(),
    val uningestedRaw: List<NativeVaultHealthRawItem> = emptyList(),
    val hubs: List<NativeVaultHealthHubItem> = emptyList(),
)

// ---- 4. File Version History + Compare / Restore + DiffViewer Adapter ----

data class NativeDocFileVersion(
    val id: String,
    val relPath: String,
    val action: String,
    val sha256: String,
    val prevSha256: String? = null,
    val size: Int = 0,
    val actorKind: String = "user",
    val actorLabel: String? = null,
    val summary: String? = null,
    val createdAt: Long = 0L,
    val isCurrent: Boolean = false,
) {
    val displayActor: String
        get() = actorLabel?.trim()?.takeIf { it.isNotEmpty() }
            ?: when (actorKind) {
                "agent" -> "Agent"
                "system" -> "System"
                else -> "You"
            }

    val displayAction: String
        get() = when (action) {
            "create" -> "Created"
            "restore" -> "Restored"
            "delete" -> "Deleted"
            "rename" -> "Renamed"
            else -> "Edited"
        }
}

data class NativeDocFileVersionsSnapshot(
    val relPath: String,
    val currentSha256: String? = null,
    val versions: List<NativeDocFileVersion> = emptyList(),
)

enum class NativeDocVersionDiffLineType(val wireValue: String) {
    CONTEXT("context"),
    ADD("add"),
    DEL("del");

    companion object {
        fun fromWire(raw: String?): NativeDocVersionDiffLineType = when (raw) {
            "add" -> ADD
            "del" -> DEL
            else -> CONTEXT
        }
    }
}

data class NativeDocVersionDiffLine(
    val type: NativeDocVersionDiffLineType,
    val text: String,
    val oldLine: Int? = null,
    val newLine: Int? = null,
)

data class NativeDocVersionCompareSnapshot(
    val relPath: String,
    val fromVersionId: String? = null,
    val toVersionId: String? = null,
    val kind: String = "text",
    val truncated: Boolean = false,
    val addedLines: Int = 0,
    val removedLines: Int = 0,
    val diffLines: List<NativeDocVersionDiffLine> = emptyList(),
    val binaryReason: String? = null,
)

data class NativeDocRestoreVersionResult(
    val ok: Boolean,
    val versionId: String?,
    val relPath: String?,
)

/**
 * Converts `GET /api/doc-workspaces/:id/versions/compare` responses into standard unified diff
 * text and [SessionDiffResponseDto] so `NativeDiffViewerScreen` renders file version diffs natively.
 */
object NativeFileVersionDiffAdapter {
    fun toUnifiedDiffText(compare: NativeDocVersionCompareSnapshot): String {
        val safePath = compare.relPath.ifEmpty { "note.md" }
        val lines = mutableListOf(
            "diff --git a/$safePath b/$safePath",
            "--- a/$safePath",
            "+++ b/$safePath",
        )
        if (compare.kind == "binary") {
            lines += "Binary files a/$safePath and b/$safePath differ"
            return lines.joinToString("\n")
        }
        if (compare.diffLines.isEmpty()) return lines.joinToString("\n")

        val oldStart = compare.diffLines.firstNotNullOfOrNull { it.oldLine } ?: 1
        val newStart = compare.diffLines.firstNotNullOfOrNull { it.newLine } ?: 1
        val oldCount = compare.diffLines.count { it.type != NativeDocVersionDiffLineType.ADD }
        val newCount = compare.diffLines.count { it.type != NativeDocVersionDiffLineType.DEL }
        lines += "@@ -$oldStart,$oldCount +$newStart,$newCount @@"
        for (item in compare.diffLines) {
            val prefix = when (item.type) {
                NativeDocVersionDiffLineType.CONTEXT -> " "
                NativeDocVersionDiffLineType.ADD -> "+"
                NativeDocVersionDiffLineType.DEL -> "-"
            }
            lines += "$prefix${item.text}"
        }
        return lines.joinToString("\n")
    }

    fun toSessionDiffResponse(
        compare: NativeDocVersionCompareSnapshot,
        vaultName: String,
    ): SessionDiffResponseDto {
        val safePath = compare.relPath.ifEmpty { "note.md" }
        return SessionDiffResponseDto(
            cwd = vaultName,
            status = "M $safePath",
            files = listOf(
                SessionDiffStatusFileDto(
                    path = safePath,
                    code = "M",
                    status = "modified",
                    additions = compare.addedLines,
                    deletions = compare.removedLines,
                    binary = compare.kind == "binary",
                ),
            ),
            diff = toUnifiedDiffText(compare),
            truncated = compare.truncated,
        )
    }
}

/** Preloaded [DiffViewerService] backing `NativeDiffViewerScreen` during Version History Compare. */
class NativePreloadedVersionDiffService(
    compare: NativeDocVersionCompareSnapshot,
    vaultName: String,
) : DiffViewerService {
    private val response: SessionDiffResponseDto =
        NativeFileVersionDiffAdapter.toSessionDiffResponse(compare, vaultName)

    override suspend fun fetchDiff(
        profile: ServerProfile,
        request: DiffViewerOpenRequest,
        maxChars: Int,
    ): SessionDiffResponseDto = response

    override suspend fun fetchArtifacts(
        profile: ServerProfile,
        request: DiffViewerOpenRequest,
    ): DiffViewerArtifactsResult = DiffViewerArtifactsResult(supported = false, items = emptyList())
}

// ---- 5. Vault Settings & Knowledge Config (`GET/PATCH .../vaults/:id`, `GET/PATCH .../config`) ----

enum class NativeVaultIndexMode(val wireValue: String, val label: String) {
    OFF("off", "Off"),
    FTS("fts", "Keyword (FTS)"),
    EMBEDDINGS("embeddings", "Semantic Embeddings");

    companion object {
        fun fromWire(raw: String?): NativeVaultIndexMode =
            entries.firstOrNull { it.wireValue == raw } ?: FTS
    }
}

data class NativeVaultIndexStatus(
    val mode: NativeVaultIndexMode = NativeVaultIndexMode.FTS,
    val state: String = "idle",
    val totalFiles: Int = 0,
    val indexedFiles: Int = 0,
    val totalChunks: Int = 0,
    val lastError: String? = null,
    val model: String? = null,
)

data class NativeVaultSettingsDetail(
    val id: String,
    val name: String,
    val rootDir: String = "",
    val inboxDir: String = "inbox",
    val indexMode: NativeVaultIndexMode = NativeVaultIndexMode.FTS,
    val autoApproveEdits: Boolean = false,
    val isGitRepo: Boolean = false,
    val gitBranch: String? = null,
    val syncPaused: Boolean = false,
    val syncIntervalSeconds: Int = 300,
    val syncStatus: NativeVaultSyncStatus? = null,
    val indexStatus: NativeVaultIndexStatus? = null,
)

data class NativeVaultKnowledgeFolders(
    val raw: String = "raw",
    val wiki: String = "wiki",
    val learn: String = "learn",
    val outputs: String = "outputs",
) {
    companion object {
        val DEFAULTS = NativeVaultKnowledgeFolders()
    }
}

data class NativeVaultKnowledgeConfig(
    val enabled: Boolean = false,
    val staleDays: Int = 90,
    val folders: NativeVaultKnowledgeFolders = NativeVaultKnowledgeFolders.DEFAULTS,
)

data class NativeVaultConfigSnapshot(
    val version: String? = null,
    val exists: Boolean = false,
    val readOnly: Boolean = false,
    val error: String? = null,
    val knowledge: NativeVaultKnowledgeConfig = NativeVaultKnowledgeConfig(),
)

data class NativeVaultSettingsPatch(
    val name: String? = null,
    val inboxDir: String? = null,
    val indexMode: NativeVaultIndexMode? = null,
    val autoApproveEdits: Boolean? = null,
    val syncPaused: Boolean? = null,
    val syncIntervalSeconds: Int? = null,
)

data class NativeVaultKnowledgeConfigPatch(
    val enabled: Boolean? = null,
    val staleDays: Int? = null,
    val folders: NativeVaultKnowledgeFolders? = null,
)

object NativeVaultKnowledgeFolderValidator {
    private val safeNameRegex = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")

    fun validateFolderName(raw: String): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return "Folder name cannot be empty."
        if (trimmed.contains('/') || trimmed.contains('\\') || trimmed.contains("..")) {
            return "Folder must be a single top-level directory name."
        }
        if (trimmed.startsWith('.')) return "Hidden dot-directories cannot be used."
        if (!safeNameRegex.matches(trimmed)) {
            return "Use letters, numbers, '.', '-', or '_' (max 64 chars)."
        }
        return null
    }

    fun validateAll(folders: NativeVaultKnowledgeFolders): String? {
        val pairs = listOf(
            "Raw" to folders.raw,
            "Wiki" to folders.wiki,
            "Learn" to folders.learn,
            "Outputs" to folders.outputs,
        )
        val seen = mutableSetOf<String>()
        for ((label, value) in pairs) {
            val err = validateFolderName(value)
            if (err != null) return "$label folder: $err"
            val key = value.trim().lowercase()
            if (!seen.add(key)) return "Knowledge folders must be distinct (duplicate \"$value\")."
        }
        return null
    }
}

// ---- 6. Embedded Native Vault Chat Models & Visible Note Context Formatter ----

data class NativeVaultCodingChatItem(
    val sessionId: String,
    val title: String,
    val agentType: String,
    val agentDisplayName: String,
    val status: String,
    val cwd: String? = null,
    val lastActivityAt: Long? = null,
    val awaitingApproval: Boolean = false,
) {
    val isLive: Boolean get() = status == "running" || status == "starting" || status == "awaiting_approval"

    fun toFastPathTarget(hostId: String?, hostLabel: String?): FastPathTargetSelection.CodingSession? {
        if (!NativeChromeValidator.isValidOpaqueId(sessionId)) return null
        return FastPathTargetSelection.CodingSession(
            sessionId = sessionId,
            hostId = hostId,
            title = title,
            agentDisplayName = agentDisplayName.ifBlank { agentType },
            cwd = cwd,
            isLive = isLive,
            skipPermissionsEnabled = false,
        )
    }
}

data class NativeVaultPlannerChatItem(
    val chatId: String,
    val title: String,
    val status: String = "idle",
    val updatedAt: Long? = null,
    val awaitingApproval: Boolean = false,
) {
    fun toFastPathTarget(hostId: String?, vaultName: String?): FastPathTargetSelection.PlannerChat =
        FastPathTargetSelection.PlannerChat(
            chatId = chatId,
            hostId = hostId,
            title = title,
            workspaceName = vaultName,
            skipToolApprovalsEnabled = false,
        )
}

data class NativeVaultChatsSnapshot(
    val vaultId: String,
    val codingChats: List<NativeVaultCodingChatItem> = emptyList(),
    val plannerChats: List<NativeVaultPlannerChatItem> = emptyList(),
)

data class NativeNoteSelectionContext(
    val notePath: String? = null,
    val text: String,
    val startLine: Int? = null,
    val endLine: Int? = null,
    val truncatedChars: Int = 0,
) {
    val previewSnippet: String
        get() {
            val single = text.replace(Regex("\\s+"), " ").trim()
            return if (single.length <= 48) single else single.take(47) + "…"
        }

    val lineRangeLabel: String?
        get() = when {
            startLine != null && endLine != null -> if (startLine == endLine) "L$startLine" else "L$startLine–$endLine"
            startLine != null -> "L$startLine"
            else -> null
        }
}

data class NativeNotePromptContext(
    val notePath: String? = null,
    val includeNotePath: Boolean = true,
    val selection: NativeNoteSelectionContext? = null,
    val includeSelection: Boolean = true,
) {
    val hasActiveNoteChip: Boolean
        get() = includeNotePath && !notePath.isNullOrBlank()

    val hasActiveSelectionChip: Boolean
        get() = includeSelection && selection != null && selection.text.trim().isNotEmpty()

    val hasAnyActiveChip: Boolean
        get() = hasActiveNoteChip || hasActiveSelectionChip
}

/**
 * Exact Kotlin port of `packages/protocol/src/note-context.ts` so attached note/selection chips
 * format identically to Web Notes when sent in Vault AI Chat.
 */
object NativeNotePromptContextFormatter {
    const val MAX_SELECTION_CHARS: Int = 4_000

    fun formatNoteContext(context: NativeNotePromptContext): String {
        val parts = mutableListOf<String>()
        val cleanPath = if (context.includeNotePath) {
            context.notePath?.let { NativeNotesPathPolicy.normalizeSafeVaultPath(it) }
        } else {
            null
        }
        val activeSel = if (context.includeSelection) context.selection else null
        val selPath = activeSel?.notePath?.let { NativeNotesPathPolicy.normalizeSafeVaultPath(it) } ?: cleanPath

        if (cleanPath != null) {
            parts += "Active note: `$cleanPath`"
        }
        if (activeSel != null && activeSel.text.trim().isNotEmpty()) {
            val raw = activeSel.text.trim()
            val clipped = if (raw.length > MAX_SELECTION_CHARS) raw.take(MAX_SELECTION_CHARS) else raw
            val extraTruncated = (raw.length - clipped.length).coerceAtLeast(0) + activeSel.truncatedChars.coerceAtLeast(0)
            val locParts = buildList {
                if (selPath != null) add("`$selPath`")
                activeSel.lineRangeLabel?.let { add(it) }
            }
            val header = if (locParts.isEmpty()) "Selected passage:" else "Selected passage (${locParts.joinToString(" ")}):"
            val quoted = clipped.split("\n").joinToString("\n") { "> $it" }
            val truncSuffix = if (extraTruncated > 0) "\n_(truncated $extraTruncated chars)_" else ""
            parts += "$header\n$quoted$truncSuffix"
        }
        return parts.joinToString("\n\n")
    }

    fun appendNoteContext(message: String, context: NativeNotePromptContext?): String {
        if (context == null || !context.hasAnyActiveChip) return message
        val block = formatNoteContext(context).trim()
        if (block.isEmpty()) return message
        val trimmedMsg = message.trim()
        if (trimmedMsg.isEmpty()) return block
        return "$trimmedMsg\n\n---\n$block"
    }
}

/**
 * Pure index mapping between `NativeNoteReaderScreen`'s `LazyColumn` items and parsed
 * markdown block indices, accounting for the optional Knowledge Studio lesson header strip
 * (`item 0 = header`, optional `item 1 = lesson-strip`, then `parsed.blocks`) (`PA-459`).
 */
object NativeNoteReaderListIndexMapper {
    fun leadingItemCount(showsLessonHeaderStrip: Boolean): Int =
        if (showsLessonHeaderStrip) 2 else 1

    fun listItemIndexForBlock(blockIndex: Int, showsLessonHeaderStrip: Boolean): Int =
        blockIndex.coerceAtLeast(0) + leadingItemCount(showsLessonHeaderStrip)

    fun firstVisibleBlockIndex(firstVisibleListItemIndex: Int, showsLessonHeaderStrip: Boolean): Int =
        (firstVisibleListItemIndex - leadingItemCount(showsLessonHeaderStrip)).coerceAtLeast(0)
}

/**
 * Pure helper computing standing safety/policy disclosures for the Embedded Vault AI Chat
 * drawer (`NotesVaultChatDrawer`), ensuring provider notices, desktop-control notices,
 * Auto-approve, and Edits auto-approved stay always visible while unlocked (`PA-459`).
 */
object NativeVaultChatDisclosureHelper {
    fun buildStandingDisclosures(
        isLocked: Boolean,
        target: FastPathTargetSelection?,
        sessionMetadata: NativeChatSessionMetadata?,
        effectiveModeId: String?,
        currentModeLabel: String?,
        plannerMetadata: NativeChatPlannerMetadata?,
        attachedDocWorkspace: NativeChatAttachedDocWorkspace?,
        skipApprovalsEnabled: Boolean = false,
    ): List<NativeDisclosureItem> {
        if (isLocked || target == null) return emptyList()
        return when (target) {
            is FastPathTargetSelection.CodingSession -> NativeDisclosureBuilder.buildCodingSessionDisclosures(
                session = sessionMetadata,
                currentModeId = effectiveModeId,
                currentModeLabel = currentModeLabel,
                fallbackSkipPermissions = skipApprovalsEnabled || target.skipPermissionsEnabled,
                fallbackAgentDisplayName = target.agentDisplayName,
            )
            is FastPathTargetSelection.PlannerChat -> NativeDisclosureBuilder.buildPlannerChatDisclosures(
                chat = plannerMetadata,
                attachedDocWorkspace = attachedDocWorkspace,
                fallbackSkipToolApprovals = skipApprovalsEnabled || target.skipToolApprovalsEnabled,
            )
            else -> emptyList()
        }
    }

    fun pillSummary(
        isLocked: Boolean,
        target: FastPathTargetSelection?,
        sessionMetadata: NativeChatSessionMetadata?,
        effectiveModeId: String?,
        currentModeLabel: String?,
        plannerMetadata: NativeChatPlannerMetadata?,
        attachedDocWorkspace: NativeChatAttachedDocWorkspace?,
        skipApprovalsEnabled: Boolean = false,
    ): NativeDisclosurePillSummary? {
        val items = buildStandingDisclosures(
            isLocked = isLocked,
            target = target,
            sessionMetadata = sessionMetadata,
            effectiveModeId = effectiveModeId,
            currentModeLabel = currentModeLabel,
            plannerMetadata = plannerMetadata,
            attachedDocWorkspace = attachedDocWorkspace,
            skipApprovalsEnabled = skipApprovalsEnabled,
        )
        return NativeDisclosureBuilder.pillSummary(items)
    }
}

// ---- 7. Request Builders, Decoders & Same-Origin Tier 2 Client ----

object NativeNotesTier2RequestBuilder {
    private val json = Json { ignoreUnknownKeys = true }

    private fun normalizeBase(baseUrlString: String): String? = try {
        ServerURLNormalizer.normalize(baseUrlString)
    } catch (_: Exception) {
        null
    }

    private fun vaultPrefix(hostId: String?, vaultId: String): String? {
        if (!NativeChromeValidator.isValidOpaqueId(vaultId)) return null
        val host = CaptureRequestBuilder.hostPrefix(hostId)
        val encVault = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        return "$host/api/notes/vaults/$encVault"
    }

    private fun docWorkspacePrefix(hostId: String?, vaultId: String): String? {
        if (!NativeChromeValidator.isValidOpaqueId(vaultId)) return null
        val host = CaptureRequestBuilder.hostPrefix(hostId)
        val encId = AttentionInboxRequestBuilder.encodeSegment(vaultId)
        return "$host/api/doc-workspaces/$encId"
    }

    fun translateRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        text: String,
        targetLanguage: String,
        context: NativeNoteTranslateContext?,
        cookieHeader: String,
    ): HttpRequest? {
        val base = normalizeBase(baseUrlString) ?: return null
        val prefix = vaultPrefix(hostId, vaultId) ?: return null
        val trimmed = text.trim().take(NativeTranslateCatalog.MAX_TEXT_CHARS)
        if (trimmed.isEmpty()) return null
        val canonicalLang = NativeTranslateCatalog.canonicalCode(targetLanguage) ?: NativeTranslateCatalog.DEFAULT_TARGET_CODE

        val bodyObj = buildJsonObject {
            put("text", trimmed)
            put("targetLanguage", canonicalLang)
            val title = context?.articleTitle?.trim()?.take(NativeTranslateCatalog.MAX_TITLE_CHARS)?.takeIf { it.isNotEmpty() }
            val heading = context?.sectionHeading?.trim()?.take(NativeTranslateCatalog.MAX_TITLE_CHARS)?.takeIf { it.isNotEmpty() }
            val surrounding = context?.surroundingText?.trim()?.take(NativeTranslateCatalog.MAX_CONTEXT_CHARS)?.takeIf { it.isNotEmpty() }
            if (title != null || heading != null || surrounding != null) {
                put(
                    "context",
                    buildJsonObject {
                        if (title != null) put("articleTitle", title)
                        if (heading != null) put("sectionHeading", heading)
                        if (surrounding != null) put("surroundingText", surrounding)
                    },
                )
            }
        }
        return HttpRequest(
            url = "$base$prefix/translate",
            method = "POST",
            headers = mapOf(
                "Accept" to "text/event-stream",
                "Content-Type" to "application/json",
                "Cookie" to cookieHeader,
            ),
            body = bodyObj.toString().toByteArray(Charsets.UTF_8),
        )
    }

    fun learningStatusRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        notePath: String,
        asOfDate: String,
        cookieHeader: String,
    ): HttpRequest? {
        val base = normalizeBase(baseUrlString) ?: return null
        val prefix = vaultPrefix(hostId, vaultId) ?: return null
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(notePath) ?: return null
        val encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanPath)
        val encAsOf = AttentionInboxRequestBuilder.encodeQueryValue(asOfDate)
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = base,
            path = "$prefix/learning/status?path=$encPath&asOf=$encAsOf",
            cookieHeader = cookieHeader,
        )
    }

    fun patchMasteryRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        path: String,
        mastery: Int,
        lastReviewed: String?,
        nextReview: String?,
        baseVersion: String?,
        cookieHeader: String,
    ): HttpRequest? {
        val base = normalizeBase(baseUrlString) ?: return null
        val prefix = vaultPrefix(hostId, vaultId) ?: return null
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return null
        val bodyObj = buildJsonObject {
            put("path", cleanPath)
            put("mastery", mastery.coerceIn(0, 4))
            if (!lastReviewed.isNullOrBlank()) put("lastReviewed", lastReviewed)
            if (!nextReview.isNullOrBlank()) put("nextReview", nextReview)
            if (!baseVersion.isNullOrBlank()) put("baseVersion", baseVersion)
        }
        return HttpRequest(
            url = "$base$prefix/learning/mastery",
            method = "PATCH",
            headers = mapOf(
                "Accept" to "application/json",
                "Content-Type" to "application/json",
                "Cookie" to cookieHeader,
            ),
            body = bodyObj.toString().toByteArray(Charsets.UTF_8),
        )
    }

    fun vaultHealthRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        limit: Int = 100,
        cookieHeader: String,
    ): HttpRequest? {
        val base = normalizeBase(baseUrlString) ?: return null
        val prefix = vaultPrefix(hostId, vaultId) ?: return null
        val clamped = limit.coerceIn(10, 500)
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = base,
            path = "$prefix/health?limit=$clamped",
            cookieHeader = cookieHeader,
        )
    }

    fun listFileVersionsRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        path: String,
        cookieHeader: String,
    ): HttpRequest? {
        val base = normalizeBase(baseUrlString) ?: return null
        val prefix = docWorkspacePrefix(hostId, vaultId) ?: return null
        val cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) ?: return null
        val encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanPath)
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = base,
            path = "$prefix/files/versions?path=$encPath",
            cookieHeader = cookieHeader,
        )
    }

    fun compareFileVersionsRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        beforeVersionId: String?,
        afterVersionId: String,
        cookieHeader: String,
    ): HttpRequest? {
        val base = normalizeBase(baseUrlString) ?: return null
        val prefix = docWorkspacePrefix(hostId, vaultId) ?: return null
        if (!NativeChromeValidator.isValidOpaqueId(afterVersionId)) return null
        val encAfter = AttentionInboxRequestBuilder.encodeQueryValue(afterVersionId)
        val encBefore = beforeVersionId?.takeIf { NativeChromeValidator.isValidOpaqueId(it) }
            ?.let { AttentionInboxRequestBuilder.encodeQueryValue(it) }
            ?: encAfter
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = base,
            path = "$prefix/versions/compare?before=$encBefore&after=$encAfter",
            cookieHeader = cookieHeader,
        )
    }

    fun restoreFileVersionRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        versionId: String,
        target: String = "version",
        cookieHeader: String,
    ): HttpRequest? {
        val base = normalizeBase(baseUrlString) ?: return null
        val prefix = docWorkspacePrefix(hostId, vaultId) ?: return null
        if (!NativeChromeValidator.isValidOpaqueId(versionId)) return null
        val encVer = AttentionInboxRequestBuilder.encodeSegment(versionId)
        val safeTarget = if (target == "previous") "previous" else "version"
        val bodyObj = buildJsonObject { put("target", safeTarget) }
        return HttpRequest(
            url = "$base$prefix/versions/$encVer/restore",
            method = "POST",
            headers = mapOf(
                "Accept" to "application/json",
                "Content-Type" to "application/json",
                "Cookie" to cookieHeader,
            ),
            body = bodyObj.toString().toByteArray(Charsets.UTF_8),
        )
    }

    fun getVaultDetailRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        cookieHeader: String,
    ): HttpRequest? {
        val base = normalizeBase(baseUrlString) ?: return null
        val prefix = vaultPrefix(hostId, vaultId) ?: return null
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = base,
            path = prefix,
            cookieHeader = cookieHeader,
        )
    }

    fun patchVaultSettingsRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        patch: NativeVaultSettingsPatch,
        cookieHeader: String,
    ): HttpRequest? {
        val base = normalizeBase(baseUrlString) ?: return null
        val prefix = vaultPrefix(hostId, vaultId) ?: return null
        val bodyObj = buildJsonObject {
            patch.name?.trim()?.takeIf { it.isNotEmpty() }?.let { put("name", it) }
            patch.inboxDir?.trim()?.takeIf { it.isNotEmpty() }?.let { put("inboxDir", it) }
            patch.indexMode?.let { put("indexMode", it.wireValue) }
            patch.autoApproveEdits?.let { put("autoApproveEdits", it) }
            patch.syncPaused?.let { put("syncPaused", it) }
            patch.syncIntervalSeconds?.let { put("syncIntervalSeconds", it.coerceAtLeast(0)) }
        }
        return HttpRequest(
            url = "$base$prefix",
            method = "PATCH",
            headers = mapOf(
                "Accept" to "application/json",
                "Content-Type" to "application/json",
                "Cookie" to cookieHeader,
            ),
            body = bodyObj.toString().toByteArray(Charsets.UTF_8),
        )
    }

    fun getVaultConfigRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        cookieHeader: String,
    ): HttpRequest? {
        val base = normalizeBase(baseUrlString) ?: return null
        val prefix = vaultPrefix(hostId, vaultId) ?: return null
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = base,
            path = "$prefix/config",
            cookieHeader = cookieHeader,
        )
    }

    fun patchVaultConfigRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        baseVersion: String?,
        patch: NativeVaultKnowledgeConfigPatch,
        cookieHeader: String,
    ): HttpRequest? {
        val base = normalizeBase(baseUrlString) ?: return null
        val prefix = vaultPrefix(hostId, vaultId) ?: return null
        val bodyObj = buildJsonObject {
            if (!baseVersion.isNullOrBlank()) put("baseVersion", baseVersion)
            put(
                "patch",
                buildJsonObject {
                    put(
                        "knowledge",
                        buildJsonObject {
                            patch.enabled?.let { put("enabled", it) }
                            patch.staleDays?.let { put("staleDays", it.coerceIn(1, 3650)) }
                            patch.folders?.let { f ->
                                put(
                                    "folders",
                                    buildJsonObject {
                                        put("raw", f.raw.trim())
                                        put("wiki", f.wiki.trim())
                                        put("learn", f.learn.trim())
                                        put("outputs", f.outputs.trim())
                                    },
                                )
                            }
                        },
                    )
                },
            )
        }
        return HttpRequest(
            url = "$base$prefix/config",
            method = "PATCH",
            headers = mapOf(
                "Accept" to "application/json",
                "Content-Type" to "application/json",
                "Cookie" to cookieHeader,
            ),
            body = bodyObj.toString().toByteArray(Charsets.UTF_8),
        )
    }

    fun retryIndexRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        cookieHeader: String,
    ): HttpRequest? {
        val base = normalizeBase(baseUrlString) ?: return null
        val prefix = vaultPrefix(hostId, vaultId) ?: return null
        return HttpRequest(
            url = "$base$prefix/index/retry",
            method = "POST",
            headers = mapOf(
                "Accept" to "application/json",
                "Content-Type" to "application/json",
                "Cookie" to cookieHeader,
            ),
            body = "{}".toByteArray(Charsets.UTF_8),
        )
    }

    fun rescanVaultRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        cookieHeader: String,
    ): HttpRequest? {
        val base = normalizeBase(baseUrlString) ?: return null
        val prefix = vaultPrefix(hostId, vaultId) ?: return null
        return HttpRequest(
            url = "$base$prefix/rescan",
            method = "POST",
            headers = mapOf(
                "Accept" to "application/json",
                "Content-Type" to "application/json",
                "Cookie" to cookieHeader,
            ),
            body = "{}".toByteArray(Charsets.UTF_8),
        )
    }

    fun listVaultChatsRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        cookieHeader: String,
    ): HttpRequest? {
        val base = normalizeBase(baseUrlString) ?: return null
        val prefix = vaultPrefix(hostId, vaultId) ?: return null
        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = base,
            path = "$prefix/chats",
            cookieHeader = cookieHeader,
        )
    }

    fun createVaultPlannerChatRequest(
        baseUrlString: String,
        hostId: String?,
        vaultId: String,
        cookieHeader: String,
    ): HttpRequest? {
        val base = normalizeBase(baseUrlString) ?: return null
        if (!NativeChromeValidator.isValidOpaqueId(vaultId)) return null
        val host = CaptureRequestBuilder.hostPrefix(hostId)
        val bodyObj = buildJsonObject { put("docWorkspaceId", vaultId) }
        return HttpRequest(
            url = "$base$host/api/planner/chats",
            method = "POST",
            headers = mapOf(
                "Accept" to "application/json",
                "Content-Type" to "application/json",
                "Cookie" to cookieHeader,
            ),
            body = bodyObj.toString().toByteArray(Charsets.UTF_8),
        )
    }
}

// ---- Wire DTOs & Decoder ----

@Serializable
private data class Tier2PrereqDto(
    val target: String = "",
    val resolvedPath: String? = null,
    val title: String = "",
    val mastery: Int? = null,
    val met: Boolean = false,
)

@Serializable
private data class Tier2LinkedNoteDto(
    val path: String = "",
    val title: String = "",
    val docType: String? = null,
    val lastVerified: String? = null,
)

@Serializable
private data class Tier2LearningNoteContextDto(
    val path: String = "",
    val title: String = "",
    val docType: String? = null,
    val track: String? = null,
    val trackTitle: String? = null,
    val order: Int? = null,
    val mastery: Int? = null,
    val lastReviewed: String? = null,
    val nextReview: String? = null,
    val due: Boolean = false,
    val overdueDays: Int = 0,
    val unlocked: Boolean = true,
    val prereqs: List<Tier2PrereqDto> = emptyList(),
    val dependentLessons: List<Tier2LinkedNoteDto> = emptyList(),
    val referencingPages: List<Tier2LinkedNoteDto> = emptyList(),
    val referencedLessons: List<Tier2PrereqDto> = emptyList(),
)

@Serializable
private data class Tier2LearningStatusEnvelopeDto(
    val noteContext: Tier2LearningNoteContextDto? = null,
)

@Serializable
private data class Tier2MasteryPatchResponseDto(
    val path: String = "",
    val version: String = "",
    val mastery: Int = 0,
    val lastReviewed: String? = null,
    val nextReview: String? = null,
)

@Serializable
private data class Tier2HealthStatsDto(
    val totalNotes: Int = 0,
    val unresolvedLinkCount: Int = 0,
    val orphanCount: Int = 0,
    val deadEndCount: Int = 0,
    val staleCount: Int = 0,
    val uningestedRawCount: Int = 0,
)

@Serializable
private data class Tier2HealthUnresolvedDto(
    val sourcePath: String = "",
    val raw: String = "",
    val target: String = "",
    val line: Int = 1,
)

@Serializable
private data class Tier2HealthOrphanDto(
    val path: String = "",
    val title: String = "",
    val docType: String? = null,
    val lastVerified: String? = null,
)

@Serializable
private data class Tier2HealthStaleDto(
    val path: String = "",
    val title: String = "",
    val docType: String? = null,
    val lastVerified: String? = null,
    val ageDays: Int? = null,
    val reason: String = "stale",
)

@Serializable
private data class Tier2HealthRawDto(
    val path: String = "",
    val name: String = "",
    val size: Int = 0,
    val mtimeMs: Double = 0.0,
)

@Serializable
private data class Tier2HealthHubDto(
    val path: String = "",
    val title: String = "",
    val inboundCount: Int = 0,
)

@Serializable
private data class Tier2VaultHealthResponseDto(
    val generatedAt: Long = 0L,
    val staleDays: Int = 90,
    val stats: Tier2HealthStatsDto = Tier2HealthStatsDto(),
    val unresolvedLinks: List<Tier2HealthUnresolvedDto> = emptyList(),
    val orphans: List<Tier2HealthOrphanDto> = emptyList(),
    val deadEnds: List<Tier2HealthOrphanDto> = emptyList(),
    val staleNotes: List<Tier2HealthStaleDto> = emptyList(),
    val uningestedRaw: List<Tier2HealthRawDto> = emptyList(),
    val hubs: List<Tier2HealthHubDto> = emptyList(),
)

@Serializable
private data class Tier2DocFileVersionDto(
    val id: String = "",
    val relPath: String = "",
    val action: String = "edit",
    val sha256: String = "",
    val prevSha256: String? = null,
    val size: Int = 0,
    val actorKind: String = "user",
    val actorLabel: String? = null,
    val summary: String? = null,
    val createdAt: Long = 0L,
    val isCurrent: Boolean? = null,
)

@Serializable
private data class Tier2DocFileVersionsResponseDto(
    val relPath: String = "",
    val currentSha256: String? = null,
    val versions: List<Tier2DocFileVersionDto> = emptyList(),
)

@Serializable
private data class Tier2DocDiffLineDto(
    val type: String = "context",
    val text: String = "",
    val oldLine: Int? = null,
    val newLine: Int? = null,
)

@Serializable
private data class Tier2DocDiffSummaryDto(
    val addedLines: Int = 0,
    val removedLines: Int = 0,
)

@Serializable
private data class Tier2DocCompareResponseDto(
    val relPath: String = "",
    val fromVersionId: String? = null,
    val toVersionId: String? = null,
    val kind: String = "text",
    val truncated: Boolean = false,
    val summary: Tier2DocDiffSummaryDto? = null,
    val diffLines: List<Tier2DocDiffLineDto> = emptyList(),
    val reason: String? = null,
)

@Serializable
private data class Tier2DocRestoreResponseDto(
    val ok: Boolean = true,
    val version: Tier2DocFileVersionDto? = null,
    val versionId: String? = null,
    val relPath: String? = null,
)

@Serializable
private data class Tier2IndexStatusDto(
    val mode: String? = null,
    val state: String = "idle",
    val totalFiles: Int = 0,
    val indexedFiles: Int = 0,
    val totalChunks: Int = 0,
    val lastError: String? = null,
    val model: String? = null,
)

@Serializable
private data class Tier2VaultSyncStatusDto(
    val state: String? = null,
    val paused: Boolean? = null,
    val intervalSeconds: Int? = null,
    val hasRemote: Boolean? = null,
    val remoteName: String? = null,
    val upstreamRef: String? = null,
    val ahead: Int? = null,
    val behind: Int? = null,
    val dirtyCount: Int? = null,
    val lastSyncAt: Long? = null,
    val lastAttemptAt: Long? = null,
    val lastError: String? = null,
    val waitingForTurn: Boolean? = null,
)

@Serializable
private data class Tier2VaultInfoDto(
    val id: String = "",
    val name: String = "",
    val rootDir: String = "",
    val inboxDir: String = "inbox",
    val indexMode: String? = null,
    val autoApproveEdits: Boolean = false,
    val isGitRepo: Boolean = false,
    val gitBranch: String? = null,
    val syncPaused: Boolean = false,
    val syncIntervalSeconds: Int = 300,
    val syncStatus: Tier2VaultSyncStatusDto? = null,
    val indexStatus: Tier2IndexStatusDto? = null,
)

@Serializable
private data class Tier2VaultInfoEnvelopeDto(
    val vault: Tier2VaultInfoDto? = null,
)

@Serializable
private data class Tier2KnowledgeFoldersDto(
    val raw: String = "raw",
    val wiki: String = "wiki",
    val learn: String = "learn",
    val outputs: String = "outputs",
)

@Serializable
private data class Tier2KnowledgeConfigDto(
    val enabled: Boolean = false,
    val staleDays: Int = 90,
    val folders: Tier2KnowledgeFoldersDto = Tier2KnowledgeFoldersDto(),
)

@Serializable
private data class Tier2VaultConfigBodyDto(
    val knowledge: Tier2KnowledgeConfigDto? = null,
)

@Serializable
private data class Tier2VaultConfigEnvelopeDto(
    val version: String? = null,
    val exists: Boolean = false,
    val readOnly: Boolean = false,
    val error: String? = null,
    val config: Tier2VaultConfigBodyDto? = null,
)

@Serializable
private data class Tier2VaultCodingChatDto(
    val sessionId: String = "",
    val id: String = "",
    val title: String = "",
    val agentType: String = "claude",
    val agentDisplayName: String = "",
    val status: String = "stopped",
    val cwd: String? = null,
    val lastActivityAt: Long? = null,
    val awaitingApproval: Boolean = false,
)

@Serializable
private data class Tier2VaultPlannerChatDto(
    val id: String = "",
    val chatId: String = "",
    val title: String = "Vault Chat",
    val status: String = "idle",
    val updatedAt: Long? = null,
    val awaitingApproval: Boolean = false,
)

@Serializable
private data class Tier2VaultChatsResponseDto(
    val vaultId: String = "",
    val codingChats: List<Tier2VaultCodingChatDto> = emptyList(),
    val plannerChats: List<Tier2VaultPlannerChatDto> = emptyList(),
)

@Serializable
private data class Tier2CreatePlannerChatEnvelopeDto(
    val chat: Tier2VaultPlannerChatDto? = null,
    val id: String? = null,
    val title: String? = null,
)

@Serializable
internal data class Tier2ErrorEnvelopeDto(
    val error: Body? = null,
) {
    @Serializable
    data class Conflict(
        val currentVersion: String? = null,
        val actorLabel: String? = null,
    )

    @Serializable
    data class Body(
        val code: String? = null,
        val message: String? = null,
        val conflict: Conflict? = null,
    )
}

object NativeNotesTier2Decoder {
    private val json = Json { ignoreUnknownKeys = true }

    fun decodeLearningContext(body: String): NativeLearningNoteContext? {
        val env = try {
            json.decodeFromString<Tier2LearningStatusEnvelopeDto>(body)
        } catch (_: Exception) {
            return null
        }
        val nc = env.noteContext ?: return null
        if (nc.path.isBlank()) return null
        return NativeLearningNoteContext(
            path = nc.path,
            title = nc.title.ifBlank { NativeNotesPathPolicy.displayTitle(nc.path) },
            docType = nc.docType,
            track = nc.track,
            trackTitle = nc.trackTitle,
            order = nc.order,
            mastery = nc.mastery,
            lastReviewed = nc.lastReviewed,
            nextReview = nc.nextReview,
            due = nc.due,
            overdueDays = nc.overdueDays,
            unlocked = nc.unlocked,
            prereqs = nc.prereqs.map {
                StudyCardPrereq(
                    target = it.target,
                    resolvedPath = it.resolvedPath,
                    title = it.title.ifBlank { it.target },
                    mastery = it.mastery,
                    met = it.met,
                )
            },
            dependentLessons = nc.dependentLessons.map {
                NativeLearningLinkedNoteSummary(it.path, it.title.ifBlank { NativeNotesPathPolicy.displayTitle(it.path) }, it.docType, it.lastVerified)
            },
            referencingPages = nc.referencingPages.map {
                NativeLearningLinkedNoteSummary(it.path, it.title.ifBlank { NativeNotesPathPolicy.displayTitle(it.path) }, it.docType, it.lastVerified)
            },
            referencedLessons = nc.referencedLessons.map {
                StudyCardPrereq(
                    target = it.target,
                    resolvedPath = it.resolvedPath,
                    title = it.title.ifBlank { it.target },
                    mastery = it.mastery,
                    met = it.met,
                )
            },
        )
    }

    fun decodeMasteryPatch(body: String): NativeMasteryUpdateResult? {
        val dto = try {
            json.decodeFromString<Tier2MasteryPatchResponseDto>(body)
        } catch (_: Exception) {
            return null
        }
        if (dto.path.isBlank() || dto.version.isBlank()) return null
        return NativeMasteryUpdateResult(
            path = dto.path,
            version = dto.version,
            mastery = dto.mastery,
            lastReviewed = dto.lastReviewed,
            nextReview = dto.nextReview,
        )
    }

    fun decodeVaultHealth(body: String): NativeVaultHealthSnapshot? {
        val dto = try {
            json.decodeFromString<Tier2VaultHealthResponseDto>(body)
        } catch (_: Exception) {
            return null
        }
        return NativeVaultHealthSnapshot(
            generatedAt = dto.generatedAt,
            staleDays = dto.staleDays,
            stats = NativeVaultHealthStats(
                totalNotes = dto.stats.totalNotes,
                unresolvedLinkCount = dto.stats.unresolvedLinkCount,
                orphanCount = dto.stats.orphanCount,
                deadEndCount = dto.stats.deadEndCount,
                staleCount = dto.stats.staleCount,
                uningestedRawCount = dto.stats.uningestedRawCount,
            ),
            unresolvedLinks = dto.unresolvedLinks.map {
                NativeVaultHealthUnresolvedLink(it.sourcePath, it.raw, it.target, it.line)
            },
            orphans = dto.orphans.map {
                NativeVaultHealthOrphanItem(it.path, it.title.ifBlank { NativeNotesPathPolicy.displayTitle(it.path) }, it.docType, it.lastVerified)
            },
            deadEnds = dto.deadEnds.map {
                NativeVaultHealthOrphanItem(it.path, it.title.ifBlank { NativeNotesPathPolicy.displayTitle(it.path) }, it.docType, it.lastVerified)
            },
            staleNotes = dto.staleNotes.map {
                NativeVaultHealthStaleItem(it.path, it.title.ifBlank { NativeNotesPathPolicy.displayTitle(it.path) }, it.docType, it.lastVerified, it.ageDays, it.reason)
            },
            uningestedRaw = dto.uningestedRaw.map {
                NativeVaultHealthRawItem(it.path, it.name.ifBlank { it.path.substringAfterLast('/') }, it.size, it.mtimeMs)
            },
            hubs = dto.hubs.map {
                NativeVaultHealthHubItem(it.path, it.title.ifBlank { NativeNotesPathPolicy.displayTitle(it.path) }, it.inboundCount)
            },
        )
    }

    fun decodeFileVersions(body: String): NativeDocFileVersionsSnapshot? {
        val dto = try {
            json.decodeFromString<Tier2DocFileVersionsResponseDto>(body)
        } catch (_: Exception) {
            return null
        }
        return NativeDocFileVersionsSnapshot(
            relPath = dto.relPath,
            currentSha256 = dto.currentSha256,
            versions = dto.versions.mapIndexed { idx, v ->
                NativeDocFileVersion(
                    id = v.id,
                    relPath = v.relPath.ifBlank { dto.relPath },
                    action = v.action,
                    sha256 = v.sha256,
                    prevSha256 = v.prevSha256,
                    size = v.size,
                    actorKind = v.actorKind,
                    actorLabel = v.actorLabel,
                    summary = v.summary,
                    createdAt = v.createdAt,
                    isCurrent = v.isCurrent ?: (idx == 0 && dto.currentSha256 != null && v.sha256 == dto.currentSha256),
                )
            },
        )
    }

    fun decodeVersionCompare(body: String): NativeDocVersionCompareSnapshot? {
        val dto = try {
            json.decodeFromString<Tier2DocCompareResponseDto>(body)
        } catch (_: Exception) {
            return null
        }
        val lines = dto.diffLines.map {
            NativeDocVersionDiffLine(
                type = NativeDocVersionDiffLineType.fromWire(it.type),
                text = it.text,
                oldLine = it.oldLine,
                newLine = it.newLine,
            )
        }
        return NativeDocVersionCompareSnapshot(
            relPath = dto.relPath,
            fromVersionId = dto.fromVersionId,
            toVersionId = dto.toVersionId,
            kind = dto.kind,
            truncated = dto.truncated,
            addedLines = dto.summary?.addedLines ?: lines.count { it.type == NativeDocVersionDiffLineType.ADD },
            removedLines = dto.summary?.removedLines ?: lines.count { it.type == NativeDocVersionDiffLineType.DEL },
            diffLines = lines,
            binaryReason = dto.reason,
        )
    }

    fun decodeRestoreResult(body: String): NativeDocRestoreVersionResult? {
        val dto = try {
            json.decodeFromString<Tier2DocRestoreResponseDto>(body)
        } catch (_: Exception) {
            return null
        }
        return NativeDocRestoreVersionResult(
            ok = dto.ok,
            versionId = dto.version?.id ?: dto.versionId,
            relPath = dto.version?.relPath ?: dto.relPath,
        )
    }

    fun decodeVaultSettingsDetail(body: String): NativeVaultSettingsDetail? {
        val dto = try {
            val env = json.decodeFromString<Tier2VaultInfoEnvelopeDto>(body)
            env.vault ?: json.decodeFromString<Tier2VaultInfoDto>(body)
        } catch (_: Exception) {
            return null
        }
        if (dto.id.isBlank()) return null
        val syncStatus = dto.syncStatus?.let { s ->
            NativeVaultSyncStatus(
                state = NativeVaultSyncState.fromWire(s.state),
                paused = s.paused ?: dto.syncPaused,
                intervalSeconds = s.intervalSeconds ?: dto.syncIntervalSeconds,
                hasRemote = s.hasRemote ?: true,
                remoteName = s.remoteName,
                upstreamRef = s.upstreamRef,
                ahead = s.ahead ?: 0,
                behind = s.behind ?: 0,
                dirtyCount = s.dirtyCount ?: 0,
                lastSyncAt = s.lastSyncAt,
                lastAttemptAt = s.lastAttemptAt,
                lastError = s.lastError,
                waitingForTurn = s.waitingForTurn ?: false,
            )
        }
        val indexStatus = dto.indexStatus?.let { idx ->
            NativeVaultIndexStatus(
                mode = NativeVaultIndexMode.fromWire(idx.mode ?: dto.indexMode),
                state = idx.state,
                totalFiles = idx.totalFiles,
                indexedFiles = idx.indexedFiles,
                totalChunks = idx.totalChunks,
                lastError = idx.lastError,
                model = idx.model,
            )
        }
        return NativeVaultSettingsDetail(
            id = dto.id,
            name = dto.name,
            rootDir = dto.rootDir,
            inboxDir = dto.inboxDir,
            indexMode = NativeVaultIndexMode.fromWire(dto.indexMode),
            autoApproveEdits = dto.autoApproveEdits,
            isGitRepo = dto.isGitRepo,
            gitBranch = dto.gitBranch,
            syncPaused = dto.syncPaused,
            syncIntervalSeconds = dto.syncIntervalSeconds,
            syncStatus = syncStatus,
            indexStatus = indexStatus,
        )
    }

    fun decodeVaultConfig(body: String): NativeVaultConfigSnapshot? {
        val dto = try {
            json.decodeFromString<Tier2VaultConfigEnvelopeDto>(body)
        } catch (_: Exception) {
            return null
        }
        val k = dto.config?.knowledge
        val folders = k?.folders?.let {
            NativeVaultKnowledgeFolders(it.raw, it.wiki, it.learn, it.outputs)
        } ?: NativeVaultKnowledgeFolders.DEFAULTS
        return NativeVaultConfigSnapshot(
            version = dto.version,
            exists = dto.exists,
            readOnly = dto.readOnly,
            error = dto.error,
            knowledge = NativeVaultKnowledgeConfig(
                enabled = k?.enabled ?: false,
                staleDays = k?.staleDays ?: 90,
                folders = folders,
            ),
        )
    }

    fun decodeVaultChats(body: String, fallbackVaultId: String): NativeVaultChatsSnapshot? {
        val dto = try {
            json.decodeFromString<Tier2VaultChatsResponseDto>(body)
        } catch (_: Exception) {
            return null
        }
        return NativeVaultChatsSnapshot(
            vaultId = dto.vaultId.ifBlank { fallbackVaultId },
            codingChats = dto.codingChats.mapNotNull { c ->
                val sid = c.sessionId.ifBlank { c.id }
                if (sid.isBlank()) null
                else NativeVaultCodingChatItem(
                    sessionId = sid,
                    title = c.title.ifBlank { c.agentDisplayName.ifBlank { c.agentType } },
                    agentType = c.agentType,
                    agentDisplayName = c.agentDisplayName.ifBlank { c.agentType },
                    status = c.status,
                    cwd = c.cwd,
                    lastActivityAt = c.lastActivityAt,
                    awaitingApproval = c.awaitingApproval,
                )
            },
            plannerChats = dto.plannerChats.mapNotNull { p ->
                val cid = p.id.ifBlank { p.chatId }
                if (cid.isBlank()) null
                else NativeVaultPlannerChatItem(
                    chatId = cid,
                    title = p.title.ifBlank { "Vault Chat" },
                    status = p.status,
                    updatedAt = p.updatedAt,
                    awaitingApproval = p.awaitingApproval,
                )
            },
        )
    }

    fun decodeCreatedPlannerChat(body: String): NativeVaultPlannerChatItem? {
        val dto = try {
            json.decodeFromString<Tier2CreatePlannerChatEnvelopeDto>(body)
        } catch (_: Exception) {
            return null
        }
        val nested = dto.chat
        val id = nested?.id?.ifBlank { nested.chatId } ?: dto.id ?: return null
        if (id.isBlank()) return null
        return NativeVaultPlannerChatItem(
            chatId = id,
            title = nested?.title?.ifBlank { "Vault Chat" } ?: dto.title?.ifBlank { "Vault Chat" } ?: "Vault Chat",
            status = nested?.status ?: "idle",
            updatedAt = nested?.updatedAt,
            awaitingApproval = nested?.awaitingApproval ?: false,
        )
    }

    internal fun parseErrorEnvelope(body: ByteArray): Tier2ErrorEnvelopeDto? = try {
        json.decodeFromString<Tier2ErrorEnvelopeDto>(body.toString(Charsets.UTF_8))
    } catch (_: Exception) {
        null
    }
}

// ---- Service Interface & Authenticated Client ----

interface NativeNotesTier2Service {
    suspend fun streamTranslate(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
        text: String,
        targetLanguage: String,
        context: NativeNoteTranslateContext?,
        onEvent: (NativeNoteTranslateSseEvent) -> Unit,
    )

    suspend fun fetchNoteLearningContext(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
        notePath: String,
        asOfDate: String,
    ): NativeLearningNoteContext?

    suspend fun updateNoteMastery(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
        path: String,
        mastery: Int,
        lastReviewed: String?,
        nextReview: String?,
        baseVersion: String?,
    ): NativeMasteryUpdateOutcome

    suspend fun fetchVaultHealth(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
        limit: Int = 100,
    ): NativeVaultHealthSnapshot

    suspend fun listFileVersions(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
        path: String,
    ): NativeDocFileVersionsSnapshot

    suspend fun compareFileVersions(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
        beforeVersionId: String?,
        afterVersionId: String,
    ): NativeDocVersionCompareSnapshot

    suspend fun restoreFileVersion(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
        versionId: String,
        target: String = "version",
    ): NativeDocRestoreVersionResult

    suspend fun fetchVaultSettingsDetail(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
    ): NativeVaultSettingsDetail

    suspend fun patchVaultSettings(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
        patch: NativeVaultSettingsPatch,
    ): NativeVaultSettingsDetail

    suspend fun fetchVaultConfig(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
    ): NativeVaultConfigSnapshot

    suspend fun patchVaultKnowledgeConfig(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
        baseVersion: String?,
        patch: NativeVaultKnowledgeConfigPatch,
    ): NativeVaultConfigSnapshot

    suspend fun retryVaultIndexing(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
    ): NativeVaultSettingsDetail

    suspend fun rescanVault(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
    )

    suspend fun fetchVaultChats(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
    ): NativeVaultChatsSnapshot

    suspend fun createVaultPlannerChat(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
    ): NativeVaultPlannerChatItem
}

class NativeNotesTier2Client(
    private val transport: HttpTransport,
    private val sseTransport: HeadlessHttpTransport?,
    private val cookieHeaderProvider: (Origin) -> String?,
) : NativeNotesTier2Service {

    override suspend fun streamTranslate(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
        text: String,
        targetLanguage: String,
        context: NativeNoteTranslateContext?,
        onEvent: (NativeNoteTranslateSseEvent) -> Unit,
    ) {
        val streamClient = sseTransport ?: throw NativeNotesError.Offline("Streaming SSE transport unavailable.")
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesTier2RequestBuilder.translateRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            text = text,
            targetLanguage = targetLanguage,
            context = context,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.ServerError(400, "Selected text is empty or invalid.")

        val statusCode = try {
            streamClient.streamSse(
                request = req,
                originGuard = guard,
                maxBytes = 512 * 1024,
                onLine = { rawLine ->
                    val trimmed = rawLine.trim()
                    if (trimmed.startsWith("data:")) {
                        val payload = trimmed.removePrefix("data:").trim()
                        if (payload.isNotEmpty()) {
                            NativeNoteTranslateParser.parseSseJsonPayload(payload)?.let(onEvent)
                        }
                    }
                    true
                },
            )
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: HeadlessClientError) {
            when (err) {
                HeadlessClientError.SignedOut -> throw NativeNotesError.Unauthorized
                HeadlessClientError.CrossOriginRedirectRefused -> throw NativeNotesError.CrossOriginRedirectRefused
                is HeadlessClientError.ServerError -> throw NativeNotesError.ServerError(err.statusCode, err.detail)
                else -> throw NativeNotesError.Offline(err.userMessage)
            }
        } catch (_: SameOriginRedirectException) {
            throw NativeNotesError.CrossOriginRedirectRefused
        } catch (err: Exception) {
            throw NativeNotesError.Offline(err.message ?: "Translation stream interrupted.")
        }

        if (statusCode == 401 || statusCode == 403) throw NativeNotesError.Unauthorized
        if (statusCode !in 200..299) {
            throw NativeNotesError.ServerError(statusCode, "Translation request failed (HTTP $statusCode).")
        }
    }

    override suspend fun fetchNoteLearningContext(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
        notePath: String,
        asOfDate: String,
    ): NativeLearningNoteContext? {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesTier2RequestBuilder.learningStatusRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            notePath = notePath,
            asOfDate = asOfDate,
            cookieHeader = cookie,
        ) ?: return null
        val resp = perform(req, guard)
        if (resp.statusCode == 404) return null
        checkStatus(resp)
        return NativeNotesTier2Decoder.decodeLearningContext(resp.body.toString(Charsets.UTF_8))
    }

    override suspend fun updateNoteMastery(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
        path: String,
        mastery: Int,
        lastReviewed: String?,
        nextReview: String?,
        baseVersion: String?,
    ): NativeMasteryUpdateOutcome {
        val (guard, cookie) = try {
            authContext(profile)
        } catch (err: NativeNotesError) {
            return if (err == NativeNotesError.Unauthorized) NativeMasteryUpdateOutcome.Unauthorized
            else NativeMasteryUpdateOutcome.Failed(err.userMessage)
        }
        val req = NativeNotesTier2RequestBuilder.patchMasteryRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            path = path,
            mastery = mastery,
            lastReviewed = lastReviewed,
            nextReview = nextReview,
            baseVersion = baseVersion,
            cookieHeader = cookie,
        ) ?: return NativeMasteryUpdateOutcome.Failed("Invalid note path.")
        val resp = try {
            perform(req, guard)
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeNotesError) {
            return NativeMasteryUpdateOutcome.Failed(err.userMessage)
        }
        if (resp.statusCode == 401 || resp.statusCode == 403) return NativeMasteryUpdateOutcome.Unauthorized
        if (resp.statusCode == 409) {
            val env = NativeNotesTier2Decoder.parseErrorEnvelope(resp.body)
            return NativeMasteryUpdateOutcome.VersionConflict(
                currentVersion = env?.error?.conflict?.currentVersion,
                actorLabel = env?.error?.conflict?.actorLabel,
                message = env?.error?.message ?: "Note changed on server — reload before updating mastery.",
            )
        }
        if (resp.statusCode !in 200..299) {
            val env = NativeNotesTier2Decoder.parseErrorEnvelope(resp.body)
            return NativeMasteryUpdateOutcome.Failed(env?.error?.message ?: "Could not update mastery (HTTP ${resp.statusCode}).")
        }
        val decoded = NativeNotesTier2Decoder.decodeMasteryPatch(resp.body.toString(Charsets.UTF_8))
            ?: return NativeMasteryUpdateOutcome.Failed("Unexpected mastery response.")
        return NativeMasteryUpdateOutcome.Updated(decoded)
    }

    override suspend fun fetchVaultHealth(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
        limit: Int,
    ): NativeVaultHealthSnapshot {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesTier2RequestBuilder.vaultHealthRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            limit = limit,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        return NativeNotesTier2Decoder.decodeVaultHealth(resp.body.toString(Charsets.UTF_8))
            ?: throw NativeNotesError.DecodingError("Could not decode vault health diagnostics.")
    }

    override suspend fun listFileVersions(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
        path: String,
    ): NativeDocFileVersionsSnapshot {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesTier2RequestBuilder.listFileVersionsRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            path = path,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.ForbiddenPath(path)
        val resp = perform(req, guard)
        checkStatus(resp)
        return NativeNotesTier2Decoder.decodeFileVersions(resp.body.toString(Charsets.UTF_8))
            ?: throw NativeNotesError.DecodingError("Could not decode file versions.")
    }

    override suspend fun compareFileVersions(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
        beforeVersionId: String?,
        afterVersionId: String,
    ): NativeDocVersionCompareSnapshot {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesTier2RequestBuilder.compareFileVersionsRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            beforeVersionId = beforeVersionId,
            afterVersionId = afterVersionId,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        return NativeNotesTier2Decoder.decodeVersionCompare(resp.body.toString(Charsets.UTF_8))
            ?: throw NativeNotesError.DecodingError("Could not decode version comparison.")
    }

    override suspend fun restoreFileVersion(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
        versionId: String,
        target: String,
    ): NativeDocRestoreVersionResult {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesTier2RequestBuilder.restoreFileVersionRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            versionId = versionId,
            target = target,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        return NativeNotesTier2Decoder.decodeRestoreResult(resp.body.toString(Charsets.UTF_8))
            ?: NativeDocRestoreVersionResult(ok = true, versionId = versionId, relPath = null)
    }

    override suspend fun fetchVaultSettingsDetail(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
    ): NativeVaultSettingsDetail {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesTier2RequestBuilder.getVaultDetailRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        return NativeNotesTier2Decoder.decodeVaultSettingsDetail(resp.body.toString(Charsets.UTF_8))
            ?: throw NativeNotesError.DecodingError("Could not decode vault settings.")
    }

    override suspend fun patchVaultSettings(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
        patch: NativeVaultSettingsPatch,
    ): NativeVaultSettingsDetail {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesTier2RequestBuilder.patchVaultSettingsRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            patch = patch,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        return NativeNotesTier2Decoder.decodeVaultSettingsDetail(resp.body.toString(Charsets.UTF_8))
            ?: throw NativeNotesError.DecodingError("Could not decode updated vault settings.")
    }

    override suspend fun fetchVaultConfig(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
    ): NativeVaultConfigSnapshot {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesTier2RequestBuilder.getVaultConfigRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        return NativeNotesTier2Decoder.decodeVaultConfig(resp.body.toString(Charsets.UTF_8))
            ?: throw NativeNotesError.DecodingError("Could not decode vault config.")
    }

    override suspend fun patchVaultKnowledgeConfig(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
        baseVersion: String?,
        patch: NativeVaultKnowledgeConfigPatch,
    ): NativeVaultConfigSnapshot {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesTier2RequestBuilder.patchVaultConfigRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            baseVersion = baseVersion,
            patch = patch,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        return NativeNotesTier2Decoder.decodeVaultConfig(resp.body.toString(Charsets.UTF_8))
            ?: throw NativeNotesError.DecodingError("Could not decode updated vault config.")
    }

    override suspend fun retryVaultIndexing(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
    ): NativeVaultSettingsDetail {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesTier2RequestBuilder.retryIndexRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        return NativeNotesTier2Decoder.decodeVaultSettingsDetail(resp.body.toString(Charsets.UTF_8))
            ?: fetchVaultSettingsDetail(profile, vaultId, hostId)
    }

    override suspend fun rescanVault(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
    ) {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesTier2RequestBuilder.rescanVaultRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
    }

    override suspend fun fetchVaultChats(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
    ): NativeVaultChatsSnapshot {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesTier2RequestBuilder.listVaultChatsRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        return NativeNotesTier2Decoder.decodeVaultChats(resp.body.toString(Charsets.UTF_8), vaultId)
            ?: NativeVaultChatsSnapshot(vaultId = vaultId)
    }

    override suspend fun createVaultPlannerChat(
        profile: ServerProfile,
        vaultId: String,
        hostId: String?,
    ): NativeVaultPlannerChatItem {
        val (guard, cookie) = authContext(profile)
        val req = NativeNotesTier2RequestBuilder.createVaultPlannerChatRequest(
            baseUrlString = profile.urlString,
            hostId = hostId,
            vaultId = vaultId,
            cookieHeader = cookie,
        ) ?: throw NativeNotesError.NotConfigured
        val resp = perform(req, guard)
        checkStatus(resp)
        return NativeNotesTier2Decoder.decodeCreatedPlannerChat(resp.body.toString(Charsets.UTF_8))
            ?: throw NativeNotesError.DecodingError("Could not decode created vault chat.")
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

    private fun checkStatus(resp: HttpResponse) {
        if (resp.statusCode == 401 || resp.statusCode == 403) throw NativeNotesError.Unauthorized
        if (resp.statusCode !in 200..299) {
            val env = NativeNotesTier2Decoder.parseErrorEnvelope(resp.body)
            val msg = env?.error?.message ?: "Server returned HTTP ${resp.statusCode}."
            if (resp.statusCode == 409) {
                throw NativeNotesError.VersionConflict(
                    currentVersion = env?.error?.conflict?.currentVersion,
                    actorLabel = env?.error?.conflict?.actorLabel,
                    detail = msg,
                )
            }
            throw NativeNotesError.ServerError(resp.statusCode, msg)
        }
    }
}
