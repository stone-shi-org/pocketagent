package com.shifamily.pocketagent.core

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.net.URI
import java.net.URLDecoder
import java.util.Locale

// ---- Workspace File Browser Wire DTOs (PA-408, mirroring iOS PA-395, Strictly In-Memory) ----

@Serializable
enum class WorkspaceFileEntryKind {
    @SerialName("file")
    FILE,

    @SerialName("dir")
    DIR,
}

/** Wire entry matching `WorkspaceFileEntry` in `packages/protocol/src/session.ts`. */
@Serializable
data class WorkspaceFileEntryDto(
    val path: String,
    val name: String,
    val kind: WorkspaceFileEntryKind,
    val size: Int? = null,
    val mtimeMs: Long? = null,
    val extension: String? = null,
) {
    val id: String get() = path

    val parentDirectory: String
        get() = path.substringBeforeLast('/', missingDelimiterValue = "")

    val formattedSize: String?
        get() {
            if (kind != WorkspaceFileEntryKind.FILE) return null
            val bytes = size ?: return null
            if (bytes < 1024) return "$bytes B"
            val kb = bytes.toDouble() / 1024.0
            if (kb < 1024.0) return String.format(Locale.US, "%.1f KB", kb)
            return String.format(Locale.US, "%.2f MB", kb / 1024.0)
        }
}

/**
 * Wire response matching `WorkspaceFileListResponse` returned by
 * `GET [/h/<hostId>]/api/sessions/:id/files` and `GET [/h/<hostId>]/api/workspaces/files`.
 */
@Serializable
data class WorkspaceFileListResponseDto(
    val cwd: String,
    val path: String,
    val entries: List<WorkspaceFileEntryDto> = emptyList(),
    val truncated: Boolean = false,
)

/**
 * Wire response matching `WorkspaceFilePreviewResponse` returned by
 * `GET [/h/<hostId>]/api/sessions/:id/file?path=...&mode=text` and
 * `GET [/h/<hostId>]/api/workspaces/file?cwd=...&path=...`.
 */
@Serializable
data class WorkspaceFilePreviewResponseDto(
    val cwd: String,
    val path: String,
    val name: String,
    val size: Int,
    val language: String? = null,
    val content: String,
    val truncated: Boolean = false,
    val lineCount: Int = 0,
    val mtimeMs: Long = 0L,
) {
    val lines: List<String>
        get() {
            if (content.isEmpty()) return emptyList()
            return content.replace("\r\n", "\n").replace('\r', '\n').split('\n')
        }
}

// ---- Open Request & Route Helpers ----

sealed class FileBrowserSource {
    abstract val hostId: String?
    abstract val displayTitle: String
    abstract val askAgentSessionId: String?
    abstract val askAgentTransport: DiffViewerSessionTransport?
    abstract val cacheKey: String

    data class Session(
        val sessionId: String,
        override val hostId: String? = null,
        val title: String = "",
        val cwd: String? = null,
        val transport: DiffViewerSessionTransport? = null,
    ) : FileBrowserSource() {
        override val displayTitle: String
            get() = title.trim().ifEmpty { "Workspace Files" }

        override val askAgentSessionId: String
            get() = sessionId

        override val askAgentTransport: DiffViewerSessionTransport?
            get() = transport

        override val cacheKey: String
            get() = "s:${hostId?.trim()?.ifEmpty { null } ?: "local"}:$sessionId"
    }

    data class Workspace(
        val cwd: String,
        override val hostId: String? = null,
        val name: String = "",
        override val askAgentSessionId: String? = null,
        override val askAgentTransport: DiffViewerSessionTransport? = null,
    ) : FileBrowserSource() {
        override val displayTitle: String
            get() = name.trim().ifEmpty { "Workspace Files" }

        override val cacheKey: String
            get() = "w:${hostId?.trim()?.ifEmpty { null } ?: "local"}:$cwd"
    }
}

data class FileBrowserOpenRequest(
    val source: FileBrowserSource,
    val initialPath: String? = null,
    val initialLine: Int? = null,
) {
    val id: String
        get() = "${source.cacheKey}:${initialPath.orEmpty()}:${initialLine ?: 0}"

    companion object {
        fun forSession(
            sessionId: String,
            hostId: String? = null,
            title: String = "",
            cwd: String? = null,
            transport: DiffViewerSessionTransport? = null,
            initialPath: String? = null,
            initialLine: Int? = null,
        ): FileBrowserOpenRequest = FileBrowserOpenRequest(
            source = FileBrowserSource.Session(
                sessionId = sessionId,
                hostId = hostId?.trim()?.ifEmpty { null },
                title = title,
                cwd = cwd,
                transport = transport,
            ),
            initialPath = initialPath,
            initialLine = initialLine,
        )

        fun forWorkspace(
            cwd: String,
            hostId: String? = null,
            name: String = "",
            askAgentSessionId: String? = null,
            askAgentTransport: DiffViewerSessionTransport? = null,
            initialPath: String? = null,
            initialLine: Int? = null,
        ): FileBrowserOpenRequest = FileBrowserOpenRequest(
            source = FileBrowserSource.Workspace(
                cwd = cwd,
                hostId = hostId?.trim()?.ifEmpty { null },
                name = name,
                askAgentSessionId = askAgentSessionId,
                askAgentTransport = askAgentTransport,
            ),
            initialPath = initialPath,
            initialLine = initialLine,
        )
    }
}

data class ParsedSessionRoute(
    val sessionId: String,
    val hostId: String? = null,
)

/**
 * Parses session ID + optional Hub host ID from an active WebView URL or hash fragment
 * (`#/s/<sessionId>` or `#/h/<hostId>/s/<sessionId>`) so `TerminalMacroBar` and
 * `NativeTerminalScreen` can launch the native file browser for the current PTY session.
 */
object FileBrowserRouteParser {
    fun parseSessionFromUrl(urlString: String?): ParsedSessionRoute? {
        if (urlString.isNullOrBlank()) return null
        val fragment = try {
            URI(urlString).rawFragment
        } catch (_: Exception) {
            urlString.substringAfter('#', missingDelimiterValue = "")
        }
        if (fragment.isNullOrBlank()) return null
        return parseSessionFromHash(fragment)
    }

    fun parseSessionFromHash(rawHash: String?): ParsedSessionRoute? {
        if (rawHash.isNullOrBlank()) return null
        var cleaned = rawHash.trim()
        if (cleaned.startsWith("#")) {
            cleaned = cleaned.substring(1)
        }
        val queryIdx = cleaned.indexOf('?')
        if (queryIdx >= 0) {
            cleaned = cleaned.substring(0, queryIdx)
        }
        val segments = cleaned.split('/').filter { it.isNotEmpty() }
        if (segments.size >= 2 && segments[0] == "s") {
            val sid = decodeSegment(segments[1])
            if (!isSafeSegmentId(sid)) return null
            return ParsedSessionRoute(sessionId = sid, hostId = null)
        }
        if (segments.size >= 4 && segments[0] == "h" && segments[2] == "s") {
            val hid = decodeSegment(segments[1])
            val sid = decodeSegment(segments[3])
            if (!isSafeSegmentId(hid) || !isSafeSegmentId(sid)) return null
            return ParsedSessionRoute(sessionId = sid, hostId = hid)
        }
        return null
    }

    private fun decodeSegment(raw: String): String = try {
        URLDecoder.decode(raw, Charsets.UTF_8.name())
    } catch (_: Exception) {
        raw
    }

    internal fun isSafeSegmentId(value: String): Boolean {
        if (!NativeChromeValidator.isValidOpaqueId(value)) return false
        return value != "." && value != ".." && !value.contains("..")
    }

    internal fun validateOptionalHostId(raw: String?): Pair<Boolean, String?> {
        if (raw == null) return true to null
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return true to null
        return if (isSafeSegmentId(trimmed)) true to trimmed else false to null
    }
}

// ---- Path Validation & Fuzzy Filename Search ----

object WorkspaceFilePathValidator {
    const val MAX_PATH_BYTES: Int = 1_024

    fun validateRelativePath(raw: String, allowEmpty: Boolean): String? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) {
            return if (allowEmpty) "" else null
        }
        if (trimmed.toByteArray(Charsets.UTF_8).size > MAX_PATH_BYTES ||
            trimmed.startsWith("/") ||
            trimmed.contains('\\') ||
            trimmed.contains('\u0000') ||
            trimmed.any { Character.isISOControl(it) }
        ) {
            return null
        }
        val parts = trimmed.split('/')
        val clean = ArrayList<String>(parts.size)
        for (part in parts) {
            if (part.isEmpty()) continue
            if (part == "." || part == "..") return null
            clean.add(part)
        }
        if (clean.isEmpty()) {
            return if (allowEmpty) "" else null
        }
        return clean.joinToString("/")
    }
}

data class WorkspaceFileFuzzyMatch(
    val entry: WorkspaceFileEntryDto,
    val score: Int,
) {
    val id: String get() = entry.id
}

/** Fast pure-JVM filename & relative-path fuzzy matcher for repository search. */
object WorkspaceFileFuzzyMatcher {
    fun filter(
        entries: List<WorkspaceFileEntryDto>,
        query: String,
        maxResults: Int = 150,
    ): List<WorkspaceFileFuzzyMatch> {
        val cap = maxResults.coerceAtLeast(1)
        val trimmed = query.trim()
        if (trimmed.isEmpty()) {
            return entries.take(cap).map { WorkspaceFileFuzzyMatch(entry = it, score = 0) }
        }
        val needle = trimmed.lowercase(Locale.US)
        val matches = ArrayList<WorkspaceFileFuzzyMatch>(minOf(entries.size, cap))

        for (entry in entries) {
            val score = scoreEntry(entry, needle)
            if (score != null) {
                matches.add(WorkspaceFileFuzzyMatch(entry = entry, score = score))
            }
        }

        matches.sortWith(
            compareByDescending<WorkspaceFileFuzzyMatch> { it.score }
                .thenBy { if (it.entry.kind == WorkspaceFileEntryKind.FILE) 0 else 1 }
                .thenBy { it.entry.path.length }
                .thenBy { it.entry.path.lowercase(Locale.US) }
                .thenBy { it.entry.path },
        )

        return if (matches.size > cap) matches.subList(0, cap) else matches
    }

    private fun scoreEntry(entry: WorkspaceFileEntryDto, needle: String): Int? {
        val lowerName = entry.name.lowercase(Locale.US)
        val lowerPath = entry.path.lowercase(Locale.US)
        val fileBoost = if (entry.kind == WorkspaceFileEntryKind.FILE) 50 else 0

        if (lowerName == needle) {
            return 10_000 + fileBoost
        }
        if (lowerName.startsWith(needle)) {
            return 8_000 - lowerName.length + fileBoost
        }
        val nameIdx = lowerName.indexOf(needle)
        if (nameIdx >= 0) {
            return 6_000 - nameIdx * 8 - lowerName.length + fileBoost
        }
        val pathIdx = lowerPath.indexOf(needle)
        if (pathIdx >= 0) {
            return 4_000 - pathIdx * 4 - lowerPath.length + fileBoost
        }

        val nameFuzzy = fuzzySubsequenceScore(
            original = entry.name,
            lower = lowerName,
            needle = needle,
            baseScore = 2_500,
        )
        if (nameFuzzy != null) {
            return nameFuzzy + fileBoost
        }

        val pathFuzzy = fuzzySubsequenceScore(
            original = entry.path,
            lower = lowerPath,
            needle = needle,
            baseScore = 1_000,
        )
        if (pathFuzzy != null) {
            return pathFuzzy + if (entry.kind == WorkspaceFileEntryKind.FILE) 25 else 0
        }

        return null
    }

    private fun fuzzySubsequenceScore(
        original: String,
        lower: String,
        needle: String,
        baseScore: Int,
    ): Int? {
        var pIdx = 0
        var nIdx = 0
        var score = baseScore
        var consecutive = 0
        var lastMatchPos = -2

        while (pIdx < lower.length && nIdx < needle.length) {
            if (lower[pIdx] == needle[nIdx]) {
                if (pIdx == lastMatchPos + 1) {
                    consecutive += 1
                    score += 30 + consecutive * 10
                } else {
                    consecutive = 0
                }
                val isCamelBoundary = pIdx < original.length &&
                    original[pIdx].isUpperCase() &&
                    (pIdx == 0 || !original[pIdx - 1].isUpperCase())
                if (pIdx == 0 || isWordBoundary(lower[pIdx - 1]) || isCamelBoundary) {
                    score += 55
                }
                lastMatchPos = pIdx
                nIdx += 1
            }
            pIdx += 1
        }

        if (nIdx != needle.length) return null
        return maxOf(1, score - lower.length)
    }

    private fun isWordBoundary(ch: Char): Boolean =
        ch == '/' || ch == '_' || ch == '-' || ch == '.' || ch == ' '
}

// ---- Language-Aware O(n) Syntax Highlighting (120 Hz Safe, Reuses NativeCodeToken) ----

/**
 * Language-aware O(n) line syntax highlighter built on [NativeCodeToken] so
 * `NativeCodeReaderScreen` highlights Kotlin, Java, Swift, TypeScript/JS, Python,
 * Rust, Go, JSON, YAML, Shell, SQL, C/C++, and Markdown cleanly at 120 Hz.
 */
object CodeReaderSyntaxHighlighter {
    private val sharedKeywords: Set<String> = setOf(
        "if", "else", "for", "while", "switch", "case", "default", "break", "continue",
        "return", "try", "catch", "finally", "throw", "throws", "async", "await",
        "true", "false", "null", "nil", "none", "undefined", "import", "from", "export",
        "as", "in", "is", "not", "and", "or", "new", "this", "self", "super",
    )

    private val kotlinJavaKeywords: Set<String> = sharedKeywords + setOf(
        "fun", "val", "var", "class", "object", "interface", "enum", "sealed", "data",
        "override", "suspend", "when", "package", "private", "public", "internal",
        "protected", "companion", "open", "abstract", "final", "static", "void",
        "extends", "implements", "init", "constructor", "by", "typealias", "where",
        "lateinit", "const", "inline", "noinline", "crossinline", "reified", "value",
        "annotation", "inner", "out", "do", "synchronized", "volatile",
    )

    private val swiftKeywords: Set<String> = sharedKeywords + setOf(
        "func", "let", "var", "struct", "class", "enum", "protocol", "extension",
        "guard", "public", "private", "internal", "fileprivate", "open", "static",
        "final", "override", "mutating", "init", "deinit", "typealias", "associatedtype",
        "where", "defer", "do", "repeat", "actor", "nonisolated", "some", "any",
    )

    private val jsTsKeywords: Set<String> = sharedKeywords + setOf(
        "const", "let", "var", "function", "class", "interface", "type", "enum",
        "extends", "implements", "readonly", "public", "private", "protected",
        "static", "abstract", "namespace", "declare", "module", "typeof", "keyof",
        "instanceof", "void", "never", "unknown", "any", "string", "number", "boolean",
        "yield", "of", "delete",
    )

    private val pythonKeywords: Set<String> = sharedKeywords + setOf(
        "def", "class", "lambda", "pass", "raise", "with", "yield", "elif", "del",
        "global", "nonlocal", "assert", "True", "False", "None",
    )

    private val rustGoKeywords: Set<String> = sharedKeywords + setOf(
        "fn", "pub", "mut", "impl", "trait", "struct", "enum", "match", "mod", "use",
        "crate", "ref", "move", "unsafe", "extern", "loop", "let", "const", "type",
        "func", "package", "var", "interface", "chan", "go", "defer", "select", "range",
        "map", "fallthrough",
    )

    private val sqlKeywords: Set<String> = setOf(
        "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET",
        "DELETE", "CREATE", "TABLE", "INDEX", "DROP", "ALTER", "JOIN", "LEFT",
        "RIGHT", "INNER", "OUTER", "ON", "GROUP", "BY", "ORDER", "LIMIT", "OFFSET",
        "AS", "AND", "OR", "NOT", "NULL", "PRIMARY", "KEY", "FOREIGN", "REFERENCES",
        "select", "from", "where", "insert", "into", "values", "update", "set",
        "delete", "create", "table", "index", "drop", "alter", "join", "on", "as",
        "and", "or", "not", "null", "limit",
    )

    private val jsonKeywords: Set<String> = setOf("true", "false", "null")
    private val defaultKeywords: Set<String> = kotlinJavaKeywords + swiftKeywords + jsTsKeywords + pythonKeywords

    private val hashCommentLangs: Set<String> = setOf(
        "python", "bash", "sh", "shell", "zsh", "yaml", "yml", "toml", "ruby",
        "dockerfile", "makefile", "ini", "properties", "",
    )

    private val noSlashCommentLangs: Set<String> = setOf(
        "python", "bash", "sh", "shell", "zsh", "yaml", "yml", "toml", "sql",
        "markdown", "md", "html", "xml",
    )

    fun tokenizeLine(line: String, language: String?): List<NativeCodeToken> {
        if (line.isEmpty()) return emptyList()
        val lang = language?.trim()?.lowercase(Locale.US).orEmpty()
        val supportsHashComments = lang in hashCommentLangs
        val supportsSlashComments = lang !in noSlashCommentLangs
        val supportsDashComments = lang == "sql"
        val isMarkdown = lang == "markdown" || lang == "md"

        val trimmed = line.trimStart()
        if ((supportsSlashComments && trimmed.startsWith("//")) ||
            (supportsHashComments && trimmed.startsWith("#") && !isMarkdown) ||
            (supportsDashComments && trimmed.startsWith("--"))
        ) {
            return listOf(NativeCodeToken(NativeCodeTokenKind.COMMENT, line))
        }

        if (isMarkdown) {
            if (trimmed.startsWith("#")) {
                return listOf(NativeCodeToken(NativeCodeTokenKind.KEYWORD, line))
            }
            if (trimmed.startsWith(">")) {
                return listOf(NativeCodeToken(NativeCodeTokenKind.COMMENT, line))
            }
        }

        val keywords = keywordSet(lang)
        val tokens = ArrayList<NativeCodeToken>()
        val plain = StringBuilder()
        var idx = 0

        fun flushPlain() {
            if (plain.isNotEmpty()) {
                tokens.add(NativeCodeToken(NativeCodeTokenKind.PLAIN, plain.toString()))
                plain.setLength(0)
            }
        }

        while (idx < line.length) {
            val ch = line[idx]

            // Inline `//` comment.
            if (supportsSlashComments && ch == '/' && idx + 1 < line.length && line[idx + 1] == '/') {
                flushPlain()
                tokens.add(NativeCodeToken(NativeCodeTokenKind.COMMENT, line.substring(idx)))
                return tokens
            }

            // Inline `#` comment (outside strings).
            if (supportsHashComments && !isMarkdown && lang.isNotEmpty() && ch == '#') {
                flushPlain()
                tokens.add(NativeCodeToken(NativeCodeTokenKind.COMMENT, line.substring(idx)))
                return tokens
            }

            // Inline `--` SQL comment.
            if (supportsDashComments && ch == '-' && idx + 1 < line.length && line[idx + 1] == '-') {
                flushPlain()
                tokens.add(NativeCodeToken(NativeCodeTokenKind.COMMENT, line.substring(idx)))
                return tokens
            }

            // String literals (`"`, `'`, `` ` ``).
            if (ch == '"' || ch == '\'' || ch == '`') {
                flushPlain()
                val quote = ch
                var end = idx + 1
                var escaped = false
                while (end < line.length) {
                    val c = line[end]
                    end += 1
                    if (escaped) {
                        escaped = false
                    } else if (c == '\\') {
                        escaped = true
                    } else if (c == quote) {
                        break
                    }
                }
                val literal = line.substring(idx, end)
                if (lang == "json" && quote == '"') {
                    var lookahead = end
                    while (lookahead < line.length && (line[lookahead] == ' ' || line[lookahead] == '\t')) {
                        lookahead += 1
                    }
                    if (lookahead < line.length && line[lookahead] == ':') {
                        tokens.add(NativeCodeToken(NativeCodeTokenKind.TYPE_NAME, literal))
                        idx = end
                        continue
                    }
                }
                tokens.add(NativeCodeToken(NativeCodeTokenKind.STRING, literal))
                idx = end
                continue
            }

            // Annotations / attributes / decorators (`@Composable`, `@MainActor`, `@decorator`).
            if (ch == '@' && idx + 1 < line.length && line[idx + 1].isLetter()) {
                flushPlain()
                var end = idx + 1
                while (end < line.length && (line[end].isLetterOrDigit() || line[end] == '_')) {
                    end += 1
                }
                tokens.add(NativeCodeToken(NativeCodeTokenKind.KEYWORD, line.substring(idx, end)))
                idx = end
                continue
            }

            // Identifiers, keywords, and PascalCase type names.
            if (ch.isLetter() || ch == '_') {
                var end = idx + 1
                while (end < line.length && (line[end].isLetterOrDigit() || line[end] == '_')) {
                    end += 1
                }
                val word = line.substring(idx, end)
                when {
                    word in keywords -> {
                        flushPlain()
                        tokens.add(NativeCodeToken(NativeCodeTokenKind.KEYWORD, word))
                    }

                    word.length > 1 && word[0].isUpperCase() && lang != "sql" -> {
                        flushPlain()
                        tokens.add(NativeCodeToken(NativeCodeTokenKind.TYPE_NAME, word))
                    }

                    else -> plain.append(word)
                }
                idx = end
                continue
            }

            // Number literals (including hex `0x...`).
            if (ch.isDigit()) {
                flushPlain()
                var end = idx + 1
                while (end < line.length) {
                    val c = line[end]
                    if (c.isDigit() || c == '.' || c == '_' || c == 'x' || c == 'X' ||
                        c in 'a'..'f' || c in 'A'..'F'
                    ) {
                        end += 1
                    } else {
                        break
                    }
                }
                tokens.add(NativeCodeToken(NativeCodeTokenKind.NUMBER, line.substring(idx, end)))
                idx = end
                continue
            }

            plain.append(ch)
            idx += 1
        }

        flushPlain()
        return tokens
    }

    private fun keywordSet(lang: String): Set<String> = when (lang) {
        "kotlin", "kt", "kts", "java" -> kotlinJavaKeywords
        "swift" -> swiftKeywords
        "typescript", "ts", "tsx", "javascript", "js", "jsx" -> jsTsKeywords
        "python", "py" -> pythonKeywords
        "rust", "rs", "go", "golang" -> rustGoKeywords
        "sql" -> sqlKeywords
        "json" -> jsonKeywords
        else -> defaultKeywords
    }
}

// ---- Line-Reference "Ask Agent" Formatter (Strictly Pre-Fill Only, Never Auto-Sends) ----

/**
 * Formats tap-any-line references from `NativeCodeReaderScreen` to pre-fill
 * `PromptBox` / `NativeChatScreen` — strictly pre-fill only, NEVER auto-sending.
 */
object CodeReaderAskAgentFormatter {
    const val DEFAULT_MAX_SNIPPET_CHARS: Int = 400
    const val DEFAULT_MAX_PROMPT_CHARS: Int = 900

    fun formatLineReference(
        filePath: String,
        lineNumber: Int,
        endLineNumber: Int? = null,
        snippet: String,
        language: String? = null,
        maxSnippetChars: Int = DEFAULT_MAX_SNIPPET_CHARS,
        maxPromptChars: Int = DEFAULT_MAX_PROMPT_CHARS,
    ): String {
        val safePath = sanitizeSingleLine(filePath, maxChars = 240)
        val startLine = maxOf(1, lineNumber)
        val location = if (endLineNumber != null && endLineNumber > startLine) {
            "$safePath:$startLine-$endLineNumber"
        } else {
            "$safePath:$startLine"
        }

        val cleanSnippet = sanitizeSnippet(snippet, maxChars = maxSnippetChars)
        val safeLang = sanitizeLanguageFenceTag(language)

        val formatted = if (cleanSnippet.isEmpty()) {
            "Regarding `$location`:\n"
        } else {
            "Regarding `$location`:\n```$safeLang\n$cleanSnippet\n```\n"
        }

        val cap = maxOf(16, maxPromptChars)
        if (formatted.length <= cap) return formatted
        return formatted.substring(0, cap - 1) + "…"
    }

    fun buildAskAgentPayload(
        request: FileBrowserOpenRequest,
        filePath: String,
        lineNumber: Int,
        endLineNumber: Int? = null,
        snippet: String,
        language: String? = null,
    ): DiffViewerAskAgentPayload? {
        val sessionId = request.source.askAgentSessionId ?: return null
        if (!NativeChromeValidator.isValidOpaqueId(sessionId)) return null
        val (hostValid, cleanHost) = FileBrowserRouteParser.validateOptionalHostId(request.source.hostId)
        if (!hostValid) return null
        val promptText = formatLineReference(
            filePath = filePath,
            lineNumber = lineNumber,
            endLineNumber = endLineNumber,
            snippet = snippet,
            language = language,
        )
        return DiffViewerAskAgentPayload(
            sessionId = sessionId,
            hostId = cleanHost,
            kind = DiffViewerTargetKind.SESSION,
            filePath = filePath,
            lineNumber = maxOf(1, lineNumber),
            promptText = promptText,
        )
    }

    private fun sanitizeSingleLine(raw: String, maxChars: Int): String {
        val sb = StringBuilder(minOf(raw.length, maxChars))
        for (ch in raw) {
            if (Character.isISOControl(ch) || ch == '\u0000' || ch == '`') continue
            sb.append(ch)
            if (sb.length >= maxChars) break
        }
        return sb.toString().trim()
    }

    private fun sanitizeSnippet(raw: String, maxChars: Int): String {
        val normalized = raw.replace("\r\n", "\n").replace('\r', '\n')
        val cap = maxOf(0, maxChars)
        val sb = StringBuilder(minOf(normalized.length, cap + 1))
        for (ch in normalized) {
            if (ch == '\n' || ch == '\t' || (!Character.isISOControl(ch) && ch != '\u0000')) {
                if (sb.length >= cap) {
                    sb.append('…')
                    break
                }
                sb.append(ch)
            }
        }
        return sb.toString()
            .replace("```", "` ` `")
            .trim('\n')
    }

    private fun sanitizeLanguageFenceTag(raw: String?): String {
        if (raw.isNullOrBlank()) return ""
        val sb = StringBuilder(24)
        for (ch in raw.lowercase(Locale.US)) {
            if (ch in 'a'..'z' || ch in '0'..'9' || ch == '_' || ch == '-') {
                sb.append(ch)
                if (sb.length >= 24) break
            }
        }
        return sb.toString()
    }
}

// ---- Authenticated Request Builder & Service Client ----

sealed class NativeFileBrowserError(val userMessage: String) : Exception(userMessage) {
    data object AppLocked : NativeFileBrowserError("Unlock PocketAgent to browse workspace files.")
    data object NotConfigured : NativeFileBrowserError("No PocketAgent server is configured.")
    data object SignedOut : NativeFileBrowserError("Sign in required to browse workspace files.")
    data class Forbidden(val detail: String = "") :
        NativeFileBrowserError(detail.ifBlank { "Access to this file or directory is not permitted." })

    data class NotFound(val detail: String = "") :
        NativeFileBrowserError(detail.ifBlank { "File or directory not found." })

    data class BinaryFile(val detail: String = "") :
        NativeFileBrowserError(detail.ifBlank { "Binary file cannot be previewed as text." })

    data class ServerError(val statusCode: Int, val detail: String = "") :
        NativeFileBrowserError(detail.ifBlank { "Server returned HTTP $statusCode." })

    data class NetworkError(val detail: String = "") :
        NativeFileBrowserError(detail.ifBlank { "Could not reach your PocketAgent server." })

    data class DecodingError(val detail: String = "") :
        NativeFileBrowserError(detail.ifBlank { "Unexpected server response format." })
}

object NativeFileBrowserRequestBuilder {
    const val MIN_LIMIT: Int = 1
    const val DEFAULT_LIMIT: Int = 500
    const val MAX_LIMIT: Int = 2_000
    const val MIN_MAX_BYTES: Int = 1_024
    const val DEFAULT_MAX_BYTES: Int = 256 * 1024
    const val MAX_MAX_BYTES: Int = 256 * 1024

    fun listFilesRequest(
        baseUrlString: String,
        source: FileBrowserSource,
        dirPath: String = "",
        recursive: Boolean = false,
        limit: Int = DEFAULT_LIMIT,
        cookieHeader: String,
    ): HttpRequest? {
        val cleanPath = WorkspaceFilePathValidator.validateRelativePath(dirPath, allowEmpty = true) ?: return null
        val (hostValid, cleanHost) = FileBrowserRouteParser.validateOptionalHostId(source.hostId)
        if (!hostValid) return null
        val normalized = normalizeBase(baseUrlString) ?: return null

        val prefix = FastPathRouteBuilder.hostPrefix(cleanHost)
        val clampedLimit = limit.coerceIn(MIN_LIMIT, MAX_LIMIT)
        val queryItems = ArrayList<String>(4)

        val endpointBase = when (source) {
            is FileBrowserSource.Session -> {
                if (!FileBrowserRouteParser.isSafeSegmentId(source.sessionId)) return null
                val encId = AttentionInboxRequestBuilder.encodeSegment(source.sessionId)
                "$prefix/api/sessions/$encId/files"
            }

            is FileBrowserSource.Workspace -> {
                val trimmedCwd = source.cwd.trim()
                if (trimmedCwd.isEmpty() || trimmedCwd.contains('\u0000')) return null
                queryItems.add("cwd=${AttentionInboxRequestBuilder.encodeQueryValue(trimmedCwd)}")
                "$prefix/api/workspaces/files"
            }
        }

        queryItems.add("limit=$clampedLimit")
        if (cleanPath.isNotEmpty()) {
            queryItems.add("path=${AttentionInboxRequestBuilder.encodeQueryValue(cleanPath)}")
        }
        if (recursive) {
            queryItems.add("recursive=1")
        }

        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = normalized,
            path = "$endpointBase?${queryItems.joinToString("&")}",
            cookieHeader = cookieHeader,
        )
    }

    fun readFileRequest(
        baseUrlString: String,
        source: FileBrowserSource,
        filePath: String,
        maxBytes: Int = DEFAULT_MAX_BYTES,
        cookieHeader: String,
    ): HttpRequest? {
        val cleanPath = WorkspaceFilePathValidator.validateRelativePath(filePath, allowEmpty = false) ?: return null
        val (hostValid, cleanHost) = FileBrowserRouteParser.validateOptionalHostId(source.hostId)
        if (!hostValid) return null
        val normalized = normalizeBase(baseUrlString) ?: return null

        val prefix = FastPathRouteBuilder.hostPrefix(cleanHost)
        val clampedBytes = maxBytes.coerceIn(MIN_MAX_BYTES, MAX_MAX_BYTES)
        val encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanPath)

        val endpointPath = when (source) {
            is FileBrowserSource.Session -> {
                if (!FileBrowserRouteParser.isSafeSegmentId(source.sessionId)) return null
                val encId = AttentionInboxRequestBuilder.encodeSegment(source.sessionId)
                "$prefix/api/sessions/$encId/file?path=$encPath&mode=text&maxBytes=$clampedBytes"
            }

            is FileBrowserSource.Workspace -> {
                val trimmedCwd = source.cwd.trim()
                if (trimmedCwd.isEmpty() || trimmedCwd.contains('\u0000')) return null
                val encCwd = AttentionInboxRequestBuilder.encodeQueryValue(trimmedCwd)
                "$prefix/api/workspaces/file?cwd=$encCwd&path=$encPath&maxBytes=$clampedBytes"
            }
        }

        return AttentionInboxRequestBuilder.getRequest(
            baseUrlString = normalized,
            path = endpointPath,
            cookieHeader = cookieHeader,
        )
    }

    private fun normalizeBase(raw: String): String? = try {
        ServerURLNormalizer.normalize(raw)
    } catch (_: ServerURLValidationError) {
        null
    }
}

interface NativeFileBrowserService {
    suspend fun listFiles(
        profile: ServerProfile,
        source: FileBrowserSource,
        dirPath: String = "",
        recursive: Boolean = false,
        limit: Int = NativeFileBrowserRequestBuilder.DEFAULT_LIMIT,
    ): WorkspaceFileListResponseDto

    suspend fun readFile(
        profile: ServerProfile,
        source: FileBrowserSource,
        filePath: String,
        maxBytes: Int = NativeFileBrowserRequestBuilder.DEFAULT_MAX_BYTES,
    ): WorkspaceFilePreviewResponseDto
}

@Serializable
private data class FileBrowserServerErrorDto(
    val error: Body? = null,
) {
    @Serializable
    data class Body(
        val code: String? = null,
        val message: String? = null,
    )
}

/**
 * Pure-JVM cookie-authenticated client consuming existing read-only endpoints:
 * - `GET [/h/<hostId>]/api/sessions/:id/files`
 * - `GET [/h/<hostId>]/api/sessions/:id/file?path=...&mode=text`
 * - `GET [/h/<hostId>]/api/workspaces/files?cwd=...`
 * - `GET [/h/<hostId>]/api/workspaces/file?cwd=...&path=...`
 *
 * Enforces [OriginGuard] and [SameOriginRedirectPolicy] via [HttpTransport].
 */
class NativeFileBrowserClient(
    private val transport: HttpTransport,
    private val cookieHeaderProvider: (Origin) -> String?,
) : NativeFileBrowserService {
    private val json = Json {
        ignoreUnknownKeys = true
    }

    override suspend fun listFiles(
        profile: ServerProfile,
        source: FileBrowserSource,
        dirPath: String,
        recursive: Boolean,
        limit: Int,
    ): WorkspaceFileListResponseDto {
        val (normalized, cookieHeader) = resolveAuthContext(profile)
        val request = NativeFileBrowserRequestBuilder.listFilesRequest(
            baseUrlString = normalized,
            source = source,
            dirPath = dirPath,
            recursive = recursive,
            limit = limit,
            cookieHeader = cookieHeader,
        ) ?: throw NativeFileBrowserError.Forbidden("Invalid workspace path.")

        val response = executeSameOrigin(request)
        throwIfBadStatus(response.statusCode, response.body)

        return try {
            json.decodeFromString<WorkspaceFileListResponseDto>(response.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw NativeFileBrowserError.DecodingError("Could not decode workspace directory listing.")
        }
    }

    override suspend fun readFile(
        profile: ServerProfile,
        source: FileBrowserSource,
        filePath: String,
        maxBytes: Int,
    ): WorkspaceFilePreviewResponseDto {
        val (normalized, cookieHeader) = resolveAuthContext(profile)
        val request = NativeFileBrowserRequestBuilder.readFileRequest(
            baseUrlString = normalized,
            source = source,
            filePath = filePath,
            maxBytes = maxBytes,
            cookieHeader = cookieHeader,
        ) ?: throw NativeFileBrowserError.Forbidden("Invalid file path.")

        val response = executeSameOrigin(request)
        throwIfBadStatus(response.statusCode, response.body)

        return try {
            json.decodeFromString<WorkspaceFilePreviewResponseDto>(response.body.toString(Charsets.UTF_8))
        } catch (_: Exception) {
            throw NativeFileBrowserError.DecodingError("Could not decode file preview response.")
        }
    }

    private fun resolveAuthContext(profile: ServerProfile): Pair<String, String> {
        val normalized = try {
            ServerURLNormalizer.normalize(profile.urlString)
        } catch (_: Exception) {
            throw NativeFileBrowserError.NotConfigured
        }
        val originGuard = OriginGuard.fromUrlString(normalized)
            ?: throw NativeFileBrowserError.NotConfigured
        val cookieHeader = cookieHeaderProvider(originGuard.allowedOrigin)
            ?.takeIf { it.isNotBlank() }
            ?: throw NativeFileBrowserError.SignedOut
        return normalized to cookieHeader
    }

    private suspend fun executeSameOrigin(request: HttpRequest): HttpResponse = try {
        transport.execute(request)
    } catch (ce: CancellationException) {
        throw ce
    } catch (_: SameOriginRedirectException) {
        throw NativeFileBrowserError.Forbidden("Refused unexpected cross-origin redirect.")
    } catch (err: Exception) {
        throw NativeFileBrowserError.NetworkError(err.message.orEmpty())
    }

    private fun throwIfBadStatus(statusCode: Int, body: ByteArray) {
        if (statusCode in 200..299) return
        val message = try {
            json.decodeFromString<FileBrowserServerErrorDto>(body.toString(Charsets.UTF_8))
                .error?.message.orEmpty()
        } catch (_: Exception) {
            ""
        }
        when (statusCode) {
            401 -> throw NativeFileBrowserError.SignedOut
            403 -> throw NativeFileBrowserError.Forbidden(message)
            404 -> throw NativeFileBrowserError.NotFound(message)
            415 -> throw NativeFileBrowserError.BinaryFile(message)
            else -> throw NativeFileBrowserError.ServerError(statusCode = statusCode, detail = message)
        }
    }
}

// ---- Strictly Memory-Only Cache & StateFlow Store ----

/**
 * Strictly in-memory LRU cache for workspace directory listings and bounded code previews (PA-408).
 * Zero disk, SharedPreferences, AppSearch, backup, or log writes.
 */
class NativeFileBrowserMemoryCache(
    private val maxDirectoryEntries: Int = MAX_DIRECTORY_ENTRIES,
    private val maxPreviewEntries: Int = MAX_PREVIEW_ENTRIES,
) {
    private val lock = Any()
    private val directories = LinkedHashMap<String, WorkspaceFileListResponseDto>()
    private val previews = LinkedHashMap<String, WorkspaceFilePreviewResponseDto>()

    fun getDirectory(key: String): WorkspaceFileListResponseDto? = synchronized(lock) {
        val hit = directories.remove(key) ?: return null
        directories[key] = hit
        hit
    }

    fun setDirectory(key: String, value: WorkspaceFileListResponseDto) {
        synchronized(lock) {
            directories.remove(key)
            directories[key] = value
            val cap = maxOf(1, maxDirectoryEntries)
            while (directories.size > cap) {
                val oldest = directories.keys.firstOrNull() ?: break
                directories.remove(oldest)
            }
        }
    }

    fun getPreview(key: String): WorkspaceFilePreviewResponseDto? = synchronized(lock) {
        val hit = previews.remove(key) ?: return null
        previews[key] = hit
        hit
    }

    fun setPreview(key: String, value: WorkspaceFilePreviewResponseDto) {
        synchronized(lock) {
            previews.remove(key)
            previews[key] = value
            val cap = maxOf(1, maxPreviewEntries)
            while (previews.size > cap) {
                val oldest = previews.keys.firstOrNull() ?: break
                previews.remove(oldest)
            }
        }
    }

    fun clearAll() {
        synchronized(lock) {
            directories.clear()
            previews.clear()
        }
    }

    val cachedDirectoryCount: Int
        get() = synchronized(lock) { directories.size }

    val cachedPreviewCount: Int
        get() = synchronized(lock) { previews.size }

    companion object {
        const val MAX_DIRECTORY_ENTRIES: Int = 24
        const val MAX_PREVIEW_ENTRIES: Int = 10
    }
}

data class FileBrowserBreadcrumb(
    val label: String,
    val path: String,
)

data class NativeFileBrowserUiState(
    val resolvedCwd: String = "",
    val currentDirPath: String = "",
    val entries: List<WorkspaceFileEntryDto> = emptyList(),
    val isCurrentDirTruncated: Boolean = false,
    val recursiveIndex: List<WorkspaceFileEntryDto> = emptyList(),
    val isRecursiveIndexTruncated: Boolean = false,
    val hasLoadedRecursiveIndex: Boolean = false,
    val isLoadingDirectory: Boolean = false,
    val isLoadingSearchIndex: Boolean = false,
    val directoryError: String? = null,
    val activeFilePath: String? = null,
    val activePreview: WorkspaceFilePreviewResponseDto? = null,
    val isLoadingFile: Boolean = false,
    val fileError: String? = null,
    val searchQuery: String = "",
    val isLocked: Boolean = false,
    val requiresWebLogin: Boolean = false,
) {
    /** Fuzzy matches over the recursive tree index (or current directory before index arrives). */
    val fuzzySearchMatches: List<WorkspaceFileFuzzyMatch>
        get() {
            if (isLocked) return emptyList()
            val q = searchQuery.trim()
            if (q.isEmpty()) return emptyList()
            val pool = if (hasLoadedRecursiveIndex) recursiveIndex else entries
            return WorkspaceFileFuzzyMatcher.filter(entries = pool, query = q)
        }

    val breadcrumbSegments: List<FileBrowserBreadcrumb>
        get() {
            val result = ArrayList<FileBrowserBreadcrumb>()
            result.add(FileBrowserBreadcrumb(label = "Root", path = ""))
            if (currentDirPath.isEmpty()) return result
            val acc = StringBuilder()
            for (part in currentDirPath.split('/')) {
                if (part.isEmpty()) continue
                if (acc.isNotEmpty()) acc.append('/')
                acc.append(part)
                result.add(FileBrowserBreadcrumb(label = part, path = acc.toString()))
            }
            return result
        }
}

/**
 * Strictly memory-only store backing `NativeCodeReaderScreen` (PA-408).
 *
 * Clears immediately on dismiss, App Lock, logout, server switch, or server deletion.
 * Uses monotonic scope/directory/index/file generations so stale in-flight responses
 * can never repopulate state or cache after a security boundary or navigation change.
 */
class NativeFileBrowserStore(
    private val service: NativeFileBrowserService,
    initialLocked: Boolean = false,
    private val cache: NativeFileBrowserMemoryCache = NativeFileBrowserMemoryCache(),
) {
    private val lock = Any()
    private val _state = MutableStateFlow(NativeFileBrowserUiState(isLocked = initialLocked))
    val state: StateFlow<NativeFileBrowserUiState> = _state.asStateFlow()
    val currentState: NativeFileBrowserUiState get() = _state.value

    @Volatile
    private var isLocked: Boolean = initialLocked

    private var scopeGeneration: Long = 0L
    private var dirGeneration: Long = 0L
    private var indexGeneration: Long = 0L
    private var fileGeneration: Long = 0L
    private var activeSourceKey: String? = null

    val cachedDirectoryCount: Int get() = cache.cachedDirectoryCount
    val cachedPreviewCount: Int get() = cache.cachedPreviewCount

    fun updateSearchQuery(query: String) {
        synchronized(lock) {
            if (isLocked) return
            _state.value = _state.value.copy(searchQuery = query)
        }
    }

    fun clearAll() {
        synchronized(lock) {
            clearLocked()
        }
    }

    fun clearActiveFile() {
        synchronized(lock) {
            fileGeneration += 1L
            _state.value = _state.value.copy(
                activeFilePath = null,
                activePreview = null,
                isLoadingFile = false,
                fileError = null,
            )
        }
    }

    fun setLocked(locked: Boolean) {
        synchronized(lock) {
            isLocked = locked
            if (locked) {
                clearLocked()
            } else {
                _state.value = _state.value.copy(isLocked = false)
            }
        }
    }

    fun setAuthenticated(authenticated: Boolean) {
        if (!authenticated) {
            clearAll()
        } else {
            synchronized(lock) {
                if (!isLocked) {
                    _state.value = _state.value.copy(requiresWebLogin = false)
                }
            }
        }
    }

    fun handleServerSwitched() = clearAll()

    fun handleServerDeleted() = clearAll()

    private fun clearLocked() {
        scopeGeneration += 1L
        dirGeneration += 1L
        indexGeneration += 1L
        fileGeneration += 1L
        activeSourceKey = null
        cache.clearAll()
        _state.value = NativeFileBrowserUiState(isLocked = isLocked)
    }

    suspend fun loadDirectory(
        profile: ServerProfile?,
        source: FileBrowserSource,
        dirPath: String = "",
        forceRefresh: Boolean = false,
    ) {
        if (!AppLockPolicy.allowsFileBrowserNetworkActivity(isLocked = isLocked)) {
            clearAll()
            return
        }
        if (profile == null) {
            synchronized(lock) {
                clearLocked()
                _state.value = _state.value.copy(directoryError = NativeFileBrowserError.NotConfigured.userMessage)
            }
            return
        }

        val sourceKey = "${profile.id}:${source.cacheKey}"
        val cacheKey = "$sourceKey:dir:$dirPath"
        val (capturedScope, capturedDir) = synchronized(lock) {
            if (!AppLockPolicy.allowsFileBrowserNetworkActivity(isLocked = isLocked)) {
                clearLocked()
                return
            }
            if (activeSourceKey != sourceKey) {
                clearLocked()
                activeSourceKey = sourceKey
            }
            if (!forceRefresh) {
                val cached = cache.getDirectory(cacheKey)
                if (cached != null) {
                    dirGeneration += 1L
                    _state.value = _state.value.copy(
                        resolvedCwd = cached.cwd,
                        currentDirPath = cached.path,
                        entries = sortedEntries(cached.entries),
                        isCurrentDirTruncated = cached.truncated,
                        directoryError = null,
                        requiresWebLogin = false,
                        isLoadingDirectory = false,
                    )
                    return
                }
            }
            dirGeneration += 1L
            _state.value = _state.value.copy(
                isLoadingDirectory = true,
                directoryError = null,
            )
            scopeGeneration to dirGeneration
        }

        try {
            val response = service.listFiles(
                profile = profile,
                source = source,
                dirPath = dirPath,
                recursive = false,
                limit = NativeFileBrowserRequestBuilder.DEFAULT_LIMIT,
            )
            synchronized(lock) {
                if (scopeGeneration != capturedScope || dirGeneration != capturedDir || isLocked) return
                val sorted = response.copy(entries = sortedEntries(response.entries))
                cache.setDirectory(cacheKey, sorted)
                _state.value = _state.value.copy(
                    resolvedCwd = sorted.cwd,
                    currentDirPath = sorted.path,
                    entries = sorted.entries,
                    isCurrentDirTruncated = sorted.truncated,
                    directoryError = null,
                    requiresWebLogin = false,
                    isLoadingDirectory = false,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeFileBrowserError) {
            synchronized(lock) {
                if (scopeGeneration != capturedScope || dirGeneration != capturedDir || isLocked) return
                _state.value = _state.value.copy(
                    isLoadingDirectory = false,
                    requiresWebLogin = err is NativeFileBrowserError.SignedOut,
                    directoryError = err.userMessage,
                )
            }
        } catch (err: Exception) {
            synchronized(lock) {
                if (scopeGeneration != capturedScope || dirGeneration != capturedDir || isLocked) return
                _state.value = _state.value.copy(
                    isLoadingDirectory = false,
                    directoryError = err.message?.ifBlank { null } ?: "Could not load workspace files.",
                )
            }
        }
    }

    suspend fun loadSearchIndexIfNeeded(
        profile: ServerProfile?,
        source: FileBrowserSource,
        forceRefresh: Boolean = false,
    ) {
        if (!AppLockPolicy.allowsFileBrowserNetworkActivity(isLocked = isLocked) || profile == null) {
            return
        }
        val sourceKey = "${profile.id}:${source.cacheKey}"
        val (capturedScope, capturedIdx) = synchronized(lock) {
            if (!AppLockPolicy.allowsFileBrowserNetworkActivity(isLocked = isLocked)) return
            val cur = _state.value
            if (activeSourceKey == sourceKey && (cur.hasLoadedRecursiveIndex || cur.isLoadingSearchIndex) && !forceRefresh) {
                return
            }
            if (activeSourceKey == null) {
                activeSourceKey = sourceKey
            } else if (activeSourceKey != sourceKey) {
                return
            }
            indexGeneration += 1L
            _state.value = cur.copy(isLoadingSearchIndex = true)
            scopeGeneration to indexGeneration
        }

        try {
            val response = service.listFiles(
                profile = profile,
                source = source,
                dirPath = "",
                recursive = true,
                limit = 1_500,
            )
            synchronized(lock) {
                if (scopeGeneration != capturedScope || indexGeneration != capturedIdx || isLocked) return
                _state.value = _state.value.copy(
                    recursiveIndex = response.entries,
                    isRecursiveIndexTruncated = response.truncated,
                    hasLoadedRecursiveIndex = true,
                    isLoadingSearchIndex = false,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Exception) {
            synchronized(lock) {
                if (scopeGeneration != capturedScope || indexGeneration != capturedIdx || isLocked) return
                _state.value = _state.value.copy(isLoadingSearchIndex = false)
            }
        }
    }

    suspend fun openFile(
        profile: ServerProfile?,
        source: FileBrowserSource,
        filePath: String,
        forceRefresh: Boolean = false,
    ) {
        if (!AppLockPolicy.allowsFileBrowserNetworkActivity(isLocked = isLocked)) {
            clearAll()
            return
        }
        if (profile == null) {
            synchronized(lock) {
                _state.value = _state.value.copy(fileError = NativeFileBrowserError.NotConfigured.userMessage)
            }
            return
        }

        val sourceKey = "${profile.id}:${source.cacheKey}"
        val cacheKey = "$sourceKey:file:$filePath"
        val (capturedScope, capturedFile) = synchronized(lock) {
            if (!AppLockPolicy.allowsFileBrowserNetworkActivity(isLocked = isLocked)) {
                clearLocked()
                return
            }
            if (activeSourceKey != sourceKey) {
                clearLocked()
                activeSourceKey = sourceKey
            }
            if (!forceRefresh) {
                val cached = cache.getPreview(cacheKey)
                if (cached != null) {
                    fileGeneration += 1L
                    _state.value = _state.value.copy(
                        activeFilePath = filePath,
                        activePreview = cached,
                        fileError = null,
                        isLoadingFile = false,
                        requiresWebLogin = false,
                    )
                    return
                }
            }
            fileGeneration += 1L
            _state.value = _state.value.copy(
                activeFilePath = filePath,
                activePreview = if (_state.value.activeFilePath == filePath) _state.value.activePreview else null,
                isLoadingFile = true,
                fileError = null,
            )
            scopeGeneration to fileGeneration
        }

        try {
            val preview = service.readFile(
                profile = profile,
                source = source,
                filePath = filePath,
                maxBytes = NativeFileBrowserRequestBuilder.DEFAULT_MAX_BYTES,
            )
            synchronized(lock) {
                if (scopeGeneration != capturedScope ||
                    fileGeneration != capturedFile ||
                    isLocked ||
                    _state.value.activeFilePath != filePath
                ) {
                    return
                }
                cache.setPreview(cacheKey, preview)
                _state.value = _state.value.copy(
                    activePreview = preview,
                    fileError = null,
                    isLoadingFile = false,
                    requiresWebLogin = false,
                )
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (err: NativeFileBrowserError) {
            synchronized(lock) {
                if (scopeGeneration != capturedScope || fileGeneration != capturedFile || isLocked) return
                _state.value = _state.value.copy(
                    isLoadingFile = false,
                    activePreview = null,
                    requiresWebLogin = err is NativeFileBrowserError.SignedOut,
                    fileError = err.userMessage,
                )
            }
        } catch (err: Exception) {
            synchronized(lock) {
                if (scopeGeneration != capturedScope || fileGeneration != capturedFile || isLocked) return
                _state.value = _state.value.copy(
                    isLoadingFile = false,
                    activePreview = null,
                    fileError = err.message?.ifBlank { null } ?: "Could not load file preview.",
                )
            }
        }
    }

    private fun sortedEntries(entries: List<WorkspaceFileEntryDto>): List<WorkspaceFileEntryDto> =
        entries.sortedWith(
            compareBy<WorkspaceFileEntryDto> { if (it.kind == WorkspaceFileEntryKind.DIR) 0 else 1 }
                .thenBy { it.name.lowercase(Locale.US) }
                .thenBy { it.name },
        )
}
