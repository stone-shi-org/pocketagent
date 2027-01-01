import Combine
import Foundation

// MARK: - Native Notes Error & Path Safety Policy (PA-396)

public enum NativeNotesError: Error, Equatable, LocalizedError, Sendable {
    case appLocked
    case notConfigured
    case unauthorized
    case forbiddenPath(String)
    case crossOriginRedirectRefused
    case versionConflict(currentVersion: String?, actorLabel: String?, message: String)
    case offline(String)
    case serverError(statusCode: Int, message: String)
    case decodingError(String)

    public var errorDescription: String? {
        switch self {
        case .appLocked:
            return "Unlock PocketAgent to browse or read notes."
        case .notConfigured:
            return "No PocketAgent server is configured."
        case .unauthorized:
            return "Sign in required to load notes."
        case .forbiddenPath(let path):
            return "Refused access to protected path \"\(path)\"."
        case .crossOriginRedirectRefused:
            return "Refused an unexpected cross-origin redirect from the server."
        case .versionConflict(_, let actorLabel, let message):
            if !message.isEmpty { return message }
            if let actorLabel, !actorLabel.isEmpty {
                return "This note was modified by \(actorLabel)."
            }
            return "This note changed on the server."
        case .offline(let message):
            return message.isEmpty ? "Server is offline." : message
        case .serverError(let statusCode, let message):
            return message.isEmpty ? "Server returned HTTP \(statusCode)." : message
        case .decodingError(let message):
            return message.isEmpty ? "Unexpected server response format." : message
        }
    }
}

/// Strictly enforces the PocketAgent Notes `.obsidian/` read-only / no-write and
/// hidden-system-directory containment invariants on the native iOS/macOS client.
public enum NativeNotesPathPolicy {
    private static let forbiddenPathSegments: Set<String> = [
        ".obsidian",
        ".git",
        ".worktrees",
        ".annotations",
        ".pocketagent-notes",
    ]

    private static let markdownExtensions: Set<String> = ["md", "markdown"]
    private static let imageExtensions: Set<String> = [
        "png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif",
    ]

    /// Normalizes a vault-relative POSIX path and returns `nil` for empty, absolute,
    /// traversal (`..`), control-character, or protected system paths (`.obsidian/`, `.git/`, etc.).
    public static func normalizeSafeVaultPath(_ raw: String) -> String? {
        let trimmed = raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !trimmed.isEmpty,
              trimmed.utf8.count <= 1024,
              !raw.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/"),
              trimmed.rangeOfCharacter(from: .controlCharacters) == nil,
              trimmed.rangeOfCharacter(from: .newlines) == nil else {
            return nil
        }

        let segments = trimmed.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard !segments.isEmpty else { return nil }
        for seg in segments {
            if seg.isEmpty || seg == "." || seg == ".." {
                return nil
            }
            if forbiddenPathSegments.contains(seg.lowercased()) {
                return nil
            }
        }
        return segments.joined(separator: "/")
    }

    public static func isForbiddenSystemPath(_ raw: String) -> Bool {
        normalizeSafeVaultPath(raw) == nil
    }

    public static func fileExtension(of path: String) -> String {
        let base = baseName(of: path)
        guard let dot = base.lastIndex(of: "."), dot > base.startIndex else { return "" }
        return String(base[base.index(after: dot)...]).lowercased()
    }

    public static func isMarkdownPath(_ path: String) -> Bool {
        markdownExtensions.contains(fileExtension(of: path))
    }

    public static func isImagePath(_ path: String) -> Bool {
        imageExtensions.contains(fileExtension(of: path))
    }

    /// Files that require the pre-warmed WebView full editor / canvas / ink experience.
    public static func prefersFullWebEditor(_ path: String) -> Bool {
        let lower = path.lowercased()
        if lower.hasSuffix(".excalidraw.md") || lower.hasSuffix(".excalidraw") { return true }
        if lower.hasSuffix(".ink") || lower.hasSuffix(".canvas") || lower.hasSuffix(".pdf") { return true }
        return !isMarkdownPath(path)
    }

    public static func stripMarkdownExtension(_ path: String) -> String {
        let lower = path.lowercased()
        if lower.hasSuffix(".markdown") {
            return String(path.dropLast(9))
        }
        if lower.hasSuffix(".md") {
            return String(path.dropLast(3))
        }
        return path
    }

    public static func baseName(of path: String) -> String {
        guard let slash = path.lastIndex(of: "/") else { return path }
        return String(path[path.index(after: slash)...])
    }

    public static func parentDir(of path: String) -> String {
        guard let slash = path.lastIndex(of: "/") else { return "" }
        return String(path[..<slash])
    }

    public static func displayTitle(for path: String) -> String {
        let base = baseName(of: path)
        return isMarkdownPath(base) ? stripMarkdownExtension(base) : base
    }
}

// MARK: - Domain Models (Strictly In-Memory)

public struct NativeNoteVault: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let vaultID: String
    public let name: String
    public let hostID: String?
    public let hostLabel: String?
    public let inboxDir: String
    public let pinned: Bool
    public let isGitRepo: Bool
    public let gitBranch: String?
    public let syncStatus: NativeVaultSyncStatus?
    public let isOfflineFallback: Bool

    public init(
        vaultID: String,
        name: String,
        hostID: String? = nil,
        hostLabel: String? = nil,
        inboxDir: String = "inbox",
        pinned: Bool = false,
        isGitRepo: Bool = false,
        gitBranch: String? = nil,
        syncStatus: NativeVaultSyncStatus? = nil,
        isOfflineFallback: Bool = false
    ) {
        self.id = "\(hostID ?? "local"):\(vaultID)"
        self.vaultID = vaultID
        self.name = name
        self.hostID = hostID
        self.hostLabel = hostLabel
        self.inboxDir = inboxDir
        self.pinned = pinned
        self.isGitRepo = isGitRepo
        self.gitBranch = gitBranch
        self.syncStatus = syncStatus
        self.isOfflineFallback = isOfflineFallback
    }

    public var hashRoute: String {
        FastPathRouteBuilder.notesVaultHash(vaultID: vaultID, hostID: hostID)
    }
}

public struct NativeVaultTreeEntry: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { path }
    public let path: String
    public let name: String
    public let isDir: Bool
    public let size: Int
    public let mtimeMs: Double
    public let kind: String
    public let sha256: String?
    public let pinned: Bool
    public let starred: Bool

    public init(
        path: String,
        name: String? = nil,
        isDir: Bool,
        size: Int = 0,
        mtimeMs: Double = 0,
        kind: String = "markdown",
        sha256: String? = nil,
        pinned: Bool = false,
        starred: Bool = false
    ) {
        self.path = path
        self.name = name ?? NativeNotesPathPolicy.baseName(of: path)
        self.isDir = isDir
        self.size = max(0, size)
        self.mtimeMs = mtimeMs
        self.kind = kind
        self.sha256 = sha256
        self.pinned = pinned
        self.starred = starred
    }

    public var isMarkdown: Bool {
        !isDir && NativeNotesPathPolicy.isMarkdownPath(path)
    }

    public var displayTitle: String {
        isDir ? name : NativeNotesPathPolicy.displayTitle(for: path)
    }
}

/// Hierarchical folder/file tree node built from flat `GET .../tree` entries.
public struct NativeVaultTreeNode: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let path: String
    public let isDir: Bool
    public let entry: NativeVaultTreeEntry?
    public var children: [NativeVaultTreeNode]

    public init(
        path: String,
        name: String,
        isDir: Bool,
        entry: NativeVaultTreeEntry? = nil,
        children: [NativeVaultTreeNode] = []
    ) {
        self.id = isDir ? "dir:\(path)" : "file:\(path)"
        self.name = name
        self.path = path
        self.isDir = isDir
        self.entry = entry
        self.children = children
    }
}

public enum NativeVaultTreeBuilder {
    /// Builds a sorted hierarchical tree from flat vault entries, strictly filtering
    /// out `.obsidian/`, `.git/`, traversal segments, and hidden system folders.
    public static func buildTree(from entries: [NativeVaultTreeEntry]) -> [NativeVaultTreeNode] {
        final class MutableNode {
            let path: String
            var name: String
            var isDir: Bool
            var entry: NativeVaultTreeEntry?
            var childrenBySegment: [String: MutableNode] = [:]

            init(path: String, name: String, isDir: Bool, entry: NativeVaultTreeEntry? = nil) {
                self.path = path
                self.name = name
                self.isDir = isDir
                self.entry = entry
            }

            func freeze() -> NativeVaultTreeNode {
                let frozenChildren = childrenBySegment.values
                    .map { $0.freeze() }
                    .sorted(by: NativeVaultTreeBuilder.compareNodes)
                return NativeVaultTreeNode(
                    path: path,
                    name: name,
                    isDir: isDir,
                    entry: entry,
                    children: frozenChildren
                )
            }
        }

        let root = MutableNode(path: "", name: "", isDir: true)

        for entry in entries {
            guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(entry.path) else {
                continue
            }
            let segments = cleanPath.split(separator: "/").map(String.init)
            guard !segments.isEmpty else { continue }

            var current = root
            var builtPath = ""
            for (index, segment) in segments.enumerated() {
                builtPath = builtPath.isEmpty ? segment : "\(builtPath)/\(segment)"
                let isLast = index == segments.count - 1
                let nodeIsDir = isLast ? entry.isDir : true

                if let existing = current.childrenBySegment[segment] {
                    if isLast {
                        existing.isDir = entry.isDir
                        existing.entry = NativeVaultTreeEntry(
                            path: cleanPath,
                            name: entry.name.isEmpty ? segment : entry.name,
                            isDir: entry.isDir,
                            size: entry.size,
                            mtimeMs: entry.mtimeMs,
                            kind: entry.kind,
                            sha256: entry.sha256,
                            pinned: entry.pinned,
                            starred: entry.starred
                        )
                    }
                    current = existing
                } else {
                    let cleanEntry: NativeVaultTreeEntry? = isLast
                        ? NativeVaultTreeEntry(
                            path: cleanPath,
                            name: entry.name.isEmpty ? segment : entry.name,
                            isDir: entry.isDir,
                            size: entry.size,
                            mtimeMs: entry.mtimeMs,
                            kind: entry.kind,
                            sha256: entry.sha256,
                            pinned: entry.pinned,
                            starred: entry.starred
                        )
                        : nil
                    let child = MutableNode(
                        path: builtPath,
                        name: isLast ? (entry.name.isEmpty ? segment : entry.name) : segment,
                        isDir: nodeIsDir,
                        entry: cleanEntry
                    )
                    current.childrenBySegment[segment] = child
                    current = child
                }
            }
        }

        return root.childrenBySegment.values
            .map { $0.freeze() }
            .sorted(by: compareNodes)
    }

    /// Synthesizes vault tree entries from `OfflineNotesCache` when offline.
    public static func syntheticEntries(
        from cachedNotes: [OfflineCachedNote],
        vaultID: String,
        hostID: String?
    ) -> [NativeVaultTreeEntry] {
        var dirPaths: Set<String> = []
        var entries: [NativeVaultTreeEntry] = []

        for note in cachedNotes where note.vaultId == vaultID && note.hostId == hostID {
            guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(note.path) else {
                continue
            }
            let segments = cleanPath.split(separator: "/").map(String.init)
            if segments.count > 1 {
                var prefix = ""
                for seg in segments.dropLast() {
                    prefix = prefix.isEmpty ? seg : "\(prefix)/\(seg)"
                    dirPaths.insert(prefix)
                }
            }
            entries.append(NativeVaultTreeEntry(
                path: cleanPath,
                name: NativeNotesPathPolicy.baseName(of: cleanPath),
                isDir: false,
                size: note.approximateBytes,
                mtimeMs: Double(note.updatedAtMs),
                kind: "markdown",
                sha256: note.version,
                pinned: false,
                starred: false
            ))
        }

        for dir in dirPaths.sorted() {
            entries.append(NativeVaultTreeEntry(
                path: dir,
                name: NativeNotesPathPolicy.baseName(of: dir),
                isDir: true,
                kind: "other"
            ))
        }
        return entries
    }

    private static func compareNodes(_ lhs: NativeVaultTreeNode, _ rhs: NativeVaultTreeNode) -> Bool {
        if lhs.isDir != rhs.isDir {
            return lhs.isDir
        }
        let lhsPinned = lhs.entry?.pinned ?? false
        let rhsPinned = rhs.entry?.pinned ?? false
        if lhsPinned != rhsPinned {
            return lhsPinned
        }
        let cmp = lhs.name.localizedCaseInsensitiveCompare(rhs.name)
        if cmp != .orderedSame {
            return cmp == .orderedAscending
        }
        return lhs.path < rhs.path
    }
}

public struct NativeNoteFrontmatterProperty: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { key }
    public let key: String
    public let value: String

    public init(key: String, value: String) {
        self.key = key
        self.value = value
    }
}

public struct NativeNoteFrontmatter: Equatable, Hashable, Sendable {
    public let title: String?
    public let tags: [String]
    public let aliases: [String]
    public let mastery: Int?
    public let lastReviewed: String?
    public let nextReview: String?
    public let track: String?
    public let trackTitle: String?
    public let properties: [NativeNoteFrontmatterProperty]

    public init(
        title: String? = nil,
        tags: [String] = [],
        aliases: [String] = [],
        mastery: Int? = nil,
        lastReviewed: String? = nil,
        nextReview: String? = nil,
        track: String? = nil,
        trackTitle: String? = nil,
        properties: [NativeNoteFrontmatterProperty] = []
    ) {
        self.title = title
        self.tags = tags
        self.aliases = aliases
        self.mastery = mastery
        self.lastReviewed = lastReviewed
        self.nextReview = nextReview
        self.track = track
        self.trackTitle = trackTitle
        self.properties = properties
    }

    public var isEmpty: Bool {
        title == nil && tags.isEmpty && aliases.isEmpty && mastery == nil && properties.isEmpty
    }
}

public struct NativeNoteDocument: Identifiable, Equatable, Hashable, Sendable {
    public var id: String { "\(hostID ?? "local"):\(vaultID):\(path)" }
    public let vaultID: String
    public let vaultName: String?
    public let hostID: String?
    public let path: String
    public let name: String
    public var title: String
    public var content: String
    public var version: String
    public var size: Int
    public var mtimeMs: Double
    public var lastActor: String?
    public var lastUpdatedAt: Int64?
    public var isOfflineFallback: Bool
    public var truncated: Bool
    public var frontmatter: NativeNoteFrontmatter
    public var mastery: Int?
    public var lastReviewed: String?
    public var nextReview: String?
    public var track: String?
    public var trackTitle: String?

    public init(
        vaultID: String,
        vaultName: String? = nil,
        hostID: String? = nil,
        path: String,
        name: String? = nil,
        title: String? = nil,
        content: String,
        version: String,
        size: Int = 0,
        mtimeMs: Double = 0,
        lastActor: String? = nil,
        lastUpdatedAt: Int64? = nil,
        isOfflineFallback: Bool = false,
        truncated: Bool = false,
        frontmatter: NativeNoteFrontmatter? = nil,
        mastery: Int? = nil,
        lastReviewed: String? = nil,
        nextReview: String? = nil,
        track: String? = nil,
        trackTitle: String? = nil
    ) {
        let parsedFM = frontmatter ?? NativeNoteMarkdownParser.parseFrontmatter(from: content).frontmatter
        self.vaultID = vaultID
        self.vaultName = vaultName
        self.hostID = hostID
        self.path = path
        self.name = name ?? NativeNotesPathPolicy.baseName(of: path)
        self.title = title ?? parsedFM.title ?? NativeNotesPathPolicy.displayTitle(for: path)
        self.content = content
        self.version = version
        self.size = size
        self.mtimeMs = mtimeMs
        self.lastActor = lastActor
        self.lastUpdatedAt = lastUpdatedAt
        self.isOfflineFallback = isOfflineFallback
        self.truncated = truncated
        self.frontmatter = parsedFM
        self.mastery = mastery ?? parsedFM.mastery
        self.lastReviewed = lastReviewed ?? parsedFM.lastReviewed
        self.nextReview = nextReview ?? parsedFM.nextReview
        self.track = track ?? parsedFM.track
        self.trackTitle = trackTitle ?? parsedFM.trackTitle
    }

    public var fullWebHashRoute: String {
        AttentionInboxRequestBuilder.buildNoteHashRoute(
            vaultID: vaultID,
            notePath: path,
            hostID: hostID
        )
    }
}

public struct NativeNoteSearchResult: Identifiable, Equatable, Hashable, Sendable {
    public let id: String
    public let vaultID: String
    public let vaultName: String?
    public let hostID: String?
    public let path: String
    public let title: String
    public let snippet: String
    public let location: String?
    public let score: Double
    public let isOffline: Bool

    public init(
        vaultID: String,
        vaultName: String? = nil,
        hostID: String? = nil,
        path: String,
        title: String,
        snippet: String = "",
        location: String? = nil,
        score: Double = 1.0,
        isOffline: Bool = false
    ) {
        self.id = "\(hostID ?? "local"):\(vaultID):\(path):\(location ?? "")"
        self.vaultID = vaultID
        self.vaultName = vaultName
        self.hostID = hostID
        self.path = path
        self.title = title
        self.snippet = snippet
        self.location = location
        self.score = score
        self.isOffline = isOffline
    }
}

public enum NativeTaskToggleOutcome: Equatable, Sendable {
    case toggled(line: Int, checked: Bool, statusChar: String, newVersion: String, recurrenceCreated: Bool)
    case versionConflict(currentVersion: String?, actorLabel: String?, message: String)
    case unauthorized
    case offline(String)
    case failed(String)
}

public enum NativeQuickAppendOutcome: Equatable, Sendable {
    case savedOnline(path: String, version: String, created: Bool)
    case queuedOffline(message: String)
    case unauthorized
    case retryableFailure(String)
    case failed(String)
}

public struct NativeVaultTreeSnapshot: Equatable, Sendable {
    public let vault: NativeNoteVault
    public let entries: [NativeVaultTreeEntry]
    public let aliasesByPath: [String: [String]]
    public let indexNotes: [NativeVaultIndexNote]
    public let truncated: Bool
    public let isOfflineFallback: Bool

    public init(
        vault: NativeNoteVault,
        entries: [NativeVaultTreeEntry],
        aliasesByPath: [String: [String]] = [:],
        indexNotes: [NativeVaultIndexNote] = [],
        truncated: Bool = false,
        isOfflineFallback: Bool = false
    ) {
        self.vault = vault
        self.entries = entries
        self.aliasesByPath = aliasesByPath
        self.indexNotes = indexNotes
        self.truncated = truncated
        self.isOfflineFallback = isOfflineFallback
    }
}

// MARK: - Obsidian Shortest-Unique-Path Wikilink Resolver

public struct ParsedNativeWikilink: Equatable, Hashable, Sendable {
    public let rawTarget: String
    public let targetPath: String
    public let heading: String?
    public let blockRef: String?
    public let alias: String?

    public init(
        rawTarget: String,
        targetPath: String,
        heading: String? = nil,
        blockRef: String? = nil,
        alias: String? = nil
    ) {
        self.rawTarget = rawTarget
        self.targetPath = targetPath
        self.heading = heading
        self.blockRef = blockRef
        self.alias = alias
    }

    public var displayText: String {
        if let alias, !alias.isEmpty { return alias }
        if !targetPath.isEmpty {
            if let heading, !heading.isEmpty {
                return "\(targetPath) › \(heading)"
            }
            return targetPath
        }
        if let heading, !heading.isEmpty {
            return "#\(heading)"
        }
        return rawTarget
    }
}

public enum ResolvedNativeWikilink: Equatable, Hashable, Sendable {
    case resolved(
        path: String,
        isMarkdown: Bool,
        isImage: Bool,
        heading: String?,
        blockRef: String?,
        displayText: String
    )
    case unresolved(
        target: String,
        heading: String?,
        blockRef: String?,
        displayText: String
    )
}

/// Pure Swift port of `apps/web/src/notes/wikilink-resolver.ts` matching Obsidian's
/// shortest-unique-path resolution, alias fallback, and `.obsidian/` exclusion.
public enum NativeWikilinkResolver {
    public static func headingSlug(_ text: String) -> String {
        let lower = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var out = ""
        var prevDash = false
        for scalar in lower.unicodeScalars {
            if CharacterSet.alphanumerics.contains(scalar) || scalar == "_" {
                out.unicodeScalars.append(scalar)
                prevDash = false
            } else if CharacterSet.whitespaces.contains(scalar) || scalar == "-" {
                if !out.isEmpty && !prevDash {
                    out.append("-")
                    prevDash = true
                }
            }
        }
        while out.hasSuffix("-") {
            out.removeLast()
        }
        return out.isEmpty ? "section" : out
    }

    public static func parseInner(_ inner: String) -> ParsedNativeWikilink {
        let rawBeforePipe: String
        let alias: String?
        if let pipeIdx = inner.firstIndex(of: "|") {
            var before = String(inner[..<pipeIdx])
            // Obsidian escapes `|` as `\|` inside Markdown table cells.
            if before.hasSuffix("\\") {
                before.removeLast()
            }
            rawBeforePipe = before.trimmingCharacters(in: .whitespacesAndNewlines)
            let rawAlias = String(inner[inner.index(after: pipeIdx)...])
                .trimmingCharacters(in: .whitespacesAndNewlines)
            alias = rawAlias.isEmpty ? nil : rawAlias
        } else {
            rawBeforePipe = inner.trimmingCharacters(in: .whitespacesAndNewlines)
            alias = nil
        }

        let targetPath: String
        let fragment: String
        if let hashIdx = rawBeforePipe.firstIndex(of: "#") {
            targetPath = String(rawBeforePipe[..<hashIdx]).trimmingCharacters(in: .whitespacesAndNewlines)
            fragment = String(rawBeforePipe[rawBeforePipe.index(after: hashIdx)...])
                .trimmingCharacters(in: .whitespacesAndNewlines)
        } else {
            targetPath = rawBeforePipe
            fragment = ""
        }

        var heading: String?
        var blockRef: String?
        if !fragment.isEmpty {
            if fragment.hasPrefix("^") {
                let cleaned = String(fragment.dropFirst()).trimmingCharacters(in: .whitespacesAndNewlines)
                blockRef = cleaned.isEmpty ? nil : cleaned
            } else {
                heading = fragment
            }
        }

        return ParsedNativeWikilink(
            rawTarget: rawBeforePipe,
            targetPath: targetPath,
            heading: heading,
            blockRef: blockRef,
            alias: alias
        )
    }

    public static func resolve(
        inner: String,
        entries: [NativeVaultTreeEntry],
        sourcePath: String? = nil,
        aliasesByPath: [String: [String]] = [:]
    ) -> ResolvedNativeWikilink {
        let parsed = parseInner(inner)
        let display = parsed.displayText

        // Same-note heading/block link: `[[#Heading]]`.
        if parsed.targetPath.isEmpty,
           (parsed.heading != nil || parsed.blockRef != nil),
           let sourcePath,
           let safeSource = NativeNotesPathPolicy.normalizeSafeVaultPath(sourcePath) {
            return .resolved(
                path: safeSource,
                isMarkdown: NativeNotesPathPolicy.isMarkdownPath(safeSource),
                isImage: NativeNotesPathPolicy.isImagePath(safeSource),
                heading: parsed.heading,
                blockRef: parsed.blockRef,
                displayText: display
            )
        }

        let normalizedTarget = normalizeCandidateTarget(parsed.targetPath, sourcePath: sourcePath)
        guard !normalizedTarget.isEmpty,
              !NativeNotesPathPolicy.isForbiddenSystemPath(normalizedTarget) else {
            return .unresolved(
                target: parsed.targetPath,
                heading: parsed.heading,
                blockRef: parsed.blockRef,
                displayText: display
            )
        }

        let targetLower = normalizedTarget.lowercased()
        let targetNoExt = NativeNotesPathPolicy.stripMarkdownExtension(normalizedTarget)
        let targetNoExtLower = targetNoExt.lowercased()
        let targetHasSlash = normalizedTarget.contains("/")
        let ext = NativeNotesPathPolicy.fileExtension(of: normalizedTarget)
        let targetHasExplicitNonMdExt = !ext.isEmpty
            && !NativeNotesPathPolicy.isMarkdownPath(normalizedTarget)
            && !targetLower.hasSuffix(".excalidraw")
        let sourceDir = sourcePath.map(NativeNotesPathPolicy.parentDir(of:)) ?? ""

        let safeFiles = entries.filter { !$0.isDir && !NativeNotesPathPolicy.isForbiddenSystemPath($0.path) }

        struct Candidate {
            let entry: NativeVaultTreeEntry
            let rank: Int
            let exactCase: Bool
            let sameFolder: Bool
            let sharedAncestor: Int
            let depth: Int
        }

        var candidates: [Candidate] = []
        for entry in safeFiles {
            let entryPath = entry.path
            let entryLower = entryPath.lowercased()
            let entryMd = NativeNotesPathPolicy.isMarkdownPath(entryPath)
            let entryNoExt = entryMd ? NativeNotesPathPolicy.stripMarkdownExtension(entryPath) : entryPath
            let entryNoExtLower = entryNoExt.lowercased()
            let entryDir = NativeNotesPathPolicy.parentDir(of: entryPath)
            let sameFolder = entryDir.lowercased() == sourceDir.lowercased()
            let shared = commonPrefixDepth(entryDir, sourceDir)
            let depth = entryPath.split(separator: "/").count

            if targetHasExplicitNonMdExt {
                if entryLower == targetLower {
                    candidates.append(Candidate(
                        entry: entry, rank: 0, exactCase: entryPath == normalizedTarget,
                        sameFolder: sameFolder, sharedAncestor: shared, depth: depth
                    ))
                } else if targetHasSlash && entryLower.hasSuffix("/\(targetLower)") {
                    candidates.append(Candidate(
                        entry: entry, rank: 1, exactCase: entryPath.hasSuffix("/\(normalizedTarget)"),
                        sameFolder: sameFolder, sharedAncestor: shared, depth: depth
                    ))
                } else if !targetHasSlash && NativeNotesPathPolicy.baseName(of: entryLower) == targetLower {
                    candidates.append(Candidate(
                        entry: entry, rank: 2, exactCase: NativeNotesPathPolicy.baseName(of: entryPath) == normalizedTarget,
                        sameFolder: sameFolder, sharedAncestor: shared, depth: depth
                    ))
                }
                continue
            }

            if entryLower == targetLower || (entryMd && entryNoExtLower == targetNoExtLower) {
                candidates.append(Candidate(
                    entry: entry,
                    rank: 0,
                    exactCase: entryPath == normalizedTarget || (entryMd && entryNoExt == targetNoExt),
                    sameFolder: sameFolder,
                    sharedAncestor: shared,
                    depth: depth
                ))
            } else if targetHasSlash && (entryLower.hasSuffix("/\(targetLower)") || (entryMd && entryNoExtLower.hasSuffix("/\(targetNoExtLower)"))) {
                candidates.append(Candidate(
                    entry: entry,
                    rank: 1,
                    exactCase: entryPath.hasSuffix("/\(normalizedTarget)") || (entryMd && entryNoExt.hasSuffix("/\(targetNoExt)")),
                    sameFolder: sameFolder,
                    sharedAncestor: shared,
                    depth: depth
                ))
            } else if !targetHasSlash {
                let baseName = NativeNotesPathPolicy.baseName(of: entryPath)
                let baseLower = baseName.lowercased()
                let baseNoExt = entryMd ? NativeNotesPathPolicy.stripMarkdownExtension(baseName) : baseName
                if baseLower == targetLower || (entryMd && baseNoExt.lowercased() == targetNoExtLower) {
                    candidates.append(Candidate(
                        entry: entry,
                        rank: 2,
                        exactCase: baseName == normalizedTarget || (entryMd && baseNoExt == targetNoExt),
                        sameFolder: sameFolder,
                        sharedAncestor: shared,
                        depth: depth
                    ))
                }
            }
        }

        // Frontmatter alias fallback (Obsidian rules) when no file path/basename matches.
        if candidates.isEmpty && !targetHasSlash && !targetHasExplicitNonMdExt && !aliasesByPath.isEmpty {
            for entry in safeFiles {
                guard let aliases = aliasesByPath[entry.path], !aliases.isEmpty else { continue }
                for alias in aliases {
                    let aliasLower = alias.lowercased()
                    if aliasLower == targetLower || aliasLower == targetNoExtLower {
                        let entryDir = NativeNotesPathPolicy.parentDir(of: entry.path)
                        candidates.append(Candidate(
                            entry: entry,
                            rank: 3,
                            exactCase: alias == normalizedTarget || alias == targetNoExt,
                            sameFolder: entryDir.lowercased() == sourceDir.lowercased(),
                            sharedAncestor: commonPrefixDepth(entryDir, sourceDir),
                            depth: entry.path.split(separator: "/").count
                        ))
                        break
                    }
                }
            }
        }

        guard !candidates.isEmpty else {
            return .unresolved(
                target: normalizedTarget,
                heading: parsed.heading,
                blockRef: parsed.blockRef,
                displayText: display
            )
        }

        candidates.sort { a, b in
            if a.rank != b.rank { return a.rank < b.rank }
            let aMd = NativeNotesPathPolicy.isMarkdownPath(a.entry.path) ? 0 : 1
            let bMd = NativeNotesPathPolicy.isMarkdownPath(b.entry.path) ? 0 : 1
            if aMd != bMd { return aMd < bMd }
            if a.sameFolder != b.sameFolder { return a.sameFolder }
            if a.sharedAncestor != b.sharedAncestor { return a.sharedAncestor > b.sharedAncestor }
            if a.depth != b.depth { return a.depth < b.depth }
            if a.exactCase != b.exactCase { return a.exactCase }
            return a.entry.path.localizedStandardCompare(b.entry.path) == .orderedAscending
        }

        let winner = candidates[0].entry
        return .resolved(
            path: winner.path,
            isMarkdown: NativeNotesPathPolicy.isMarkdownPath(winner.path),
            isImage: NativeNotesPathPolicy.isImagePath(winner.path),
            heading: parsed.heading,
            blockRef: parsed.blockRef,
            displayText: display
        )
    }

    private static func normalizeCandidateTarget(_ raw: String, sourcePath: String?) -> String {
        let cleaned = raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")

        if cleaned.hasPrefix("./") || cleaned.hasPrefix("../") {
            let baseParts = sourcePath
                .map(NativeNotesPathPolicy.parentDir(of:))?
                .split(separator: "/")
                .map(String.init) ?? []
            var resolved = baseParts
            for seg in cleaned.split(separator: "/").map(String.init) {
                if seg.isEmpty || seg == "." { continue }
                if seg == ".." {
                    if resolved.isEmpty { return "" }
                    resolved.removeLast()
                } else {
                    resolved.append(seg)
                }
            }
            return resolved.joined(separator: "/")
        }

        return cleaned.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }

    private static func commonPrefixDepth(_ dirA: String, _ dirB: String) -> Int {
        guard !dirA.isEmpty, !dirB.isEmpty else { return 0 }
        let a = dirA.split(separator: "/")
        let b = dirB.split(separator: "/")
        var count = 0
        while count < a.count && count < b.count && a[count].lowercased() == b[count].lowercased() {
            count += 1
        }
        return count
    }
}

// MARK: - Rich Light-Mode Markdown Parser (Headings, Tables, Code Cards, Callouts, Wikilinks, Live Checklists)

public enum NativeMarkdownTableAlignment: String, Equatable, Hashable, Sendable {
    case leading
    case center
    case trailing
}

public enum NativeMarkdownInlineSegment: Equatable, Hashable, Sendable {
    case text(String)
    case wikilink(rawInner: String, displayText: String, targetPath: String, heading: String?, isEmbed: Bool)
    case tag(String)
}

public enum NativeNoteMarkdownBlock: Equatable, Hashable, Sendable {
    case heading(level: Int, text: String, anchorSlug: String)
    case paragraph(segments: [NativeMarkdownInlineSegment])
    case codeBlock(language: String?, code: String)
    case table(
        headers: [[NativeMarkdownInlineSegment]],
        alignments: [NativeMarkdownTableAlignment],
        rows: [[[NativeMarkdownInlineSegment]]]
    )
    case callout(
        kind: String,
        title: String,
        foldable: Bool,
        initiallyCollapsed: Bool,
        bodyLines: [String]
    )
    case blockquote(segments: [NativeMarkdownInlineSegment])
    case checklistItem(
        line: Int,
        statusChar: String,
        checked: Bool,
        segments: [NativeMarkdownInlineSegment],
        indentLevel: Int
    )
    case bulletItem(segments: [NativeMarkdownInlineSegment], indentLevel: Int)
    case numberedItem(number: String, segments: [NativeMarkdownInlineSegment], indentLevel: Int)
    case divider
}

public struct ParsedNativeMarkdownDocument: Equatable, Sendable {
    public let frontmatter: NativeNoteFrontmatter
    public let blocks: [NativeNoteMarkdownBlock]
    /// 1-based inclusive line range for each block in `blocks` (empty when constructed directly).
    public let blockLineRanges: [ClosedRange<Int>]

    public init(
        frontmatter: NativeNoteFrontmatter,
        blocks: [NativeNoteMarkdownBlock],
        blockLineRanges: [ClosedRange<Int>] = []
    ) {
        self.frontmatter = frontmatter
        self.blocks = blocks
        self.blockLineRanges = blockLineRanges
    }

    /// Returns the index in `blocks` covering 1-based `line` (or the nearest preceding block).
    public func blockIndex(forLine line: Int) -> Int? {
        guard line >= 1, !blocks.isEmpty else { return nil }
        guard blockLineRanges.count == blocks.count else {
            return nil
        }
        if let exact = blockLineRanges.firstIndex(where: { $0.contains(line) }) {
            return exact
        }
        var nearestBefore: Int?
        for (idx, range) in blockLineRanges.enumerated() {
            if range.lowerBound <= line {
                nearestBefore = idx
            } else {
                break
            }
        }
        return nearestBefore ?? 0
    }
}

public enum NativeNoteMarkdownParser {
    /// Extracts leading YAML frontmatter and returns the 0-based index of the first body line.
    public static func parseFrontmatter(from raw: String) -> (frontmatter: NativeNoteFrontmatter, bodyStartLineIndex: Int) {
        let normalized = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.components(separatedBy: "\n")
        guard let first = lines.first else {
            return (NativeNoteFrontmatter(), 0)
        }
        let cleanedFirst = first.hasPrefix("\u{FEFF}") ? String(first.dropFirst()) : first
        guard cleanedFirst.trimmingCharacters(in: .whitespaces) == "---" else {
            return (NativeNoteFrontmatter(), 0)
        }

        var endIdx: Int?
        for idx in 1..<lines.count {
            let trimmed = lines[idx].trimmingCharacters(in: .whitespaces)
            if trimmed == "---" || trimmed == "..." {
                endIdx = idx
                break
            }
        }
        guard let endIdx else {
            return (NativeNoteFrontmatter(), 0)
        }

        var title: String?
        var tags: [String] = []
        var aliases: [String] = []
        var mastery: Int?
        var lastReviewed: String?
        var nextReview: String?
        var track: String?
        var trackTitle: String?
        var properties: [NativeNoteFrontmatterProperty] = []

        var activeListKey: String?
        for idx in 1..<endIdx {
            let line = lines[idx]
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty || trimmed.hasPrefix("#") { continue }

            if trimmed.hasPrefix("- ") && (line.hasPrefix(" ") || line.hasPrefix("\t") || activeListKey != nil) {
                let itemVal = stripYAMLQuotes(String(trimmed.dropFirst(2)))
                if !itemVal.isEmpty {
                    switch activeListKey {
                    case "tags", "tag":
                        tags.append(normalizeTag(itemVal))
                    case "aliases", "alias":
                        aliases.append(itemVal)
                    default:
                        break
                    }
                }
                continue
            }

            activeListKey = nil
            guard let colonIdx = trimmed.firstIndex(of: ":") else { continue }
            let rawKey = String(trimmed[..<colonIdx]).trimmingCharacters(in: .whitespaces)
            let rawValue = String(trimmed[trimmed.index(after: colonIdx)...]).trimmingCharacters(in: .whitespaces)
            let keyLower = rawKey.lowercased()

            if rawValue.isEmpty {
                if keyLower == "tags" || keyLower == "tag" || keyLower == "aliases" || keyLower == "alias" {
                    activeListKey = keyLower
                }
                continue
            }

            if rawValue.hasPrefix("[") && rawValue.hasSuffix("]") {
                let inner = String(rawValue.dropFirst().dropLast())
                let items = inner.split(separator: ",")
                    .map { stripYAMLQuotes(String($0)) }
                    .filter { !$0.isEmpty }
                if keyLower == "tags" || keyLower == "tag" {
                    tags.append(contentsOf: items.map(normalizeTag))
                } else if keyLower == "aliases" || keyLower == "alias" {
                    aliases.append(contentsOf: items)
                } else if !items.isEmpty {
                    properties.append(NativeNoteFrontmatterProperty(key: rawKey, value: items.joined(separator: ", ")))
                }
                continue
            }

            let val = stripYAMLQuotes(rawValue)
            switch keyLower {
            case "title":
                title = val.isEmpty ? nil : val
            case "tags", "tag":
                tags.append(contentsOf: val.split(separator: " ").map { normalizeTag(String($0)) }.filter { !$0.isEmpty })
            case "aliases", "alias":
                if !val.isEmpty { aliases.append(val) }
            case "mastery":
                if let m = Int(val), (0...4).contains(m) { mastery = m }
            case "last_reviewed", "lastreviewed":
                if OfflineNoteRequestValidator.isValidISODate(val) { lastReviewed = val }
            case "next_review", "nextreview":
                if OfflineNoteRequestValidator.isValidISODate(val) { nextReview = val }
            case "track":
                track = val.isEmpty ? nil : val
            case "track_title", "tracktitle":
                trackTitle = val.isEmpty ? nil : val
            default:
                if !val.isEmpty && properties.count < 12 {
                    properties.append(NativeNoteFrontmatterProperty(key: rawKey, value: val))
                }
            }
        }

        let uniqueTags = Array(NSOrderedSet(array: tags.filter { !$0.isEmpty })) as? [String] ?? []
        let fm = NativeNoteFrontmatter(
            title: title,
            tags: uniqueTags,
            aliases: aliases,
            mastery: mastery,
            lastReviewed: lastReviewed,
            nextReview: nextReview,
            track: track,
            trackTitle: trackTitle,
            properties: properties
        )
        return (fm, endIdx + 1)
    }

    /// Parses Markdown into structured blocks while preserving exact 1-based line
    /// numbers for `- [ ]` / `- [x]` checkboxes so `POST /tasks/toggle` targets the
    /// exact line in the source document.
    public static func parse(
        _ raw: String,
        parseFrontmatter shouldParseFrontmatter: Bool = true,
        parseObsidianInline: Bool = true,
        startingLineNumber: Int = 1
    ) -> ParsedNativeMarkdownDocument {
        let normalized = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let lines = normalized.components(separatedBy: "\n")
        let (frontmatter, startIdx) = shouldParseFrontmatter
            ? parseFrontmatter(from: raw)
            : (NativeNoteFrontmatter(), 0)
        let lineOffset = max(1, startingLineNumber) - 1

        func inline(_ text: String) -> [NativeMarkdownInlineSegment] {
            parseObsidianInline ? parseInlineSegments(text) : [.text(text)]
        }

        var blocks: [NativeNoteMarkdownBlock] = []
        var blockLineRanges: [ClosedRange<Int>] = []
        var paragraphBuffer: [String] = []
        var paragraphStartLine: Int = max(1, startingLineNumber)
        var paragraphEndLine: Int = max(1, startingLineNumber)

        func appendBlock(_ block: NativeNoteMarkdownBlock, startLine: Int, endLine: Int) {
            let safeStart = max(1, startLine)
            let safeEnd = max(safeStart, endLine)
            blocks.append(block)
            blockLineRanges.append(safeStart...safeEnd)
        }

        func flushParagraph() {
            guard !paragraphBuffer.isEmpty else { return }
            let joined = paragraphBuffer.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if !joined.isEmpty {
                appendBlock(.paragraph(segments: inline(joined)), startLine: paragraphStartLine, endLine: paragraphEndLine)
            }
            paragraphBuffer.removeAll()
        }

        var idx = startIdx
        while idx < lines.count {
            let rawLine = lines[idx]
            let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
            let currentLine = lineOffset + idx + 1

            // 1. Fenced code block (``` or ~~~)
            if let fence = openingCodeFence(for: trimmed) {
                flushParagraph()
                let startLine = currentLine
                var codeLines: [String] = []
                idx += 1
                while idx < lines.count {
                    let candidate = lines[idx]
                    if isClosingCodeFence(candidate.trimmingCharacters(in: .whitespaces), markerChar: fence.char, minLength: fence.length) {
                        idx += 1
                        break
                    }
                    codeLines.append(candidate)
                    idx += 1
                }
                appendBlock(.codeBlock(language: fence.language, code: codeLines.joined(separator: "\n")), startLine: startLine, endLine: max(startLine, lineOffset + idx))
                continue
            }

            // 2. Blank line
            if trimmed.isEmpty {
                flushParagraph()
                idx += 1
                continue
            }

            // 3. Horizontal rule
            if isHorizontalRule(trimmed) {
                flushParagraph()
                appendBlock(.divider, startLine: currentLine, endLine: currentLine)
                idx += 1
                continue
            }

            // 4. ATX Heading (# ... ######)
            if let heading = parseHeading(trimmed) {
                flushParagraph()
                appendBlock(.heading(
                    level: heading.level,
                    text: heading.text,
                    anchorSlug: NativeWikilinkResolver.headingSlug(heading.text)
                ), startLine: currentLine, endLine: currentLine)
                idx += 1
                continue
            }

            // 5. GFM Pipe Table (header line + delimiter row `| --- | :---: |`)
            if idx + 1 < lines.count,
               rawLine.contains("|"),
               let alignments = parseTableDelimiterRow(lines[idx + 1]) {
                let headerCells = splitTableRow(rawLine)
                if !headerCells.isEmpty && headerCells.count == alignments.count {
                    flushParagraph()
                    let startLine = currentLine
                    let parsedHeaders = headerCells.map { inline($0) }
                    var parsedRows: [[[NativeMarkdownInlineSegment]]] = []
                    idx += 2
                    while idx < lines.count {
                        let rowLine = lines[idx]
                        let rowTrimmed = rowLine.trimmingCharacters(in: .whitespaces)
                        if rowTrimmed.isEmpty || !rowTrimmed.contains("|") {
                            break
                        }
                        let cells = splitTableRow(rowLine)
                        guard !cells.isEmpty else { break }
                        var normalizedCells: [[NativeMarkdownInlineSegment]] = []
                        for col in 0..<alignments.count {
                            let rawCell = col < cells.count ? cells[col] : ""
                            normalizedCells.append(inline(rawCell))
                        }
                        parsedRows.append(normalizedCells)
                        idx += 1
                    }
                    appendBlock(.table(headers: parsedHeaders, alignments: alignments, rows: parsedRows), startLine: startLine, endLine: max(startLine, lineOffset + idx))
                    continue
                }
            }

            // 6. Obsidian Callout (`> [!note|tip|warning|...] Optional Title`)
            if let calloutHeader = parseCalloutHeader(trimmed) {
                flushParagraph()
                let startLine = currentLine
                var bodyLines: [String] = []
                idx += 1
                while idx < lines.count {
                    let nextTrimmed = lines[idx].trimmingCharacters(in: .whitespaces)
                    if nextTrimmed.hasPrefix(">") {
                        var stripped = String(nextTrimmed.dropFirst())
                        if stripped.hasPrefix(" ") { stripped.removeFirst() }
                        bodyLines.append(stripped)
                        idx += 1
                    } else {
                        break
                    }
                }
                appendBlock(.callout(
                    kind: calloutHeader.kind,
                    title: calloutHeader.title,
                    foldable: calloutHeader.foldable,
                    initiallyCollapsed: calloutHeader.initiallyCollapsed,
                    bodyLines: bodyLines
                ), startLine: startLine, endLine: max(startLine, lineOffset + idx))
                continue
            }

            // 7. Blockquote
            if trimmed.hasPrefix(">") {
                flushParagraph()
                let startLine = currentLine
                var quoteLines: [String] = []
                while idx < lines.count {
                    let qt = lines[idx].trimmingCharacters(in: .whitespaces)
                    guard qt.hasPrefix(">") else { break }
                    if parseCalloutHeader(qt) != nil && !quoteLines.isEmpty { break }
                    var stripped = String(qt.dropFirst())
                    if stripped.hasPrefix(" ") { stripped.removeFirst() }
                    quoteLines.append(stripped)
                    idx += 1
                }
                let joined = quoteLines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                if !joined.isEmpty {
                    appendBlock(.blockquote(segments: inline(joined)), startLine: startLine, endLine: max(startLine, lineOffset + idx))
                }
                continue
            }

            // 8. Checklist Item (`- [ ]`, `- [x]`, `* [ ]`, `1. [ ]`) — exact 1-based line number!
            if let task = parseChecklistLine(rawLine, lineNumber: currentLine) {
                flushParagraph()
                appendBlock(.checklistItem(
                    line: task.line,
                    statusChar: task.statusChar,
                    checked: task.checked,
                    segments: inline(task.text),
                    indentLevel: task.indentLevel
                ), startLine: currentLine, endLine: currentLine)
                idx += 1
                continue
            }

            // 9. Bullet List Item (`- `, `* `, `+ `)
            if let bullet = parseBulletLine(rawLine) {
                flushParagraph()
                appendBlock(.bulletItem(
                    segments: inline(bullet.text),
                    indentLevel: bullet.indentLevel
                ), startLine: currentLine, endLine: currentLine)
                idx += 1
                continue
            }

            // 10. Numbered List Item (`1. `, `2) `)
            if let numbered = parseNumberedLine(rawLine) {
                flushParagraph()
                appendBlock(.numberedItem(
                    number: numbered.number,
                    segments: inline(numbered.text),
                    indentLevel: numbered.indentLevel
                ), startLine: currentLine, endLine: currentLine)
                idx += 1
                continue
            }

            // 11. Paragraph prose
            if paragraphBuffer.isEmpty {
                paragraphStartLine = currentLine
            }
            paragraphEndLine = currentLine
            paragraphBuffer.append(rawLine)
            idx += 1
        }

        flushParagraph()
        return ParsedNativeMarkdownDocument(
            frontmatter: frontmatter,
            blocks: blocks,
            blockLineRanges: blockLineRanges
        )
    }

    /// Splits an inline markdown string into plain markdown text, `[[wikilinks]]` /
    /// `![[embeds]]`, and `#tags`, preserving inline `` `code` `` verbatim.
    public static func parseInlineSegments(_ raw: String) -> [NativeMarkdownInlineSegment] {
        var segments: [NativeMarkdownInlineSegment] = []
        var buffer = ""

        func flushBuffer() {
            if !buffer.isEmpty {
                segments.append(.text(buffer))
                buffer = ""
            }
        }

        let chars = Array(raw)
        var i = 0
        while i < chars.count {
            // Skip inline code spans verbatim so `[[not a link]]` and `#not-a-tag` stay code.
            if chars[i] == "`" {
                var ticks = 1
                while i + ticks < chars.count && chars[i + ticks] == "`" { ticks += 1 }
                var closeIdx: Int?
                var j = i + ticks
                while j + ticks <= chars.count {
                    var matched = true
                    for k in 0..<ticks where chars[j + k] != "`" {
                        matched = false
                        break
                    }
                    if matched {
                        closeIdx = j
                        break
                    }
                    j += 1
                }
                if let closeIdx {
                    buffer.append(contentsOf: chars[i..<(closeIdx + ticks)])
                    i = closeIdx + ticks
                    continue
                }
            }

            // Wikilink / Embed: `[[...]]` or `![[...]]`
            let isEmbed = chars[i] == "!" && i + 2 < chars.count && chars[i + 1] == "[" && chars[i + 2] == "["
            let isWikilink = chars[i] == "[" && i + 1 < chars.count && chars[i + 1] == "["
            if isEmbed || isWikilink {
                let startContent = isEmbed ? i + 3 : i + 2
                var closeIdx: Int?
                var j = startContent
                while j + 1 < chars.count {
                    if chars[j] == "\n" { break }
                    if chars[j] == "]" && chars[j + 1] == "]" {
                        closeIdx = j
                        break
                    }
                    j += 1
                }
                if let closeIdx, closeIdx > startContent {
                    let inner = String(chars[startContent..<closeIdx])
                    let parsed = NativeWikilinkResolver.parseInner(inner)
                    flushBuffer()
                    segments.append(.wikilink(
                        rawInner: inner,
                        displayText: parsed.displayText,
                        targetPath: parsed.targetPath,
                        heading: parsed.heading,
                        isEmbed: isEmbed
                    ))
                    i = closeIdx + 2
                    continue
                }
            }

            // Inline Obsidian `#tag` preceded by start or whitespace/open paren.
            if chars[i] == "#" {
                let prevOK = i == 0 || chars[i - 1].isWhitespace || chars[i - 1] == "(" || chars[i - 1] == "["
                if prevOK, i + 1 < chars.count, isTagStartChar(chars[i + 1]) {
                    var end = i + 1
                    var hasNonDigit = false
                    while end < chars.count && isTagBodyChar(chars[end]) {
                        if !chars[end].isNumber { hasNonDigit = true }
                        end += 1
                    }
                    if hasNonDigit {
                        let tagStr = String(chars[(i + 1)..<end]).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                        if !tagStr.isEmpty {
                            flushBuffer()
                            segments.append(.tag(tagStr))
                            i = end
                            continue
                        }
                    }
                }
            }

            buffer.append(chars[i])
            i += 1
        }

        flushBuffer()
        return segments
    }

    /// Updates a single checkbox's `[ ]` <-> `[x]` marker at 1-based `line` in `markdown`
    /// while preserving exact line endings and untouched lines.
    public static func spliceChecklistStatus(
        in markdown: String,
        line: Int,
        statusChar: String
    ) -> String {
        guard line >= 1, statusChar.count == 1 else { return markdown }
        var lines: [(text: String, eol: String)] = []
        var cursor = markdown.startIndex
        while cursor < markdown.endIndex {
            if let nl = markdown[cursor...].firstIndex(of: "\n") {
                if nl > cursor && markdown[markdown.index(before: nl)] == "\r" {
                    let cr = markdown.index(before: nl)
                    lines.append((String(markdown[cursor..<cr]), "\r\n"))
                } else {
                    lines.append((String(markdown[cursor..<nl]), "\n"))
                }
                cursor = markdown.index(after: nl)
            } else {
                lines.append((String(markdown[cursor...]), ""))
                break
            }
        }
        guard line <= lines.count else { return markdown }
        let idx = line - 1
        let rawLine = lines[idx].text
        guard let openBracket = rawLine.firstIndex(of: "[") else { return markdown }
        let charIdx = rawLine.index(after: openBracket)
        guard charIdx < rawLine.endIndex else { return markdown }
        let closeIdx = rawLine.index(after: charIdx)
        guard closeIdx < rawLine.endIndex, rawLine[closeIdx] == "]" else { return markdown }

        var updatedLine = rawLine
        updatedLine.replaceSubrange(charIdx..<closeIdx, with: statusChar)
        lines[idx].text = updatedLine
        return lines.map { $0.text + $0.eol }.joined()
    }

    // MARK: - Private Line Helpers

    private static func stripYAMLQuotes(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if (trimmed.hasPrefix("\"") && trimmed.hasSuffix("\"") && trimmed.count >= 2)
            || (trimmed.hasPrefix("'") && trimmed.hasSuffix("'") && trimmed.count >= 2) {
            return String(trimmed.dropFirst().dropLast())
        }
        return trimmed
    }

    private static func normalizeTag(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "#"))
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }

    private static func openingCodeFence(for trimmed: String) -> (char: Character, length: Int, language: String?)? {
        guard let first = trimmed.first, first == "`" || first == "~" else { return nil }
        let fencePrefix = trimmed.prefix { $0 == first }
        guard fencePrefix.count >= 3 else { return nil }
        let rest = String(trimmed.dropFirst(fencePrefix.count))
        if first == "`" && rest.contains("`") { return nil }
        let lang = rest.trimmingCharacters(in: .whitespaces)
        return (first, fencePrefix.count, lang.isEmpty ? nil : lang)
    }

    private static func isClosingCodeFence(_ trimmed: String, markerChar: Character, minLength: Int) -> Bool {
        let prefix = trimmed.prefix { $0 == markerChar }
        guard prefix.count >= minLength else { return false }
        return trimmed.dropFirst(prefix.count).trimmingCharacters(in: .whitespaces).isEmpty
    }

    private static func isHorizontalRule(_ trimmed: String) -> Bool {
        let stripped = trimmed.filter { !$0.isWhitespace }
        guard stripped.count >= 3, let first = stripped.first else { return false }
        guard first == "-" || first == "*" || first == "_" else { return false }
        return stripped.allSatisfy { $0 == first }
    }

    private static func parseHeading(_ trimmed: String) -> (level: Int, text: String)? {
        let hashes = trimmed.prefix { $0 == "#" }
        guard (1...6).contains(hashes.count) else { return nil }
        let rest = trimmed.dropFirst(hashes.count)
        guard rest.first == " " || rest.first == "\t" else { return nil }
        let text = rest.trimmingCharacters(in: .whitespaces)
        guard !text.isEmpty else { return nil }
        return (hashes.count, text)
    }

    private static func parseTableDelimiterRow(_ rawLine: String) -> [NativeMarkdownTableAlignment]? {
        let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
        guard trimmed.contains("|") && trimmed.contains("-") else { return nil }
        let cells = splitTableRow(trimmed)
        guard !cells.isEmpty else { return nil }
        var alignments: [NativeMarkdownTableAlignment] = []
        for cell in cells {
            let t = cell.trimmingCharacters(in: .whitespaces)
            guard !t.isEmpty else { return nil }
            let startsColon = t.hasPrefix(":")
            let endsColon = t.hasSuffix(":")
            let core = t.trimmingCharacters(in: CharacterSet(charactersIn: ":"))
            guard !core.isEmpty, core.allSatisfy({ $0 == "-" }) else { return nil }
            if startsColon && endsColon {
                alignments.append(.center)
            } else if endsColon {
                alignments.append(.trailing)
            } else {
                alignments.append(.leading)
            }
        }
        return alignments
    }

    private static func splitTableRow(_ rawLine: String) -> [String] {
        var trimmed = rawLine.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("|") { trimmed.removeFirst() }
        if trimmed.hasSuffix("|") && !trimmed.hasSuffix("\\|") { trimmed.removeLast() }

        var cells: [String] = []
        var current = ""
        let chars = Array(trimmed)
        var i = 0
        var inBackticks = false
        while i < chars.count {
            if chars[i] == "`" {
                inBackticks.toggle()
                current.append(chars[i])
                i += 1
                continue
            }
            if !inBackticks && chars[i] == "\\" && i + 1 < chars.count && chars[i + 1] == "|" {
                current.append("\\|")
                i += 2
                continue
            }
            if !inBackticks && chars[i] == "|" {
                cells.append(current.trimmingCharacters(in: .whitespaces))
                current = ""
                i += 1
                continue
            }
            current.append(chars[i])
            i += 1
        }
        cells.append(current.trimmingCharacters(in: .whitespaces))
        return cells
    }

    private static func parseCalloutHeader(_ trimmed: String) -> (kind: String, title: String, foldable: Bool, initiallyCollapsed: Bool)? {
        guard trimmed.hasPrefix(">") else { return nil }
        var after = String(trimmed.dropFirst()).trimmingCharacters(in: .whitespaces)
        guard after.hasPrefix("[!") else { return nil }
        after = String(after.dropFirst(2))
        guard let closeBracket = after.firstIndex(of: "]") else { return nil }
        let kind = String(after[..<closeBracket]).trimmingCharacters(in: .whitespaces).lowercased()
        guard !kind.isEmpty, kind.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" }) else {
            return nil
        }

        var rest = String(after[after.index(after: closeBracket)...])
        var foldable = false
        var initiallyCollapsed = false
        if rest.hasPrefix("-") {
            foldable = true
            initiallyCollapsed = true
            rest.removeFirst()
        } else if rest.hasPrefix("+") {
            foldable = true
            initiallyCollapsed = false
            rest.removeFirst()
        }
        let customTitle = rest.trimmingCharacters(in: .whitespaces)
        let title = customTitle.isEmpty ? kind.capitalized : customTitle
        return (kind, title, foldable, initiallyCollapsed)
    }

    private static func leadingIndentLevel(_ rawLine: String) -> Int {
        var spaces = 0
        for ch in rawLine {
            if ch == " " { spaces += 1 }
            else if ch == "\t" { spaces += 2 }
            else { break }
        }
        return min(4, spaces / 2)
    }

    private static func parseChecklistLine(_ rawLine: String, lineNumber: Int) -> (line: Int, statusChar: String, checked: Bool, text: String, indentLevel: Int)? {
        let indentLevel = leadingIndentLevel(rawLine)
        var cursor = rawLine.startIndex
        while cursor < rawLine.endIndex, rawLine[cursor] == " " || rawLine[cursor] == "\t" {
            cursor = rawLine.index(after: cursor)
        }
        guard cursor < rawLine.endIndex else { return nil }

        let ch = rawLine[cursor]
        if ch == "-" || ch == "*" || ch == "+" {
            cursor = rawLine.index(after: cursor)
        } else if ch.isNumber {
            while cursor < rawLine.endIndex, rawLine[cursor].isNumber {
                cursor = rawLine.index(after: cursor)
            }
            guard cursor < rawLine.endIndex, rawLine[cursor] == "." || rawLine[cursor] == ")" else {
                return nil
            }
            cursor = rawLine.index(after: cursor)
        } else {
            return nil
        }

        var sawSpace = false
        while cursor < rawLine.endIndex, rawLine[cursor] == " " || rawLine[cursor] == "\t" {
            sawSpace = true
            cursor = rawLine.index(after: cursor)
        }
        guard sawSpace, cursor < rawLine.endIndex, rawLine[cursor] == "[" else { return nil }
        cursor = rawLine.index(after: cursor)
        guard cursor < rawLine.endIndex else { return nil }
        let statusCharacter = rawLine[cursor]
        cursor = rawLine.index(after: cursor)
        guard cursor < rawLine.endIndex, rawLine[cursor] == "]" else { return nil }
        cursor = rawLine.index(after: cursor)

        var sawPostSpace = false
        while cursor < rawLine.endIndex, rawLine[cursor] == " " || rawLine[cursor] == "\t" {
            sawPostSpace = true
            cursor = rawLine.index(after: cursor)
        }
        guard sawPostSpace else { return nil }

        let text = String(rawLine[cursor...]).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        let statusStr = String(statusCharacter)
        let checked = statusCharacter == "x" || statusCharacter == "X"
        return (lineNumber, statusStr, checked, text, indentLevel)
    }

    private static func parseBulletLine(_ rawLine: String) -> (text: String, indentLevel: Int)? {
        let indentLevel = leadingIndentLevel(rawLine)
        let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
        guard trimmed.count >= 2 else { return nil }
        let first = trimmed.first!
        guard first == "-" || first == "*" || first == "+" else { return nil }
        let second = trimmed[trimmed.index(after: trimmed.startIndex)]
        guard second == " " || second == "\t" else { return nil }
        let body = String(trimmed.dropFirst(2)).trimmingCharacters(in: .whitespaces)
        guard !body.isEmpty else { return nil }
        return (body, indentLevel)
    }

    private static func parseNumberedLine(_ rawLine: String) -> (number: String, text: String, indentLevel: Int)? {
        let indentLevel = leadingIndentLevel(rawLine)
        let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
        var cursor = trimmed.startIndex
        while cursor < trimmed.endIndex, trimmed[cursor].isNumber {
            cursor = trimmed.index(after: cursor)
        }
        guard cursor > trimmed.startIndex, cursor < trimmed.endIndex else { return nil }
        let delim = trimmed[cursor]
        guard delim == "." || delim == ")" else { return nil }
        let number = String(trimmed[..<cursor])
        let afterDelim = trimmed.index(after: cursor)
        guard afterDelim < trimmed.endIndex, trimmed[afterDelim] == " " || trimmed[afterDelim] == "\t" else {
            return nil
        }
        let body = String(trimmed[trimmed.index(after: afterDelim)...]).trimmingCharacters(in: .whitespaces)
        guard !body.isEmpty else { return nil }
        return (number, body, indentLevel)
    }

    private static func isTagStartChar(_ ch: Character) -> Bool {
        ch.isLetter || ch.isNumber || ch == "_" || ch == "-"
    }

    private static func isTagBodyChar(_ ch: Character) -> Bool {
        ch.isLetter || ch.isNumber || ch == "_" || ch == "-" || ch == "/"
    }
}

// MARK: - Request Builders (Existing Server & Hub Endpoints Only)

public enum NativeNotesRequestBuilder {
    public static func listVaultsRequest(
        baseURLString: String,
        hostID: String?,
        cookieHeader: String
    ) -> URLRequest? {
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeGet(baseURLString: baseURLString, path: "\(prefix)/api/notes/vaults", cookieHeader: cookieHeader)
    }

    public static func vaultTreeRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/notes/vaults/\(encVault)/tree",
            cookieHeader: cookieHeader
        )
    }

    public static func vaultIndexNotesRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID) else { return nil }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/notes/vaults/\(encVault)/index/notes",
            cookieHeader: cookieHeader
        )
    }

    public static func readNoteRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        path: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) else {
            return nil
        }
        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        let encPath = AttentionInboxRequestBuilder.encodeQueryValue(cleanPath)
        return makeGet(
            baseURLString: baseURLString,
            path: "\(prefix)/api/notes/vaults/\(encVault)/note?path=\(encPath)",
            cookieHeader: cookieHeader
        )
    }

    public static func toggleTaskRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        path: String,
        line: Int,
        baseVersion: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID),
              let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path),
              NativeNotesPathPolicy.isMarkdownPath(cleanPath),
              line >= 1,
              baseVersion.count >= 8 else {
            return nil
        }
        return AttentionInboxRequestBuilder.toggleDigestTaskRequest(
            baseURLString: baseURLString,
            hostID: hostID,
            vaultID: vaultID,
            notePath: cleanPath,
            line: line,
            baseVersion: baseVersion,
            cookieHeader: cookieHeader
        )
    }

    public static func captureRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String,
        target: String = "daily",
        text: String,
        captureID: String? = nil,
        attachmentIDs: [String]? = nil,
        timeZone: String? = TimeZone.current.identifier,
        timezoneOffsetMinutes: Int? = TimeZone.current.secondsFromGMT() / 60,
        cookieHeader: String
    ) -> URLRequest? {
        guard OfflineNoteRequestValidator.isValidOpaqueID(vaultID) else { return nil }
        let trimmedText = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedText.isEmpty || (attachmentIDs?.isEmpty == false) else { return nil }

        struct CaptureBody: Encodable {
            let target: String
            let text: String
            let captureId: String?
            let attachmentIds: [String]?
            let timeZone: String?
            let timezoneOffsetMinutes: Int?
        }

        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        let encVault = AttentionInboxRequestBuilder.encodeSegment(vaultID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/notes/vaults/\(encVault)/capture",
            body: CaptureBody(
                target: target,
                text: text,
                captureId: captureID,
                attachmentIds: (attachmentIDs?.isEmpty == false) ? attachmentIDs : nil,
                timeZone: timeZone,
                timezoneOffsetMinutes: timezoneOffsetMinutes
            ),
            cookieHeader: cookieHeader
        )
    }

    public static func searchNotesRequest(
        baseURLString: String,
        hostID: String?,
        vaultID: String?,
        query: String,
        limit: Int = 25,
        cookieHeader: String
    ) -> URLRequest? {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        struct SearchBody: Encodable {
            let query: String
            let vaults: [String]?
            let limit: Int
        }

        let prefix = CaptureRequestBuilder.hostPrefix(for: hostID)
        return makeJSONPost(
            baseURLString: baseURLString,
            path: "\(prefix)/api/notes/search",
            body: SearchBody(
                query: String(trimmed.prefix(200)),
                vaults: vaultID.map { [$0] },
                limit: max(1, min(50, limit))
            ),
            cookieHeader: cookieHeader
        )
    }

    private static func makeGet(
        baseURLString: String,
        path: String,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)\(path)") else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        req.httpMethod = "GET"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        return req
    }

    private static func makeJSONPost<T: Encodable>(
        baseURLString: String,
        path: String,
        body: T,
        cookieHeader: String
    ) -> URLRequest? {
        guard let normalized = try? ServerURLNormalizer.normalize(baseURLString),
              let url = URL(string: "\(normalized)\(path)"),
              let encoded = try? JSONEncoder().encode(body) else {
            return nil
        }
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        req.httpMethod = "POST"
        req.httpShouldHandleCookies = false
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        req.httpBody = encoded
        return req
    }
}

// MARK: - Service Protocol & Concrete Authenticated Client

public protocol NativeNotesService: Sendable {
    func fetchVaults(profile: ServerProfile, hostID: String?) async throws -> [NativeNoteVault]
    func fetchVaultTree(profile: ServerProfile, vaultID: String, hostID: String?) async throws -> NativeVaultTreeSnapshot
    func readNote(profile: ServerProfile, vaultID: String, vaultName: String?, path: String, hostID: String?) async throws -> NativeNoteDocument
    func toggleTask(profile: ServerProfile, vaultID: String, path: String, line: Int, baseVersion: String, hostID: String?) async -> NativeTaskToggleOutcome
    func captureQuickBullet(
        profile: ServerProfile,
        vaultID: String,
        text: String,
        captureID: String,
        attachmentIDs: [String]?,
        hostID: String?
    ) async -> NativeQuickAppendOutcome
    func searchNotes(profile: ServerProfile, vaultID: String, query: String, hostID: String?) async throws -> [NativeNoteSearchResult]

    // PA-456: File/Folder CRUD, Pin/Star, Trash, Attachment Upload & Vault SSE
    func createNote(profile: ServerProfile, vaultID: String, vaultName: String?, path: String, content: String, hostID: String?) async throws -> NativeNoteDocument
    func createFolder(profile: ServerProfile, vaultID: String, path: String, hostID: String?) async throws -> String
    func previewRename(profile: ServerProfile, vaultID: String, fromPath: String, toPath: String, hostID: String?) async throws -> NativeRenamePreview
    func executeRename(profile: ServerProfile, vaultID: String, fromPath: String, toPath: String, updateLinks: Bool, hostID: String?) async throws -> NativeRenameResult
    func undoVaultChange(profile: ServerProfile, vaultID: String, changeId: String, confirmConflicts: Bool, hostID: String?) async throws -> NativeUndoChangeResult
    func deleteEntry(profile: ServerProfile, vaultID: String, path: String, baseVersion: String?, hostID: String?) async throws -> String
    func listTrash(profile: ServerProfile, vaultID: String, hostID: String?) async throws -> [NativeTrashEntry]
    func restoreTrash(profile: ServerProfile, vaultID: String, versionId: String, path: String?, overwrite: Bool, hostID: String?) async throws -> NativeTrashRestoreResult
    func purgeTrashItem(profile: ServerProfile, vaultID: String, versionId: String, hostID: String?) async throws -> NativeTrashPurgeResult
    func emptyTrash(profile: ServerProfile, vaultID: String, hostID: String?) async throws -> NativeTrashPurgeResult
    func setNotePin(profile: ServerProfile, vaultID: String, path: String, pinned: Bool, hostID: String?) async throws -> Bool
    func setNoteStar(profile: ServerProfile, vaultID: String, path: String, starred: Bool, hostID: String?) async throws -> Bool
    func uploadAttachment(profile: ServerProfile, vaultID: String, fileName: String, mimeType: String?, notePath: String?, data: Data, hostID: String?) async throws -> NativeNoteAttachmentUploadResult
    func subscribeVaultEvents(profile: ServerProfile, vaultID: String, hostID: String?, onEvent: @escaping @Sendable (NativeVaultEvent) -> Void) async throws

    // PA-458: Backlinks, Local Links, Tags Tree, Index Notes, Daily Note & Git Sync
    func fetchBacklinks(profile: ServerProfile, vaultID: String, notePath: String, includeUnlinked: Bool, hostID: String?) async throws -> NativeNoteBacklinksSnapshot
    func fetchLocalLinks(profile: ServerProfile, vaultID: String, notePath: String, hostID: String?) async throws -> NativeNoteLocalLinksSnapshot
    func fetchVaultTags(profile: ServerProfile, vaultID: String, filterTag: String?, hostID: String?) async throws -> NativeVaultTagsSnapshot
    func fetchVaultIndexNotes(profile: ServerProfile, vaultID: String, hostID: String?) async throws -> [NativeVaultIndexNote]
    func openPeriodicNote(profile: ServerProfile, vaultID: String, kind: NativePeriodicNoteKind, date: String, createIfMissing: Bool, timeZone: String?, timezoneOffsetMinutes: Int?, hostID: String?) async throws -> NativePeriodicNoteResult
    func fetchVaultSyncStatus(profile: ServerProfile, vaultID: String, hostID: String?) async throws -> NativeVaultSyncStatus
    func triggerVaultSyncNow(profile: ServerProfile, vaultID: String, hostID: String?) async throws -> NativeVaultSyncStatus
    func setVaultSyncPaused(profile: ServerProfile, vaultID: String, paused: Bool, hostID: String?) async throws -> NativeNoteVault
    func fetchVaultSyncConflicts(profile: ServerProfile, vaultID: String, hostID: String?) async throws -> NativeVaultSyncConflictsSnapshot
}

// Private wire DTOs matching `packages/protocol/src/notes.ts` and `notes-tasks.ts`.
private struct NativeVaultInfoDTO: Decodable {
    let id: String
    let name: String
    let inboxDir: String?
    let pinned: Bool?
    let isGitRepo: Bool?
    let gitBranch: String?
    let syncStatus: NativeVaultSyncStatusDTO?
}

private struct NativeVaultListDTO: Decodable {
    let vaults: [NativeVaultInfoDTO]
}

private struct NativeDocFileEntryDTO: Decodable {
    let path: String
    let name: String
    let isDir: Bool
    let size: Int?
    let mtimeMs: Double?
    let kind: String?
    let sha256: String?
    let pinned: Bool?
    let starred: Bool?
}

private struct NativeVaultTreeDTO: Decodable {
    let vault: NativeVaultInfoDTO
    let entries: [NativeDocFileEntryDTO]
    let truncated: Bool?
}

private struct NativeIndexNoteItemDTO: Decodable {
    let path: String
    let title: String?
    let aliases: [String]?
    let tags: [String]?
    let isMarkdown: Bool?
    let mtimeMs: Double?
}

private struct NativeIndexNotesDTO: Decodable {
    let notes: [NativeIndexNoteItemDTO]
}

private struct NativeNoteDocumentDTO: Decodable {
    let path: String
    let name: String
    let content: String
    let version: String
    let size: Int?
    let mtimeMs: Double?
    let lastActor: String?
    let lastUpdatedAt: Int64?
}

private struct NativeToggleTaskResponseDTO: Decodable {
    let ok: Bool
    let path: String
    let version: String
    let line: Int
    let statusChar: String
    let recurrenceCreated: Bool?
}

private struct NativeCaptureResponseDTO: Decodable {
    let ok: Bool
    let path: String
    let created: Bool?
    let version: String
}

private struct NativeSearchHitDTO: Decodable {
    let vaultId: String
    let vault: String?
    let path: String
    let location: String?
    let snippet: String?
    let score: Double?
}

private struct NativeSearchResponseDTO: Decodable {
    let results: [NativeSearchHitDTO]
}

private struct NativeAPIErrorEnvelopeDTO: Decodable {
    struct ConflictDetail: Decodable {
        let currentVersion: String?
        let actorLabel: String?
    }
    struct Inner: Decodable {
        let code: String?
        let message: String?
        let conflict: ConflictDetail?
    }
    let error: Inner?
}

public struct NativeNotesClient: NativeNotesService, Sendable {
    private let transport: HeadlessHTTPTransport
    private let sseTransport: HeadlessHTTPTransport
    private let cookieProvider: SessionCookieProvider

    public init(
        transport: HeadlessHTTPTransport = URLSessionHeadlessTransport(),
        sseTransport: HeadlessHTTPTransport? = nil,
        cookieProvider: SessionCookieProvider
    ) {
        self.transport = transport
        self.sseTransport = sseTransport ?? (
            transport is URLSessionHeadlessTransport
                ? NativeChatClient.defaultStreamingTransport()
                : transport
        )
        self.cookieProvider = cookieProvider
    }

    public func fetchVaults(profile: ServerProfile, hostID: String?) async throws -> [NativeNoteVault] {
        let (originGuard, cookie) = try await authContext(for: profile)
        guard let req = NativeNotesRequestBuilder.listVaultsRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try checkStatus(http.statusCode, data: data)
        guard let decoded = try? JSONDecoder().decode(NativeVaultListDTO.self, from: data) else {
            throw NativeNotesError.decodingError("Could not decode vault list.")
        }
        return decoded.vaults.map { dto in
            NativeNoteVault(
                vaultID: dto.id,
                name: dto.name,
                hostID: hostID,
                inboxDir: dto.inboxDir ?? "inbox",
                pinned: dto.pinned ?? false,
                isGitRepo: dto.isGitRepo ?? false,
                gitBranch: dto.gitBranch,
                syncStatus: dto.syncStatus?.toDomain()
            )
        }
    }

    public func fetchVaultTree(
        profile: ServerProfile,
        vaultID: String,
        hostID: String?
    ) async throws -> NativeVaultTreeSnapshot {
        let (originGuard, cookie) = try await authContext(for: profile)
        guard let treeReq = NativeNotesRequestBuilder.vaultTreeRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.notConfigured
        }

        let (data, http) = try await perform(treeReq, originGuard: originGuard)
        try checkStatus(http.statusCode, data: data)
        guard let decoded = try? JSONDecoder().decode(NativeVaultTreeDTO.self, from: data) else {
            throw NativeNotesError.decodingError("Could not decode vault tree.")
        }

        let entries = decoded.entries.compactMap { dto -> NativeVaultTreeEntry? in
            guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(dto.path) else {
                return nil
            }
            return NativeVaultTreeEntry(
                path: cleanPath,
                name: dto.name,
                isDir: dto.isDir,
                size: dto.size ?? 0,
                mtimeMs: dto.mtimeMs ?? 0,
                kind: dto.kind ?? "other",
                sha256: dto.sha256,
                pinned: dto.pinned ?? false,
                starred: dto.starred ?? false
            )
        }

        // Best-effort alias & Quick Switcher index fetch (`GET .../index/notes`).
        var aliasesByPath: [String: [String]] = [:]
        var indexNotes: [NativeVaultIndexNote] = []
        if let idxReq = NativeNotesRequestBuilder.vaultIndexNotesRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            cookieHeader: cookie
        ),
           let (idxData, idxHTTP) = try? await transport.data(for: idxReq, originGuard: originGuard),
           (200...299).contains(idxHTTP.statusCode),
           let idxDecoded = try? JSONDecoder().decode(NativeIndexNotesDTO.self, from: idxData) {
            for item in idxDecoded.notes {
                guard let safePath = NativeNotesPathPolicy.normalizeSafeVaultPath(item.path) else { continue }
                let cleanAliases = (item.aliases ?? []).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
                if !cleanAliases.isEmpty {
                    aliasesByPath[safePath] = cleanAliases
                }
                let cleanTitle = (item.title?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
                    ? item.title!
                    : NativeNotesPathPolicy.displayTitle(for: safePath)
                let cleanTags = (item.tags ?? []).compactMap(NativeTagTreeBuilder.normalizeTag)
                indexNotes.append(NativeVaultIndexNote(
                    path: safePath,
                    title: cleanTitle,
                    aliases: cleanAliases,
                    tags: cleanTags,
                    isMarkdown: item.isMarkdown ?? NativeNotesPathPolicy.isMarkdownPath(safePath),
                    mtimeMs: item.mtimeMs ?? 0
                ))
            }
        }

        let vault = NativeNoteVault(
            vaultID: decoded.vault.id,
            name: decoded.vault.name,
            hostID: hostID,
            inboxDir: decoded.vault.inboxDir ?? "inbox",
            pinned: decoded.vault.pinned ?? false,
            isGitRepo: decoded.vault.isGitRepo ?? false,
            gitBranch: decoded.vault.gitBranch,
            syncStatus: decoded.vault.syncStatus?.toDomain()
        )
        return NativeVaultTreeSnapshot(
            vault: vault,
            entries: entries,
            aliasesByPath: aliasesByPath,
            indexNotes: indexNotes,
            truncated: decoded.truncated ?? false,
            isOfflineFallback: false
        )
    }

    public func readNote(
        profile: ServerProfile,
        vaultID: String,
        vaultName: String?,
        path: String,
        hostID: String?
    ) async throws -> NativeNoteDocument {
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) else {
            throw NativeNotesError.forbiddenPath(path)
        }
        let (originGuard, cookie) = try await authContext(for: profile)
        guard let req = NativeNotesRequestBuilder.readNoteRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            path: cleanPath,
            cookieHeader: cookie
        ) else {
            throw NativeNotesError.forbiddenPath(path)
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try checkStatus(http.statusCode, data: data)
        guard let decoded = try? JSONDecoder().decode(NativeNoteDocumentDTO.self, from: data) else {
            throw NativeNotesError.decodingError("Could not decode note document.")
        }
        return NativeNoteDocument(
            vaultID: vaultID,
            vaultName: vaultName,
            hostID: hostID,
            path: decoded.path,
            name: decoded.name,
            content: decoded.content,
            version: decoded.version,
            size: decoded.size ?? decoded.content.utf8.count,
            mtimeMs: decoded.mtimeMs ?? 0,
            lastActor: decoded.lastActor,
            lastUpdatedAt: decoded.lastUpdatedAt,
            isOfflineFallback: false,
            truncated: false
        )
    }

    public func toggleTask(
        profile: ServerProfile,
        vaultID: String,
        path: String,
        line: Int,
        baseVersion: String,
        hostID: String?
    ) async -> NativeTaskToggleOutcome {
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path),
              NativeNotesPathPolicy.isMarkdownPath(cleanPath) else {
            return .failed("Cannot edit tasks in protected or non-Markdown files.")
        }
        do {
            let (originGuard, cookie) = try await authContext(for: profile)
            guard let req = NativeNotesRequestBuilder.toggleTaskRequest(
                baseURLString: profile.urlString,
                hostID: hostID,
                vaultID: vaultID,
                path: cleanPath,
                line: line,
                baseVersion: baseVersion,
                cookieHeader: cookie
            ) else {
                return .failed("Could not construct task toggle request.")
            }
            let (data, http) = try await perform(req, originGuard: originGuard)
            if http.statusCode == 401 || http.statusCode == 403 {
                return .unauthorized
            }
            if http.statusCode == 409 {
                let errEnv = try? JSONDecoder().decode(NativeAPIErrorEnvelopeDTO.self, from: data)
                return .versionConflict(
                    currentVersion: errEnv?.error?.conflict?.currentVersion,
                    actorLabel: errEnv?.error?.conflict?.actorLabel,
                    message: errEnv?.error?.message ?? "Note changed on the server."
                )
            }
            guard (200...299).contains(http.statusCode),
                  let dto = try? JSONDecoder().decode(NativeToggleTaskResponseDTO.self, from: data),
                  dto.ok else {
                let errEnv = try? JSONDecoder().decode(NativeAPIErrorEnvelopeDTO.self, from: data)
                return .failed(errEnv?.error?.message ?? "Could not toggle task (HTTP \(http.statusCode)).")
            }
            let checked = dto.statusChar == "x" || dto.statusChar == "X"
            return .toggled(
                line: dto.line,
                checked: checked,
                statusChar: dto.statusChar,
                newVersion: dto.version,
                recurrenceCreated: dto.recurrenceCreated ?? false
            )
        } catch let err as NativeNotesError {
            switch err {
            case .unauthorized: return .unauthorized
            case .offline(let msg): return .offline(msg)
            default: return .failed(err.localizedDescription)
            }
        } catch {
            return .offline(error.localizedDescription)
        }
    }

    public func captureQuickBullet(
        profile: ServerProfile,
        vaultID: String,
        text: String,
        captureID: String,
        attachmentIDs: [String]?,
        hostID: String?
    ) async -> NativeQuickAppendOutcome {
        do {
            let (originGuard, cookie) = try await authContext(for: profile)
            guard let req = NativeNotesRequestBuilder.captureRequest(
                baseURLString: profile.urlString,
                hostID: hostID,
                vaultID: vaultID,
                target: "daily",
                text: text,
                captureID: captureID,
                attachmentIDs: attachmentIDs,
                cookieHeader: cookie
            ) else {
                return .failed("Quick note is empty or invalid.")
            }
            let (data, http) = try await perform(req, originGuard: originGuard)
            if http.statusCode == 401 || http.statusCode == 403 {
                return .unauthorized
            }
            guard (200...299).contains(http.statusCode),
                  let dto = try? JSONDecoder().decode(NativeCaptureResponseDTO.self, from: data),
                  dto.ok else {
                let errEnv = try? JSONDecoder().decode(NativeAPIErrorEnvelopeDTO.self, from: data)
                if http.statusCode == 429 || (500...599).contains(http.statusCode) {
                    return .retryableFailure(errEnv?.error?.message ?? "Server error (HTTP \(http.statusCode)).")
                }
                return .failed(errEnv?.error?.message ?? "Could not append quick note (HTTP \(http.statusCode)).")
            }
            return .savedOnline(path: dto.path, version: dto.version, created: dto.created ?? false)
        } catch let err as NativeNotesError {
            switch err {
            case .unauthorized: return .unauthorized
            case .offline(let msg): return .retryableFailure(msg)
            default: return .failed(err.localizedDescription)
            }
        } catch {
            return .retryableFailure(error.localizedDescription)
        }
    }

    public func searchNotes(
        profile: ServerProfile,
        vaultID: String,
        query: String,
        hostID: String?
    ) async throws -> [NativeNoteSearchResult] {
        let (originGuard, cookie) = try await authContext(for: profile)
        guard let req = NativeNotesRequestBuilder.searchNotesRequest(
            baseURLString: profile.urlString,
            hostID: hostID,
            vaultID: vaultID,
            query: query,
            cookieHeader: cookie
        ) else {
            return []
        }
        let (data, http) = try await perform(req, originGuard: originGuard)
        try checkStatus(http.statusCode, data: data)
        guard let decoded = try? JSONDecoder().decode(NativeSearchResponseDTO.self, from: data) else {
            return []
        }
        return decoded.results.compactMap { hit in
            guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(hit.path) else {
                return nil
            }
            return NativeNoteSearchResult(
                vaultID: hit.vaultId,
                vaultName: hit.vault,
                hostID: hostID,
                path: cleanPath,
                title: NativeNotesPathPolicy.displayTitle(for: cleanPath),
                snippet: hit.snippet ?? "",
                location: hit.location,
                score: hit.score ?? 0.5,
                isOffline: false
            )
        }
    }

    // MARK: - Internal HTTP Helpers (Shared with NativeNotesLifecycleAndSSE)

    func authContextInternal(for profile: ServerProfile) async throws -> (OriginGuard, String) {
        try await authContext(for: profile)
    }

    func performInternal(
        _ request: URLRequest,
        originGuard: OriginGuard
    ) async throws -> (Data, HTTPURLResponse) {
        try await perform(request, originGuard: originGuard)
    }

    func performUploadInternal(
        _ request: URLRequest,
        originGuard: OriginGuard
    ) async throws -> (Data, HTTPURLResponse) {
        do {
            return try await sseTransport.data(for: request, originGuard: originGuard)
        } catch let err as HeadlessClientError {
            switch err {
            case .crossOriginRedirectRefused:
                throw NativeNotesError.crossOriginRedirectRefused
            case .signedOut:
                throw NativeNotesError.unauthorized
            default:
                throw NativeNotesError.offline(err.localizedDescription)
            }
        } catch {
            throw NativeNotesError.offline(error.localizedDescription)
        }
    }

    func streamSSEInternal(
        _ request: URLRequest,
        originGuard: OriginGuard,
        maxBytes: Int,
        onLine: @Sendable (String) -> Bool
    ) async throws -> HTTPURLResponse {
        do {
            return try await sseTransport.streamSSE(
                for: request,
                originGuard: originGuard,
                maxBytes: maxBytes,
                onLine: onLine
            )
        } catch let err as HeadlessClientError {
            switch err {
            case .crossOriginRedirectRefused:
                throw NativeNotesError.crossOriginRedirectRefused
            case .signedOut:
                throw NativeNotesError.unauthorized
            default:
                throw NativeNotesError.offline(err.localizedDescription)
            }
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw NativeNotesError.offline(error.localizedDescription)
        }
    }

    func checkStatusInternal(_ statusCode: Int, data: Data) throws {
        try checkStatus(statusCode, data: data)
    }

    // MARK: - Private HTTP Helpers

    private func authContext(for profile: ServerProfile) async throws -> (OriginGuard, String) {
        guard let baseURL = profile.url,
              let originGuard = OriginGuard(allowedURLString: profile.urlString) else {
            throw NativeNotesError.notConfigured
        }
        guard let cookie = await cookieProvider.cookieHeader(for: baseURL),
              !cookie.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            throw NativeNotesError.unauthorized
        }
        return (originGuard, cookie)
    }

    private func perform(
        _ request: URLRequest,
        originGuard: OriginGuard
    ) async throws -> (Data, HTTPURLResponse) {
        do {
            return try await transport.data(for: request, originGuard: originGuard)
        } catch let err as HeadlessClientError {
            switch err {
            case .crossOriginRedirectRefused:
                throw NativeNotesError.crossOriginRedirectRefused
            case .signedOut:
                throw NativeNotesError.unauthorized
            default:
                throw NativeNotesError.offline(err.localizedDescription)
            }
        } catch {
            throw NativeNotesError.offline(error.localizedDescription)
        }
    }

    private func checkStatus(_ statusCode: Int, data: Data) throws {
        if statusCode == 401 || statusCode == 403 {
            throw NativeNotesError.unauthorized
        }
        guard (200...299).contains(statusCode) else {
            let errEnv = try? JSONDecoder().decode(NativeAPIErrorEnvelopeDTO.self, from: data)
            let msg = errEnv?.error?.message ?? "Server returned HTTP \(statusCode)."
            if statusCode == 409 {
                throw NativeNotesError.versionConflict(
                    currentVersion: errEnv?.error?.conflict?.currentVersion,
                    actorLabel: errEnv?.error?.conflict?.actorLabel,
                    message: msg
                )
            }
            throw NativeNotesError.serverError(statusCode: statusCode, message: msg)
        }
    }
}

// MARK: - Strictly Memory-Only Native Notes Browser & Reader Store

/// `@MainActor` store powering `NativeNotesBrowserView` and `NativeNoteReaderView` (`PA-396`).
///
/// Security & privacy invariants:
/// - **Strictly memory-only by default**: never persists vault trees, opened note bodies,
///   search results, or quick-append drafts to disk UNLESS the user explicitly enabled
///   PA-352's opt-in **Cache Recent Notes Offline** toggle (`offlineCache.isEnabled == true`).
/// - **Immediate wipe**: clears every in-memory buffer and bumps `stateGeneration` on
///   App Lock (`setLocked(true)`), logout (`setAuthenticated(false)`), server switch,
///   or server delete so stale async responses can never repopulate state.
/// - **`.obsidian/` no-write/no-read**: strictly blocks `.obsidian/` and `.git/` paths.
@MainActor
public final class NativeNotesBrowserStore: ObservableObject {
    @Published public internal(set) var activeVault: NativeNoteVault?
    @Published public internal(set) var entries: [NativeVaultTreeEntry] = []
    @Published public internal(set) var treeNodes: [NativeVaultTreeNode] = []
    @Published public internal(set) var aliasesByPath: [String: [String]] = [:]
    @Published public internal(set) var activeDocument: NativeNoteDocument?
    @Published public internal(set) var navHistory: NativeNoteNavHistory = .empty
    @Published public internal(set) var navigationBackstack: [String] = []
    @Published public internal(set) var navigationForwardStack: [String] = []
    @Published public internal(set) var activeHeadingAnchor: String?
    /// Strictly memory-only cache of pre-fetched Markdown bodies for nested `![[Other Note]]` embeds (`PA-457`).
    @Published public internal(set) var embeddedNoteContents: [String: String] = [:]
    @Published public internal(set) var failedEmbeddedNotePaths: Set<String> = []
    /// Tracks connectivity state of the most recent embed prefetch so failed embeds retry on reconnect (`PA-457`).
    internal var lastEmbedLoadOnline: Bool?

    @Published public var searchQuery: String = ""
    @Published public internal(set) var onlineSearchResults: [NativeNoteSearchResult] = []
    @Published public internal(set) var isSearchingOnline: Bool = false

    @Published public var quickAppendDraft: String = ""
    @Published public internal(set) var isAppendingQuickNote: Bool = false
    @Published public internal(set) var inFlightCheckboxLines: Set<Int> = []

    @Published public internal(set) var isLoadingTree: Bool = false
    @Published public internal(set) var isLoadingNote: Bool = false
    @Published public internal(set) var isOfflineMode: Bool = false
    @Published public internal(set) var isTreeTruncated: Bool = false
    @Published public internal(set) var conflictBannerMessage: String?
    @Published public internal(set) var statusBannerMessage: String?
    @Published public internal(set) var errorMessage: String?
    @Published public internal(set) var isLocked: Bool = false
    @Published public internal(set) var isAuthenticated: Bool = true
    /// Monotonic token bumped when an external launcher (such as Global Search `PA-399`)
    /// requests re-opening a note path so repeated taps on the same search hit reliably
    /// re-open the note even when the vault target ID is unchanged.
    @Published public internal(set) var openNoteRequestNonce: UInt64 = 0

    // PA-456: File/Folder CRUD, Pin/Star Filter, Trash, Attachment Upload & Vault SSE state (all strictly memory-only)
    @Published public internal(set) var treeFilter: NativeVaultTreeFilter = .all
    @Published public internal(set) var isMutatingVault: Bool = false
    @Published public internal(set) var undoToast: NativeVaultUndoToast?
    @Published public internal(set) var trashEntries: [NativeTrashEntry] = []
    @Published public internal(set) var isLoadingTrash: Bool = false
    @Published public internal(set) var trashErrorMessage: String?
    @Published public internal(set) var isUploadingAttachment: Bool = false
    @Published public internal(set) var sseState: NativeVaultSSEState = .disconnected
    @Published public internal(set) var remoteUpdateNotice: NativeRemoteNoteUpdateNotice?
    @Published public internal(set) var isLoadingRemoteCompare: Bool = false

    // PA-458: Backlinks, Tags Tree, Quick Switcher, Daily Note & Git Sync (all strictly memory-only)
    @Published public internal(set) var sidebarMode: NativeNotesSidebarMode = .files
    @Published public internal(set) var backlinksSnapshot: NativeNoteBacklinksSnapshot?
    @Published public internal(set) var localLinksSnapshot: NativeNoteLocalLinksSnapshot?
    @Published public internal(set) var isLoadingBacklinks: Bool = false
    @Published public internal(set) var backlinksErrorMessage: String?
    @Published public internal(set) var activeScrollTargetLine: Int?
    @Published public internal(set) var scrollTargetNonce: UInt64 = 0

    @Published public internal(set) var vaultTags: [NativeVaultTagItem] = []
    @Published public var tagFilterQuery: String = ""
    @Published public internal(set) var tagSortMode: NativeTagSortMode = .count
    @Published public internal(set) var selectedTagFilter: String?
    @Published public internal(set) var selectedTagMatchingPaths: [String] = []
    @Published public internal(set) var isLoadingTags: Bool = false
    @Published public internal(set) var isLoadingTagMatches: Bool = false
    @Published public internal(set) var tagsErrorMessage: String?

    @Published public internal(set) var vaultIndexNotes: [NativeVaultIndexNote] = []
    @Published public internal(set) var isLoadingIndexNotes: Bool = false
    @Published public internal(set) var recentNotePaths: [String] = []

    @Published public internal(set) var isOpeningDailyNote: Bool = false
    var pendingDailyNoteVaultKey: String?

    @Published public internal(set) var syncStatus: NativeVaultSyncStatus?
    @Published public internal(set) var syncConflicts: NativeVaultSyncConflictsSnapshot?
    @Published public internal(set) var isLoadingSyncStatus: Bool = false
    @Published public internal(set) var isSyncingVault: Bool = false
    @Published public internal(set) var isUpdatingSyncPause: Bool = false
    @Published public internal(set) var isLoadingSyncConflicts: Bool = false
    @Published public internal(set) var syncActionError: String?

    public var onUnauthorized: (@MainActor () -> Void)?
    public var isActiveNoteDirtyProvider: (@MainActor (_ vaultID: String, _ hostID: String?, _ path: String) -> Bool)?
    public var onCleanActiveNoteReloaded: (@MainActor (_ document: NativeNoteDocument) -> Void)?
    public var onRemotePathRenamed: (@MainActor (_ vaultID: String, _ hostID: String?, _ fromPath: String, _ toPath: String) -> Void)?
    public var onRemotePathDeleted: (@MainActor (_ vaultID: String, _ hostID: String?, _ deletedPath: String) -> Void)?
    public var onRemoteAnnotationsChanged: (@MainActor (_ vaultID: String, _ hostID: String?, _ path: String) -> Void)?

    let service: NativeNotesService
    let offlineCache: OfflineNotesCache
    var stateGeneration: UInt64 = 0
    var noteLoadToken: UInt64 = 0
    var searchTask: Task<Void, Never>?
    var sseGeneration: UInt64 = 0
    /// Strictly in-memory set of `(serverID|hostID|vaultID)` scopes that have established
    /// an SSE connection in this session. Persists across `stopVaultEvents()` (backgrounding,
    /// sleep, hide, offline) so re-subscribing reconciles edits missed while SSE was down,
    /// and wipes immediately on `clearAll()` (App Lock, logout, server switch/delete, 401).
    var sseConnectedVaultKeys: Set<String> = []
    var sseTask: Task<Void, Never>?
    var sseTreeRefreshTask: Task<Void, Never>?

    public init(
        service: NativeNotesService,
        offlineCache: OfflineNotesCache = OfflineNotesCache()
    ) {
        self.service = service
        self.offlineCache = offlineCache
    }

    public func bumpOpenNoteRequestNonce() {
        guard !isLocked else { return }
        openNoteRequestNonce &+= 1
    }

    /// Instant local filtering over vault tree entries + offline cached notes (zero network wait).
    public var localFilteredResults: [NativeNoteSearchResult] {
        guard !isLocked else { return [] }
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty, let vault = activeVault else { return [] }

        return entries
            .filter { !$0.isDir }
            .compactMap { entry -> NativeNoteSearchResult? in
                let title = entry.displayTitle
                let pathLower = entry.path.lowercased()
                let titleLower = title.lowercased()
                let aliases = aliasesByPath[entry.path] ?? []
                let aliasMatch = aliases.contains { $0.lowercased().contains(q) }
                guard titleLower.contains(q) || pathLower.contains(q) || aliasMatch else {
                    return nil
                }
                let score: Double = titleLower == q ? 1.0 : (titleLower.hasPrefix(q) ? 0.9 : 0.7)
                return NativeNoteSearchResult(
                    vaultID: vault.vaultID,
                    vaultName: vault.name,
                    hostID: vault.hostID,
                    path: entry.path,
                    title: title,
                    snippet: NativeNotesPathPolicy.parentDir(of: entry.path),
                    score: score,
                    isOffline: isOfflineMode
                )
            }
            .sorted { lhs, rhs in
                if lhs.score != rhs.score { return lhs.score > rhs.score }
                return lhs.title.localizedCaseInsensitiveCompare(rhs.title) == .orderedAscending
            }
    }

    /// Merged instant local + online full-text search results deduplicated by note path.
    public var mergedSearchResults: [NativeNoteSearchResult] {
        guard !isLocked else { return [] }
        var seen: Set<String> = []
        var merged: [NativeNoteSearchResult] = []
        for item in localFilteredResults {
            if seen.insert(item.path).inserted {
                merged.append(item)
            }
        }
        for item in onlineSearchResults {
            if seen.insert(item.path).inserted {
                merged.append(item)
            }
        }
        return merged
    }

    public var canNavigateBack: Bool {
        navHistory.canGoBack
    }

    public var canNavigateForward: Bool {
        navHistory.canGoForward
    }

    // MARK: - Lifecycle & App Lock Wipes

    public func clearAll() {
        stopVaultEvents()
        sseConnectedVaultKeys.removeAll()
        stateGeneration &+= 1
        noteLoadToken &+= 1
        searchTask?.cancel()
        searchTask = nil
        activeVault = nil
        entries = []
        treeNodes = []
        aliasesByPath = [:]
        activeDocument = nil
        navHistory = .empty
        navigationBackstack = []
        navigationForwardStack = []
        activeHeadingAnchor = nil
        embeddedNoteContents = [:]
        failedEmbeddedNotePaths = []
        lastEmbedLoadOnline = nil
        searchQuery = ""
        onlineSearchResults = []
        isSearchingOnline = false
        quickAppendDraft = ""
        isAppendingQuickNote = false
        inFlightCheckboxLines = []
        isLoadingTree = false
        isLoadingNote = false
        isOfflineMode = false
        isTreeTruncated = false
        conflictBannerMessage = nil
        statusBannerMessage = nil
        errorMessage = nil
        openNoteRequestNonce = 0
        treeFilter = .all
        isMutatingVault = false
        undoToast = nil
        trashEntries = []
        isLoadingTrash = false
        trashErrorMessage = nil
        isUploadingAttachment = false
        remoteUpdateNotice = nil
        isLoadingRemoteCompare = false
        sidebarMode = .files
        backlinksSnapshot = nil
        localLinksSnapshot = nil
        isLoadingBacklinks = false
        backlinksErrorMessage = nil
        activeScrollTargetLine = nil
        scrollTargetNonce = 0
        vaultTags = []
        tagFilterQuery = ""
        tagSortMode = .count
        selectedTagFilter = nil
        selectedTagMatchingPaths = []
        isLoadingTags = false
        isLoadingTagMatches = false
        tagsErrorMessage = nil
        vaultIndexNotes = []
        isLoadingIndexNotes = false
        recentNotePaths = []
        isOpeningDailyNote = false
        pendingDailyNoteVaultKey = nil
        syncStatus = nil
        syncConflicts = nil
        isLoadingSyncStatus = false
        isSyncingVault = false
        isUpdatingSyncPause = false
        isLoadingSyncConflicts = false
        syncActionError = nil
    }

    public func setLocked(_ locked: Bool) {
        isLocked = locked
        if locked {
            clearAll()
        }
    }

    public func setAuthenticated(_ authenticated: Bool) {
        isAuthenticated = authenticated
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

    public func dismissBanners() {
        conflictBannerMessage = nil
        statusBannerMessage = nil
        errorMessage = nil
        openNoteRequestNonce = 0
    }

    /// Synchronizes an in-memory quick-editor save (`PA-402`) back into the currently
    /// open `activeDocument` strictly when `(vaultID, hostID, path)` all match, and
    /// updates the opt-in offline cache if enabled.
    public func applyQuickEditorSave(
        vaultID: String,
        hostID: String?,
        path: String,
        content: String,
        version: String,
        size: Int,
        mtimeMs: Double,
        profile: ServerProfile
    ) {
        guard !isLocked,
              var current = activeDocument,
              current.vaultID == vaultID,
              current.hostID == hostID,
              current.path == path else {
            return
        }
        let parsedFM = NativeNoteMarkdownParser.parseFrontmatter(from: content).frontmatter
        current.content = content
        current.version = version
        current.size = size
        current.mtimeMs = mtimeMs
        current.frontmatter = parsedFM
        current.title = parsedFM.title ?? NativeNotesPathPolicy.displayTitle(for: path)
        current.mastery = parsedFM.mastery ?? current.mastery
        current.lastReviewed = parsedFM.lastReviewed ?? current.lastReviewed
        current.nextReview = parsedFM.nextReview ?? current.nextReview
        current.track = parsedFM.track ?? current.track
        current.trackTitle = parsedFM.trackTitle ?? current.trackTitle
        current.isOfflineFallback = false
        activeDocument = current
        conflictBannerMessage = nil
        errorMessage = nil
        statusBannerMessage = "Saved \(current.name)."
        persistToOptInCacheIfEnabled(current, profile: profile)
    }

    /// Synchronizes an in-memory Knowledge Studio mastery update (`PA-459`) back into
    /// `activeDocument` so subsequent saves/edits carry the server's updated `version`.
    public func applyMasteryUpdate(
        vaultID: String,
        hostID: String?,
        path: String,
        version: String,
        mastery: Int,
        lastReviewed: String?,
        nextReview: String?,
        profile: ServerProfile
    ) {
        guard !isLocked,
              var current = activeDocument,
              current.vaultID == vaultID,
              current.hostID == hostID,
              current.path == path else {
            return
        }
        current.version = version
        current.mastery = mastery
        current.lastReviewed = lastReviewed
        current.nextReview = nextReview
        activeDocument = current
        persistToOptInCacheIfEnabled(current, profile: profile)
    }

    // MARK: - Open Vault & Load Tree (Online with Seamless Offline Fallback)

    public func openVault(
        profile: ServerProfile?,
        vaultID: String,
        vaultName: String,
        hostID: String?,
        initialNotePath: String? = nil,
        isOnline: Bool = true
    ) async {
        guard AppLockPolicy.allowsNativeNotesPresentation(isLocked: isLocked),
              let profile else {
            clearAll()
            return
        }

        let startGen = stateGeneration
        isLoadingTree = true
        errorMessage = nil
        conflictBannerMessage = nil
        statusBannerMessage = nil
        navHistory = .empty
        navigationBackstack = []
        navigationForwardStack = []

        if activeVault?.vaultID != vaultID || activeVault?.hostID != hostID {
            stopVaultEvents()
            activeDocument = nil
            embeddedNoteContents = [:]
            failedEmbeddedNotePaths = []
            lastEmbedLoadOnline = nil
            entries = []
            treeNodes = []
            aliasesByPath = [:]
            treeFilter = .all
            undoToast = nil
            trashEntries = []
            trashErrorMessage = nil
            remoteUpdateNotice = nil
            sidebarMode = .files
            backlinksSnapshot = nil
            localLinksSnapshot = nil
            backlinksErrorMessage = nil
            activeScrollTargetLine = nil
            vaultTags = []
            tagFilterQuery = ""
            selectedTagFilter = nil
            selectedTagMatchingPaths = []
            tagsErrorMessage = nil
            vaultIndexNotes = []
            recentNotePaths = []
            syncStatus = nil
            syncConflicts = nil
            syncActionError = nil
        }

        activeVault = NativeNoteVault(
            vaultID: vaultID,
            name: vaultName,
            hostID: hostID,
            isOfflineFallback: !isOnline
        )

        if !isOnline {
            applyOfflineTreeFallback(
                profile: profile,
                vaultID: vaultID,
                vaultName: vaultName,
                hostID: hostID,
                reason: "Offline — showing cached notes."
            )
            if let initialNotePath {
                await openNote(profile: profile, path: initialNotePath, pushHistory: false, isOnline: false)
            }
            return
        }

        do {
            let snapshot = try await service.fetchVaultTree(
                profile: profile,
                vaultID: vaultID,
                hostID: hostID
            )
            guard !isLocked, stateGeneration == startGen else { return }
            activeVault = snapshot.vault
            entries = snapshot.entries
            treeNodes = NativeVaultTreeBuilder.buildTree(from: snapshot.entries)
            aliasesByPath = snapshot.aliasesByPath
            vaultIndexNotes = snapshot.indexNotes.isEmpty
                ? NativeNotesFuzzyMatcher.syntheticIndexNotes(from: snapshot.entries, aliasesByPath: snapshot.aliasesByPath)
                : snapshot.indexNotes
            if let snapshotSync = snapshot.vault.syncStatus {
                syncStatus = snapshotSync
            } else if !snapshot.vault.isGitRepo {
                syncStatus = nil
                syncConflicts = nil
            }
            isOfflineMode = false
            isTreeTruncated = snapshot.truncated
            isLoadingTree = false

            if let initialNotePath {
                await openNote(profile: profile, path: initialNotePath, pushHistory: false, isOnline: true)
            }
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen else { return }
            clearAll()
            isAuthenticated = false
            errorMessage = err.errorDescription
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen else { return }
            applyOfflineTreeFallback(
                profile: profile,
                vaultID: vaultID,
                vaultName: vaultName,
                hostID: hostID,
                reason: "Server unreachable — showing cached notes."
            )
            if let initialNotePath {
                await openNote(profile: profile, path: initialNotePath, pushHistory: false, isOnline: false)
            }
        }
    }

    // MARK: - Open Note & Wikilink Navigation

    public func openNote(
        profile: ServerProfile?,
        path: String,
        headingAnchor: String? = nil,
        pushHistory: Bool = true,
        isOnline: Bool = true
    ) async {
        guard AppLockPolicy.allowsNativeNotesPresentation(isLocked: isLocked),
              let profile,
              let vault = activeVault else {
            return
        }
        guard let cleanPath = NativeNotesPathPolicy.normalizeSafeVaultPath(path) else {
            errorMessage = NativeNotesError.forbiddenPath(path).errorDescription
            return
        }

        if pushHistory {
            if navHistory.isEmpty, let currentPath = activeDocument?.path, currentPath != cleanPath {
                navHistory = NativeNoteNavHistory.single(currentPath).pushing(cleanPath)
            } else {
                navHistory = navHistory.pushing(cleanPath)
            }
            syncLegacyNavigationStacks()
        } else if navHistory.isEmpty {
            navHistory = NativeNoteNavHistory.single(cleanPath)
            syncLegacyNavigationStacks()
        }

        let startGen = stateGeneration
        noteLoadToken &+= 1
        let myToken = noteLoadToken
        isLoadingNote = true
        errorMessage = nil
        conflictBannerMessage = nil
        activeHeadingAnchor = headingAnchor.map(NativeWikilinkResolver.headingSlug)
        activeScrollTargetLine = nil
        backlinksSnapshot = nil
        localLinksSnapshot = nil
        backlinksErrorMessage = nil

        // Show opt-in cached copy immediately if available while refreshing online.
        let serverID = profile.id.uuidString.lowercased()
        let cachedFallback = findCachedNote(serverID: serverID, hostID: vault.hostID, vaultID: vault.vaultID, path: cleanPath)
        if let cachedFallback, !isOnline {
            activeDocument = makeDocument(from: cachedFallback)
            recordRecentNotePath(cleanPath)
            isOfflineMode = true
            isLoadingNote = false
            return
        }
        if let cachedFallback {
            activeDocument = makeDocument(from: cachedFallback)
        }

        guard isOnline else {
            isLoadingNote = false
            isOfflineMode = true
            errorMessage = offlineCache.isEnabled
                ? "This note is not cached for offline reading yet."
                : "Offline — enable \"Cache Recent Notes Offline\" in Settings to read notes offline."
            return
        }

        do {
            let doc = try await service.readNote(
                profile: profile,
                vaultID: vault.vaultID,
                vaultName: vault.name,
                path: cleanPath,
                hostID: vault.hostID
            )
            guard !isLocked, stateGeneration == startGen, noteLoadToken == myToken else { return }
            activeDocument = doc
            recordRecentNotePath(doc.path)
            isOfflineMode = false
            isLoadingNote = false
            persistToOptInCacheIfEnabled(doc, profile: profile)
        } catch let err as NativeNotesError where err == .unauthorized {
            guard !isLocked, stateGeneration == startGen, noteLoadToken == myToken else { return }
            clearAll()
            isAuthenticated = false
            errorMessage = err.errorDescription
            onUnauthorized?()
        } catch {
            guard !isLocked, stateGeneration == startGen, noteLoadToken == myToken else { return }
            isLoadingNote = false
            if let cachedFallback {
                activeDocument = makeDocument(from: cachedFallback)
                isOfflineMode = true
                statusBannerMessage = "Offline — showing cached copy."
            } else {
                errorMessage = error.localizedDescription
            }
        }
    }

    public func navigateBack(profile: ServerProfile?, isOnline: Bool = true) async {
        guard !isLocked, let step = navHistory.stepping(-1) else { return }
        navHistory = step.history
        syncLegacyNavigationStacks()
        await openNote(profile: profile, path: step.path, pushHistory: false, isOnline: isOnline)
    }

    /// Resolves a tapped `[[wikilink]]` inside the currently open note.
    /// Returns the resolved target if navigation needs WebView handoff (e.g. `.excalidraw`/`.ink`/image),
    /// or navigates natively in place for Markdown notes.
    @discardableResult
    public func handleWikilinkTap(
        rawInner: String,
        profile: ServerProfile?,
        isOnline: Bool = true
    ) async -> ResolvedNativeWikilink {
        guard !isLocked, activeVault != nil else {
            return .unresolved(target: rawInner, heading: nil, blockRef: nil, displayText: rawInner)
        }
        let resolved = NativeWikilinkResolver.resolve(
            inner: rawInner,
            entries: entries,
            sourcePath: activeDocument?.path,
            aliasesByPath: aliasesByPath
        )
        switch resolved {
        case .resolved(let path, let isMarkdown, _, let heading, _, _):
            if isMarkdown && !NativeNotesPathPolicy.prefersFullWebEditor(path) {
                if path == activeDocument?.path {
                    activeHeadingAnchor = heading.map(NativeWikilinkResolver.headingSlug)
                } else {
                    await openNote(
                        profile: profile,
                        path: path,
                        headingAnchor: heading,
                        pushHistory: true,
                        isOnline: isOnline
                    )
                }
            }
            return resolved
        case .unresolved(let target, _, _, _):
            statusBannerMessage = "Note \"\(target)\" does not exist yet — open Full Editor to create it."
            return resolved
        }
    }

    // MARK: - Live Tappable Checkboxes with baseVersion 409 Conflict Reload

    @discardableResult
    public func toggleCheckbox(
        line: Int,
        profile: ServerProfile?
    ) async -> NativeTaskToggleOutcome {
        guard AppLockPolicy.allowsNativeNotesNetworkActivity(isLocked: isLocked) else {
            return .failed(NativeNotesError.appLocked.localizedDescription)
        }
        guard let profile, let doc = activeDocument else {
            return .failed("No note is currently open.")
        }
        guard !NativeNotesPathPolicy.isForbiddenSystemPath(doc.path),
              NativeNotesPathPolicy.isMarkdownPath(doc.path) else {
            return .failed("Tasks cannot be modified in this file.")
        }
        guard !doc.isOfflineFallback else {
            statusBannerMessage = "Reconnect to save task checkbox changes."
            return .offline("Offline — connect to save task checkbox changes.")
        }
        guard !inFlightCheckboxLines.contains(line) else {
            return .failed("Task update already in progress.")
        }

        let startGen = stateGeneration
        let targetPath = doc.path
        inFlightCheckboxLines.insert(line)
        defer { inFlightCheckboxLines.remove(line) }

        let outcome = await service.toggleTask(
            profile: profile,
            vaultID: doc.vaultID,
            path: doc.path,
            line: line,
            baseVersion: doc.version,
            hostID: doc.hostID
        )
        guard !isLocked, stateGeneration == startGen else { return outcome }

        switch outcome {
        case .toggled(let updatedLine, _, let statusChar, let newVersion, let recurrenceCreated):
            conflictBannerMessage = nil
            if recurrenceCreated {
                // Recurring tasks insert a new line above; reload authoritative content.
                await openNote(profile: profile, path: targetPath, pushHistory: false, isOnline: true)
            } else if var current = activeDocument, current.path == targetPath {
                current.content = NativeNoteMarkdownParser.spliceChecklistStatus(
                    in: current.content,
                    line: updatedLine,
                    statusChar: statusChar
                )
                current.version = newVersion
                activeDocument = current
                persistToOptInCacheIfEnabled(current, profile: profile)
            }

        case .versionConflict(_, let actorLabel, _):
            let actor = (actorLabel?.isEmpty == false) ? actorLabel! : "another client"
            let message = "Note was updated by \(actor) (409 conflict) — reloaded latest version."
            await openNote(profile: profile, path: targetPath, pushHistory: false, isOnline: true)
            if !isLocked && stateGeneration == startGen {
                conflictBannerMessage = message
            }

        case .unauthorized:
            clearAll()
            isAuthenticated = false
            onUnauthorized?()

        case .offline(let msg):
            isOfflineMode = true
            statusBannerMessage = "Offline — reconnect to save checkbox changes (\(msg))."

        case .failed(let msg):
            errorMessage = msg
        }
        return outcome
    }

    // MARK: - Quick Append Bullet / Voice Note (Online Capture or OfflineCaptureQueueStore)

    @discardableResult
    public func appendQuickNote(
        text: String,
        attachments: [CaptureAttachmentPayload] = [],
        profile: ServerProfile?,
        captureQueue: OfflineCaptureQueueStore,
        isOnline: Bool = true
    ) async -> NativeQuickAppendOutcome {
        guard AppLockPolicy.allowsNativeNotesPresentation(isLocked: isLocked) else {
            return .failed(NativeNotesError.appLocked.localizedDescription)
        }
        guard let profile, let vault = activeVault else {
            return .failed("Select a Notes vault first.")
        }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !attachments.isEmpty else {
            return .failed("Enter a bullet or record a voice note first.")
        }

        let formattedBullet: String
        if trimmed.isEmpty {
            formattedBullet = ""
        } else if trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") || trimmed.hasPrefix("- [") {
            formattedBullet = trimmed
        } else if let openTitle = activeDocument?.title, !openTitle.isEmpty {
            formattedBullet = "- [[\(openTitle)]]: \(trimmed)"
        } else {
            formattedBullet = "- \(trimmed)"
        }

        let startGen = stateGeneration
        isAppendingQuickNote = true
        errorMessage = nil
        defer { isAppendingQuickNote = false }

        // Attachments (e.g. voice memos) or offline state route cleanly through OfflineCaptureQueueStore,
        // which stages/uploads attachments via PA-136 `/api/attachments` + `POST .../capture` and handles retries!
        if !isOnline || isOfflineMode || !attachments.isEmpty {
            let draft = CaptureDraft(
                profileID: profile.id,
                hostID: vault.hostID,
                vaultID: vault.vaultID,
                destination: .dailyNote,
                text: formattedBullet,
                attachments: attachments,
                originSerialized: profile.origin?.serialized,
                serverLabel: profile.name
            )
            let result = captureQueue.enqueue(draft)
            switch result {
            case .enqueued, .deduplicated:
                quickAppendDraft = ""
                let msg = (!isOnline || isOfflineMode)
                    ? "Queued offline — will append to Daily Note on reconnect."
                    : "Queued voice note for Daily Note upload."
                statusBannerMessage = msg
                return .queuedOffline(message: msg)
            case .rejected(let reason):
                errorMessage = reason.localizedDescription
                return .failed(reason.localizedDescription)
            }
        }

        let captureID = "ios-\(UUID().uuidString.lowercased())"
        let outcome = await service.captureQuickBullet(
            profile: profile,
            vaultID: vault.vaultID,
            text: formattedBullet,
            captureID: captureID,
            attachmentIDs: nil,
            hostID: vault.hostID
        )
        guard !isLocked, stateGeneration == startGen else { return outcome }

        switch outcome {
        case .savedOnline(let savedPath, _, _):
            quickAppendDraft = ""
            statusBannerMessage = "Appended to \(NativeNotesPathPolicy.baseName(of: savedPath))."
            if activeDocument?.path == savedPath {
                await openNote(profile: profile, path: savedPath, pushHistory: false, isOnline: true)
            }
            return outcome

        case .unauthorized:
            clearAll()
            isAuthenticated = false
            onUnauthorized?()
            return outcome

        case .retryableFailure:
            // Queue ONLY retryable failures (network errors, HTTP 5xx, HTTP 429) using the
            // exact same `captureID` so server-side idempotency prevents duplicate appends
            // if the initial request succeeded before the response was lost.
            let draft = CaptureDraft(
                captureID: captureID,
                profileID: profile.id,
                hostID: vault.hostID,
                vaultID: vault.vaultID,
                destination: .dailyNote,
                text: formattedBullet,
                originSerialized: profile.origin?.serialized,
                serverLabel: profile.name
            )
            switch captureQueue.enqueue(draft) {
            case .enqueued, .deduplicated:
                quickAppendDraft = ""
                let msg = "Server temporarily unreachable — queued bullet to retry safely."
                statusBannerMessage = msg
                return .queuedOffline(message: msg)
            case .rejected(let reason):
                errorMessage = reason.localizedDescription
                return .failed(reason.localizedDescription)
            }

        case .failed(let msg):
            // Permanent 4xx rejections or security refusals are NOT queued; keep the draft
            // intact and surface the real error to the user.
            errorMessage = msg
            return outcome

        case .queuedOffline:
            quickAppendDraft = ""
            return outcome
        }
    }

    // MARK: - Debounced Online Full-Text Search

    public func scheduleOnlineSearch(profile: ServerProfile?, isOnline: Bool = true) {
        searchTask?.cancel()
        searchTask = nil
        guard !isLocked, isOnline, !isOfflineMode, let profile, let vault = activeVault else {
            onlineSearchResults = []
            isSearchingOnline = false
            return
        }
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard q.count >= 2 else {
            onlineSearchResults = []
            isSearchingOnline = false
            return
        }

        let startGen = stateGeneration
        isSearchingOnline = true
        searchTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 220_000_000)
            guard !Task.isCancelled, let self, !self.isLocked, self.stateGeneration == startGen else { return }
            do {
                let hits = try await self.service.searchNotes(
                    profile: profile,
                    vaultID: vault.vaultID,
                    query: q,
                    hostID: vault.hostID
                )
                guard !Task.isCancelled, !self.isLocked, self.stateGeneration == startGen else { return }
                self.onlineSearchResults = hits
                self.isSearchingOnline = false
            } catch {
                guard !Task.isCancelled, !self.isLocked, self.stateGeneration == startGen else { return }
                self.isSearchingOnline = false
            }
        }
    }

    // MARK: - Private Opt-In Offline Cache Helpers

    private func applyOfflineTreeFallback(
        profile: ServerProfile,
        vaultID: String,
        vaultName: String,
        hostID: String?,
        reason: String
    ) {
        isOfflineMode = true
        isLoadingTree = false
        activeVault = NativeNoteVault(
            vaultID: vaultID,
            name: vaultName,
            hostID: hostID,
            isOfflineFallback: true
        )

        guard offlineCache.isEnabled else {
            entries = []
            treeNodes = []
            statusBannerMessage = "Offline — enable \"Cache Recent Notes Offline\" in Settings to read notes offline."
            return
        }

        let cached = offlineCache.notes(forServerID: profile.id.uuidString.lowercased())
        let synthetic = NativeVaultTreeBuilder.syntheticEntries(
            from: cached,
            vaultID: vaultID,
            hostID: hostID
        )
        entries = synthetic
        treeNodes = NativeVaultTreeBuilder.buildTree(from: synthetic)
        statusBannerMessage = synthetic.isEmpty ? "No cached notes for this vault yet." : reason
    }

    private func findCachedNote(
        serverID: String,
        hostID: String?,
        vaultID: String,
        path: String
    ) -> OfflineCachedNote? {
        guard offlineCache.isEnabled else { return nil }
        return offlineCache.notes(forServerID: serverID).first {
            $0.hostId == hostID && $0.vaultId == vaultID && $0.path == path
        }
    }

    private func makeDocument(from cached: OfflineCachedNote) -> NativeNoteDocument {
        NativeNoteDocument(
            vaultID: cached.vaultId,
            vaultName: cached.vaultName,
            hostID: cached.hostId,
            path: cached.path,
            title: cached.title,
            content: cached.markdown,
            version: cached.version ?? "",
            size: cached.approximateBytes,
            mtimeMs: Double(cached.updatedAtMs),
            isOfflineFallback: true,
            truncated: cached.truncated,
            mastery: cached.mastery,
            lastReviewed: cached.lastReviewed,
            nextReview: cached.nextReview,
            track: cached.track,
            trackTitle: cached.trackTitle
        )
    }

    /// Internal bridge so `NativeNotesLifecycleAndSSE` can reuse opt-in offline caching.
    func persistToOptInCacheIfEnabledInternal(_ doc: NativeNoteDocument, profile: ServerProfile) {
        persistToOptInCacheIfEnabled(doc, profile: profile)
    }

    /// Persists an opened Markdown note to `OfflineNotesCache` STRICTLY when
    /// PA-352's opt-in "Cache Recent Notes Offline" toggle is ON, unlocked, and authenticated.
    private func persistToOptInCacheIfEnabled(_ doc: NativeNoteDocument, profile: ServerProfile) {
        guard offlineCache.isEnabled,
              !isLocked,
              isAuthenticated,
              NativeNotesPathPolicy.isMarkdownPath(doc.path),
              !NativeNotesPathPolicy.isForbiddenSystemPath(doc.path) else {
            return
        }
        let serverID = profile.id.uuidString.lowercased()
        // Respect OfflineNotesLimits.maxBridgeMarkdownBytes with surrogate-safe trimming.
        let (boundedMarkdown, wasTruncated) = Self.truncateUTF8Safe(
            doc.content,
            maxBytes: OfflineNotesLimits.maxBridgeMarkdownBytes
        )
        let req = OfflineNoteSyncRequest(
            serverId: serverID,
            hostId: doc.hostID,
            vaultId: doc.vaultID,
            vaultName: doc.vaultName,
            path: doc.path,
            title: String(doc.title.prefix(OfflineNotesLimits.maxTitleLength)),
            markdown: boundedMarkdown,
            version: doc.version.count >= OfflineNotesLimits.minVersionLength ? doc.version : nil,
            mastery: doc.mastery,
            lastReviewed: doc.lastReviewed,
            nextReview: doc.nextReview,
            track: doc.track,
            trackTitle: doc.trackTitle,
            updatedAtMs: Int64(doc.mtimeMs > 0 ? doc.mtimeMs : Date().timeIntervalSince1970 * 1000),
            truncated: wasTruncated
        )
        _ = offlineCache.upsert(req, forServerID: serverID)
    }

    private static func truncateUTF8Safe(_ text: String, maxBytes: Int) -> (String, Bool) {
        if text.utf8.count <= maxBytes {
            return (text, false)
        }
        var out = ""
        var bytes = 0
        for scalar in text.unicodeScalars {
            let len = scalar.utf8.count
            if bytes + len > maxBytes { break }
            out.unicodeScalars.append(scalar)
            bytes += len
        }
        return (out, true)
    }
}
