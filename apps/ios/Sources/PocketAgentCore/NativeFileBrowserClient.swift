import Combine
import Foundation

// MARK: - Workspace File Browser Wire DTOs (PA-395, Strictly In-Memory)

public enum WorkspaceFileEntryKind: String, Codable, Equatable, Hashable, Sendable {
    case file
    case dir
}

/// Wire entry matching `WorkspaceFileEntry` in `packages/protocol/src/session.ts`.
public struct WorkspaceFileEntryDTO: Identifiable, Codable, Equatable, Hashable, Sendable {
    public var id: String { path }
    public let path: String
    public let name: String
    public let kind: WorkspaceFileEntryKind
    public let size: Int?
    public let mtimeMs: Int64?
    public let `extension`: String?

    public init(
        path: String,
        name: String,
        kind: WorkspaceFileEntryKind,
        size: Int? = nil,
        mtimeMs: Int64? = nil,
        extension: String? = nil
    ) {
        self.path = path
        self.name = name
        self.kind = kind
        self.size = size
        self.mtimeMs = mtimeMs
        self.extension = `extension`
    }

    public var parentDirectory: String {
        guard let slash = path.lastIndex(of: "/") else { return "" }
        return String(path[..<slash])
    }

    public var formattedSize: String? {
        guard kind == .file, let size else { return nil }
        if size < 1024 {
            return "\(size) B"
        }
        let kb = Double(size) / 1024.0
        if kb < 1024.0 {
            return String(format: "%.1f KB", kb)
        }
        return String(format: "%.2f MB", kb / 1024.0)
    }
}

/// Wire response matching `WorkspaceFileListResponse` returned by
/// `GET /api/sessions/:id/files` and `GET /api/workspaces/files`.
public struct WorkspaceFileListResponseDTO: Codable, Equatable, Sendable {
    public let cwd: String
    public let path: String
    public let entries: [WorkspaceFileEntryDTO]
    public let truncated: Bool

    public init(
        cwd: String,
        path: String,
        entries: [WorkspaceFileEntryDTO],
        truncated: Bool
    ) {
        self.cwd = cwd
        self.path = path
        self.entries = entries
        self.truncated = truncated
    }
}

/// Wire response matching `WorkspaceFilePreviewResponse` returned by
/// `GET /api/sessions/:id/file?path=...&mode=text` and `GET /api/workspaces/file`.
public struct WorkspaceFilePreviewResponseDTO: Codable, Equatable, Sendable {
    public let cwd: String
    public let path: String
    public let name: String
    public let size: Int
    public let language: String?
    public let content: String
    public let truncated: Bool
    public let lineCount: Int
    public let mtimeMs: Int64

    public init(
        cwd: String,
        path: String,
        name: String,
        size: Int,
        language: String?,
        content: String,
        truncated: Bool,
        lineCount: Int,
        mtimeMs: Int64
    ) {
        self.cwd = cwd
        self.path = path
        self.name = name
        self.size = size
        self.language = language
        self.content = content
        self.truncated = truncated
        self.lineCount = lineCount
        self.mtimeMs = mtimeMs
    }

    public var lines: [String] {
        guard !content.isEmpty else { return [] }
        return content.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
    }
}

// MARK: - Open Request & Route Helpers

public enum FileBrowserSource: Equatable, Hashable, Sendable {
    case session(
        sessionID: String,
        hostID: String?,
        title: String,
        cwd: String?,
        transport: DiffViewerSessionTransport?
    )
    case workspace(
        cwd: String,
        hostID: String?,
        name: String,
        askAgentSessionID: String?,
        askAgentTransport: DiffViewerSessionTransport?
    )

    public var hostID: String? {
        switch self {
        case .session(_, let hostID, _, _, _),
             .workspace(_, let hostID, _, _, _):
            return hostID
        }
    }

    public var displayTitle: String {
        switch self {
        case .session(_, _, let title, _, _):
            let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? "Workspace Files" : trimmed
        case .workspace(_, _, let name, _, _):
            let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? "Workspace Files" : trimmed
        }
    }

    public var askAgentSessionID: String? {
        switch self {
        case .session(let sid, _, _, _, _):
            return sid
        case .workspace(_, _, _, let sid, _):
            return sid
        }
    }

    public var askAgentTransport: DiffViewerSessionTransport? {
        switch self {
        case .session(_, _, _, _, let transport):
            return transport
        case .workspace(_, _, _, _, let transport):
            return transport
        }
    }

    public var cacheKey: String {
        switch self {
        case .session(let sid, let hid, _, _, _):
            return "s:\(hid ?? "local"):\(sid)"
        case .workspace(let cwd, let hid, _, _, _):
            return "w:\(hid ?? "local"):\(cwd)"
        }
    }
}

public struct FileBrowserOpenRequest: Identifiable, Equatable, Hashable, Sendable {
    public var id: String {
        "\(source.cacheKey):\(initialPath ?? ""):\(initialLine ?? 0)"
    }

    public let source: FileBrowserSource
    public let initialPath: String?
    public let initialLine: Int?

    public init(
        source: FileBrowserSource,
        initialPath: String? = nil,
        initialLine: Int? = nil
    ) {
        self.source = source
        self.initialPath = initialPath
        self.initialLine = initialLine
    }
}

/// Parses session ID + optional Hub host ID from an active WebView URL fragment
/// (`#/s/<sessionId>` or `#/h/<hostId>/s/<sessionId>`) so `TerminalMacroBarView`
/// can launch the native file browser for the current PTY terminal session.
public enum FileBrowserRouteParser {
    public static func parseSession(from url: URL?) -> (sessionID: String, hostID: String?)? {
        guard let fragment = url?.fragment, !fragment.isEmpty else { return nil }
        return parseSession(fromHash: fragment)
    }

    public static func parseSession(fromHash rawHash: String) -> (sessionID: String, hostID: String?)? {
        var cleaned = rawHash.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.hasPrefix("#") { cleaned.removeFirst() }
        if let qIdx = cleaned.firstIndex(of: "?") {
            cleaned = String(cleaned[..<qIdx])
        }
        let segments = cleaned.split(separator: "/", omittingEmptySubsequences: true).map(String.init)
        if segments.count >= 2 && segments[0] == "s" {
            let sid = segments[1].removingPercentEncoding ?? segments[1]
            guard isSafeSegmentID(sid) else { return nil }
            return (sessionID: sid, hostID: nil)
        }
        if segments.count >= 4 && segments[0] == "h" && segments[2] == "s" {
            let hid = segments[1].removingPercentEncoding ?? segments[1]
            let sid = segments[3].removingPercentEncoding ?? segments[3]
            guard isSafeSegmentID(hid), isSafeSegmentID(sid) else {
                return nil
            }
            return (sessionID: sid, hostID: hid)
        }
        return nil
    }

    private static func isSafeSegmentID(_ value: String) -> Bool {
        guard NativeChromeValidator.isValidOpaqueID(value) else { return false }
        return value != "." && value != ".." && !value.contains("..")
    }
}

// MARK: - Path Validation & Fuzzy Filename Search

public enum WorkspaceFilePathValidator {
    public static let maxPathBytes = 1_024

    public static func validateRelativePath(_ raw: String, allowEmpty: Bool) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            return allowEmpty ? "" : nil
        }
        guard trimmed.utf8.count <= maxPathBytes,
              !trimmed.hasPrefix("/"),
              !trimmed.contains("\\"),
              !trimmed.unicodeScalars.contains("\0"),
              trimmed.rangeOfCharacter(from: .controlCharacters) == nil else {
            return nil
        }
        let parts = trimmed.split(separator: "/", omittingEmptySubsequences: false)
        var clean: [String] = []
        for part in parts {
            if part.isEmpty { continue }
            if part == "." || part == ".." {
                return nil
            }
            clean.append(String(part))
        }
        if clean.isEmpty {
            return allowEmpty ? "" : nil
        }
        return clean.joined(separator: "/")
    }
}

public struct WorkspaceFileFuzzyMatch: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { entry.id }
    public let entry: WorkspaceFileEntryDTO
    public let score: Int

    public init(entry: WorkspaceFileEntryDTO, score: Int) {
        self.entry = entry
        self.score = score
    }
}

/// Fast Foundation-only filename & relative-path fuzzy matcher for repository search.
public enum WorkspaceFileFuzzyMatcher {
    public static func filter(
        entries: [WorkspaceFileEntryDTO],
        query: String,
        maxResults: Int = 150
    ) -> [WorkspaceFileFuzzyMatch] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return entries.prefix(maxResults).map { WorkspaceFileFuzzyMatch(entry: $0, score: 0) }
        }
        let needle = trimmed.lowercased()
        let needleChars = Array(needle)
        var matches: [WorkspaceFileFuzzyMatch] = []
        matches.reserveCapacity(min(entries.count, maxResults))

        for entry in entries {
            if let score = scoreEntry(entry, needle: needle, needleChars: needleChars) {
                matches.append(WorkspaceFileFuzzyMatch(entry: entry, score: score))
            }
        }

        matches.sort { lhs, rhs in
            if lhs.score != rhs.score { return lhs.score > rhs.score }
            if lhs.entry.kind != rhs.entry.kind {
                return lhs.entry.kind == .file
            }
            if lhs.entry.path.count != rhs.entry.path.count {
                return lhs.entry.path.count < rhs.entry.path.count
            }
            return lhs.entry.path.localizedStandardCompare(rhs.entry.path) == .orderedAscending
        }

        if matches.count > maxResults {
            return Array(matches.prefix(maxResults))
        }
        return matches
    }

    private static func scoreEntry(
        _ entry: WorkspaceFileEntryDTO,
        needle: String,
        needleChars: [Character]
    ) -> Int? {
        let lowerName = entry.name.lowercased()
        let lowerPath = entry.path.lowercased()

        // Strongest boosts for direct basename hits.
        if lowerName == needle {
            return 10_000 + (entry.kind == .file ? 50 : 0)
        }
        if lowerName.hasPrefix(needle) {
            return 8_000 - lowerName.count + (entry.kind == .file ? 50 : 0)
        }
        if let range = lowerName.range(of: needle) {
            let offset = lowerName.distance(from: lowerName.startIndex, to: range.lowerBound)
            return 6_000 - offset * 8 - lowerName.count + (entry.kind == .file ? 50 : 0)
        }
        if let range = lowerPath.range(of: needle) {
            let offset = lowerPath.distance(from: lowerPath.startIndex, to: range.lowerBound)
            return 4_000 - offset * 4 - lowerPath.count + (entry.kind == .file ? 50 : 0)
        }

        // Prefer basename subsequence match (with camelCase boundary awareness) before full-path fuzzy match.
        if let nameFuzzy = fuzzySubsequenceScore(
            original: entry.name,
            lower: lowerName,
            needleChars: needleChars,
            baseScore: 2_500
        ) {
            return nameFuzzy + (entry.kind == .file ? 50 : 0)
        }

        if let pathFuzzy = fuzzySubsequenceScore(
            original: entry.path,
            lower: lowerPath,
            needleChars: needleChars,
            baseScore: 1_000
        ) {
            return pathFuzzy + (entry.kind == .file ? 25 : 0)
        }

        return nil
    }

    private static func fuzzySubsequenceScore(
        original: String,
        lower: String,
        needleChars: [Character],
        baseScore: Int
    ) -> Int? {
        let origChars = Array(original)
        let lowerChars = Array(lower)
        var pIdx = 0
        var nIdx = 0
        var score = baseScore
        var consecutive = 0
        var lastMatchPos = -2

        while pIdx < lowerChars.count && nIdx < needleChars.count {
            if lowerChars[pIdx] == needleChars[nIdx] {
                if pIdx == lastMatchPos + 1 {
                    consecutive += 1
                    score += 30 + consecutive * 10
                } else {
                    consecutive = 0
                }
                let isCamelBoundary = pIdx < origChars.count
                    && origChars[pIdx].isUppercase
                    && (pIdx == 0 || !origChars[pIdx - 1].isUppercase)
                if pIdx == 0 || isWordBoundary(lowerChars[pIdx - 1]) || isCamelBoundary {
                    score += 55
                }
                lastMatchPos = pIdx
                nIdx += 1
            }
            pIdx += 1
        }

        guard nIdx == needleChars.count else { return nil }
        return max(1, score - lowerChars.count)
    }

    private static func isWordBoundary(_ ch: Character) -> Bool {
        ch == "/" || ch == "_" || ch == "-" || ch == "." || ch == " "
    }
}

// MARK: - Syntax Highlighting (Foundation-Only, 120 Hz Safe)

/// Language-aware O(n) line syntax highlighter built on `NativeCodeToken` so
/// `NativeCodeReaderView` highlights Swift, TypeScript/JS, Python, Rust, Go,
/// JSON, YAML, Shell, SQL, HTML/XML, CSS, C/C++, and Markdown cleanly at 120 Hz.
public enum CodeReaderSyntaxHighlighter {
    private static let sharedKeywords: Set<String> = [
        "if", "else", "for", "while", "switch", "case", "default", "break", "continue",
        "return", "try", "catch", "finally", "throw", "throws", "async", "await",
        "true", "false", "null", "nil", "none", "undefined", "import", "from", "export",
        "as", "in", "is", "not", "and", "or", "new", "this", "self", "super",
    ]

    private static let swiftKeywords: Set<String> = sharedKeywords.union([
        "func", "let", "var", "struct", "class", "enum", "protocol", "extension",
        "guard", "public", "private", "internal", "fileprivate", "open", "static",
        "final", "override", "mutating", "init", "deinit", "typealias", "associatedtype",
        "where", "defer", "do", "repeat", "actor", "nonisolated", "some", "any",
    ])

    private static let jsTsKeywords: Set<String> = sharedKeywords.union([
        "const", "let", "var", "function", "class", "interface", "type", "enum",
        "extends", "implements", "readonly", "public", "private", "protected",
        "static", "abstract", "namespace", "declare", "module", "typeof", "keyof",
        "instanceof", "void", "never", "unknown", "any", "string", "number", "boolean",
        "yield", "of", "delete",
    ])

    private static let pythonKeywords: Set<String> = sharedKeywords.union([
        "def", "class", "lambda", "pass", "raise", "with", "yield", "elif", "del",
        "global", "nonlocal", "assert", "True", "False", "None",
    ])

    private static let rustGoKeywords: Set<String> = sharedKeywords.union([
        "fn", "pub", "mut", "impl", "trait", "struct", "enum", "match", "mod", "use",
        "crate", "ref", "move", "unsafe", "extern", "loop", "let", "const", "type",
        "func", "package", "var", "interface", "chan", "go", "defer", "select", "range",
        "map", "fallthrough",
    ])

    private static let sqlKeywords: Set<String> = [
        "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET",
        "DELETE", "CREATE", "TABLE", "INDEX", "DROP", "ALTER", "JOIN", "LEFT",
        "RIGHT", "INNER", "OUTER", "ON", "GROUP", "BY", "ORDER", "LIMIT", "OFFSET",
        "AS", "AND", "OR", "NOT", "NULL", "PRIMARY", "KEY", "FOREIGN", "REFERENCES",
        "select", "from", "where", "insert", "into", "values", "update", "set",
        "delete", "create", "table", "index", "drop", "alter", "join", "on", "as",
        "and", "or", "not", "null", "limit",
    ]

    public static func tokenizeLine(_ line: String, language: String?) -> [NativeCodeToken] {
        guard !line.isEmpty else { return [] }
        let lang = language?.lowercased() ?? ""

        // Hash-comment languages (Python, Bash, YAML, TOML, Ruby, Dockerfile, Makefile).
        let supportsHashComments = [
            "python", "bash", "yaml", "toml", "ruby", "dockerfile", "makefile", "ini", "",
        ].contains(lang)
        let supportsSlashComments = ![
            "python", "bash", "yaml", "toml", "sql", "markdown", "html", "xml",
        ].contains(lang)
        let supportsDashComments = (lang == "sql")

        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if (supportsSlashComments && trimmed.hasPrefix("//"))
            || (supportsHashComments && trimmed.hasPrefix("#") && lang != "markdown")
            || (supportsDashComments && trimmed.hasPrefix("--")) {
            return [NativeCodeToken(kind: .comment, text: line)]
        }

        if lang == "markdown" {
            if trimmed.hasPrefix("#") {
                return [NativeCodeToken(kind: .keyword, text: line)]
            }
            if trimmed.hasPrefix(">") {
                return [NativeCodeToken(kind: .comment, text: line)]
            }
        }

        let keywords = keywordSet(for: lang)
        var tokens: [NativeCodeToken] = []
        var idx = line.startIndex
        var plainBuffer = ""

        func flushPlain() {
            if !plainBuffer.isEmpty {
                tokens.append(NativeCodeToken(kind: .plain, text: plainBuffer))
                plainBuffer.removeAll(keepingCapacity: true)
            }
        }

        while idx < line.endIndex {
            let ch = line[idx]

            // Inline `//` comment.
            if supportsSlashComments && ch == "/",
               let next = line.index(idx, offsetBy: 1, limitedBy: line.endIndex),
               next < line.endIndex,
               line[next] == "/" {
                flushPlain()
                tokens.append(NativeCodeToken(kind: .comment, text: String(line[idx...])))
                return tokens
            }

            // Inline `#` comment (outside strings).
            if supportsHashComments && lang != "markdown" && lang != "" && ch == "#" {
                flushPlain()
                tokens.append(NativeCodeToken(kind: .comment, text: String(line[idx...])))
                return tokens
            }

            // Inline `--` SQL comment.
            if supportsDashComments && ch == "-",
               let next = line.index(idx, offsetBy: 1, limitedBy: line.endIndex),
               next < line.endIndex,
               line[next] == "-" {
                flushPlain()
                tokens.append(NativeCodeToken(kind: .comment, text: String(line[idx...])))
                return tokens
            }

            // String literals (`"`, `'`, `` ` ``).
            if ch == "\"" || ch == "'" || ch == "`" {
                flushPlain()
                let quote = ch
                var end = line.index(after: idx)
                var escaped = false
                while end < line.endIndex {
                    let c = line[end]
                    end = line.index(after: end)
                    if escaped {
                        escaped = false
                    } else if c == "\\" {
                        escaped = true
                    } else if c == quote {
                        break
                    }
                }
                let literal = String(line[idx..<end])
                // Highlight JSON property keys distinctly as typeName for readability.
                if lang == "json" && quote == "\"" {
                    var lookahead = end
                    while lookahead < line.endIndex && (line[lookahead] == " " || line[lookahead] == "\t") {
                        lookahead = line.index(after: lookahead)
                    }
                    if lookahead < line.endIndex && line[lookahead] == ":" {
                        tokens.append(NativeCodeToken(kind: .typeName, text: literal))
                        idx = end
                        continue
                    }
                }
                tokens.append(NativeCodeToken(kind: .string, text: literal))
                idx = end
                continue
            }

            // Attribute / decorator (`@MainActor`, `@Published`, `@decorator`).
            if ch == "@",
               let next = line.index(idx, offsetBy: 1, limitedBy: line.endIndex),
               next < line.endIndex,
               line[next].isLetter {
                flushPlain()
                var end = next
                while end < line.endIndex && (line[end].isLetter || line[end].isNumber || line[end] == "_") {
                    end = line.index(after: end)
                }
                tokens.append(NativeCodeToken(kind: .keyword, text: String(line[idx..<end])))
                idx = end
                continue
            }

            // Identifiers, keywords, and PascalCase type names.
            if ch.isLetter || ch == "_" {
                var end = line.index(after: idx)
                while end < line.endIndex && (line[end].isLetter || line[end].isNumber || line[end] == "_") {
                    end = line.index(after: end)
                }
                let word = String(line[idx..<end])
                if keywords.contains(word) {
                    flushPlain()
                    tokens.append(NativeCodeToken(kind: .keyword, text: word))
                } else if let first = word.first, first.isUppercase, word.count > 1, lang != "sql" {
                    flushPlain()
                    tokens.append(NativeCodeToken(kind: .typeName, text: word))
                } else {
                    plainBuffer.append(word)
                }
                idx = end
                continue
            }

            // Number literals (including hex `0x...`).
            if ch.isNumber {
                flushPlain()
                var end = line.index(after: idx)
                while end < line.endIndex {
                    let c = line[end]
                    if c.isNumber || c == "." || c == "_" || c == "x" || c == "X"
                        || ("a"..."f").contains(c) || ("A"..."F").contains(c) {
                        end = line.index(after: end)
                    } else {
                        break
                    }
                }
                tokens.append(NativeCodeToken(kind: .number, text: String(line[idx..<end])))
                idx = end
                continue
            }

            plainBuffer.append(ch)
            idx = line.index(after: idx)
        }

        flushPlain()
        return tokens
    }

    private static func keywordSet(for lang: String) -> Set<String> {
        switch lang {
        case "swift": return swiftKeywords
        case "typescript", "javascript": return jsTsKeywords
        case "python": return pythonKeywords
        case "rust", "go": return rustGoKeywords
        case "sql": return sqlKeywords
        case "json": return ["true", "false", "null"]
        default: return swiftKeywords.union(jsTsKeywords).union(pythonKeywords)
        }
    }
}

// MARK: - Line-Reference "Ask Agent" Formatter (Never Auto-Sends)

/// Formats tap-any-line references from `NativeCodeReaderView` to pre-fill
/// `PromptBox` / `NativeChatView` — strictly pre-fill only, NEVER auto-sending.
public enum CodeReaderAskAgentFormatter {
    public static let defaultMaxSnippetChars = 400
    public static let defaultMaxPromptChars = 900

    public static func formatLineReference(
        filePath: String,
        lineNumber: Int,
        endLineNumber: Int? = nil,
        snippet: String,
        language: String? = nil,
        maxSnippetChars: Int = defaultMaxSnippetChars,
        maxPromptChars: Int = defaultMaxPromptChars
    ) -> String {
        let safePath = sanitizeSingleLine(filePath, maxChars: 240)
        let startLine = max(1, lineNumber)
        let location: String
        if let endLineNumber, endLineNumber > startLine {
            location = "\(safePath):\(startLine)-\(endLineNumber)"
        } else {
            location = "\(safePath):\(startLine)"
        }

        let cleanSnippet = sanitizeSnippet(snippet, maxChars: maxSnippetChars)
        let safeLang = sanitizeLanguageFenceTag(language)

        let formatted: String
        if cleanSnippet.isEmpty {
            formatted = "Regarding `\(location)`:\n"
        } else {
            formatted = "Regarding `\(location)`:\n```\(safeLang)\n\(cleanSnippet)\n```\n"
        }

        if formatted.count <= maxPromptChars {
            return formatted
        }
        return String(formatted.prefix(max(16, maxPromptChars - 1))) + "…"
    }

    public static func buildAskAgentPayload(
        request: FileBrowserOpenRequest,
        filePath: String,
        lineNumber: Int,
        endLineNumber: Int? = nil,
        snippet: String,
        language: String? = nil
    ) -> DiffViewerAskAgentPayload? {
        guard let sessionID = request.source.askAgentSessionID,
              NativeChromeValidator.isValidOpaqueID(sessionID) else {
            return nil
        }
        let promptText = formatLineReference(
            filePath: filePath,
            lineNumber: lineNumber,
            endLineNumber: endLineNumber,
            snippet: snippet,
            language: language
        )
        return DiffViewerAskAgentPayload(
            sessionId: sessionID,
            hostId: request.source.hostID,
            kind: .session,
            filePath: filePath,
            lineNumber: max(1, lineNumber),
            promptText: promptText
        )
    }

    private static func sanitizeSingleLine(_ raw: String, maxChars: Int) -> String {
        var out = ""
        out.reserveCapacity(min(raw.count, maxChars))
        for scalar in raw.unicodeScalars {
            if CharacterSet.controlCharacters.contains(scalar) || scalar == "\0" || scalar == "`" {
                continue
            }
            out.unicodeScalars.append(scalar)
            if out.count >= maxChars { break }
        }
        return out.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func sanitizeSnippet(_ raw: String, maxChars: Int) -> String {
        let normalized = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        var filtered = ""
        filtered.reserveCapacity(min(normalized.count, maxChars))
        for scalar in normalized.unicodeScalars {
            if scalar == "\n" || scalar == "\t" || !CharacterSet.controlCharacters.contains(scalar) {
                filtered.unicodeScalars.append(scalar)
                if filtered.count >= maxChars {
                    filtered.append("…")
                    break
                }
            }
        }
        return filtered
            .replacingOccurrences(of: "```", with: "` ` `")
            .trimmingCharacters(in: .newlines)
    }

    private static func sanitizeLanguageFenceTag(_ raw: String?) -> String {
        guard let raw else { return "" }
        let allowed = raw.lowercased().filter { $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" }
        return String(allowed.prefix(24))
    }
}

// MARK: - Authenticated Request Builder & Service Client

public enum NativeFileBrowserError: Error, Equatable, LocalizedError, Sendable {
    case appLocked
    case notConfigured
    case signedOut
    case forbidden(String)
    case notFound(String)
    case binaryFile(String)
    case serverError(statusCode: Int, message: String)
    case networkError(String)
    case decodingError(String)

    public var errorDescription: String? {
        switch self {
        case .appLocked:
            return "Unlock PocketAgent to browse workspace files."
        case .notConfigured:
            return "No PocketAgent server is configured."
        case .signedOut:
            return "Sign in required to browse workspace files."
        case .forbidden(let message):
            return message.isEmpty ? "Access to this file or directory is not permitted." : message
        case .notFound(let message):
            return message.isEmpty ? "File or directory not found." : message
        case .binaryFile(let message):
            return message.isEmpty ? "Binary file cannot be previewed as text." : message
        case .serverError(let code, let message):
            return message.isEmpty ? "Server returned HTTP \(code)." : message
        case .networkError(let message):
            return message.isEmpty ? "Could not reach your PocketAgent server." : message
        case .decodingError(let message):
            return message.isEmpty ? "Unexpected server response format." : message
        }
    }
}

public enum NativeFileBrowserRequestBuilder {
    public static func listFilesRequest(
        baseURLString: String,
        source: FileBrowserSource,
        dirPath: String = "",
        recursive: Bool = false,
        limit: Int = 500,
        cookieHeader: String
    ) -> URLRequest? {
        guard let cleanPath = WorkspaceFilePathValidator.validateRelativePath(dirPath, allowEmpty: true),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: source.hostID)
        let clampedLimit = max(1, min(2_000, limit))
        var queryItems: [String] = ["limit=\(clampedLimit)"]
        if !cleanPath.isEmpty {
            queryItems.append("path=\(AttentionInboxRequestBuilder.encodeQueryValue(cleanPath))")
        }
        if recursive {
            queryItems.append("recursive=1")
        }

        let endpointPath: String
        switch source {
        case .session(let sessionID, _, _, _, _):
            guard NativeChromeValidator.isValidOpaqueID(sessionID) else { return nil }
            let encID = AttentionInboxRequestBuilder.encodeSegment(sessionID)
            endpointPath = "\(prefix)/api/sessions/\(encID)/files?\(queryItems.joined(separator: "&"))"

        case .workspace(let cwd, _, _, _, _):
            let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmedCwd.isEmpty, !trimmedCwd.unicodeScalars.contains("\0") else { return nil }
            queryItems.insert("cwd=\(AttentionInboxRequestBuilder.encodeQueryValue(trimmedCwd))", at: 0)
            endpointPath = "\(prefix)/api/workspaces/files?\(queryItems.joined(separator: "&"))"
        }

        return AttentionInboxRequestBuilder.getRequest(
            baseURLString: normalized,
            path: endpointPath,
            cookieHeader: cookieHeader
        )
    }

    public static func readFileRequest(
        baseURLString: String,
        source: FileBrowserSource,
        filePath: String,
        maxBytes: Int = 256 * 1024,
        cookieHeader: String
    ) -> URLRequest? {
        guard let cleanPath = WorkspaceFilePathValidator.validateRelativePath(filePath, allowEmpty: false),
              let normalized = try? ServerURLNormalizer.normalize(baseURLString) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: source.hostID)
        let clampedBytes = max(1_024, min(256 * 1024, maxBytes))
        let encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanPath)

        let endpointPath: String
        switch source {
        case .session(let sessionID, _, _, _, _):
            guard NativeChromeValidator.isValidOpaqueID(sessionID) else { return nil }
            let encID = AttentionInboxRequestBuilder.encodeSegment(sessionID)
            endpointPath = "\(prefix)/api/sessions/\(encID)/file?path=\(encPath)&mode=text&maxBytes=\(clampedBytes)"

        case .workspace(let cwd, _, _, _, _):
            let trimmedCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmedCwd.isEmpty, !trimmedCwd.unicodeScalars.contains("\0") else { return nil }
            let encCwd = AttentionInboxRequestBuilder.encodeQueryValue(trimmedCwd)
            endpointPath = "\(prefix)/api/workspaces/file?cwd=\(encCwd)&path=\(encPath)&maxBytes=\(clampedBytes)"
        }

        return AttentionInboxRequestBuilder.getRequest(
            baseURLString: normalized,
            path: endpointPath,
            cookieHeader: cookieHeader
        )
    }
}

public protocol NativeFileBrowserService: Sendable {
    func listFiles(
        profile: ServerProfile,
        source: FileBrowserSource,
        dirPath: String,
        recursive: Bool,
        limit: Int
    ) async throws -> WorkspaceFileListResponseDTO

    func readFile(
        profile: ServerProfile,
        source: FileBrowserSource,
        filePath: String,
        maxBytes: Int
    ) async throws -> WorkspaceFilePreviewResponseDTO
}

private struct FileBrowserServerErrorDTO: Decodable {
    struct Body: Decodable {
        let code: String?
        let message: String?
    }
    let error: Body?
}

public final class NativeFileBrowserClient: NativeFileBrowserService, @unchecked Sendable {
    private let transport: HeadlessHTTPTransport
    private let cookieProvider: SessionCookieProvider

    public init(
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        cookieProvider: SessionCookieProvider
    ) {
        self.transport = transport
        self.cookieProvider = cookieProvider
    }

    public func listFiles(
        profile: ServerProfile,
        source: FileBrowserSource,
        dirPath: String = "",
        recursive: Bool = false,
        limit: Int = 500
    ) async throws -> WorkspaceFileListResponseDTO {
        guard let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let baseURL = URL(string: normalized) else {
            throw NativeFileBrowserError.notConfigured
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty else {
            throw NativeFileBrowserError.signedOut
        }
        guard let urlReq = NativeFileBrowserRequestBuilder.listFilesRequest(
            baseURLString: normalized,
            source: source,
            dirPath: dirPath,
            recursive: recursive,
            limit: limit,
            cookieHeader: cookieHeader
        ) else {
            throw NativeFileBrowserError.forbidden("Invalid workspace path.")
        }

        let (data, http) = try await perform(urlReq, originGuard: originGuard)
        try throwIfBadStatus(http.statusCode, data: data)

        do {
            return try JSONDecoder().decode(WorkspaceFileListResponseDTO.self, from: data)
        } catch {
            throw NativeFileBrowserError.decodingError("Could not decode workspace directory listing.")
        }
    }

    public func readFile(
        profile: ServerProfile,
        source: FileBrowserSource,
        filePath: String,
        maxBytes: Int = 256 * 1024
    ) async throws -> WorkspaceFilePreviewResponseDTO {
        guard let normalized = try? ServerURLNormalizer.normalize(profile.urlString),
              let originGuard = OriginGuard(allowedURLString: normalized),
              let baseURL = URL(string: normalized) else {
            throw NativeFileBrowserError.notConfigured
        }
        guard let cookieHeader = await cookieProvider.cookieHeader(for: baseURL),
              !cookieHeader.isEmpty else {
            throw NativeFileBrowserError.signedOut
        }
        guard let urlReq = NativeFileBrowserRequestBuilder.readFileRequest(
            baseURLString: normalized,
            source: source,
            filePath: filePath,
            maxBytes: maxBytes,
            cookieHeader: cookieHeader
        ) else {
            throw NativeFileBrowserError.forbidden("Invalid file path.")
        }

        let (data, http) = try await perform(urlReq, originGuard: originGuard)
        try throwIfBadStatus(http.statusCode, data: data)

        do {
            return try JSONDecoder().decode(WorkspaceFilePreviewResponseDTO.self, from: data)
        } catch {
            throw NativeFileBrowserError.decodingError("Could not decode file preview response.")
        }
    }

    private func perform(
        _ req: URLRequest,
        originGuard: OriginGuard
    ) async throws -> (Data, HTTPURLResponse) {
        do {
            return try await transport.data(for: req, originGuard: originGuard)
        } catch let err as HeadlessClientError {
            throw mapHeadlessError(err)
        } catch {
            throw NativeFileBrowserError.networkError(error.localizedDescription)
        }
    }

    private func throwIfBadStatus(_ statusCode: Int, data: Data) throws {
        guard !(200...299).contains(statusCode) else { return }
        let envelope = try? JSONDecoder().decode(FileBrowserServerErrorDTO.self, from: data)
        let message = envelope?.error?.message ?? ""
        switch statusCode {
        case 401:
            throw NativeFileBrowserError.signedOut
        case 403:
            throw NativeFileBrowserError.forbidden(message)
        case 404:
            throw NativeFileBrowserError.notFound(message)
        case 415:
            throw NativeFileBrowserError.binaryFile(message)
        default:
            throw NativeFileBrowserError.serverError(statusCode: statusCode, message: message)
        }
    }

    private func mapHeadlessError(_ error: HeadlessClientError) -> NativeFileBrowserError {
        switch error {
        case .appLocked: return .appLocked
        case .signedOut: return .signedOut
        case .notConfigured, .invalidServerURL: return .notConfigured
        case .crossOriginRedirectRefused: return .forbidden("Refused unexpected cross-origin redirect.")
        case .serverError(let code, let msg): return .serverError(statusCode: code, message: msg)
        case .networkUnavailable(let msg): return .networkError(msg)
        default: return .networkError(error.localizedDescription)
        }
    }
}

// MARK: - Strictly Memory-Only Cache & Observable Store

/// Strictly in-memory LRU cache for workspace directory listings and bounded
/// code previews (PA-395). Zero disk, `UserDefaults`, App Group, or log writes.
public final class NativeFileBrowserMemoryCache: @unchecked Sendable {
    public static let maxDirectoryEntries = 24
    public static let maxPreviewEntries = 10

    private let lock = NSLock()
    private var directories: [String: WorkspaceFileListResponseDTO] = [:]
    private var dirOrder: [String] = []
    private var previews: [String: WorkspaceFilePreviewResponseDTO] = [:]
    private var previewOrder: [String] = []

    public init() {}

    public func getDirectory(forKey key: String) -> WorkspaceFileListResponseDTO? {
        lock.lock()
        defer { lock.unlock() }
        return directories[key]
    }

    public func setDirectory(_ value: WorkspaceFileListResponseDTO, forKey key: String) {
        lock.lock()
        defer { lock.unlock() }
        directories[key] = value
        dirOrder.removeAll { $0 == key }
        dirOrder.append(key)
        while dirOrder.count > Self.maxDirectoryEntries {
            let oldest = dirOrder.removeFirst()
            directories.removeValue(forKey: oldest)
        }
    }

    public func getPreview(forKey key: String) -> WorkspaceFilePreviewResponseDTO? {
        lock.lock()
        defer { lock.unlock() }
        return previews[key]
    }

    public func setPreview(_ value: WorkspaceFilePreviewResponseDTO, forKey key: String) {
        lock.lock()
        defer { lock.unlock() }
        previews[key] = value
        previewOrder.removeAll { $0 == key }
        previewOrder.append(key)
        while previewOrder.count > Self.maxPreviewEntries {
            let oldest = previewOrder.removeFirst()
            previews.removeValue(forKey: oldest)
        }
    }

    public func clearAll() {
        lock.lock()
        defer { lock.unlock() }
        directories.removeAll(keepingCapacity: false)
        dirOrder.removeAll(keepingCapacity: false)
        previews.removeAll(keepingCapacity: false)
        previewOrder.removeAll(keepingCapacity: false)
    }

    public var cachedDirectoryCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return directories.count
    }

    public var cachedPreviewCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return previews.count
    }
}

/// Strictly memory-only store backing the Workspace File Browser & Code Reader (PA-395).
/// Clears immediately on dismiss, App Lock, logout, server switch, or server delete.
@MainActor
public final class NativeFileBrowserStore: ObservableObject {
    @Published public private(set) var resolvedCwd: String = ""
    @Published public private(set) var currentDirPath: String = ""
    @Published public private(set) var entries: [WorkspaceFileEntryDTO] = []
    @Published public private(set) var isCurrentDirTruncated: Bool = false
    @Published public private(set) var recursiveIndex: [WorkspaceFileEntryDTO] = []
    @Published public private(set) var isRecursiveIndexTruncated: Bool = false
    @Published public private(set) var hasLoadedRecursiveIndex: Bool = false
    @Published public private(set) var isLoadingDirectory: Bool = false
    @Published public private(set) var isLoadingSearchIndex: Bool = false
    @Published public private(set) var directoryError: String?

    @Published public private(set) var activeFilePath: String?
    @Published public private(set) var activePreview: WorkspaceFilePreviewResponseDTO?
    @Published public private(set) var isLoadingFile: Bool = false
    @Published public private(set) var fileError: String?

    @Published public var searchQuery: String = ""
    @Published public private(set) var isLocked: Bool = false
    @Published public private(set) var requiresWebLogin: Bool = false

    private let service: NativeFileBrowserService
    private let cache = NativeFileBrowserMemoryCache()
    private var stateGeneration: UInt64 = 0
    private var activeSourceKey: String?

    public init(service: NativeFileBrowserService) {
        self.service = service
    }

    public var cachedDirectoryCount: Int { cache.cachedDirectoryCount }
    public var cachedPreviewCount: Int { cache.cachedPreviewCount }

    /// Fuzzy search matches over the recursive tree index (or current directory before index arrives).
    public var fuzzySearchMatches: [WorkspaceFileFuzzyMatch] {
        guard !isLocked else { return [] }
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return [] }
        let pool = hasLoadedRecursiveIndex ? recursiveIndex : entries
        return WorkspaceFileFuzzyMatcher.filter(entries: pool, query: q)
    }

    public var breadcrumbSegments: [(label: String, path: String)] {
        var result: [(label: String, path: String)] = [("Root", "")]
        guard !currentDirPath.isEmpty else { return result }
        var acc = ""
        for part in currentDirPath.split(separator: "/") {
            acc = acc.isEmpty ? String(part) : "\(acc)/\(part)"
            result.append((String(part), acc))
        }
        return result
    }

    public func clearAll() {
        stateGeneration &+= 1
        cache.clearAll()
        activeSourceKey = nil
        resolvedCwd = ""
        currentDirPath = ""
        entries = []
        isCurrentDirTruncated = false
        recursiveIndex = []
        isRecursiveIndexTruncated = false
        hasLoadedRecursiveIndex = false
        isLoadingDirectory = false
        isLoadingSearchIndex = false
        directoryError = nil
        activeFilePath = nil
        activePreview = nil
        isLoadingFile = false
        fileError = nil
        searchQuery = ""
        requiresWebLogin = false
    }

    public func clearActiveFile() {
        activeFilePath = nil
        activePreview = nil
        isLoadingFile = false
        fileError = nil
    }

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            clearAll()
        }
    }

    public func setAuthenticated(_ authenticated: Bool) {
        if !authenticated {
            clearAll()
        }
    }

    public func handleServerSwitched() {
        clearAll()
    }

    public func handleServerDeleted() {
        clearAll()
    }

    public func loadDirectory(
        profile: ServerProfile?,
        source: FileBrowserSource,
        dirPath: String = "",
        forceRefresh: Bool = false
    ) async {
        guard AppLockPolicy.allowsFileBrowserNetworkActivity(isLocked: isLocked) else {
            clearAll()
            return
        }
        guard let profile else {
            clearAll()
            directoryError = NativeFileBrowserError.notConfigured.errorDescription
            return
        }

        let sourceKey = "\(profile.id.uuidString):\(source.cacheKey)"
        if activeSourceKey != sourceKey {
            clearAll()
            activeSourceKey = sourceKey
        }

        let cacheKey = "\(sourceKey):dir:\(dirPath)"
        if !forceRefresh, let cached = cache.getDirectory(forKey: cacheKey) {
            resolvedCwd = cached.cwd
            currentDirPath = cached.path
            entries = cached.entries
            isCurrentDirTruncated = cached.truncated
            directoryError = nil
            requiresWebLogin = false
            return
        }

        stateGeneration &+= 1
        let capturedGen = stateGeneration
        isLoadingDirectory = true
        directoryError = nil

        do {
            let response = try await service.listFiles(
                profile: profile,
                source: source,
                dirPath: dirPath,
                recursive: false,
                limit: 500
            )
            guard stateGeneration == capturedGen, !isLocked else { return }
            resolvedCwd = response.cwd
            currentDirPath = response.path
            entries = response.entries
            isCurrentDirTruncated = response.truncated
            directoryError = nil
            requiresWebLogin = false
            isLoadingDirectory = false
            cache.setDirectory(response, forKey: cacheKey)
        } catch let err as NativeFileBrowserError {
            guard stateGeneration == capturedGen, !isLocked else { return }
            isLoadingDirectory = false
            if case .signedOut = err {
                requiresWebLogin = true
            }
            directoryError = err.errorDescription
        } catch {
            guard stateGeneration == capturedGen, !isLocked else { return }
            isLoadingDirectory = false
            directoryError = error.localizedDescription
        }
    }

    public func loadSearchIndexIfNeeded(
        profile: ServerProfile?,
        source: FileBrowserSource,
        forceRefresh: Bool = false
    ) async {
        guard AppLockPolicy.allowsFileBrowserNetworkActivity(isLocked: isLocked),
              let profile else {
            return
        }
        let sourceKey = "\(profile.id.uuidString):\(source.cacheKey)"
        if activeSourceKey == sourceKey && hasLoadedRecursiveIndex && !forceRefresh {
            return
        }
        let capturedGen = stateGeneration
        isLoadingSearchIndex = true
        do {
            let response = try await service.listFiles(
                profile: profile,
                source: source,
                dirPath: "",
                recursive: true,
                limit: 1_500
            )
            guard stateGeneration == capturedGen, !isLocked else { return }
            recursiveIndex = response.entries
            isRecursiveIndexTruncated = response.truncated
            hasLoadedRecursiveIndex = true
            isLoadingSearchIndex = false
        } catch {
            guard stateGeneration == capturedGen, !isLocked else { return }
            isLoadingSearchIndex = false
        }
    }

    public func openFile(
        profile: ServerProfile?,
        source: FileBrowserSource,
        filePath: String,
        forceRefresh: Bool = false
    ) async {
        guard AppLockPolicy.allowsFileBrowserNetworkActivity(isLocked: isLocked) else {
            clearAll()
            return
        }
        guard let profile else {
            fileError = NativeFileBrowserError.notConfigured.errorDescription
            return
        }

        let sourceKey = "\(profile.id.uuidString):\(source.cacheKey)"
        if activeSourceKey != sourceKey {
            clearAll()
            activeSourceKey = sourceKey
        }

        activeFilePath = filePath
        let cacheKey = "\(sourceKey):file:\(filePath)"
        if !forceRefresh, let cached = cache.getPreview(forKey: cacheKey) {
            activePreview = cached
            fileError = nil
            isLoadingFile = false
            requiresWebLogin = false
            return
        }

        let capturedGen = stateGeneration
        isLoadingFile = true
        fileError = nil

        do {
            let preview = try await service.readFile(
                profile: profile,
                source: source,
                filePath: filePath,
                maxBytes: 256 * 1024
            )
            guard stateGeneration == capturedGen, !isLocked, activeFilePath == filePath else { return }
            activePreview = preview
            fileError = nil
            isLoadingFile = false
            requiresWebLogin = false
            cache.setPreview(preview, forKey: cacheKey)
        } catch let err as NativeFileBrowserError {
            guard stateGeneration == capturedGen, !isLocked else { return }
            isLoadingFile = false
            activePreview = nil
            if case .signedOut = err {
                requiresWebLogin = true
            }
            fileError = err.errorDescription
        } catch {
            guard stateGeneration == capturedGen, !isLocked else { return }
            isLoadingFile = false
            activePreview = nil
            fileError = error.localizedDescription
        }
    }
}
