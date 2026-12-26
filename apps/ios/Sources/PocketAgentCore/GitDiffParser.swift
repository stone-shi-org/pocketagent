import Foundation

// MARK: - Limits & Wire DTOs

/// Bounded parsing and prompt-formatting limits preventing pathological diffs
/// from exhausting iOS/iPadOS memory or freezing the SwiftUI diff viewer.
public struct GitDiffLimits: Equatable, Sendable {
    public let maxFiles: Int
    public let maxLinesPerFile: Int
    public let maxTotalLines: Int
    public let maxLineLengthChars: Int
    public let maxSnippetChars: Int
    public let maxAskAgentPromptChars: Int

    public static let `default` = GitDiffLimits(
        maxFiles: 200,
        maxLinesPerFile: 2_000,
        maxTotalLines: 10_000,
        maxLineLengthChars: 2_000,
        maxSnippetChars: 240,
        maxAskAgentPromptChars: 600
    )

    public init(
        maxFiles: Int = 200,
        maxLinesPerFile: Int = 2_000,
        maxTotalLines: Int = 10_000,
        maxLineLengthChars: Int = 2_000,
        maxSnippetChars: Int = 240,
        maxAskAgentPromptChars: Int = 600
    ) {
        self.maxFiles = max(1, maxFiles)
        self.maxLinesPerFile = max(1, maxLinesPerFile)
        self.maxTotalLines = max(1, maxTotalLines)
        self.maxLineLengthChars = max(16, maxLineLengthChars)
        self.maxSnippetChars = max(16, maxSnippetChars)
        self.maxAskAgentPromptChars = max(64, maxAskAgentPromptChars)
    }
}

/// Wire status entry matching `SessionDiffFile` in `packages/protocol/src/session.ts`.
public struct SessionDiffStatusFileDTO: Codable, Equatable, Hashable, Sendable {
    public let path: String
    public let oldPath: String?
    public let code: String
    public let status: String
    public let staged: Bool
    public let unstaged: Bool
    public let additions: Int?
    public let deletions: Int?
    public let binary: Bool?

    public init(
        path: String,
        oldPath: String? = nil,
        code: String,
        status: String,
        staged: Bool = false,
        unstaged: Bool = false,
        additions: Int? = nil,
        deletions: Int? = nil,
        binary: Bool? = nil
    ) {
        self.path = path
        self.oldPath = oldPath
        self.code = code
        self.status = status
        self.staged = staged
        self.unstaged = unstaged
        self.additions = additions
        self.deletions = deletions
        self.binary = binary
    }
}

/// Wire response matching `SessionDiffResponse` returned by `GET /api/sessions/:id/diff`.
public struct SessionDiffResponseDTO: Codable, Equatable, Sendable {
    public let cwd: String
    public let status: String
    public let files: [SessionDiffStatusFileDTO]
    public let diff: String
    public let truncated: Bool

    public init(
        cwd: String,
        status: String,
        files: [SessionDiffStatusFileDTO],
        diff: String,
        truncated: Bool
    ) {
        self.cwd = cwd
        self.status = status
        self.files = files
        self.diff = diff
        self.truncated = truncated
    }
}

// MARK: - Parsed Unified Diff Models

public enum GitDiffFileChangeKind: String, Codable, Equatable, Hashable, Sendable {
    case modified
    case added
    case deleted
    case renamed
    case copied
    case binary
    case untracked

    public var badgeText: String {
        switch self {
        case .modified: return "M"
        case .added: return "A"
        case .deleted: return "D"
        case .renamed: return "R"
        case .copied: return "C"
        case .binary: return "BIN"
        case .untracked: return "?"
        }
    }
}

public enum GitDiffLineKind: String, Codable, Equatable, Hashable, Sendable {
    case context
    case addition
    case deletion
    case noNewline
}

public struct GitDiffLine: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let kind: GitDiffLineKind
    public let oldLineNumber: Int?
    public let newLineNumber: Int?
    public let text: String
    public let truncatedLine: Bool

    public init(
        id: String,
        kind: GitDiffLineKind,
        oldLineNumber: Int?,
        newLineNumber: Int?,
        text: String,
        truncatedLine: Bool = false
    ) {
        self.id = id
        self.kind = kind
        self.oldLineNumber = oldLineNumber
        self.newLineNumber = newLineNumber
        self.text = text
        self.truncatedLine = truncatedLine
    }

    /// Best line number for "Ask Agent about this line" references (prefers new-file line).
    public var anchorLineNumber: Int? {
        newLineNumber ?? oldLineNumber
    }

    public var prefixSymbol: String {
        switch kind {
        case .context: return " "
        case .addition: return "+"
        case .deletion: return "-"
        case .noNewline: return "\\"
        }
    }
}

/// Paired row for iPad side-by-side diff rendering.
public struct GitDiffSideBySideRow: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let left: GitDiffLine?
    public let right: GitDiffLine?

    public init(id: String, left: GitDiffLine?, right: GitDiffLine?) {
        self.id = id
        self.left = left
        self.right = right
    }
}

public struct GitDiffHunk: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let fileID: String
    public let header: String
    public let oldStart: Int
    public let oldCount: Int
    public let newStart: Int
    public let newCount: Int
    public let sectionTitle: String?
    public let lines: [GitDiffLine]

    public init(
        id: String,
        fileID: String,
        header: String,
        oldStart: Int,
        oldCount: Int,
        newStart: Int,
        newCount: Int,
        sectionTitle: String? = nil,
        lines: [GitDiffLine]
    ) {
        self.id = id
        self.fileID = fileID
        self.header = header
        self.oldStart = oldStart
        self.oldCount = oldCount
        self.newStart = newStart
        self.newCount = newCount
        self.sectionTitle = sectionTitle
        self.lines = lines
    }

    /// Pairs contiguous deletion and addition runs into balanced side-by-side rows for iPad.
    public func buildSideBySideRows() -> [GitDiffSideBySideRow] {
        var rows: [GitDiffSideBySideRow] = []
        var idx = 0
        var rowSeq = 0

        while idx < lines.count {
            let line = lines[idx]
            switch line.kind {
            case .context:
                rows.append(GitDiffSideBySideRow(id: "\(id):r\(rowSeq)", left: line, right: line))
                rowSeq += 1
                idx += 1

            case .noNewline:
                rows.append(GitDiffSideBySideRow(id: "\(id):r\(rowSeq)", left: line, right: nil))
                rowSeq += 1
                idx += 1

            case .deletion, .addition:
                var deletions: [GitDiffLine] = []
                var additions: [GitDiffLine] = []
                while idx < lines.count && lines[idx].kind == .deletion {
                    deletions.append(lines[idx])
                    idx += 1
                }
                while idx < lines.count && lines[idx].kind == .addition {
                    additions.append(lines[idx])
                    idx += 1
                }
                let pairCount = max(deletions.count, additions.count)
                for offset in 0..<pairCount {
                    let left = offset < deletions.count ? deletions[offset] : nil
                    let right = offset < additions.count ? additions[offset] : nil
                    rows.append(GitDiffSideBySideRow(id: "\(id):r\(rowSeq)", left: left, right: right))
                    rowSeq += 1
                }
            }
        }

        return rows
    }
}

public struct GitDiffFile: Identifiable, Codable, Equatable, Hashable, Sendable {
    public let id: String
    public let oldPath: String?
    public let newPath: String
    public let kind: GitDiffFileChangeKind
    public let isBinary: Bool
    public let additions: Int
    public let deletions: Int
    public let hunks: [GitDiffHunk]
    public let truncatedLines: Bool

    public init(
        id: String,
        oldPath: String? = nil,
        newPath: String,
        kind: GitDiffFileChangeKind,
        isBinary: Bool = false,
        additions: Int = 0,
        deletions: Int = 0,
        hunks: [GitDiffHunk] = [],
        truncatedLines: Bool = false
    ) {
        self.id = id
        self.oldPath = oldPath
        self.newPath = newPath
        self.kind = kind
        self.isBinary = isBinary
        self.additions = additions
        self.deletions = deletions
        self.hunks = hunks
        self.truncatedLines = truncatedLines
    }

    public var displayPath: String {
        if let oldPath, !oldPath.isEmpty, oldPath != newPath {
            return "\(oldPath) → \(newPath)"
        }
        return newPath
    }
}

/// Flat reference to a single hunk inside a parsed `GitDiffDocument` for Next/Prev navigation.
public struct GitDiffHunkAnchor: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { hunkID }
    public let fileID: String
    public let filePath: String
    public let hunkID: String
    public let header: String

    public init(fileID: String, filePath: String, hunkID: String, header: String) {
        self.fileID = fileID
        self.filePath = filePath
        self.hunkID = hunkID
        self.header = header
    }
}

public struct GitDiffDocument: Codable, Equatable, Sendable {
    public let files: [GitDiffFile]
    public let totalAdditions: Int
    public let totalDeletions: Int
    public let totalHunks: Int
    public let wasTruncatedByServer: Bool
    public let wasTruncatedByParser: Bool
    public let truncationReason: String?

    public static let empty = GitDiffDocument(
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
        totalHunks: 0,
        wasTruncatedByServer: false,
        wasTruncatedByParser: false,
        truncationReason: nil
    )

    public init(
        files: [GitDiffFile],
        totalAdditions: Int,
        totalDeletions: Int,
        totalHunks: Int,
        wasTruncatedByServer: Bool,
        wasTruncatedByParser: Bool,
        truncationReason: String?
    ) {
        self.files = files
        self.totalAdditions = totalAdditions
        self.totalDeletions = totalDeletions
        self.totalHunks = totalHunks
        self.wasTruncatedByServer = wasTruncatedByServer
        self.wasTruncatedByParser = wasTruncatedByParser
        self.truncationReason = truncationReason
    }

    public var isTruncated: Bool {
        wasTruncatedByServer || wasTruncatedByParser
    }

    public var hunkAnchors: [GitDiffHunkAnchor] {
        files.flatMap { file in
            file.hunks.map { hunk in
                GitDiffHunkAnchor(
                    fileID: file.id,
                    filePath: file.newPath,
                    hunkID: hunk.id,
                    header: hunk.header
                )
            }
        }
    }
}

// MARK: - Pure-Swift Unified Diff Parser

/// Parses `git diff` unified output (and optional porcelain status entries) into
/// bounded, memory-safe structured models without spawning external processes.
public enum GitDiffParser {
    private struct FileBuilder {
        let index: Int
        var oldPath: String?
        var newPath: String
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
        var hunks: [HunkBuilder] = []

        var fileID: String {
            "file:\(index):\(newPath)"
        }

        func build() -> GitDiffFile {
            let resolvedKind: GitDiffFileChangeKind
            if isRenamed {
                resolvedKind = .renamed
            } else if isCopied {
                resolvedKind = .copied
            } else if isNewFile {
                resolvedKind = .added
            } else if isDeletedFile {
                resolvedKind = .deleted
            } else if isBinary {
                resolvedKind = .binary
            } else {
                resolvedKind = .modified
            }

            let resolvedOldPath: String? = (resolvedKind == .renamed || resolvedKind == .copied)
                ? oldPath
                : nil

            return GitDiffFile(
                id: fileID,
                oldPath: resolvedOldPath,
                newPath: newPath,
                kind: resolvedKind,
                isBinary: isBinary,
                additions: additions,
                deletions: deletions,
                hunks: hunks.map { $0.build(fileID: fileID) },
                truncatedLines: truncatedLines
            )
        }
    }

    private struct HunkBuilder {
        let index: Int
        let header: String
        let oldStart: Int
        let oldCount: Int
        let newStart: Int
        let newCount: Int
        let sectionTitle: String?
        var nextOldLine: Int
        var nextNewLine: Int
        var lines: [GitDiffLine] = []

        func build(fileID: String) -> GitDiffHunk {
            GitDiffHunk(
                id: "\(fileID)#h\(index)",
                fileID: fileID,
                header: header,
                oldStart: oldStart,
                oldCount: oldCount,
                newStart: newStart,
                newCount: newCount,
                sectionTitle: sectionTitle,
                lines: lines
            )
        }
    }

    public static func parse(
        _ rawDiff: String,
        statusFiles: [SessionDiffStatusFileDTO] = [],
        serverTruncated: Bool = false,
        limits: GitDiffLimits = .default
    ) -> GitDiffDocument {
        let normalized = rawDiff.replacingOccurrences(of: "\r\n", with: "\n")
        let rawLines = normalized.isEmpty ? [] : normalized.components(separatedBy: "\n")

        var parsedFiles: [GitDiffFile] = []
        var currentFile: FileBuilder?
        var currentHunk: HunkBuilder?
        var totalLinesEmitted = 0
        var detectedServerTruncation = serverTruncated
        var truncatedByParser = false
        var truncationReason: String?

        func finalizeCurrentHunk() {
            if let hunk = currentHunk, var file = currentFile {
                file.hunks.append(hunk)
                currentFile = file
            }
            currentHunk = nil
        }

        func finalizeCurrentFile() {
            finalizeCurrentHunk()
            if let file = currentFile {
                parsedFiles.append(file.build())
                currentFile = nil
            }
        }

        func appendHunkLine(
            kind: GitDiffLineKind,
            oldNumber: Int?,
            newNumber: Int?,
            rawText: Substring
        ) {
            guard var file = currentFile, var hunk = currentHunk else { return }
            if totalLinesEmitted >= limits.maxTotalLines {
                truncatedByParser = true
                file.truncatedLines = true
                truncationReason = truncationReason ?? "Reached \(limits.maxTotalLines)-line diff viewer cap."
                currentFile = file
                return
            }
            if file.lineCount >= limits.maxLinesPerFile {
                truncatedByParser = true
                file.truncatedLines = true
                truncationReason = truncationReason ?? "Truncated large file at \(limits.maxLinesPerFile) lines."
                currentFile = file
                return
            }
            let (clampedText, lineClamped) = clampLineText(rawText, maxChars: limits.maxLineLengthChars)
            let lineID = "\(file.fileID)#h\(hunk.index):l\(hunk.lines.count)"
            let line = GitDiffLine(
                id: lineID,
                kind: kind,
                oldLineNumber: oldNumber,
                newLineNumber: newNumber,
                text: clampedText,
                truncatedLine: lineClamped
            )
            hunk.lines.append(line)
            file.lineCount += 1
            totalLinesEmitted += 1
            switch kind {
            case .addition:
                file.additions += 1
            case .deletion:
                file.deletions += 1
            case .context, .noNewline:
                break
            }
            currentHunk = hunk
            currentFile = file
        }

        var hitFileCap = false

        for rawLine in rawLines {
            // Detect server truncation footer (`…(truncated, N more characters)`).
            if rawLine.hasPrefix("…(truncated,") || rawLine.hasPrefix("...(truncated,") {
                detectedServerTruncation = true
                break
            }

            if rawLine.hasPrefix("diff --git ") {
                finalizeCurrentFile()
                if parsedFiles.count >= limits.maxFiles {
                    truncatedByParser = true
                    hitFileCap = true
                    truncationReason = truncationReason ?? "Showing first \(limits.maxFiles) files."
                    break
                }
                let headerPaths = parseDiffGitHeader(rawLine)
                currentFile = FileBuilder(
                    index: parsedFiles.count,
                    oldPath: headerPaths.oldPath,
                    newPath: headerPaths.newPath ?? headerPaths.oldPath ?? "unknown"
                )
                continue
            }

            // Support unified diffs without a `diff --git` preamble (e.g. `--- a/foo` / `+++ b/foo`).
            if currentFile == nil && rawLine.hasPrefix("--- ") {
                if parsedFiles.count >= limits.maxFiles {
                    truncatedByParser = true
                    hitFileCap = true
                    truncationReason = truncationReason ?? "Showing first \(limits.maxFiles) files."
                    break
                }
                let source = stripDiffPrefix(String(rawLine.dropFirst(4)), expectedPrefix: "a/")
                let isNull = rawLine.dropFirst(4).trimmingCharacters(in: .whitespaces) == "/dev/null"
                var file = FileBuilder(
                    index: parsedFiles.count,
                    oldPath: isNull ? nil : source,
                    newPath: isNull ? "unknown" : source
                )
                file.isNewFile = isNull
                currentFile = file
                continue
            }

            guard var file = currentFile else { continue }

            // Inside a hunk, handle hunk content and subsequent `@@` headers.
            if var hunk = currentHunk {
                if rawLine.hasPrefix("@@ ") {
                    finalizeCurrentHunk()
                    if let parsedHunk = parseHunkHeader(rawLine, index: currentFile?.hunks.count ?? 0) {
                        currentHunk = parsedHunk
                    }
                    continue
                }

                if rawLine.hasPrefix("+") {
                    let newNo = hunk.nextNewLine
                    hunk.nextNewLine += 1
                    currentHunk = hunk
                    appendHunkLine(kind: .addition, oldNumber: nil, newNumber: newNo, rawText: rawLine.dropFirst())
                    continue
                }

                if rawLine.hasPrefix("-") {
                    let oldNo = hunk.nextOldLine
                    hunk.nextOldLine += 1
                    currentHunk = hunk
                    appendHunkLine(kind: .deletion, oldNumber: oldNo, newNumber: nil, rawText: rawLine.dropFirst())
                    continue
                }

                if rawLine.hasPrefix(" ") {
                    let oldNo = hunk.nextOldLine
                    let newNo = hunk.nextNewLine
                    hunk.nextOldLine += 1
                    hunk.nextNewLine += 1
                    currentHunk = hunk
                    appendHunkLine(kind: .context, oldNumber: oldNo, newNumber: newNo, rawText: rawLine.dropFirst())
                    continue
                }

                if rawLine.hasPrefix("\\ ") {
                    appendHunkLine(kind: .noNewline, oldNumber: nil, newNumber: nil, rawText: rawLine.dropFirst(2))
                    continue
                }

                if rawLine.isEmpty {
                    // Trailing newline at end of diff output; ignore outside valid context lines.
                    continue
                }
                continue
            }

            // File-header metadata section (before the first `@@` hunk).
            if file.inBinaryPatch {
                continue
            }

            if rawLine.hasPrefix("new file mode ") {
                file.isNewFile = true
                currentFile = file
                continue
            }
            if rawLine.hasPrefix("deleted file mode ") {
                file.isDeletedFile = true
                currentFile = file
                continue
            }
            if rawLine.hasPrefix("rename from ") {
                file.isRenamed = true
                file.oldPath = unquoteGitPath(String(rawLine.dropFirst("rename from ".count)))
                currentFile = file
                continue
            }
            if rawLine.hasPrefix("rename to ") {
                file.isRenamed = true
                file.newPath = unquoteGitPath(String(rawLine.dropFirst("rename to ".count)))
                currentFile = file
                continue
            }
            if rawLine.hasPrefix("copy from ") {
                file.isCopied = true
                file.oldPath = unquoteGitPath(String(rawLine.dropFirst("copy from ".count)))
                currentFile = file
                continue
            }
            if rawLine.hasPrefix("copy to ") {
                file.isCopied = true
                file.newPath = unquoteGitPath(String(rawLine.dropFirst("copy to ".count)))
                currentFile = file
                continue
            }
            if rawLine.hasPrefix("Binary files ") && rawLine.hasSuffix(" differ") {
                file.isBinary = true
                currentFile = file
                continue
            }
            if rawLine == "GIT binary patch" {
                file.isBinary = true
                file.inBinaryPatch = true
                currentFile = file
                continue
            }
            if rawLine.hasPrefix("--- ") {
                let target = String(rawLine.dropFirst(4)).trimmingCharacters(in: .whitespaces)
                if target == "/dev/null" {
                    file.isNewFile = true
                } else {
                    let clean = stripDiffPrefix(target, expectedPrefix: "a/")
                    if file.oldPath == nil {
                        file.oldPath = clean
                    }
                    if file.newPath == "unknown" {
                        file.newPath = clean
                    }
                }
                currentFile = file
                continue
            }
            if rawLine.hasPrefix("+++ ") {
                let target = String(rawLine.dropFirst(4)).trimmingCharacters(in: .whitespaces)
                if target == "/dev/null" {
                    file.isDeletedFile = true
                    if let oldPath = file.oldPath, !oldPath.isEmpty {
                        file.newPath = oldPath
                    }
                } else {
                    file.newPath = stripDiffPrefix(target, expectedPrefix: "b/")
                }
                currentFile = file
                continue
            }
            if rawLine.hasPrefix("@@ ") {
                currentFile = file
                if let parsedHunk = parseHunkHeader(rawLine, index: file.hunks.count) {
                    currentHunk = parsedHunk
                }
                continue
            }
        }

        finalizeCurrentFile()

        // Merge any status-only files (such as untracked files or staged-only metadata)
        // that did not appear in the unified diff stream.
        if !hitFileCap && !statusFiles.isEmpty {
            var seen = Set(parsedFiles.map(\.newPath))
            for statusEntry in statusFiles {
                if parsedFiles.count >= limits.maxFiles {
                    truncatedByParser = true
                    truncationReason = truncationReason ?? "Showing first \(limits.maxFiles) files."
                    break
                }
                let cleanPath = statusEntry.path.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !cleanPath.isEmpty, !seen.contains(cleanPath) else { continue }
                seen.insert(cleanPath)
                let mappedKind = mapStatusKind(statusEntry.status, isBinary: statusEntry.binary == true)
                parsedFiles.append(
                    GitDiffFile(
                        id: "file:\(parsedFiles.count):\(cleanPath)",
                        oldPath: statusEntry.oldPath,
                        newPath: cleanPath,
                        kind: mappedKind,
                        isBinary: statusEntry.binary == true,
                        additions: statusEntry.additions ?? 0,
                        deletions: statusEntry.deletions ?? 0,
                        hunks: [],
                        truncatedLines: false
                    )
                )
            }
        }

        let totalAdditions = parsedFiles.reduce(0) { $0 + $1.additions }
        let totalDeletions = parsedFiles.reduce(0) { $0 + $1.deletions }
        let totalHunks = parsedFiles.reduce(0) { $0 + $1.hunks.count }

        if detectedServerTruncation && truncationReason == nil {
            truncationReason = "Diff output was truncated by the server."
        }

        return GitDiffDocument(
            files: parsedFiles,
            totalAdditions: totalAdditions,
            totalDeletions: totalDeletions,
            totalHunks: totalHunks,
            wasTruncatedByServer: detectedServerTruncation,
            wasTruncatedByParser: truncatedByParser,
            truncationReason: truncationReason
        )
    }

    // MARK: - Header & Range Parsing Helpers

    private static func mapStatusKind(_ raw: String, isBinary: Bool) -> GitDiffFileChangeKind {
        if isBinary { return .binary }
        switch raw.lowercased() {
        case "added": return .added
        case "deleted": return .deleted
        case "renamed": return .renamed
        case "copied": return .copied
        case "untracked": return .untracked
        default: return .modified
        }
    }

    private static func parseDiffGitHeader(_ line: String) -> (oldPath: String?, newPath: String?) {
        let rest = String(line.dropFirst("diff --git ".count)).trimmingCharacters(in: .whitespaces)
        guard !rest.isEmpty else { return (nil, nil) }

        // Handle quoted tokens like `"a/dir with space/f.txt" "b/dir with space/f.txt"`.
        if rest.contains("\"") {
            let tokens = tokenizeGitHeader(rest)
            if tokens.count >= 2 {
                let oldP = stripDiffPrefix(tokens[0], expectedPrefix: "a/")
                let newP = stripDiffPrefix(tokens[1], expectedPrefix: "b/")
                return (oldP, newP)
            }
        }

        if let range = rest.range(of: " b/", options: .backwards) {
            let leftRaw = String(rest[..<range.lowerBound])
            let rightRaw = String(rest[range.upperBound...])
            let oldP = stripDiffPrefix(leftRaw, expectedPrefix: "a/")
            return (oldP, rightRaw)
        }

        let parts = rest.split(separator: " ", maxSplits: 1, omittingEmptySubsequences: true)
        if parts.count == 2 {
            return (
                stripDiffPrefix(String(parts[0]), expectedPrefix: "a/"),
                stripDiffPrefix(String(parts[1]), expectedPrefix: "b/")
            )
        }
        return (nil, stripDiffPrefix(rest, expectedPrefix: "b/"))
    }

    private static func tokenizeGitHeader(_ raw: String) -> [String] {
        var tokens: [String] = []
        var idx = raw.startIndex
        while idx < raw.endIndex && tokens.count < 2 {
            while idx < raw.endIndex && raw[idx] == " " {
                idx = raw.index(after: idx)
            }
            guard idx < raw.endIndex else { break }
            if raw[idx] == "\"" {
                let start = idx
                idx = raw.index(after: idx)
                while idx < raw.endIndex {
                    if raw[idx] == "\\" {
                        idx = raw.index(after: idx)
                        if idx < raw.endIndex {
                            idx = raw.index(after: idx)
                        }
                        continue
                    }
                    if raw[idx] == "\"" {
                        idx = raw.index(after: idx)
                        break
                    }
                    idx = raw.index(after: idx)
                }
                tokens.append(unquoteGitPath(String(raw[start..<idx])))
            } else {
                let start = idx
                while idx < raw.endIndex && raw[idx] != " " {
                    idx = raw.index(after: idx)
                }
                tokens.append(String(raw[start..<idx]))
            }
        }
        return tokens
    }

    private static func stripDiffPrefix(_ raw: String, expectedPrefix: String) -> String {
        let unquoted = unquoteGitPath(raw)
        if unquoted.hasPrefix(expectedPrefix) {
            return String(unquoted.dropFirst(expectedPrefix.count))
        }
        return unquoted
    }

    static func unquoteGitPath(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespaces)
        guard trimmed.count >= 2, trimmed.hasPrefix("\""), trimmed.hasSuffix("\"") else {
            return trimmed
        }
        let inner = trimmed.dropFirst().dropLast()
        var bytes: [UInt8] = []
        bytes.reserveCapacity(inner.utf8.count)

        var idx = inner.startIndex
        while idx < inner.endIndex {
            let ch = inner[idx]
            if ch == "\\" {
                let nextIdx = inner.index(after: idx)
                if nextIdx < inner.endIndex {
                    let next = inner[nextIdx]
                    if next >= "0" && next <= "7" {
                        var oct = String(next)
                        var scan = inner.index(after: nextIdx)
                        var count = 1
                        while count < 3 && scan < inner.endIndex {
                            let d = inner[scan]
                            if d < "0" || d > "7" { break }
                            oct.append(d)
                            scan = inner.index(after: scan)
                            count += 1
                        }
                        if let val = UInt8(oct, radix: 8) {
                            bytes.append(val)
                        }
                        idx = scan
                        continue
                    }
                    let mapped: UInt8?
                    switch next {
                    case "a": mapped = 0x07
                    case "b": mapped = 0x08
                    case "t": mapped = 0x09
                    case "n": mapped = 0x0A
                    case "v": mapped = 0x0B
                    case "f": mapped = 0x0C
                    case "r": mapped = 0x0D
                    case "\"": mapped = 0x22
                    case "\\": mapped = 0x5C
                    default: mapped = nil
                    }
                    if let mapped {
                        bytes.append(mapped)
                        idx = inner.index(after: nextIdx)
                        continue
                    }
                }
            }
            bytes.append(contentsOf: String(ch).utf8)
            idx = inner.index(after: idx)
        }
        return String(decoding: bytes, as: UTF8.self)
    }

    private static func parseHunkHeader(_ line: String, index: Int) -> HunkBuilder? {
        guard line.hasPrefix("@@ ") else { return nil }
        let afterOpen = line.dropFirst(3)
        guard let closeRange = afterOpen.range(of: " @@") else { return nil }

        let rangeSpec = afterOpen[..<closeRange.lowerBound].trimmingCharacters(in: .whitespaces)
        let trailing = afterOpen[closeRange.upperBound...].trimmingCharacters(in: .whitespaces)
        let sectionTitle = trailing.isEmpty ? nil : trailing

        let tokens = rangeSpec.split(separator: " ", omittingEmptySubsequences: true)
        guard tokens.count >= 2,
              tokens[0].hasPrefix("-"),
              tokens[1].hasPrefix("+"),
              let (oldStart, oldCount) = parseRangePair(tokens[0].dropFirst()),
              let (newStart, newCount) = parseRangePair(tokens[1].dropFirst()) else {
            return nil
        }

        return HunkBuilder(
            index: index,
            header: line,
            oldStart: oldStart,
            oldCount: oldCount,
            newStart: newStart,
            newCount: newCount,
            sectionTitle: sectionTitle,
            nextOldLine: max(1, oldStart),
            nextNewLine: max(1, newStart)
        )
    }

    private static func parseRangePair(_ raw: Substring) -> (start: Int, count: Int)? {
        if let comma = raw.firstIndex(of: ",") {
            guard let start = Int(raw[..<comma]),
                  let count = Int(raw[raw.index(after: comma)...]),
                  start >= 0, count >= 0 else {
                return nil
            }
            return (start, count)
        }
        guard let start = Int(raw), start >= 0 else { return nil }
        return (start, 1)
    }

    private static func clampLineText(_ raw: Substring, maxChars: Int) -> (String, Bool) {
        if raw.count <= maxChars {
            return (String(raw), false)
        }
        let prefix = raw.prefix(maxChars)
        return ("\(prefix)…", true)
    }
}

// MARK: - Line-Level "Ask Agent" Formatter (Prefill Only — Never Auto-Sends)

/// Sanitized single-line reference and xterm bracketed-paste payload for
/// inserting a diff reference into a PTY terminal WITHOUT ever executing it.
public struct TerminalDiffPromptPaste: Equatable, Hashable, Sendable {
    public let plainText: String
    public let bracketedPaste: String

    public init(plainText: String, bracketedPaste: String) {
        self.plainText = plainText
        self.bracketedPaste = bracketedPaste
    }
}

public enum GitDiffPromptFormatter {
    public static let bracketedPasteStart = "\u{001B}[200~"
    public static let bracketedPasteEnd = "\u{001B}[201~"

    /// Builds a bounded `<file>:<line>` + code snippet draft for pre-filling the
    /// session composer (`PromptBox`). Never auto-sends.
    public static func askAgentPrompt(
        filePath: String,
        lineNumber: Int?,
        snippet: String,
        limits: GitDiffLimits = .default
    ) -> String {
        let cleanPath = sanitizeSingleLine(filePath, maxScalars: 256)
        let location = lineNumber.map { "\(cleanPath):\($0)" } ?? cleanPath
        let cleanSnippet = sanitizeSnippet(snippet, maxScalars: limits.maxSnippetChars)
        let draft: String
        if cleanSnippet.isEmpty {
            draft = "Regarding `\(location)`: "
        } else {
            draft = "Regarding `\(location)`:\n```\n\(cleanSnippet)\n```\n"
        }
        return truncateScalars(draft, maxScalars: limits.maxAskAgentPromptChars)
    }

    /// Formats a diff prompt for safe insertion into a PTY terminal input buffer
    /// using bracketed paste (`\x1b[200~ ... \x1b[201~`). Strips all ANSI escape
    /// sequences, ESC bytes, newlines/CR, and C0/DEL/C1 control characters so the
    /// payload can NEVER break out of bracketed paste or execute a command.
    public static func terminalBracketedPaste(
        from promptText: String,
        limits: GitDiffLimits = .default
    ) -> TerminalDiffPromptPaste? {
        let stripped = stripANSIEscapes(promptText)
        var cleaned = String.UnicodeScalarView()
        var lastWasSpace = true
        var count = 0
        for scalar in stripped.unicodeScalars {
            let v = scalar.value
            // Neutralize newlines, CR, tabs, and Unicode line/paragraph separators into spaces.
            if v == 0x0A || v == 0x0D || v == 0x09 || v == 0x2028 || v == 0x2029 || v == 0x20 {
                if !lastWasSpace && count < limits.maxAskAgentPromptChars {
                    cleaned.append(" ")
                    lastWasSpace = true
                    count += 1
                }
                continue
            }
            // Strip ESC, NUL, C0 (0x00..0x1F), DEL (0x7F), and C1 (0x80..0x9F) controls.
            if v <= 0x1F || (v >= 0x7F && v <= 0x9F) {
                continue
            }
            if count >= limits.maxAskAgentPromptChars { break }
            cleaned.append(scalar)
            lastWasSpace = false
            count += 1
        }
        let plainText = String(cleaned).trimmingCharacters(in: .whitespaces)
        guard !plainText.isEmpty else { return nil }
        return TerminalDiffPromptPaste(
            plainText: plainText,
            bracketedPaste: "\(bracketedPasteStart)\(plainText)\(bracketedPasteEnd)"
        )
    }

    /// Convenience helper combining `askAgentPrompt` + `terminalBracketedPaste`.
    public static func terminalAskAgentPaste(
        filePath: String,
        lineNumber: Int?,
        snippet: String,
        limits: GitDiffLimits = .default
    ) -> TerminalDiffPromptPaste? {
        let prompt = askAgentPrompt(
            filePath: filePath,
            lineNumber: lineNumber,
            snippet: snippet,
            limits: limits
        )
        return terminalBracketedPaste(from: prompt, limits: limits)
    }

    private static func stripANSIEscapes(_ raw: String) -> String {
        let scalars = Array(raw.unicodeScalars)
        var out = String.UnicodeScalarView()
        var i = 0
        while i < scalars.count {
            let s = scalars[i]
            if s.value == 0x1B {
                // Skip CSI (`ESC [` ... final byte 0x40..0x7E)
                if i + 1 < scalars.count && scalars[i + 1].value == 0x5B {
                    i += 2
                    while i < scalars.count {
                        let c = scalars[i].value
                        i += 1
                        if c >= 0x40 && c <= 0x7E { break }
                    }
                    continue
                }
                // Skip OSC (`ESC ]` ... BEL 0x07 or ST `ESC \`)
                if i + 1 < scalars.count && scalars[i + 1].value == 0x5D {
                    i += 2
                    while i < scalars.count {
                        let c = scalars[i].value
                        if c == 0x07 {
                            i += 1
                            break
                        }
                        if c == 0x1B && i + 1 < scalars.count && scalars[i + 1].value == 0x5C {
                            i += 2
                            break
                        }
                        i += 1
                    }
                    continue
                }
                // Skip 2-byte ESC sequence or lone ESC.
                if i + 1 < scalars.count && scalars[i + 1].value >= 0x40 && scalars[i + 1].value <= 0x5F {
                    i += 2
                } else {
                    i += 1
                }
                continue
            }
            out.append(s)
            i += 1
        }
        return String(out)
    }

    private static func sanitizeSingleLine(_ raw: String, maxScalars: Int) -> String {
        var view = String.UnicodeScalarView()
        var count = 0
        for scalar in raw.unicodeScalars {
            if CharacterSet.controlCharacters.contains(scalar) || scalar == "\0" {
                continue
            }
            if count >= maxScalars { break }
            view.append(scalar)
            count += 1
        }
        return String(view).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func sanitizeSnippet(_ raw: String, maxScalars: Int) -> String {
        var view = String.UnicodeScalarView()
        var count = 0
        for scalar in raw.unicodeScalars {
            if scalar == "\0" { continue }
            if CharacterSet.controlCharacters.contains(scalar) && scalar != "\t" {
                continue
            }
            if count >= maxScalars { break }
            view.append(scalar)
            count += 1
        }
        // Prevent embedded triple backticks from breaking the fenced code block.
        let cleaned = String(view)
            .replacingOccurrences(of: "```", with: "` ` `")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return cleaned
    }

    private static func truncateScalars(_ raw: String, maxScalars: Int) -> String {
        var view = String.UnicodeScalarView()
        var count = 0
        for scalar in raw.unicodeScalars {
            if count >= maxScalars { break }
            view.append(scalar)
            count += 1
        }
        return String(view)
    }
}
