package com.shifamily.pocketagent.core

import kotlinx.serialization.Serializable

// ---- Limits & Wire DTOs (PA-388, mirroring iOS GitDiffParser.swift / PA-362) ----

/**
 * Bounded parsing and prompt-formatting limits preventing pathological diffs from
 * exhausting memory or stalling the 120 Hz Compose diff viewer.
 */
data class GitDiffLimits(
    val maxFiles: Int = 200,
    val maxLinesPerFile: Int = 2_000,
    val maxTotalLines: Int = 10_000,
    val maxLineLengthChars: Int = 2_000,
    val maxSnippetChars: Int = 240,
    val maxAskAgentPromptChars: Int = 600,
) {
    val safeMaxFiles: Int = maxOf(1, maxFiles)
    val safeMaxLinesPerFile: Int = maxOf(1, maxLinesPerFile)
    val safeMaxTotalLines: Int = maxOf(1, maxTotalLines)
    val safeMaxLineLengthChars: Int = maxOf(16, maxLineLengthChars)
    val safeMaxSnippetChars: Int = maxOf(16, maxSnippetChars)
    val safeMaxAskAgentPromptChars: Int = maxOf(64, maxAskAgentPromptChars)

    companion object {
        val DEFAULT = GitDiffLimits()
    }
}

/** Wire status entry matching `SessionDiffFile` in `packages/protocol/src/session.ts`. */
@Serializable
data class SessionDiffStatusFileDto(
    val path: String,
    val oldPath: String? = null,
    val code: String = "",
    val status: String = "modified",
    val staged: Boolean = false,
    val unstaged: Boolean = false,
    val additions: Int? = null,
    val deletions: Int? = null,
    val binary: Boolean? = null,
)

/** Wire response matching `SessionDiffResponse` returned by `GET /api/sessions/:id/diff`. */
@Serializable
data class SessionDiffResponseDto(
    val cwd: String = "",
    val status: String = "",
    val files: List<SessionDiffStatusFileDto> = emptyList(),
    val diff: String = "",
    val truncated: Boolean = false,
)

// ---- Parsed Unified Diff Models ----

enum class GitDiffFileChangeKind(val badgeText: String) {
    MODIFIED("M"),
    ADDED("A"),
    DELETED("D"),
    RENAMED("R"),
    COPIED("C"),
    BINARY("BIN"),
    UNTRACKED("?"),
}

enum class GitDiffLineKind(val prefixSymbol: String) {
    CONTEXT(" "),
    ADDITION("+"),
    DELETION("-"),
    NO_NEWLINE("\\"),
}

data class GitDiffLine(
    val id: String,
    val kind: GitDiffLineKind,
    val oldLineNumber: Int?,
    val newLineNumber: Int?,
    val text: String,
    val truncatedLine: Boolean = false,
) {
    /** Best line number for "Ask Agent about this line" references (prefers new-file line). */
    val anchorLineNumber: Int?
        get() = newLineNumber ?: oldLineNumber

    val prefixSymbol: String
        get() = kind.prefixSymbol
}

/** Paired row for Tablet / unfolded Foldable side-by-side split diff rendering. */
data class GitDiffSideBySideRow(
    val id: String,
    val left: GitDiffLine?,
    val right: GitDiffLine?,
)

data class GitDiffHunk(
    val id: String,
    val fileId: String,
    val header: String,
    val oldStart: Int,
    val oldCount: Int,
    val newStart: Int,
    val newCount: Int,
    val sectionTitle: String? = null,
    val lines: List<GitDiffLine> = emptyList(),
) {
    /** Pairs contiguous deletion and addition runs into balanced side-by-side rows. */
    fun buildSideBySideRows(): List<GitDiffSideBySideRow> {
        val rows = ArrayList<GitDiffSideBySideRow>()
        var idx = 0
        var rowSeq = 0

        while (idx < lines.size) {
            val line = lines[idx]
            when (line.kind) {
                GitDiffLineKind.CONTEXT -> {
                    rows.add(GitDiffSideBySideRow(id = "$id:r$rowSeq", left = line, right = line))
                    rowSeq += 1
                    idx += 1
                }

                GitDiffLineKind.NO_NEWLINE -> {
                    rows.add(GitDiffSideBySideRow(id = "$id:r$rowSeq", left = line, right = null))
                    rowSeq += 1
                    idx += 1
                }

                GitDiffLineKind.DELETION,
                GitDiffLineKind.ADDITION,
                -> {
                    val deletions = ArrayList<GitDiffLine>()
                    val additions = ArrayList<GitDiffLine>()
                    while (idx < lines.size && lines[idx].kind == GitDiffLineKind.DELETION) {
                        deletions.add(lines[idx])
                        idx += 1
                    }
                    while (idx < lines.size && lines[idx].kind == GitDiffLineKind.ADDITION) {
                        additions.add(lines[idx])
                        idx += 1
                    }
                    val pairCount = maxOf(deletions.size, additions.size)
                    for (offset in 0 until pairCount) {
                        val left = deletions.getOrNull(offset)
                        val right = additions.getOrNull(offset)
                        rows.add(GitDiffSideBySideRow(id = "$id:r$rowSeq", left = left, right = right))
                        rowSeq += 1
                    }
                }
            }
        }
        return rows
    }
}

data class GitDiffFile(
    val id: String,
    val oldPath: String? = null,
    val newPath: String,
    val kind: GitDiffFileChangeKind,
    val isBinary: Boolean = false,
    val additions: Int = 0,
    val deletions: Int = 0,
    val hunks: List<GitDiffHunk> = emptyList(),
    val truncatedLines: Boolean = false,
) {
    val displayPath: String
        get() = if (!oldPath.isNullOrEmpty() && oldPath != newPath) {
            "$oldPath → $newPath"
        } else {
            newPath
        }
}

/** Flat reference to a single hunk inside a parsed [GitDiffDocument] for Next/Prev navigation. */
data class GitDiffHunkAnchor(
    val fileId: String,
    val filePath: String,
    val hunkId: String,
    val header: String,
) {
    val id: String get() = hunkId
}

data class GitDiffDocument(
    val files: List<GitDiffFile>,
    val totalAdditions: Int,
    val totalDeletions: Int,
    val totalHunks: Int,
    val wasTruncatedByServer: Boolean,
    val wasTruncatedByParser: Boolean,
    val truncationReason: String?,
) {
    val isTruncated: Boolean
        get() = wasTruncatedByServer || wasTruncatedByParser

    val hunkAnchors: List<GitDiffHunkAnchor>
        get() = files.flatMap { file ->
            file.hunks.map { hunk ->
                GitDiffHunkAnchor(
                    fileId = file.id,
                    filePath = file.newPath,
                    hunkId = hunk.id,
                    header = hunk.header,
                )
            }
        }

    companion object {
        val EMPTY = GitDiffDocument(
            files = emptyList(),
            totalAdditions = 0,
            totalDeletions = 0,
            totalHunks = 0,
            wasTruncatedByServer = false,
            wasTruncatedByParser = false,
            truncationReason = null,
        )
    }
}

// ---- Pure-Kotlin Unified Diff Parser ----

/**
 * Parses `git diff` unified output (and optional porcelain status entries) into
 * bounded, memory-safe structured models without spawning external processes.
 */
object GitDiffParser {
    private class FileBuilder(
        val index: Int,
        var oldPath: String?,
        var newPath: String,
    ) {
        var isNewFile = false
        var isDeletedFile = false
        var isRenamed = false
        var isCopied = false
        var isBinary = false
        var inBinaryPatch = false
        var additions = 0
        var deletions = 0
        var lineCount = 0
        var truncatedLines = false
        val hunks = ArrayList<HunkBuilder>()

        val fileId: String
            get() = "file:$index:$newPath"

        fun build(): GitDiffFile {
            val resolvedKind = when {
                isRenamed -> GitDiffFileChangeKind.RENAMED
                isCopied -> GitDiffFileChangeKind.COPIED
                isNewFile -> GitDiffFileChangeKind.ADDED
                isDeletedFile -> GitDiffFileChangeKind.DELETED
                isBinary -> GitDiffFileChangeKind.BINARY
                else -> GitDiffFileChangeKind.MODIFIED
            }
            val resolvedOldPath = if (resolvedKind == GitDiffFileChangeKind.RENAMED || resolvedKind == GitDiffFileChangeKind.COPIED) {
                oldPath
            } else {
                null
            }
            val id = fileId
            return GitDiffFile(
                id = id,
                oldPath = resolvedOldPath,
                newPath = newPath,
                kind = resolvedKind,
                isBinary = isBinary,
                additions = additions,
                deletions = deletions,
                hunks = hunks.map { it.build(id) },
                truncatedLines = truncatedLines,
            )
        }
    }

    private class HunkBuilder(
        val index: Int,
        val header: String,
        val oldStart: Int,
        val oldCount: Int,
        val newStart: Int,
        val newCount: Int,
        val sectionTitle: String?,
        var nextOldLine: Int,
        var nextNewLine: Int,
    ) {
        val lines = ArrayList<GitDiffLine>()

        fun build(fileId: String): GitDiffHunk = GitDiffHunk(
            id = "$fileId#h$index",
            fileId = fileId,
            header = header,
            oldStart = oldStart,
            oldCount = oldCount,
            newStart = newStart,
            newCount = newCount,
            sectionTitle = sectionTitle,
            lines = lines.toList(),
        )
    }

    fun parse(
        rawDiff: String,
        statusFiles: List<SessionDiffStatusFileDto> = emptyList(),
        serverTruncated: Boolean = false,
        limits: GitDiffLimits = GitDiffLimits.DEFAULT,
    ): GitDiffDocument {
        val normalized = rawDiff.replace("\r\n", "\n")
        val rawLines = if (normalized.isEmpty()) emptyList() else normalized.split('\n')

        val parsedFiles = ArrayList<GitDiffFile>()
        var currentFile: FileBuilder? = null
        var currentHunk: HunkBuilder? = null
        var totalLinesEmitted = 0
        var detectedServerTruncation = serverTruncated
        var truncatedByParser = false
        var truncationReason: String? = null

        fun finalizeCurrentHunk() {
            val hunk = currentHunk
            val file = currentFile
            if (hunk != null && file != null) {
                file.hunks.add(hunk)
            }
            currentHunk = null
        }

        fun finalizeCurrentFile() {
            finalizeCurrentHunk()
            val file = currentFile
            if (file != null) {
                parsedFiles.add(file.build())
                currentFile = null
            }
        }

        fun appendHunkLine(
            kind: GitDiffLineKind,
            oldNumber: Int?,
            newNumber: Int?,
            rawText: String,
        ) {
            val file = currentFile ?: return
            val hunk = currentHunk ?: return
            if (totalLinesEmitted >= limits.safeMaxTotalLines) {
                truncatedByParser = true
                file.truncatedLines = true
                if (truncationReason == null) {
                    truncationReason = "Reached ${limits.safeMaxTotalLines}-line diff viewer cap."
                }
                return
            }
            if (file.lineCount >= limits.safeMaxLinesPerFile) {
                truncatedByParser = true
                file.truncatedLines = true
                if (truncationReason == null) {
                    truncationReason = "Truncated large file at ${limits.safeMaxLinesPerFile} lines."
                }
                return
            }
            val (clampedText, lineClamped) = clampLineText(rawText, limits.safeMaxLineLengthChars)
            val lineId = "${file.fileId}#h${hunk.index}:l${hunk.lines.size}"
            hunk.lines.add(
                GitDiffLine(
                    id = lineId,
                    kind = kind,
                    oldLineNumber = oldNumber,
                    newLineNumber = newNumber,
                    text = clampedText,
                    truncatedLine = lineClamped,
                ),
            )
            file.lineCount += 1
            totalLinesEmitted += 1
            when (kind) {
                GitDiffLineKind.ADDITION -> file.additions += 1
                GitDiffLineKind.DELETION -> file.deletions += 1
                GitDiffLineKind.CONTEXT, GitDiffLineKind.NO_NEWLINE -> Unit
            }
        }

        var hitFileCap = false

        for (rawLine in rawLines) {
            // Detect server truncation footer (`…(truncated, N more characters)`).
            if (rawLine.startsWith("…(truncated,") || rawLine.startsWith("...(truncated,")) {
                detectedServerTruncation = true
                break
            }

            if (rawLine.startsWith("diff --git ")) {
                finalizeCurrentFile()
                if (parsedFiles.size >= limits.safeMaxFiles) {
                    truncatedByParser = true
                    hitFileCap = true
                    if (truncationReason == null) {
                        truncationReason = "Showing first ${limits.safeMaxFiles} files."
                    }
                    break
                }
                val (oldPath, newPath) = parseDiffGitHeader(rawLine)
                currentFile = FileBuilder(
                    index = parsedFiles.size,
                    oldPath = oldPath,
                    newPath = newPath ?: oldPath ?: "unknown",
                )
                continue
            }

            // Support unified diffs without a `diff --git` preamble (`--- a/foo` / `+++ b/foo`).
            if (currentFile == null && rawLine.startsWith("--- ")) {
                if (parsedFiles.size >= limits.safeMaxFiles) {
                    truncatedByParser = true
                    hitFileCap = true
                    if (truncationReason == null) {
                        truncationReason = "Showing first ${limits.safeMaxFiles} files."
                    }
                    break
                }
                val afterPrefix = rawLine.drop(4)
                val isNull = afterPrefix.trim() == "/dev/null"
                val source = stripDiffPrefix(afterPrefix, expectedPrefix = "a/")
                currentFile = FileBuilder(
                    index = parsedFiles.size,
                    oldPath = if (isNull) null else source,
                    newPath = if (isNull) "unknown" else source,
                ).apply {
                    isNewFile = isNull
                }
                continue
            }

            val file = currentFile ?: continue

            // Inside a hunk: handle hunk content and subsequent `@@` headers.
            val hunk = currentHunk
            if (hunk != null) {
                if (rawLine.startsWith("@@ ")) {
                    finalizeCurrentHunk()
                    currentHunk = parseHunkHeader(rawLine, index = file.hunks.size)
                    continue
                }
                if (rawLine.startsWith("+")) {
                    val newNo = hunk.nextNewLine
                    hunk.nextNewLine += 1
                    appendHunkLine(
                        kind = GitDiffLineKind.ADDITION,
                        oldNumber = null,
                        newNumber = newNo,
                        rawText = rawLine.drop(1),
                    )
                    continue
                }
                if (rawLine.startsWith("-")) {
                    val oldNo = hunk.nextOldLine
                    hunk.nextOldLine += 1
                    appendHunkLine(
                        kind = GitDiffLineKind.DELETION,
                        oldNumber = oldNo,
                        newNumber = null,
                        rawText = rawLine.drop(1),
                    )
                    continue
                }
                if (rawLine.startsWith(" ")) {
                    val oldNo = hunk.nextOldLine
                    val newNo = hunk.nextNewLine
                    hunk.nextOldLine += 1
                    hunk.nextNewLine += 1
                    appendHunkLine(
                        kind = GitDiffLineKind.CONTEXT,
                        oldNumber = oldNo,
                        newNumber = newNo,
                        rawText = rawLine.drop(1),
                    )
                    continue
                }
                if (rawLine.startsWith("\\ ")) {
                    appendHunkLine(
                        kind = GitDiffLineKind.NO_NEWLINE,
                        oldNumber = null,
                        newNumber = null,
                        rawText = rawLine.drop(2),
                    )
                    continue
                }
                continue
            }

            // File-header metadata section (before the first `@@` hunk).
            if (file.inBinaryPatch) {
                continue
            }
            if (rawLine.startsWith("new file mode ")) {
                file.isNewFile = true
                continue
            }
            if (rawLine.startsWith("deleted file mode ")) {
                file.isDeletedFile = true
                continue
            }
            if (rawLine.startsWith("rename from ")) {
                file.isRenamed = true
                file.oldPath = unquoteGitPath(rawLine.removePrefix("rename from "))
                continue
            }
            if (rawLine.startsWith("rename to ")) {
                file.isRenamed = true
                file.newPath = unquoteGitPath(rawLine.removePrefix("rename to "))
                continue
            }
            if (rawLine.startsWith("copy from ")) {
                file.isCopied = true
                file.oldPath = unquoteGitPath(rawLine.removePrefix("copy from "))
                continue
            }
            if (rawLine.startsWith("copy to ")) {
                file.isCopied = true
                file.newPath = unquoteGitPath(rawLine.removePrefix("copy to "))
                continue
            }
            if (rawLine.startsWith("Binary files ") && rawLine.endsWith(" differ")) {
                file.isBinary = true
                continue
            }
            if (rawLine == "GIT binary patch") {
                file.isBinary = true
                file.inBinaryPatch = true
                continue
            }
            if (rawLine.startsWith("--- ")) {
                val target = rawLine.drop(4).trim()
                if (target == "/dev/null") {
                    file.isNewFile = true
                } else {
                    val clean = stripDiffPrefix(target, expectedPrefix = "a/")
                    if (file.oldPath == null) file.oldPath = clean
                    if (file.newPath == "unknown") file.newPath = clean
                }
                continue
            }
            if (rawLine.startsWith("+++ ")) {
                val target = rawLine.drop(4).trim()
                if (target == "/dev/null") {
                    file.isDeletedFile = true
                    val old = file.oldPath
                    if (!old.isNullOrEmpty()) {
                        file.newPath = old
                    }
                } else {
                    file.newPath = stripDiffPrefix(target, expectedPrefix = "b/")
                }
                continue
            }
            if (rawLine.startsWith("@@ ")) {
                currentHunk = parseHunkHeader(rawLine, index = file.hunks.size)
                continue
            }
        }

        finalizeCurrentFile()

        // Merge any status-only files (untracked / staged-only) not present in the unified diff.
        if (!hitFileCap && statusFiles.isNotEmpty()) {
            val seen = parsedFiles.mapTo(HashSet()) { it.newPath }
            for (statusEntry in statusFiles) {
                if (parsedFiles.size >= limits.safeMaxFiles) {
                    truncatedByParser = true
                    if (truncationReason == null) {
                        truncationReason = "Showing first ${limits.safeMaxFiles} files."
                    }
                    break
                }
                val cleanPath = statusEntry.path.trim()
                if (cleanPath.isEmpty() || !seen.add(cleanPath)) continue
                val mappedKind = mapStatusKind(statusEntry.status, isBinary = statusEntry.binary == true)
                parsedFiles.add(
                    GitDiffFile(
                        id = "file:${parsedFiles.size}:$cleanPath",
                        oldPath = statusEntry.oldPath,
                        newPath = cleanPath,
                        kind = mappedKind,
                        isBinary = statusEntry.binary == true,
                        additions = statusEntry.additions ?: 0,
                        deletions = statusEntry.deletions ?: 0,
                        hunks = emptyList(),
                        truncatedLines = false,
                    ),
                )
            }
        }

        val totalAdditions = parsedFiles.sumOf { it.additions }
        val totalDeletions = parsedFiles.sumOf { it.deletions }
        val totalHunks = parsedFiles.sumOf { it.hunks.size }

        if (detectedServerTruncation && truncationReason == null) {
            truncationReason = "Diff output was truncated by the server."
        }

        return GitDiffDocument(
            files = parsedFiles,
            totalAdditions = totalAdditions,
            totalDeletions = totalDeletions,
            totalHunks = totalHunks,
            wasTruncatedByServer = detectedServerTruncation,
            wasTruncatedByParser = truncatedByParser,
            truncationReason = truncationReason,
        )
    }

    private fun mapStatusKind(raw: String, isBinary: Boolean): GitDiffFileChangeKind {
        if (isBinary) return GitDiffFileChangeKind.BINARY
        return when (raw.lowercase()) {
            "added" -> GitDiffFileChangeKind.ADDED
            "deleted" -> GitDiffFileChangeKind.DELETED
            "renamed" -> GitDiffFileChangeKind.RENAMED
            "copied" -> GitDiffFileChangeKind.COPIED
            "untracked" -> GitDiffFileChangeKind.UNTRACKED
            else -> GitDiffFileChangeKind.MODIFIED
        }
    }

    private fun parseDiffGitHeader(line: String): Pair<String?, String?> {
        val rest = line.removePrefix("diff --git ").trim()
        if (rest.isEmpty()) return null to null

        if (rest.contains('"')) {
            val tokens = tokenizeGitHeader(rest)
            if (tokens.size >= 2) {
                return stripDiffPrefix(tokens[0], "a/") to stripDiffPrefix(tokens[1], "b/")
            }
        }

        val bIdx = rest.lastIndexOf(" b/")
        if (bIdx >= 0) {
            val leftRaw = rest.substring(0, bIdx)
            val rightRaw = rest.substring(bIdx + 3)
            return stripDiffPrefix(leftRaw, "a/") to rightRaw
        }

        val spaceIdx = rest.indexOf(' ')
        if (spaceIdx > 0) {
            val leftRaw = rest.substring(0, spaceIdx)
            val rightRaw = rest.substring(spaceIdx + 1).trimStart()
            if (rightRaw.isNotEmpty()) {
                return stripDiffPrefix(leftRaw, "a/") to stripDiffPrefix(rightRaw, "b/")
            }
        }
        return null to stripDiffPrefix(rest, "b/")
    }

    private fun tokenizeGitHeader(raw: String): List<String> {
        val tokens = ArrayList<String>(2)
        var idx = 0
        while (idx < raw.length && tokens.size < 2) {
            while (idx < raw.length && raw[idx] == ' ') idx += 1
            if (idx >= raw.length) break
            if (raw[idx] == '"') {
                val start = idx
                idx += 1
                while (idx < raw.length) {
                    if (raw[idx] == '\\') {
                        idx += 2
                        continue
                    }
                    if (raw[idx] == '"') {
                        idx += 1
                        break
                    }
                    idx += 1
                }
                tokens.add(unquoteGitPath(raw.substring(start, minOf(idx, raw.length))))
            } else {
                val start = idx
                while (idx < raw.length && raw[idx] != ' ') idx += 1
                tokens.add(raw.substring(start, idx))
            }
        }
        return tokens
    }

    private fun stripDiffPrefix(raw: String, expectedPrefix: String): String {
        val unquoted = unquoteGitPath(raw)
        return if (unquoted.startsWith(expectedPrefix)) {
            unquoted.removePrefix(expectedPrefix)
        } else {
            unquoted
        }
    }

    internal fun unquoteGitPath(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.length < 2 || !trimmed.startsWith('"') || !trimmed.endsWith('"')) {
            return trimmed
        }
        val inner = trimmed.substring(1, trimmed.length - 1)
        val bytes = ArrayList<Byte>(inner.length)
        var i = 0
        while (i < inner.length) {
            val ch = inner[i]
            if (ch == '\\' && i + 1 < inner.length) {
                val next = inner[i + 1]
                if (next in '0'..'7') {
                    val oct = StringBuilder().append(next)
                    var scan = i + 2
                    while (oct.length < 3 && scan < inner.length && inner[scan] in '0'..'7') {
                        oct.append(inner[scan])
                        scan += 1
                    }
                    val value = oct.toString().toIntOrNull(8)
                    if (value != null && value in 0..255) {
                        bytes.add(value.toByte())
                    }
                    i = scan
                    continue
                }
                val mapped: Int? = when (next) {
                    'a' -> 0x07
                    'b' -> 0x08
                    't' -> 0x09
                    'n' -> 0x0A
                    'v' -> 0x0B
                    'f' -> 0x0C
                    'r' -> 0x0D
                    '"' -> 0x22
                    '\\' -> 0x5C
                    else -> null
                }
                if (mapped != null) {
                    bytes.add(mapped.toByte())
                    i += 2
                    continue
                }
            }
            val cp = inner.codePointAt(i)
            val charCount = Character.charCount(cp)
            val utf8 = String(Character.toChars(cp)).toByteArray(Charsets.UTF_8)
            for (b in utf8) bytes.add(b)
            i += charCount
        }
        val arr = ByteArray(bytes.size) { bytes[it] }
        return arr.toString(Charsets.UTF_8)
    }

    private fun parseHunkHeader(line: String, index: Int): HunkBuilder? {
        if (!line.startsWith("@@ ")) return null
        val afterOpen = line.drop(3)
        val closeIdx = afterOpen.indexOf(" @@")
        if (closeIdx < 0) return null

        val rangeSpec = afterOpen.substring(0, closeIdx).trim()
        val trailing = afterOpen.substring(closeIdx + 3).trim()
        val sectionTitle = trailing.ifEmpty { null }

        val tokens = rangeSpec.split(' ').filter { it.isNotEmpty() }
        if (tokens.size < 2 || !tokens[0].startsWith("-") || !tokens[1].startsWith("+")) {
            return null
        }
        val (oldStart, oldCount) = parseRangePair(tokens[0].drop(1)) ?: return null
        val (newStart, newCount) = parseRangePair(tokens[1].drop(1)) ?: return null

        return HunkBuilder(
            index = index,
            header = line,
            oldStart = oldStart,
            oldCount = oldCount,
            newStart = newStart,
            newCount = newCount,
            sectionTitle = sectionTitle,
            nextOldLine = maxOf(1, oldStart),
            nextNewLine = maxOf(1, newStart),
        )
    }

    private fun parseRangePair(raw: String): Pair<Int, Int>? {
        val commaIdx = raw.indexOf(',')
        return if (commaIdx >= 0) {
            val start = raw.substring(0, commaIdx).toIntOrNull() ?: return null
            val count = raw.substring(commaIdx + 1).toIntOrNull() ?: return null
            if (start < 0 || count < 0) null else start to count
        } else {
            val start = raw.toIntOrNull() ?: return null
            if (start < 0) null else start to 1
        }
    }

    private fun clampLineText(raw: String, maxChars: Int): Pair<String, Boolean> {
        if (raw.length <= maxChars) return raw to false
        return "${raw.take(maxChars)}…" to true
    }
}

// ---- Line-Level "Ask Agent" Formatter (Prefill Only — Never Auto-Sends) ----

/**
 * Sanitized single-line reference and xterm bracketed-paste payload for inserting a
 * diff reference into a PTY terminal WITHOUT ever executing it.
 */
data class TerminalDiffPromptPaste(
    val plainText: String,
    val bracketedPaste: String,
)

object GitDiffPromptFormatter {
    const val BRACKETED_PASTE_START = "\u001b[200~"
    const val BRACKETED_PASTE_END = "\u001b[201~"

    /**
     * Builds a bounded `<file>:<line>` + code snippet draft for pre-filling the
     * session composer (`PromptBox`). Never auto-sends.
     */
    fun askAgentPrompt(
        filePath: String,
        lineNumber: Int?,
        snippet: String,
        limits: GitDiffLimits = GitDiffLimits.DEFAULT,
    ): String {
        val cleanPath = sanitizeSingleLine(filePath, maxCodePoints = 256)
        val location = if (lineNumber != null) "$cleanPath:$lineNumber" else cleanPath
        val cleanSnippet = sanitizeSnippet(snippet, maxCodePoints = limits.safeMaxSnippetChars)
        val draft = if (cleanSnippet.isEmpty()) {
            "Regarding `$location`: "
        } else {
            "Regarding `$location`:\n```\n$cleanSnippet\n```\n"
        }
        return truncateCodePoints(draft, maxCodePoints = limits.safeMaxAskAgentPromptChars)
    }

    /**
     * Formats a diff prompt for safe insertion into a PTY terminal input buffer using
     * bracketed paste (`\x1b[200~ ... \x1b[201~`). Strips all ANSI escape sequences,
     * ESC bytes, newlines/CR, and C0/DEL/C1 control characters so the payload can NEVER
     * break out of bracketed paste or execute a command.
     */
    fun terminalBracketedPaste(
        from: String,
        limits: GitDiffLimits = GitDiffLimits.DEFAULT,
    ): TerminalDiffPromptPaste? {
        val stripped = stripAnsiEscapes(from)
        val cleaned = StringBuilder()
        var lastWasSpace = true
        var count = 0
        var i = 0
        while (i < stripped.length) {
            val cp = stripped.codePointAt(i)
            val charCount = Character.charCount(cp)
            i += charCount
            if (cp == 0x0A || cp == 0x0D || cp == 0x09 || cp == 0x2028 || cp == 0x2029 || cp == 0x20) {
                if (!lastWasSpace && count < limits.safeMaxAskAgentPromptChars) {
                    cleaned.append(' ')
                    lastWasSpace = true
                    count += 1
                }
                continue
            }
            if (cp <= 0x1F || cp in 0x7F..0x9F || cp in 0xD800..0xDFFF) {
                continue
            }
            if (count >= limits.safeMaxAskAgentPromptChars) break
            cleaned.appendCodePoint(cp)
            lastWasSpace = false
            count += 1
        }
        val plainText = cleaned.toString().trim()
        if (plainText.isEmpty()) return null
        return TerminalDiffPromptPaste(
            plainText = plainText,
            bracketedPaste = "$BRACKETED_PASTE_START$plainText$BRACKETED_PASTE_END",
        )
    }

    fun terminalAskAgentPaste(
        filePath: String,
        lineNumber: Int?,
        snippet: String,
        limits: GitDiffLimits = GitDiffLimits.DEFAULT,
    ): TerminalDiffPromptPaste? {
        val prompt = askAgentPrompt(
            filePath = filePath,
            lineNumber = lineNumber,
            snippet = snippet,
            limits = limits,
        )
        return terminalBracketedPaste(prompt, limits = limits)
    }

    private fun stripAnsiEscapes(raw: String): String {
        val out = StringBuilder(raw.length)
        var i = 0
        while (i < raw.length) {
            val ch = raw[i]
            if (ch == '\u001b') {
                // Skip CSI (`ESC [` ... final byte 0x40..0x7E)
                if (i + 1 < raw.length && raw[i + 1] == '[') {
                    i += 2
                    while (i < raw.length) {
                        val c = raw[i].code
                        i += 1
                        if (c in 0x40..0x7E) break
                    }
                    continue
                }
                // Skip OSC (`ESC ]` ... BEL 0x07 or ST `ESC \`)
                if (i + 1 < raw.length && raw[i + 1] == ']') {
                    i += 2
                    while (i < raw.length) {
                        val c = raw[i].code
                        if (c == 0x07) {
                            i += 1
                            break
                        }
                        if (c == 0x1B && i + 1 < raw.length && raw[i + 1] == '\\') {
                            i += 2
                            break
                        }
                        i += 1
                    }
                    continue
                }
                if (i + 1 < raw.length && raw[i + 1].code in 0x40..0x5F) {
                    i += 2
                } else {
                    i += 1
                }
                continue
            }
            out.append(ch)
            i += 1
        }
        return out.toString()
    }

    private fun sanitizeSingleLine(raw: String, maxCodePoints: Int): String {
        val out = StringBuilder()
        var count = 0
        var i = 0
        while (i < raw.length && count < maxCodePoints) {
            val cp = raw.codePointAt(i)
            val charCount = Character.charCount(cp)
            i += charCount
            if (cp == 0 || Character.isISOControl(cp) || cp in 0xD800..0xDFFF) continue
            out.appendCodePoint(cp)
            count += 1
        }
        return out.toString().trim()
    }

    private fun sanitizeSnippet(raw: String, maxCodePoints: Int): String {
        val out = StringBuilder()
        var count = 0
        var i = 0
        while (i < raw.length && count < maxCodePoints) {
            val cp = raw.codePointAt(i)
            val charCount = Character.charCount(cp)
            i += charCount
            if (cp == 0 || cp in 0xD800..0xDFFF) continue
            if (Character.isISOControl(cp) && cp != 0x09) continue
            out.appendCodePoint(cp)
            count += 1
        }
        return out.toString().replace("```", "` ` `").trim()
    }

    private fun truncateCodePoints(raw: String, maxCodePoints: Int): String {
        val out = StringBuilder()
        var count = 0
        var i = 0
        while (i < raw.length && count < maxCodePoints) {
            val cp = raw.codePointAt(i)
            val charCount = Character.charCount(cp)
            i += charCount
            if (cp in 0xD800..0xDFFF) continue
            out.appendCodePoint(cp)
            count += 1
        }
        return out.toString()
    }
}
