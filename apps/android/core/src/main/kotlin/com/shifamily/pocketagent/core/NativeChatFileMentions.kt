package com.shifamily.pocketagent.core

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import java.util.Locale
import kotlin.math.max
import kotlin.math.min

// ---- Composer `@` Workspace File Mentions Engine (PA-450) ----

object NativeFileMentionLimits {
    const val MAX_RESULTS: Int = 8
    const val MAX_WORKSPACE_FILES_FETCHED: Int = 500
}

object NativeFileMentionEngine {
    /**
     * Returns the trailing `@<fragment>` (with optional opening quote `@"<fragment>`)
     * when the composer text is at a file-mention trigger (`(?:^|\s)@"?([^\s@"]*)$`),
     * or `null` when not mentioning a file (e.g., email addresses like `a@b.com` or trailing whitespace).
     */
    fun mentionFragment(text: String): String? {
        if (text.isEmpty()) return null
        val match = trailingMentionMatch(text) ?: return null
        return text.substring(match.fragmentStart, text.length)
    }

    /** Formats a picked workspace file path for insertion into the composer. */
    fun formatMentionInsertion(filePath: String): String =
        if (filePath.any { it.isWhitespace() }) "@\"$filePath\" " else "@$filePath "

    /** Replaces the trailing `@<fragment>` with the formatted mention, preserving leading whitespace. */
    fun applyMentionPick(composerText: String, filePath: String): String {
        val match = trailingMentionMatch(composerText) ?: return composerText
        val formatted = formatMentionInsertion(filePath)
        return composerText.substring(0, match.atIndex) + formatted
    }

    /**
     * Filters workspace file paths against `@<fragment>`:
     * 1. Empty fragment returns the first [maxResults] entries.
     * 2. Case-insensitive prefix matches (full path or basename) sort ahead of substring matches,
     *    preserving server order within each bucket.
     */
    fun filterWorkspaceFiles(
        files: List<String>,
        fragment: String,
        maxResults: Int = NativeFileMentionLimits.MAX_RESULTS,
    ): List<String> {
        val cap = max(0, maxResults)
        if (cap == 0 || files.isEmpty()) return emptyList()
        val needle = fragment.lowercase(Locale.US)
        if (needle.isEmpty()) return files.take(cap)

        val starts = mutableListOf<String>()
        val contains = mutableListOf<String>()
        for (file in files) {
            val lower = file.lowercase(Locale.US)
            val base = lower.substringAfterLast('/')
            if (lower.startsWith(needle) || base.startsWith(needle)) {
                starts.add(file)
            } else if (lower.contains(needle)) {
                contains.add(file)
            }
        }
        return (starts + contains).take(cap)
    }

    /** Validates and deduplicates file entries returned by `/api/sessions/:id/files` or `/api/workspaces/files`. */
    fun sanitizeWorkspaceFileList(
        entries: List<WorkspaceFileEntryDto>,
        limit: Int = NativeFileMentionLimits.MAX_WORKSPACE_FILES_FETCHED,
    ): List<String> {
        val seen = HashSet<String>()
        val out = ArrayList<String>(min(entries.size, max(0, limit)))
        for (entry in entries) {
            if (entry.kind != WorkspaceFileEntryKind.FILE) continue
            val clean = WorkspaceFilePathValidator.validateRelativePath(entry.path, allowEmpty = false) ?: continue
            if (seen.add(clean)) {
                out.add(clean)
                if (out.size >= limit) break
            }
        }
        return out
    }

    /** Validates and deduplicates file entries returned by `/api/doc-workspaces/:id/files`. */
    fun sanitizeDocWorkspaceFilePaths(
        rawEntries: List<JsonObject>,
        limit: Int = NativeFileMentionLimits.MAX_WORKSPACE_FILES_FETCHED,
    ): List<String> {
        val seen = HashSet<String>()
        val out = ArrayList<String>(min(rawEntries.size, max(0, limit)))
        for (raw in rawEntries) {
            if ((raw["isDir"] as? JsonPrimitive)?.booleanOrNull == true) continue
            val rawPath = (raw["path"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: continue
            val clean = NativeDocWorkspacePathPolicy.sanitizeRelativePath(rawPath) ?: continue
            if (seen.add(clean)) {
                out.add(clean)
                if (out.size >= limit) break
            }
        }
        return out
    }

    private data class TrailingMentionMatch(
        val atIndex: Int,
        val fragmentStart: Int,
    )

    private fun trailingMentionMatch(text: String): TrailingMentionMatch? {
        var cursor = text.length
        while (cursor > 0) {
            val prev = cursor - 1
            val ch = text[prev]
            if (ch == '@') {
                if (prev > 0 && !text[prev - 1].isWhitespace()) {
                    return null
                }
                var fragStart = prev + 1
                if (fragStart < text.length && text[fragStart] == '"') {
                    fragStart += 1
                }
                var scan = fragStart
                while (scan < text.length) {
                    val c = text[scan]
                    if (c == '"' || c == '@' || c.isWhitespace()) {
                        return null
                    }
                    scan += 1
                }
                return TrailingMentionMatch(atIndex = prev, fragmentStart = fragStart)
            }
            if (ch.isWhitespace()) return null
            if (ch == '"') {
                if (prev > 0 && text[prev - 1] == '@') {
                    cursor = prev
                    continue
                }
                return null
            }
            cursor = prev
        }
        return null
    }
}
